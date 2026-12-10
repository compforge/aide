import { resourceFSTools } from "../../../src/host/harness/pi/resource-fs-tools.ts";
import { snapshotResult } from "../messages.ts";
import type { Store } from "../work/store.ts";
import { GATE_TOPIC_ID, type TopicResource } from "../topic/model.ts";
import { NodeDirectory, type DirectoryRole } from "./directory.ts";

export function directoryTools(store: Store, role: DirectoryRole, active: () => TopicResource | void) {
  function current() {
    const cwd = active() ?? store.topics.resource(GATE_TOPIC_ID);
    if (!cwd) throw new Error("Gate directory unavailable");
    return new NodeDirectory(store, role, cwd);
  }
  return resourceFSTools(current, value => {
    if (role === "weave" && value.contentVersion && !("virtualPath" in value) && value.ref.kind === "Topic")
      return snapshotResult({ kind: "topic", uid: value.ref.uid, version: value.contentVersion }, value);
  });
}
