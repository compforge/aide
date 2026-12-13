import { Type } from "typebox";
import { INPUT_ORIGINS, type ChiefToolDefinition } from "../chief/agent/input-tools.ts";
import type { Store } from "../work/store.ts";
import { domainNoteFilter } from "../node/directory.ts";
import type { Logger } from "pino";
import type { TopicResource } from "../topic/model.ts";
import { splitNote } from "./split.ts";
import { noteFields, noteNatureField, subjectField } from "../execution/agent/context-tools.ts";
import { pruneNote, retireNote } from "./service.ts";
import { listNotes } from "./query.ts";
import { MoveNoteSchema, moveNote } from "./operations.ts";
const text = Type.String({ minLength: 1 });
const result = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }], details: {} });
export function noteTools(store: Store, active: () => TopicResource, log?: Logger, origin?: () => import("../input/model.ts").InputOrigin): ChiefToolDefinition[] {
  const resources = store.client;
  return [{ name: "prune_note", inputOrigins: ["aide:curate", "aide:organize", "aide:summary"], label: "Prune Note",
    description: "Subtract information from an existing Note, including a summary. Read it first; provide its current version, reason and the complete shorter nonempty remaining text. Preserve classification and associations. If moving knowledge, first upsert the destination or update its summary and confirm success. Keep necessary evidence, attribution and unresolved questions. Use retire_note when nothing independently useful remains.",
    parameters: Type.Object({ noteId: text, version: text, text: Type.String({ minLength: 1, maxLength: 16000 }), reason: Type.String({ minLength: 1, maxLength: 2000 }) }, { additionalProperties: false }),
    async execute(id, args) { const value = await pruneNote(resources, active(), args, id, origin?.() ?? "chief"); log?.info({ ...value, reason: (args as { reason: string }).reason }, "Note pruned"); return result(value); } },
  { name: "split_note", inputOrigins: ["aide:curate", "aide:organize", "aide:summary"], label: "Split Note",
    description: "Read the Note and atomically keep a shorter nonempty text under its existing ID while extracting Notes. Only a Topic Summary can yield provisional Summary parts with asSummary=true during aide:summary. Extract case-specific evidence as ordinary Notes with nature, a concise name and a suitable subject. Omit subject to keep personal details under the Person. The default is the source subject except for Address summaries, which default to the Chief root. All parts inherit disclosure and associations. A Summary keeps its role. A replay returns IDs only: read them before acknowledging reviewed versions.",
    parameters: Type.Object({ noteId: text, version: text, text: Type.String({ minLength: 1, maxLength: 16000 }), reason: Type.String({ minLength: 1, maxLength: 2000 }),
      parts: Type.Array(Type.Object({ text: Type.String({ minLength: 1, maxLength: 16000 }), name: noteFields.name, asSummary: Type.Optional(Type.Boolean()), nature: Type.Optional(noteNatureField), subject: Type.Optional(subjectField) }, { additionalProperties: false }), { minItems: 1, maxItems: 98 }) }, { additionalProperties: false }),
    async execute(_id, args) { const value = await splitNote(resources, active(), args, origin?.() ?? "chief"); log?.info({ source: value.source.noteId, parts: value.parts.map(p => p.noteId), replayed: value.replayed }, "Note split"); return result(value); } },
  { name: "retire_note", inputOrigins: ["aide:curate", "aide:organize", "aide:summary"], label: "Retire Note",
    description: "Remove a whole Note from active use, retaining its body and existing citations. Read first and provide its version and reason. Save any useful information elsewhere and confirm the target write before retiring. Retiring a Summary removes that part from the owner's combined text. Retired Notes cannot be edited or reactivated.",
    parameters: Type.Object({ noteId: text, version: text, reason: Type.String({ minLength: 1, maxLength: 2000 }) }, { additionalProperties: false }),
    async execute(_id, args) { const value = await retireNote(resources, active(), args, origin?.()); log?.info({ ...value }, "Note retired"); return result(value); } },
  { name: "list_notes", inputOrigins: INPUT_ORIGINS, label: "Find Notes", description: "Discover active retained Notes, including summary Notes, beyond recent. Filter by subject UID, Person UID in people, Address UID in addresses, isSummary, and/or name/body q. Each call scans at most 20 indexed records and previews 500 characters per match. A page can have no matches and still have continue: follow it for remaining records. Read complete Notes with read_note before editing or reviewing.",
    parameters: Type.Object({ subject: Type.Optional(text), people: Type.Optional(text), addresses: Type.Optional(text), isSummary: Type.Optional(Type.Boolean()), q: Type.Optional(Type.String({ maxLength: 500 })), continue: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })) }, { additionalProperties: false }),
    async execute(_id, args) { return result(await listNotes(resources, args, domainNoteFilter(store, active()))); } },
  { name: "move_note", inputOrigins: ["aide:organize"], label: "Move Note", description: "During organize, move a Topic Summary part to another Topic, or set asSummary=false and nature to file it as an ordinary Note. Move an ordinary Note to a Topic, Task or Routine in your current root tree. Read it first; supply version and reason. Topic and Work subjects must be in your current domain. Shared Person or Address summaries require a business Input in your domain with that sender or source. Preserves identity, text, people and content age. Does not move Inputs or acknowledge processing.",
    parameters: Type.Object({ noteId: text, version: text, subject: subjectField, asSummary: Type.Optional(Type.Boolean()), nature: Type.Optional(noteNatureField), reason: Type.String({ minLength: 1, maxLength: 2000 }) }, { additionalProperties: false }),
    async execute(_id, args) { const input = MoveNoteSchema.parse(args); const value = await moveNote(resources, active(), input, origin?.()); log?.info({ ...value, subject: input.subject, reason: input.reason }, "Note moved"); return result(value); } }];
}
