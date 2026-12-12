import { MoveSchema } from "../node/move.ts";
import { AddressRefsSchema, AddressRefSchema, type AddressRef } from "../address/model.ts";
import { DisclosureFields } from "../disclosure.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Resource } from "@compforge/aide-plugin";
import { type PersonRef, PersonRefSchema, PersonRefsSchema } from "../person/model.ts";

export const NoteNameSchema = z.string().trim().min(1).max(200);
/** Mutable display name; legacy Notes derive a label without changing their stored identity. */
export const noteName = (note: { name?: string; text: string }) => note.name ?? note.text.split(/\r?\n/).map(s => s.trim()).find(Boolean)?.slice(0, 200) ?? "Untitled Note";

export const DEFAULT_MAX_CHARS = 4000;
export const SUMMARY_SPLIT_CHARS = 1500;
export const MaxCharsSchema = z.number().int().min(256).max(16000);
export const NoteNatureSchema = z.enum(["semantic", "procedural"]);
/** @why Resolve legacy budgets on read; persisting a default on decode would invalidate existing summary fingerprints. */
export const noteMaxChars = (spec: { maxChars?: number }) => spec.maxChars ?? DEFAULT_MAX_CHARS;

export const NOTE_TYPE = { apiVersion: "aide.dev/v1alpha5", kind: "Note" } as const;
export const noteIdPrefix = (id: string) => /^(note-[0-9a-f]{8})[0-9a-f]{0,24}$/.exec(id)?.[1];
export const WriterResourceSchema = z.object({ apiVersion: z.string().min(1), kind: z.enum(["Topic", "Task", "Routine"]),
  namespace: z.literal("v1"), name: z.string().min(1), uid: z.string().min(1) }).strict();
export const SubjectSchema = WriterResourceSchema.extend({ kind: z.enum(["Topic", "Task", "Routine", "Person", "Address"]) });
/** @spec One Note's entire body shares one sensitivity, visibility and compatible disclosure audience.
 * @why Differently classified facts belong in separate Notes, even when they concern the same matter.
 * @link docs/personal/disclosure.md
 */
export const NoteSpecSchema = z.object({ name: NoteNameSchema.optional(), parentRef: SubjectSchema.optional(), summaryOf: SubjectSchema.optional(), people: PersonRefsSchema().prefault([]),
  addresses: AddressRefsSchema.prefault([]), nature: NoteNatureSchema.optional(), maxChars: MaxCharsSchema.optional(), text: z.string().max(16000), ...DisclosureFields }).strict();
export const NoteWriterSchema = z.object({ resource: WriterResourceSchema, executionId: z.string().min(1) }).strict();
const ReductionReceiptSchema = z.object({ at: z.string().datetime(), reason: z.string().trim().min(1).max(2000), writer: NoteWriterSchema }).strict();
const RetirementReceiptSchema = ReductionReceiptSchema.extend({ writer: NoteWriterSchema.optional(),
  replacedBy: z.object({ uid: z.string(), version: z.string() }).strict().optional() });
const CurationReceipt = z.object({ inputUid: z.string(), material: z.string() }).strict();
export const NoteStatusSchema = z.object({ move: MoveSchema.extend({ parentRef: SubjectSchema }).optional(), updatedAt: z.string().datetime(), writer: NoteWriterSchema.optional(),
  curationRoot: z.string().optional(), pendingSince: z.iso.datetime().optional(),
  curationDelivery: CurationReceipt.optional(),
  curateAt: z.iso.datetime().optional(),
  curationRetry: z.object({ inputUid: z.string(), material: z.string(), at: z.iso.datetime() }).strict().optional(),
  curated: CurationReceipt.optional(),
  splitFrom: z.object({ uid: z.string(), version: z.string() }).strict().optional(),
  retired: RetirementReceiptSchema.optional(),
  pruned: ReductionReceiptSchema.optional(),
  // Retired scheduling fields are accepted only to normalize existing stored resources.
  reviewTopic: z.unknown().optional(), reviewed: z.unknown().optional(),
  organization: z.object({ at: z.string().datetime(), reason: z.string().min(1), from: SubjectSchema, to: SubjectSchema, writer: NoteWriterSchema.optional() }).strict().optional(),
}).strict().transform(({ reviewTopic: _topic, reviewed: _reviewed, ...status }) => status);
export const NoteViewSchema = NoteSpecSchema.omit({ parentRef: true }).extend({ subject: SubjectSchema, nameMissing: z.boolean().optional(), retired: RetirementReceiptSchema.optional(), people: z.array(PersonRefSchema), addresses: z.array(AddressRefSchema), id: z.string(), uid: z.string(), version: z.string(), createdAt: z.string(), updatedAt: z.string() });
export type NoteSpec = Omit<z.infer<typeof NoteSpecSchema>, "sensitivity" | "visibility"> & import("../disclosure.ts").MaterialDisclosure;
export type NoteStatus = z.infer<typeof NoteStatusSchema>;
export function clearCurationSchedule(status: NoteStatus): NoteStatus {
  const { curateAt: _curateAt, curationDelivery: _delivered, ...rest } = status;
  return rest;
}
export type NoteResource = Resource<NoteSpec, NoteStatus>;
/** @spec Display names and budgets do not change the knowledge to curate. */
export const noteMaterial = (s: NoteSpec, subject: NonNullable<NoteSpec["parentRef"]>) => createHash("sha256").update(JSON.stringify([
  subject.uid, s.text, s.nature, s.sensitivity ?? "L3", s.visibility ?? "people",
  [...s.people].map(p => p.uid).sort(), [...s.addresses].map(a => a.uid).sort(),
])).digest("hex");
export function pendingCuration(note: NoteResource) {
  if (note.spec.summaryOf || note.metadata.deletionTimestamp || note.status.retired) return;
  const material = noteMaterial(note.spec, note.status.move!.parentRef);
  if (note.spec.nature && note.status.curated?.material === material) return;
  return note.status.curationRetry?.material === material ? note.status.curationRetry.at : note.status.pendingSince ?? note.status.updatedAt;
}
/** A query projection; never embedded in another persisted Resource. */
export interface Note extends Omit<NoteSpec, "people" | "addresses" | "parentRef"> { subject: z.infer<typeof SubjectSchema>; nameMissing?: boolean; retired?: NoteStatus["retired"]; people: PersonRef[]; addresses: AddressRef[]; id: string; uid: string; version: string; createdAt: string; updatedAt: string }
/** @spec A cited body stays valid across classification-only edits; the current classification is checked at delivery. */
export const noteTextVersion = (r: NoteResource) => createHash("sha256").update(JSON.stringify([r.metadata.uid, r.spec.text])).digest("hex");
export function currentNoteSpec(r: NoteResource): NoteSpec {
  if (r.spec.parentRef) return { ...r.spec, parentRef: r.status.move?.parentRef ?? r.spec.parentRef };
  const { name, parentRef, ...fields } = r.spec;
  return { name, parentRef: r.status.move?.parentRef ?? parentRef, ...fields };
}
export function noteTopicRef(note: NoteResource, subject: { status: { move?: { parentRef: import("@compforge/aide-plugin").ResourceRef } } } | undefined) {
  const ref = note.status.move!.parentRef;
  return ref.kind === "Topic" ? ref : subject?.status.move?.parentRef ?? note.status.writer?.resource;
}

/** @spec Retirement receipts do not change the content version or refresh a Note's retention age. */
export const noteVersion = (r: NoteResource) => createHash("sha256").update(JSON.stringify([r.metadata.uid, currentNoteSpec(r), r.status.updatedAt])).digest("hex");
export const noteView = (r: NoteResource): Note => {
  const { parentRef, ...spec } = r.spec;
  return { ...spec, subject: r.status.move!.parentRef, name: noteName(r.spec), ...(!r.spec.name && !r.spec.summaryOf ? { nameMissing: true } : {}), maxChars: noteMaxChars(r.spec), ...(r.status.retired ? { retired: r.status.retired } : {}), people: [...r.spec.people], addresses: [...r.spec.addresses], id: r.metadata.name, uid: r.metadata.uid,
  version: noteVersion(r), createdAt: r.metadata.creationTimestamp, updatedAt: r.status.updatedAt };
};

/** Identity and associations travel with summary previews without duplicating the body. */
export const NoteReferenceSchema = NoteViewSchema.omit({ nameMissing: true, retired: true, text: true, createdAt: true, updatedAt: true });
export type NoteReference = z.infer<typeof NoteReferenceSchema>;
export const noteReference = (note: NoteResource | undefined): NoteReference | undefined => note
  ? { ...(note.spec.name ? { name: note.spec.name } : {}), id: note.metadata.name, uid: note.metadata.uid, version: noteVersion(note), maxChars: noteMaxChars(note.spec), ...(note.spec.nature ? { nature: note.spec.nature } : {}), subject: note.status.move!.parentRef, ...(note.spec.summaryOf ? { summaryOf: note.spec.summaryOf } : {}), people: [...note.spec.people], addresses: [...note.spec.addresses], sensitivity: note.spec.sensitivity ?? "L3", visibility: note.spec.visibility ?? "people" } : undefined;
/** Automatic context bounds associations; explicit read_note returns the complete list. */
export const previewNoteReference = (ref: NoteReference | undefined) => ref ? { ...ref, people: ref.people.slice(0, 8),
  ...(ref.people.length > 8 ? { peopleOmitted: ref.people.length - 8 } : {}) } : undefined;
