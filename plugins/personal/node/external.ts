import { ResourceFilesystem } from "../../../src/host/resource/fs.ts";
import { digest } from "../identity.ts";
import { OUTPUT_TYPE, type Output } from "../output/model.ts";
import { outputView } from "../output/view.ts";
import { PERSON_TYPE, type PersonResource } from "../person/model.ts";
import { NOTE_TYPE, noteVersion, type NoteResource } from "../note/model.ts";
import { summaryText } from "../note/summary.ts";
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
    view: "external-personal",
    catalog: name => name === "topics" || name === "persons" || name === "outputs",
    virtual: (owner, path) => hasExternalNotes(owner.ref.kind) && (path === "notes" || path === "README.md"),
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
