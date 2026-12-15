import type { ResourceOwnerReference } from "@compforge/aide-plugin";
import { ResourceFilesystem } from "../../../src/host/resource/fs.ts";
import { digest } from "../identity.ts";
import { OUTPUT_TYPE, type Output } from "../output/model.ts";
import { outputView } from "../output/view.ts";
import { PERSON_TYPE, type PersonResource } from "../person/model.ts";
import { NOTE_TYPE, noteVersion, type NoteResource } from "../note/model.ts";
import { latestSummaryTime, ownerNotes, summaryContent, summaryText } from "../note/summary.ts";
import { TOPIC_TYPE, type TopicResource } from "../topic/model.ts";
import type { TopicStore } from "../topic/store.ts";

const hasExternalNotes = (kind: string) => kind === TOPIC_TYPE.kind || kind === PERSON_TYPE.kind;

/** @spec External readers see Topic and Person summaries, their ordinary Notes, and Output text. Links use the same visibility check as primary paths.
 * @case tests/personal-node.test.ts
 * @link docs/channel/web.md#只读-fs
 */
export function externalDirectory(topics: TopicStore) {
  const resources = topics.resources;
  return new ResourceFilesystem(resources.storage, resources.scope, { resources, streams: topics.outputStore.streams }, {
    view: "external-personal", compactNames: true,
    catalog: name => name === "topics" || name === "persons" || name === "outputs",
    virtual: (owner, path) => hasExternalNotes(owner.ref.kind) && (path === "notes" || path === "README.md"),
    // Only direct Topic children can lead to more Topics in this view.
    onlyChildKind: (owner, kind) => owner.ref.kind === TOPIC_TYPE.kind && kind === TOPIC_TYPE.kind,
    // The external notes directory contains only Note files, including Person links.
    descend: (entry, kind) => entry.virtualPath !== "notes" || kind === NOTE_TYPE.kind,
    visible(entry) {
      if (hasExternalNotes(entry.ref.kind) || entry.ref.kind === OUTPUT_TYPE.kind) return true;
      if (entry.ref.kind !== NOTE_TYPE.kind) return false;
      const note = resources.find<NoteResource["spec"], NoteResource["status"]>(NOTE_TYPE, entry.ref.name);
      return !!note && note.metadata.uid === entry.ref.uid && hasExternalNotes(note.status.move!.parentRef.kind)
        && !note.spec.summaryOf && !note.status.retired;
    },
    project(resource) {
      if (hasExternalNotes(resource.kind)) {
        const owner = resource as TopicResource | PersonResource;
        const text = () => summaryText(resources, owner);
        return { searchText: text, read: () => ({ content: text(), version: owner.status.summaryRevision ?? owner.metadata.resourceVersion }) };
      }
      if (resource.kind === OUTPUT_TYPE.kind) {
        const text = () => outputView(resource as Output, topics.outputStore.streams).text;
        return { searchText: text, read() {
          const content = text();
          return { content, version: digest(content) };
        } };
      }
      if (resource.kind !== NOTE_TYPE.kind) return;
      const note = resource as NoteResource;
      return { searchText: () => note.spec.text, read: () => ({ content: note.spec.text, version: noteVersion(note) }) };
    },
  });
}

function preview(text: string) {
  const line = text.trim().split(/\r?\n/).find(line => line.trim() && !/^#+\s/.test(line.trim())) ?? text;
  const chars = Array.from(line.replace(/\s+/gu, " ").trim());
  return chars.length > 80 ? chars.slice(0, 80).join("") + "…" : chars.join("");
}

/** @spec Enrich only visible results on request, in the same snapshot as the listing or read.
 * Summary dates describe the contributing Notes. A linked Note keeps its primary subject.
 * @link docs/personal/fs.md
 * @case tests/personal-node.test.ts
 */
export function externalDetails(topics: TopicStore, fs: ResourceFilesystem, ref: ResourceOwnerReference, full: boolean) {
  const resources = topics.resources;
  const name = full ? fs.visibleEntry(ref.uid)?.name : undefined;
  if (hasExternalNotes(ref.kind)) {
    const notes = ownerNotes(resources, { metadata: ref });
    if (!notes.length) return { name, hasSummary: false };
    const updatedAt = latestSummaryTime(notes);
    if (!full) return { updatedAt, hasSummary: true, preview: preview(notes.find(note => note.spec.text.trim())?.spec.text ?? "") };
    const parts = summaryContent(notes).summaryNotes.map((part, index) => {
      const { writer, updatedAt } = notes[index]!.status;
      return { name: part.name, updatedAt, writer: writer && fs.primaryPath(writer.resource.uid),
        ...("start" in part && { start: part.start, end: part.end }) };
    });
    return { name, updatedAt, hasSummary: true, parts };
  }
  if (ref.kind !== NOTE_TYPE.kind) return;
  const note = resources.storage.getByUid<NoteResource["spec"], NoteResource["status"]>(resources.scope, ref, ref.uid);
  if (!note) return;
  const { updatedAt } = note.status;
  if (!full) return { updatedAt, preview: preview(note.spec.text) };
  const people = [...note.spec.people].flatMap(person => fs.primaryPath(person.uid) ?? []);
  const writer = note.status.writer && fs.primaryPath(note.status.writer.resource.uid);
  const subject = fs.primaryPath(note.status.move!.parentRef.uid);
  return { name, updatedAt, nature: note.spec.nature, people, subject, writer: writer !== subject ? writer : undefined };
}
