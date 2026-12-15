import { digest } from "../identity.ts";
import { addressRefs, type AddressRef } from "../address/model.ts";
import { personRefs, type PersonRef } from "../person/model.ts";
import { type MaterialDisclosure } from "../disclosure.ts";
import { equalResourceValue } from "../../../src/resource/value.ts";
import type { Resource, ResourceClient, ResourceCommit, ResourceValidationContext } from "@compforge/aide-plugin";
import { NOTE_TYPE, currentNoteSpec, noteMaxChars, SubjectSchema, NoteSpecSchema, noteReference, previewNoteReference, noteVersion, type NoteResource, type NoteSpec, type NoteStatus } from "./model.ts";
import { resourceRef } from "../input/state.ts";
import { contentVersion } from "../context-write.ts";
import type { ResourceContext } from "../context.ts";

export interface SummaryUpdate extends MaterialDisclosure { name?: string; pruned?: NoteStatus["pruned"]; nature?: NoteSpec["nature"]; maxChars?: number; text?: string; people?: Iterable<PersonRef>; addresses?: Iterable<AddressRef> }
export type SummaryResource = Resource<unknown, ResourceContext>;
export const summaryName = (resource: SummaryResource) => `summary-${resource.metadata.uid}${resource.status.lastRetiredSummaryUid ? "-" + resource.status.lastRetiredSummaryUid : ""}`;
type Reader = Pick<ResourceValidationContext, "page">;
const active = (notes: readonly NoteResource[]) => notes.filter(n => !n.metadata.deletionTimestamp && !n.status.retired)
  .sort((a, b) => a.metadata.creationTimestamp.localeCompare(b.metadata.creationTimestamp) || a.metadata.uid.localeCompare(b.metadata.uid));

type Member = { name: string; spec: NoteSpec; updatedAt: string };
export const summaryMember = (n: NoteResource): Member => ({ name: n.metadata.name, spec: currentNoteSpec(n), updatedAt: n.status.updatedAt });
/** New split entries get their UID at commit. Their deterministic names include the source UID and version. */
export function groupRevision(members: Member[]) {
  return "group-" + digest(members.sort((a,b) => a.name.localeCompare(b.name)).map(m => [m.name, NoteSpecSchema.parse(m.spec), m.updatedAt]));
}
export function summaryRevision(notes: readonly NoteResource[]) {
  return notes.length > 1 ? groupRevision(notes.map(summaryMember)) : notes[0] ? noteVersion(notes[0]) : "";
}
type SummaryOwner = { metadata: Pick<SummaryResource["metadata"], "namespace" | "uid"> };
const query = (owner: SummaryOwner) => ({ namespace: owner.metadata.namespace, matchIndex: { name: "summaryOf", value: owner.metadata.uid } });
export function ownerNotes(reader: Reader, owner: SummaryOwner) {
  const notes: NoteResource[] = [];
  let cursor = "";
  do {
    const page = reader.page<NoteSpec, NoteStatus>(NOTE_TYPE, { ...query(owner), limit: 100, continue: cursor });
    notes.push(...page.items); cursor = page.metadata.continue;
  } while (cursor);
  return active(notes);
}
function verify(owner: SummaryResource, notes: NoteResource[]) {
  if (summaryRevision(notes) !== (owner.status.summaryRevision ?? "")) throw new Error("Summary Note changed; read its resource again");
  return notes;
}
export async function readSummaryNotes(resources: ResourceClient, owner: SummaryResource) {
  return active(await resources.list<NoteSpec, NoteStatus>(NOTE_TYPE, query(owner)));
}
export function latestSummaryTime(notes: readonly NoteResource[]) {
  return notes.reduce<string | undefined>((latest, note) =>
    !latest || note.status.updatedAt > latest ? note.status.updatedAt : latest, undefined);
}

export function summaryContent(notes: NoteResource[]) {
  let summary = "";
  const summaryNotes = notes.map(note => {
    if (summary && note.spec.text) summary += "\n\n";
    const start = summary.length;
    summary += note.spec.text;
    const ref = noteReference(note)!;
    return notes.length === 1 ? ref : { ...ref, start, end: summary.length };
  });
  return { summaryUid: summaryNotes.length === 1 ? summaryNotes[0]!.uid : undefined, summary, summaryNotes,
    summaryNote: summaryNotes.length === 1 ? summaryNotes[0] : undefined };
}
/** A preview names only the parts contributing to its visible text. Singletons already carry summaryNote. */
export function previewSummaryParts(parts: readonly (import("./model.ts").NoteReference & { start?: number; end?: number })[] | undefined, limit: number) {
  if (!parts || parts.length < 2) return undefined;
  return parts.filter(p => (p.start ?? 0) < limit && p.end !== p.start).map(previewNoteReference);
}
export function ownerSummary(reader: Reader, owner: SummaryResource) {
  return summaryContent(verify(owner, ownerNotes(reader, owner)));
}
export const summaryReference = (r: Reader, o: SummaryResource) => ownerSummary(r, o).summaryNote;
export const summaryText = (r: Reader, o: SummaryResource) => ownerSummary(r, o).summary;
export async function readSummary(resources: ResourceClient, owner: SummaryResource) {
  return summaryContent(verify(owner, await readSummaryNotes(resources, owner)));
}
export async function summaryView<R extends SummaryResource>(resources: ResourceClient, owner: R) {
  const { summary: summaryText, ...references } = await readSummary(resources, owner);
  return { ...owner, summaryText, ...references, summaryVersion: contentVersion(owner) };
}

/**
 * @spec Publish the Note content, summaryOf and derived owner fingerprint in one commit. Scheduling fields are not a precondition.
 * @why The fingerprint is a derived dependency token for pure Topic indexes and Watch, never a second copy of knowledge.
 * @link docs/personal/note.md
 * @case tests/summary-notes.test.ts
 */
export async function prepareSummary(resources: ResourceClient, owner: SummaryResource, update: SummaryUpdate,
  writer?: NoteStatus["writer"], version = contentVersion(owner), part?: NoteResource) {
  if (contentVersion(owner) !== version) throw new Error("Summary version conflict; read and merge again");
  const notes = verify(owner, await readSummaryNotes(resources, owner));
  if (part && !notes.some(n => n.metadata.uid === part.metadata.uid && noteVersion(n) === noteVersion(part)))
    throw new Error("Note content version conflict; read the Note again");
  const replaceGroup = !part && notes.length > 1;
  if (replaceGroup && notes.some(n => n.spec.visibility !== notes[0]!.spec.visibility || n.spec.sensitivity !== notes[0]!.spec.sensitivity
    || !equalResourceValue(n.spec.people, notes[0]!.spec.people) || !equalResourceValue(n.spec.addresses, notes[0]!.spec.addresses)))
    throw new Error("Summary parts have different disclosure scopes; edit them individually");
  let note = part ?? notes[0];
  const incomingPeople = update.people === undefined ? undefined : personRefs(update.people);
  const text = update.text ?? (replaceGroup ? summaryContent(notes).summary : note?.spec.text ?? "");
  if (text.length > 16000) throw new Error("Summary exceeds 16000 characters");
  if (!note && !text && !incomingPeople?.size && update.sensitivity === undefined && update.visibility === undefined && update.nature === undefined && update.maxChars === undefined) return { note: undefined, writes: [] as ResourceCommit[], status: { summaryRevision: "" } };
  if (!note) {
    // An empty reserved Note is safe across retries; only the commit below publishes content and its reference.
    const name = summaryName(owner);
    note = await resources.get<NoteSpec, NoteStatus>({ ...NOTE_TYPE, namespace: "v1", name });
    if (!note) {
      try { note = await resources.create(NOTE_TYPE, { name,
        spec: { parentRef: SubjectSchema.parse(resourceRef(owner)), people: personRefs([]), addresses: addressRefs([]), text: "" },
        status: { updatedAt: new Date().toISOString(), ...(writer ? { writer } : {}) } }); }
      catch (error) {
        if (!(error instanceof Error) || error.name !== "ResourceAlreadyExists") throw error;
        note = await resources.get<NoteSpec, NoteStatus>({ ...NOTE_TYPE, namespace: "v1", name });
        if (!note) throw error;
      }
    }
  }
  if (note.status.retired || note.metadata.deletionTimestamp || note.status.move!.parentRef.uid !== owner.metadata.uid) throw new Error("Summary Note owner changed");
  const people = incomingPeople ?? note.spec.people;
  const visibility = update.visibility ?? note.spec.visibility ?? "people";
  const spec = NoteSpecSchema.parse({ ...note.spec, ...(update.name !== undefined ? { name: update.name } : {}), summaryOf: resourceRef(owner), text, people,
    ...(update.nature !== undefined ? { nature: update.nature } : {}),
    ...(update.maxChars !== undefined ? { maxChars: update.maxChars } : !note.spec.summaryOf && note.spec.maxChars === undefined ? { maxChars: noteMaxChars({}) } : {}), addresses: update.addresses === undefined ? note.spec.addresses : addressRefs(update.addresses),
    sensitivity: update.sensitivity ?? note.spec.sensitivity ?? "L3", visibility });
  const changed = !equalResourceValue(note.spec, spec);
  const { writer: _previousWriter, ...noteStatus } = note.status;
  const updated: NoteResource = { ...note, spec, status: { ...noteStatus,
    ...(update.pruned ? { pruned: update.pruned } : {}),
    ...(changed ? { updatedAt: new Date().toISOString() } : {}), ...(writer ? { writer } : {}) } };
  const writes: ResourceCommit[] = [{ operation: "patch", resource: note, patch: { type: "json", value: [
    { op: "test", path: "/spec", value: note.spec },
    { op: "test", path: "/status/updatedAt", value: note.status.updatedAt },
    { op: "replace", path: "/spec", value: spec },
    { op: "replace", path: "/status", value: updated.status },
  ] } }];
  if (replaceGroup) for (const other of notes.slice(1)) {
    writes.push({ operation: "patchStatus", resource: other, options: { resourceVersion: other.metadata.resourceVersion },
      patch: { retired: { at: new Date().toISOString(), reason: "Replaced by owner Summary edit", replacedBy: { uid: updated.metadata.uid, version: noteVersion(updated) }, ...(writer ? { writer } : {}) } } });
  }
  const remaining = part ? notes.map(n => n.metadata.uid === updated.metadata.uid ? updated : n) : [updated];
  return { note: updated, writes, status: { summaryRevision: summaryRevision(remaining) } };
}
/** Update only Summary-owned fields so concurrent scheduling changes on the owner survive. */
export function publishSummaryRevision(owner: SummaryResource, expected: string, revision: string, writer: NonNullable<NoteStatus["writer"]>, at: string, retiredUid?: string): ResourceCommit {
  return { operation: "patch", resource: owner, patch: { type: "json", value: [
    { op: "test", path: "/status/summaryRevision", value: expected },
    { op: "add", path: "/status/summaryRevision", value: revision },
    { op: "add", path: "/status/contextWriter", value: writer },
    ...(retiredUid ? [{ op: "add" as const, path: "/status/lastRetiredSummaryUid", value: retiredUid }] : []),
    ...(owner.kind === "Person" ? [{ op: "add" as const, path: "/status/updatedAt", value: at },
      { op: "add" as const, path: "/status/updatedBy", value: "chief" }] : []),
  ] } };
}
export async function writeSummary<R extends SummaryResource>(resources: ResourceClient, owner: R, update: SummaryUpdate,
  writer?: NoteStatus["writer"], version = contentVersion(owner), patch: Record<string, unknown> = {}, part?: NoteResource) {
  const prepared = await prepareSummary(resources, owner, update, writer, version, part);
  const results = await resources.commit([...prepared.writes, { operation: "patch", resource: owner, patch: { type: "json", value: [
    ...(owner.status.summaryRevision === undefined ? [] : [{ op: "test" as const, path: "/status/summaryRevision", value: owner.status.summaryRevision }]),
    ...(!writer && owner.status.contextWriter ? [{ op: "remove" as const, path: "/status/contextWriter" }] : []),
    ...Object.entries({ ...patch, ...prepared.status, ...(writer ? { contextWriter: writer } : {}) })
      .map(([key, value]) => ({ op: "add" as const, path: `/status/${key}`, value })),
  ] } }]);
  return { ...results.at(-1) as R, summaryNote: noteReference(prepared.note) };
}

export function validateSummary(resource: SummaryResource, context: ResourceValidationContext, previous?: SummaryResource) {
  // A new owner has no Notes. Clearing an existing revision must still verify the last part left.
  if (!previous && !resource.status.summaryRevision) return;
  if (summaryRevision(ownerNotes(context, resource)) !== (resource.status.summaryRevision ?? ""))
    throw new Error("Summary revision must match its Note content");
}
