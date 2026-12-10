import { CitationSchema, citations, type Citation, type NoteCitation } from "../output/citation.ts";
import { workEvidence } from "../work/evidence.ts";
import { validateMarkers } from "../../../src/stream/citations.ts";
import { z } from "zod";
import { createHash } from "node:crypto";
import type { StreamRef } from "@compforge/aide-plugin";
import type { StreamStore } from "../../../src/host/stream/store.ts";
import { AGENT_STREAM_PROTOCOL, textEvent, readAgentStream, type AgentStreamEvent } from "../../../src/stream/agent.ts";
import { NOTE_TYPE, noteVersion, noteTextVersion, type NoteResource } from "../note/model.ts";
import { outputFilePreview } from "../output/view.ts";
import { OUTPUT_TYPE, type Output, type OutputSubmission } from "../output/model.ts";
import type { OutputStore } from "../output/store.ts";


const MailContentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string().min(1), references: z.array(CitationSchema).max(100).optional(), notes: z.array(z.object({ uid: z.string().min(1), version: z.string().min(1) }).strict()).max(100).optional() }).strict(),
  z.object({ kind: z.literal("agent") }).strict(),
]);
export type MailContent = { kind: "text"; text: string; notes?: readonly NoteCitation[]; references?: readonly Citation[] } | { kind: "agent" };
export type MailDraft = Omit<OutputSubmission, "stream"> & { content: MailContent };
/** @spec Personal generates mail and pins its evidence; Output only owns the delivery envelope.
 * @link docs/personal/output.md
 */
export class MailWriter {
  constructor(readonly streams: StreamStore, readonly ref: StreamRef) {}
  append(events: readonly AgentStreamEvent[]) { this.streams.append(this.ref, events); }
  /** @spec Invalid citations fail atomically before acceptance, so the sender can repair them.
   * @why A successful say must not conceal an already missing/stale Note behind a later delivery fallback.
   * @case tests/output-disclosure.test.ts
   * @link docs/personal/disclosure.md
   */
  cite(sources: readonly (NoteCitation | Citation)[]) {
    return this.streams.storage.transaction(() => {
      const references = sources.map(source => {
        const { uid, version } = source;
        if ("kind" in source && source.kind !== "Note") {
          const evidence = workEvidence(this.streams.resources, source.kind, uid);
          if (!evidence || evidence.version !== version) throw new Error("Work citation is unavailable or stale; reread the Work");
          return { apiVersion: evidence.apiVersion, kind: evidence.kind, uid, version, ...(source.disclosureNoteUid ? { disclosureNoteUid: source.disclosureNoteUid } : {}) };
        }
        if ("disclosureNoteUid" in source) throw new Error("Only Work citations accept a disclosure Note");
        const note = this.streams.resources.page<NoteResource["spec"], NoteResource["status"]>(NOTE_TYPE, { namespace: "v1", limit: 1, matchIndex: { name: "uid", value: uid } }).items[0];
        if (!note || note.metadata.deletionTimestamp)
          throw new Error(`Note ${uid} is unavailable; use the uid and version returned by upsert_note or read_note`);
        if (noteVersion(note) !== version)
          throw new Error(`Note ${uid} citation version conflict; read_note again and cite its current uid and version`);
        return { ...NOTE_TYPE, uid, version, contentVersion: noteTextVersion(note) };
      });
      return this.streams.cite(this.ref, references).map(index => ({ index, marker: `[ref_${index}]` }));
    });
  }
  close(error?: string) { if (error) this.streams.interrupt(this.ref, error); else this.streams.complete(this.ref); }
}
/** Creates both identities before publishing either one; no content path exists in OutputStore. */
export function composeMail(store: OutputStore, owner: string, id: string, draft: MailDraft): Output {
  return store.storage.transaction(() => {
    const { content: raw, ...intent } = draft;
    const content = MailContentSchema.parse(raw);
    if (content.kind === "text" && !content.text.trim()) throw new Error("Mail requires nonempty text");
    const digest = createHash("sha256").update(JSON.stringify(content)).digest("hex");
    const ref = store.streams.reference(`${id}-raw`, `stream:output:${id}:${digest}`);
    const previous = store.get(id);
    const output = store.create(owner, id, { ...intent, stream: ref }, outputFilePreview(content.kind === "text" ? content.text : "", intent.topicId));
    if (previous) return output;
    store.streams.create(ref, { ...OUTPUT_TYPE, namespace: output.metadata.namespace, name: id, uid: output.metadata.uid }, AGENT_STREAM_PROTOCOL);
    const writer = new MailWriter(store.streams, ref);
    if (content.kind === "text") {
      const slots = writer.cite(citations(content));
      if (content.references && slots.some((slot, index) => slot.index !== index)) throw new Error("Duplicate reference in ordered say.references");
      validateMarkers(content.text, store.streams.get(ref).status.references.length);
      writer.append([textEvent(content.text)]);
      writer.close();
    }
    return output;
  });
}
export function replacementMail(store: OutputStore, output: Output, name: string, text: string): StreamRef {
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const ref = store.streams.reference(`${output.metadata.name}-${name}-${hash}`, `stream:${output.metadata.uid}:${name}:${hash}`);
  return store.storage.transaction(() => {
    const stream = store.streams.create(ref, { ...OUTPUT_TYPE, namespace: output.metadata.namespace, name: output.metadata.name, uid: output.metadata.uid }, AGENT_STREAM_PROTOCOL);
    if (stream.status.phase === "open") { const writer = new MailWriter(store.streams, ref); writer.append([textEvent(text)]); writer.close(); }
    return ref;
  });
}
export function mailView(store: OutputStore, output: Output, actual = false) {
  return readAgentStream(store.streams.reader(actual && output.status.delivery ? output.status.delivery.stream : output.spec.stream), store.streams);
}
