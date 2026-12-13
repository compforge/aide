import type { ResourceClient, ResourceCommit } from "@compforge/aide-plugin";
import { z } from "zod";
import { digest } from "../identity.ts";
import type { InputOrigin } from "../input/model.ts";
import { resourceRef } from "../input/state.ts";
import type { TopicResource } from "../topic/model.ts";
import { readProcessingOwner } from "../topic/scope.ts";
import { clearCurationSchedule, NOTE_TYPE, NoteNameSchema, NoteNatureSchema, SubjectSchema, WriterResourceSchema, noteVersion, pendingCuration, type NoteResource, type NoteSpec, type NoteStatus } from "./model.ts";
import { noteReceipt, PruneNoteSchema, requireSummaryOrigin } from "./service.ts";
import { groupRevision, summaryMember, readSummaryNotes, summaryRevision, publishSummaryRevision, type SummaryResource } from "./summary.ts";

const PartSchema = z.object({ text: z.string().trim().min(1).max(16000), name: NoteNameSchema.optional(),
  asSummary: z.boolean().optional(), nature: NoteNatureSchema.optional(), subject: SubjectSchema.optional() }).strict();
const SplitNoteSchema = PruneNoteSchema.extend({ parts: z.array(PartSchema).min(1).max(98) });

/** @spec The source keeps its identity and Summary role. Creating every part, shortening the source and publishing its owner revision are atomic.
 * @why Derive part IDs from the source version and complete request so repeating an acknowledged or interrupted split cannot create extra Notes.
 * @link docs/personal/note.md
 * @case tests/note-knowledge.test.ts
 */
export async function splitNote(resources: ResourceClient, actor: TopicResource, raw: unknown, origin: InputOrigin) {
  const args = SplitNoteSchema.parse(raw);
  if (!actor.status.execution || (origin !== "aide:curate" && origin !== "aide:organize" && origin !== "aide:summary"))
    throw new Error("Splitting requires an active Chief handling Note maintenance");
  const get = (name: string) => resources.get<NoteSpec, NoteStatus>({ ...NOTE_TYPE, namespace: "v1", name });
  const source = await get(args.noteId);
  if (!source || source.metadata.deletionTimestamp || source.status.retired) throw new Error("Read an active Note before splitting");
  if (source.spec.summaryOf) requireSummaryOrigin(origin, source.spec.summaryOf.kind);
  const sourceUid = source.metadata.uid;
  const key = digest([actor.metadata.uid, sourceUid, args]);
  const ids = args.parts.map((_, i) => `split-${key}-${i}`);
  // On replay, identities are safe to reuse. Re-read any intervening edits before acknowledging a curated version.
  async function replay() {
    const parts = await Promise.all(ids.map(get));
    if (!parts.every(p => p && p.status.splitFrom?.uid === sourceUid && p.status.splitFrom.version === args.version)) return;
    return { replayed: true, source: { noteId: args.noteId }, parts: ids.map(noteId => ({ noteId })) };
  }
  if (noteVersion(source) !== args.version) {
    const receipt = await replay();
    if (receipt) return receipt;
    throw new Error("Note content version conflict; read_note again");
  }
  if (args.text.length >= source.spec.text.length) throw new Error("Split requires a shorter nonempty remaining body");
  const writer = { resource: WriterResourceSchema.parse(resourceRef(actor)), executionId: actor.status.execution.id };
  const now = new Date().toISOString();
  const root = await readProcessingOwner(resources, writer.resource);
  const updated = { ...source, spec: { ...source.spec, text: args.text }, status: { ...clearCurationSchedule(source.status), updatedAt: now, writer,
    pruned: { at: now, reason: args.reason, writer }, ...(!source.spec.summaryOf ? { curationRoot: root?.metadata.uid, pendingSince: pendingCuration(source) ?? now } : {}) } };
  const defaultSubject = source.spec.summaryOf?.kind === "Address" ? writer.resource : source.status.move!.parentRef;
  const parts = args.parts.map(({ asSummary, ...part }, i) => {
    if (asSummary && (source.spec.summaryOf?.kind !== "Topic" || origin !== "aide:summary" || (part.subject && part.subject.uid !== source.status.move!.parentRef.uid)))
      throw new Error("Only a Topic Summary can split into Summary parts under the same Topic");
    const { subject, ...fields } = part;
    const spec = { ...fields, parentRef: subject ?? defaultSubject,
      ...(asSummary ? { summaryOf: source.spec.summaryOf } : {}), people: source.spec.people, addresses: source.spec.addresses,
      sensitivity: source.spec.sensitivity, visibility: source.spec.visibility, maxChars: source.spec.maxChars };
    return { name: ids[i]!, spec, updatedAt: now };
  });
  const writes: ResourceCommit[] = parts.map(({ name, spec }) => ({ operation: "create", type: NOTE_TYPE, name, spec,
    status: { writer, updatedAt: now, pendingSince: now, curationRoot: root?.metadata.uid, splitFrom: { uid: source.metadata.uid, version: args.version } } }));
  writes.push({ operation: "replace", resource: source, spec: updated.spec, status: updated.status });
  if (source.spec.summaryOf) {
    const owner = await resources.get<unknown, SummaryResource["status"]>(source.spec.summaryOf);
    if (!owner || owner.metadata.uid !== source.spec.summaryOf.uid)
      throw new Error("Summary owner changed; read the Note again");
    const notes = (await readSummaryNotes(resources, owner)).map(n => n.metadata.uid === sourceUid ? updated : n);
    const fragments = parts.filter(p => p.spec.summaryOf);
    const revision = fragments.length ? groupRevision([...notes.map(summaryMember), ...fragments]) : summaryRevision(notes);
    writes.push(publishSummaryRevision(owner, owner.status.summaryRevision!, revision, writer, now));
  }
  try {
    const results = await resources.commit(writes);
    return { replayed: false, source: noteReceipt(results[ids.length] as NoteResource), parts: results.slice(0, ids.length).map(r => noteReceipt(r as NoteResource)) };
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "ResourceAlreadyExists") throw error;
    const receipt = await replay();
    if (!receipt) throw error;
    return receipt;
  }
}
