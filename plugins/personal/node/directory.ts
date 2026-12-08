import { fsUidSegment, type ResourceRef } from "@compforge/aide-plugin";
import { ResourceFilesystem } from "../../../src/host/resource/fs.ts";
import { resourceRef } from "../input/state.ts";
import { notes } from "../note/query.ts";
import { summaryNote } from "../note/summary.ts";
import { noteReference } from "../note/model.ts";
import { topicPersons } from "../topic/persons.ts";
import { understandingVersion } from "../topic/tree.ts";
import { isDomainTopic } from "../topic/boundary.ts";
import { TOPIC_TYPE, type TopicResource } from "../topic/model.ts";
import type { Store } from "../work/store.ts";

export type DirectoryRole = "route" | "weave" | "gate" | "domain";

/** Resolve only the admitted Input's ancestor chain. A moved or deleted branch supplies no stale path. */
export function inputDirectory(store: Store, owner: TopicResource, target?: ResourceRef) {
  if (!target?.uid) return;
  const segments: string[] = [], seen = new Set<string>();
  let ref: ResourceRef | undefined = target;
  while (ref?.uid && ref.uid !== owner.metadata.uid) {
    if (seen.has(ref.uid)) return;
    seen.add(ref.uid);
    const topic = store.topics.byRef(ref);
    if (!topic) return;
    segments.push(fsUidSegment(ref.uid));
    ref = topic.spec.parentRef;
  }
  if (ref?.uid === owner.metadata.uid) return segments.reverse().join("/") || ".";
}

/** Personal selects the working directory and role boundary. The Host owns traversal. */
export class NodeDirectory extends ResourceFilesystem {
  constructor(store: Store, role: DirectoryRole, cwd: TopicResource) {
    const topicsOnly = role === "route" || role === "weave";
    super(store.resources.storage, store.resources.scope, { resources: store.resources, streams: store.topics.outputStore.streams }, {
      cwd: resourceRef(cwd), view: role,
      project(resource) {
        if (role !== "weave" || resource.kind !== TOPIC_TYPE.kind || resource.apiVersion !== TOPIC_TYPE.apiVersion) return;
        const topic = resource as TopicResource;
        if (!isDomainTopic(topic) || topic.spec.default) return;
        return {
          searchText: () => summaryNote(store.resources, topic)?.spec.text ?? "",
          read() {
            const recent = notes(store.resources, topic.metadata.uid);
            const summary = summaryNote(store.resources, topic);
            return { version: understandingVersion(topic, recent), content: {
              name: topic.spec.name, summary: summary?.spec.text ?? "", summaryUid: summary?.metadata.uid,
              summaryNote: noteReference(summary), recent, persons: topicPersons(store, topic, recent), organization: topic.status.organization,
            } };
          },
        };
      },
      catalog: name => !topicsOnly || name === "topics",
      readable: entry => role === "gate" || entry.ref.kind !== "Topic" || entry.parent !== "/topics",
      visible(entry, fs) {
        if (topicsOnly) {
          if (entry.ref.kind !== "Topic") return false;
          return role !== "weave" || !store.topics.byRef(entry.ref)?.spec.default;
        }
        if (role === "gate" || entry.ref.kind === "Person" || entry.ref.kind === "Address" || entry.parent === "/topics") return true;
        if (entry.ref.kind === "Output") return fs.linkParents(entry).some(uid => {
          const topic = fs.entry(uid);
          return topic && fs.contains(topic, cwd.metadata.uid);
        });
        if (entry.ref.kind === "Note") {
          const parent = fs.entry(entry.parent.slice(1));
          if (parent?.ref.kind === "Person" || parent?.ref.kind === "Address") return true;
        }
        return fs.contains(entry, cwd.metadata.uid);
      },
    });
  }
}
