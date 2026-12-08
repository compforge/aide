import { recentActivity } from "../route/activity.ts";
import { digest } from "../identity.ts";
import type { ResourceRef } from "@compforge/aide-plugin";
import { ResourceFilesystem } from "../../../src/host/resource/fs.ts";
import { resourceRef } from "../input/state.ts";
import { notes } from "../note/query.ts";
import { ownerSummary, summaryText } from "../note/summary.ts";
import { topicPersons } from "../topic/persons.ts";
import { understandingVersion } from "../topic/tree.ts";
import { isDomainTopic } from "../topic/boundary.ts";
import { TOPIC_TYPE, topicName, type TopicResource } from "../topic/model.ts";
import type { Store } from "../work/store.ts";

export type DirectoryRole = "route" | "weave" | "gate" | "domain";

/** Resolve only the admitted Input's ancestor chain. A moved or deleted branch supplies no stale path. */
export function inputDirectory(store: Store, owner: TopicResource, target?: ResourceRef) {
  if (!target?.uid) return;
  const topics: TopicResource[] = [], seen = new Set<string>();
  let ref: ResourceRef | undefined = target;
  while (ref?.uid && ref.uid !== owner.metadata.uid) {
    if (seen.has(ref.uid)) return;
    seen.add(ref.uid);
    const topic = store.topics.byRef(ref);
    if (!topic) return;
    topics.push(topic);
    ref = topic.spec.parentRef;
  }
  if (ref?.uid !== owner.metadata.uid) return;
  const directory = new NodeDirectory(store, "domain", owner);
  let path = ".";
  for (const topic of topics.reverse()) {
    const segment = directory.childSegment(path, resourceRef(topic));
    if (!segment) return;
    path = path === "." ? segment : path + "/" + segment;
  }
  return path;
}

/** Personal selects the working directory and role boundary. The Host owns traversal. */
export class NodeDirectory extends ResourceFilesystem {
  constructor(store: Store, role: DirectoryRole, cwd: TopicResource) {
    const topicsOnly = role === "route" || role === "weave";
    super(store.resources.storage, store.resources.scope, { resources: store.resources, streams: store.topics.outputStore.streams }, {
      cwd: resourceRef(cwd), view: role,
      project(resource) {
        if (!topicsOnly || resource.kind !== TOPIC_TYPE.kind || resource.apiVersion !== TOPIC_TYPE.apiVersion) return;
        const topic = resource as TopicResource;
        if (role === "route") return {
          searchText: () => summaryText(store.resources, topic),
          read() {
            const content = { name: topicName(topic), routable: isDomainTopic(topic), default: !!topic.spec.default,
              ...ownerSummary(store.resources, topic), persons: topicPersons(store, topic), recent: recentActivity(store, topic) };
            return { content, version: digest(content) };
          },
        };
        if (!isDomainTopic(topic) || topic.spec.default) return;
        return {
          searchText: () => summaryText(store.resources, topic),
          read() {
            const recent = notes(store.resources, topic.metadata.uid);
            return { version: understandingVersion(topic, recent), content: {
              name: topicName(topic), ...ownerSummary(store.resources, topic), recent, persons: topicPersons(store, topic, recent), organization: topic.status.organization,
            } };
          },
        };
      },
      catalog: name => !topicsOnly || name === "topics" || (role === "route" && name === "inputs"),
      virtual: (owner, path, type) => {
        if ((topicsOnly || role === "domain") && owner.parent === "/topics") return false;
        if (!topicsOnly || type === "file") return true;
        return role === "route" && path === "inputs";
      },
      readable: entry => role === "gate" || entry.ref.kind !== "Topic" || entry.parent !== "/topics",
      visible(entry, fs) {
        if (role === "route" && entry.ref.kind === "Input") {
          const input = store.topics.inputStore.get(entry.ref.name);
          return !!input && input.metadata.uid === entry.ref.uid && !input.status.route?.completedAt;
        }
        if (topicsOnly) {
          if (entry.ref.kind !== "Topic") return false;
          return role !== "weave" || !store.topics.byRef(entry.ref)?.spec.default;
        }
        if (role === "gate" || entry.ref.kind === "Person" || entry.ref.kind === "Address" || entry.parent === "/topics") return true;
        if (entry.ref.kind === "Output" || entry.ref.kind === "Input") return fs.linkParents(entry).some(uid => {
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
