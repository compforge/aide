import { fsUidSegment, type ResourceRef } from "@compforge/aide-plugin";
import { ResourceFilesystem } from "../../../src/host/resource/fs.ts";
import { resourceRef } from "../input/state.ts";
import { type TopicResource } from "../topic/model.ts";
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
      cwd: resourceRef(cwd),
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
