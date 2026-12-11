import { z } from "zod";
import type { ResourceClient, ResourceCommit } from "@compforge/aide-plugin";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";
import { resourceRef } from "../input/state.ts";
import type { TopicResource } from "../topic/model.ts";
import { commitStatus } from "../status.ts";
import { noteMaterial, noteVersion, pendingCuration, NOTE_TYPE, type NoteSpec, type NoteStatus } from "./model.ts";
import { NoteReviewVersionSchema, type PersonResource, type PersonReviewNote } from "../person/model.ts";
import { noteRoot } from "./reconcile.ts";

const CuratedNotesSchema = z.array(NoteReviewVersionSchema.extend({ personReviews: z.array(z.object({ personUid: z.string().min(1), quote: z.string().trim().min(1).max(500) }).strict()).max(32).optional() })).max(32);
type NoteAssessment = { noteId: string; status: "confirmed" | "already_curated" | "unavailable" | "version_changed" | "needs_nature" | "deferred" };
const Confirmation = z.object({ inputId: z.string().min(1), curatedNotes: CuratedNotesSchema }).strict();
export type NoteConfirmation = z.input<typeof Confirmation>;
export async function confirmCuratedNotes(resources: ResourceClient, owner: TopicResource, executionId: string, raw: NoteConfirmation) {
  const args = Confirmation.parse(raw);
  for (let n = 0; ; n++) {
    const c = await resources.get<TopicResource["spec"], TopicResource["status"]>(resourceRef(owner));
    const input = await resources.get<InputSpec, InputStatus>({ ...INPUT_TYPE, namespace: "v1", name: args.inputId });
    if (!c || c.status.execution?.id !== executionId || input?.spec.origin !== "aide:curate" || input.status.assess?.executionId !== executionId || !input.status.assess.completedAt)
      throw new Error("Only the delivered aide:curate may confirm Notes");
    const at = new Date().toISOString();
    const receipts: ResourceCommit[] = [];
    const noteResults: NoteAssessment[] = [];
    const reviews = new Map<string, { person: PersonResource; notes: Map<string, PersonReviewNote> }>();
    const submitted = new Map(args.curatedNotes.map(n => [n.noteId, n]));
    if (submitted.size !== args.curatedNotes.length) throw new Error("Duplicate curated Note");
    const planned = CuratedNotesSchema.parse(input.spec.observation?.notes ?? []);
    for (const noteId of new Set([...submitted.keys(), ...planned.map(n => n.noteId)])) {
      const note = await resources.get<NoteSpec, NoteStatus>({ ...NOTE_TYPE, namespace: "v1", name: noteId });
      const submission = submitted.get(noteId), version = submission?.version;
      if (!note || note.spec.summaryOf || note.status.retired || note.metadata.deletionTimestamp
        || (await noteRoot({ resources }, note))?.metadata.uid !== c.metadata.uid) {
        noteResults.push({ noteId, status: "unavailable" });
        continue;
      }
      if (!pendingCuration(note)) {
        noteResults.push({ noteId, status: "already_curated" });
        continue;
      }
      const material = noteMaterial(note.spec, note.status.move!.parentRef);
      if (!version || version !== noteVersion(note) || !note.spec.nature) {
        noteResults.push({ noteId, status: !version ? "deferred" : version !== noteVersion(note) ? "version_changed" : "needs_nature" });
        if (note.status.curationRetry?.inputUid === input.metadata.uid && note.status.curationRetry.material === material) continue;
        receipts.push({ operation: "patchStatus", resource: note, patch: { curationRetry: { inputUid: input.metadata.uid, material, at } } });
        continue;
      }
      for (const { personUid: uid, quote } of submission?.personReviews ?? []) {
        const ref = [...note.spec.people].find(p => p.uid === uid);
        if (!ref) throw new Error("Person summary evidence requires a Person associated with the confirmed Note");
        const start = note.spec.text.indexOf(quote);
        if (start < 0) throw new Error("Quote the exact Person evidence from the confirmed Note");
        if (!owner.spec.default && (note.spec.visibility === "topic" || note.spec.visibility === "root"))
          throw new Error("Domain-scoped Note evidence cannot be handed to the default Chief");
        let review = reviews.get(uid);
        if (!review) {
          const person = await resources.get<PersonResource["spec"], PersonResource["status"]>(ref);
          if (!person || person.metadata.uid !== uid || person.metadata.deletionTimestamp) throw new Error("Person summary target is unavailable");
          review = { person, notes: new Map(person.status.pendingSummary?.notes.map(n => [n.noteId, n])) };
          reviews.set(uid, review);
        }
        review.notes.set(noteId, { noteId, version, start, length: quote.length });
      }
      noteResults.push({ noteId, status: "confirmed" });
      receipts.push({ operation: "patchStatus", resource: note, patch: { curated: { inputUid: input.metadata.uid, material } } });
    }
    for (const { person, notes } of reviews.values()) {
      receipts.push({ operation: "patchStatus", resource: person, patch: {
        pendingSummary: { since: person.status.pendingSummary?.since ?? at, notes: [...notes.values()] },
      } });
    }
    try {
      if (receipts.length) await commitStatus(resources, receipts);
      return { noteResults, reviewPersonUids: [...reviews.keys()] };
    } catch (error) { if (n >= 8 || !/version conflict/.test(String(error))) throw error; }
  }
}
