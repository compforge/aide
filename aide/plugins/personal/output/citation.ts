import { Type } from "typebox";
import { z } from "zod";

const kinds = ["Note", "Task", "Routine", "Ongoing"] as const;
const field = z.string().min(1);
export const CitationSchema = z.object({ kind: z.enum(kinds), uid: field, version: field, disclosureNoteUid: field.optional() }).strict();
export type Citation = z.infer<typeof CitationSchema>;
export type NoteCitation = Pick<Citation, "uid" | "version">;
const string = Type.String({ minLength: 1 });
export const citationList = Type.Array(Type.Object({
  kind: Type.Union(kinds.map(kind => Type.Literal(kind))), uid: string, version: string, disclosureNoteUid: Type.Optional(string),
}, { additionalProperties: false }), { maxItems: 100 });
export const legacyNotes = Type.Array(Type.Object({ uid: string, version: string }), { maxItems: 100 });

export function citations(input: { notes?: readonly NoteCitation[]; references?: readonly Citation[] }) {
  if (input.references && input.notes) throw new Error("Choose references or legacy notes");
  return input.references ?? input.notes?.map(n => ({ ...n, kind: "Note" as const })) ?? [];
}

export const citationInstructions = "For claims about a person, past decision or work outcome, consider relevant existing Notes and Work. Read the actual evidence before relying on details. Choose the most direct support. Mark only the specific claim it supports with [ref_N] (zero-based). Your recommendation or an unrelated answer can have zero citations. Never add a claim or cite an unused record for appearance. Copy the citation from the read result. For external Work facts include a classified Note that contains the fact as a reference and set the Work reference's disclosureNoteUid to its UID. Register Notes governing whole-Stream disclosure even when the answer has no inline marker.";
