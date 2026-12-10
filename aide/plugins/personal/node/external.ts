import { ResourceFilesystem } from "../../../src/host/resource/fs.ts";
import { NOTE_TYPE, noteVersion, type NoteResource } from "../note/model.ts";
import { summaryText } from "../note/summary.ts";
import { TOPIC_TYPE, type TopicResource } from "../topic/model.ts";
import type { TopicStore } from "../topic/store.ts";

/** @spec External readers see Topic summaries and ordinary Topic-owned Notes. Associations do not grant access.
 * @case aide/tests/personal-node.test.ts
 * @link docs/channel/web.md#只读-fs
 */
export function externalDirectory(topics: TopicStore) {
  const resources = topics.resources;
  return new ResourceFilesystem(resources.storage, resources.scope, { resources, streams: topics.outputStore.streams }, {
    view: "external-topics",
    catalog: name => name === "topics",
    virtual: (owner, path) => owner.ref.kind === TOPIC_TYPE.kind && (path === "notes" || path === "README.md"),
    visible(entry) {
      if (entry.ref.kind === TOPIC_TYPE.kind) return true;
      if (entry.ref.kind !== NOTE_TYPE.kind) return false;
      const note = resources.find<NoteResource["spec"], NoteResource["status"]>(NOTE_TYPE, entry.ref.name);
      return !!note && note.metadata.uid === entry.ref.uid && note.spec.subject.kind === TOPIC_TYPE.kind
        && !note.spec.summaryOf && !note.status.retired;
    },
    project(resource) {
      if (resource.kind === TOPIC_TYPE.kind) {
        const topic = resource as TopicResource;
        const text = () => summaryText(resources, topic);
        return { searchText: text, read: () => ({ content: text(), version: topic.status.summaryRevision ?? topic.metadata.resourceVersion }) };
      }
      const note = resource as NoteResource;
      return { searchText: () => note.spec.text, read: () => ({ content: note.spec.text, version: noteVersion(note) }) };
    },
  });
}
