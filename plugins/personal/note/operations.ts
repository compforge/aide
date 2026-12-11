import { publishSummaryRevision, summaryRevision, readSummaryNotes, type SummaryResource } from "./summary.ts";
import type { InputOrigin } from "../input/model.ts";
import { z } from "zod";
import type { ResourceClient, ResourceCommit } from "@compforge/aide-plugin";
import { resourceRef } from "../input/state.ts";
import { clearCurationSchedule, WriterResourceSchema, SubjectSchema, NOTE_TYPE, NoteNatureSchema, pendingCuration, noteVersion, type NoteSpec, type NoteStatus } from "./model.ts";
import type { TopicResource } from "../topic/model.ts";

export const MoveNoteSchema = z.object({ noteId: z.string().min(1), version: z.string().min(1), subject: SubjectSchema, asSummary: z.boolean().optional(), nature: NoteNatureSchema.optional(), reason: z.string().trim().min(1).max(2000) }).strict();
/** @spec Moving preserves identity, text, people and retention age; both scopes are authorized in the transaction.
 * @link docs/personal/note.md
 * @case tests/note-knowledge.test.ts
 */
export async function moveNote(resources: ResourceClient, actor: TopicResource, raw: unknown, origin?: InputOrigin) {
  const args = MoveNoteSchema.parse(raw);
  const note = await resources.get<NoteSpec, NoteStatus>({ ...NOTE_TYPE, namespace: "v1", name: args.noteId });
  if (!note || note.metadata.deletionTimestamp || note.status.retired || noteVersion(note) !== args.version) throw new Error("Note content version conflict; read_note again");
  if (note.spec.summaryOf && origin !== "aide:organize") throw new Error("Only organize may relocate a Summary");
  if (!note.spec.summaryOf && args.asSummary) throw new Error("Only existing Summary Notes can move as summaries");
  const asSummary = !!note.spec.summaryOf && args.asSummary !== false;
  if (asSummary && !["Topic", "Person", "Address"].includes(args.subject.kind)) throw new Error("Unsupported Summary destination");
  if (note.spec.summaryOf && !asSummary && !(args.nature ?? note.spec.nature)) throw new Error("Filing an ordinary Note requires nature");
  if (!actor.status.execution) throw new Error("Note move requires an active Chief");
  if (note.status.move!.parentRef.uid === args.subject.uid && !!note.spec.summaryOf === asSummary && note.status.move?.reason === args.reason)
    return { noteId: args.noteId, version: noteVersion(note) };
  if (note.status.move!.parentRef.uid === args.subject.uid && !!note.spec.summaryOf === asSummary) {
    const writer = { resource: WriterResourceSchema.parse(resourceRef(actor)), executionId: actor.status.execution.id };
    const updated = await resources.replace(note, note.spec, { ...note.status, writer, move: { ...note.status.move, parentRef: args.subject, reason: args.reason },
      organization: { at: new Date().toISOString(), from: note.status.move!.parentRef, to: args.subject, reason: args.reason, writer } });
    return { noteId: args.noteId, version: noteVersion(updated) };
  }
  const { summaryOf, ...material } = note.spec;
  const spec = { ...material, ...(asSummary ? { summaryOf: args.subject } : {}),
    ...(summaryOf && !asSummary && args.nature ? { nature: args.nature } : {}) };
  const status = { ...clearCurationSchedule(note.status), move: { ...note.status.move, parentRef: args.subject, reason: args.reason },
    pendingSince: pendingCuration(note) ?? new Date().toISOString(),
    writer: { resource: WriterResourceSchema.parse(resourceRef(actor)), executionId: actor.status.execution.id },
    organization: { at: new Date().toISOString(), reason: args.reason, from: note.status.move!.parentRef, to: args.subject,
      writer: { resource: WriterResourceSchema.parse(resourceRef(actor)), executionId: actor.status.execution.id } } };
  if (!note.spec.summaryOf) {
    const moved = await resources.replace(note, spec, status);
    return { noteId: args.noteId, version: noteVersion(moved), subject: moved.status.move!.parentRef };
  }
  const updated = { ...note, spec, status };
  const writes: ResourceCommit[] = [{ operation: "replace", resource: note, spec, status }];
  if (note.spec.summaryOf) {
    const owners = new Map([note.spec.summaryOf, ...(asSummary ? [args.subject] : [])].map(ref => [ref.uid, ref]));
    for (const ref of owners.values()) {
      const owner = await resources.get<unknown, SummaryResource["status"]>(ref);
      if (!owner || owner.metadata.uid !== ref.uid) throw new Error("Summary owner changed; read again");
      const other = (await readSummaryNotes(resources, owner)).filter(n => n.metadata.uid !== note.metadata.uid);
      if (asSummary && ref.uid === args.subject.uid) other.push(updated);
      writes.push(publishSummaryRevision(owner, owner.status.summaryRevision ?? "", summaryRevision(other), status.writer,
        status.organization.at, ref.uid === note.spec.summaryOf.uid ? note.metadata.uid : undefined));
    }
  }
  await resources.commit(writes);
  return { noteId: args.noteId, version: noteVersion(updated) };
}
