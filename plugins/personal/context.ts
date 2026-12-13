import { NoteWriterSchema, type NoteStatus } from "./note/model.ts";
import { z } from "zod";

export const SUMMARY_CHARS = 16000;
export const RECENT_COUNT = 40;
export const RECENT_CHARS = 16000;
export type { Note } from "./note/model.ts";
import type { Note } from "./note/model.ts";
/**
 * @spec Updated Notes move to the newest end. Read projections apply count and character budgets; stored Notes remain complete.
 * @link docs/personal/README.md#有界认识与近期依据
 */
export function retainRecent(entries: readonly Note[]): Note[] {
  let remaining = RECENT_CHARS;
  const retained: Note[] = [];
  const notes = [...entries].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  for (const entry of notes.slice(-RECENT_COUNT).reverse()) {
    if (!remaining) break;
    const text = entry.text.length > remaining ? entry.text.slice(0, remaining - 1) + "…" : entry.text;
    retained.push({ ...entry, text });
    remaining -= text.length;
  }
  return retained.reverse();
}
export const ContextFields = {
  contextWriter: NoteWriterSchema.optional(),
  lastRetiredSummaryUid: z.string().optional(),
  summaryDemandSeen: z.string().optional(),
  summaryReviewedAt: z.iso.datetime().optional(),
  summaryRevision: z.string().default(""),
};
/** @spec Long-lived, infrequently changing summary and recent matter Notes are maintained independently. */
export interface ResourceContext { summaryDemandSeen?: string; summaryReviewedAt?: string; lastRetiredSummaryUid?: string; summaryRevision?: string; contextWriter?: NoteStatus["writer"] }

/** @spec Only Topic groups need placement. An earlier placement receipt cannot acknowledge profile consolidation.
 * @link docs/personal/secretary.md#摘要复核
 * @case tests/note-knowledge.test.ts
 */
export function summaryDemand(kind: string, revision: string) {
  const multiple = revision.startsWith("group-");
  const placement = multiple && kind === "Topic";
  return {
    origin: placement ? "aide:organize" : "aide:summary",
    trigger: multiple ? "multiple_summaries" : "oversized_summary",
    key: multiple && !placement ? `summary:${revision}` : revision,
  } as const;
}

export function pendingSummaryGroup(owner: { kind: string; status: ResourceContext }) {
  const { summaryRevision, summaryDemandSeen } = owner.status;
  return summaryRevision?.startsWith("group-") && summaryDemandSeen !== summaryDemand(owner.kind, summaryRevision).key;
}

export interface ContextView extends ResourceContext { summaryNotes?: import("./note/model.ts").NoteReference[]; summary: string; summaryUid?: string; summaryNote?: import("./note/model.ts").NoteReference; recent: Note[] }
