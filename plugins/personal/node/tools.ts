import { Type } from "typebox";
import type { Resource } from "@compforge/aide-plugin";
import { commentLength } from "./comment-text.ts";
import { appendComment } from "./comment.ts";
import { isDomainTopic } from "../topic/boundary.ts";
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

type Actor = Resource<unknown, { execution?: { id: string } | null }>;

/** @spec An opinion confers no right to edit. Peers can address another domain by UID without entering its subtree.
 * @link docs/personal/comment.md
 * @case tests/node-comments.test.ts
 */
export function commentTool(store: Store, active: () => Actor, role: DirectoryRole | "task" | "routine") {
  const uid = Type.String({ minLength: 1, maxLength: 300 });
  return {
    name: "comment_node", label: "Comment on a node",
    description: `Leave one short suggestion and its reason on a visible node by UID (up to ${commentLength} characters). Only comment when you have a new judgment or evidence. Never split a long report across comments or narrate routine progress. Keep details in Notes. Use move for placement suggestions and summary for lasting insights about an owner. Comments accompany detail reads and never dispatch work or authorize action. Keep private evidence out of shared text. Cite a visible Note UID and version when available.`,
    parameters: Type.Object({ uid, text: Type.String({ minLength: 1, maxLength: commentLength }),
      purpose: Type.Optional(Type.Union([Type.Literal("move"), Type.Literal("summary")])),
      evidence: Type.Optional(Type.Object({ uid, version: Type.Optional(Type.String({ maxLength: 200 })) })), targetVersion: Type.Optional(Type.String({ maxLength: 200 })) },
      { additionalProperties: false }),
    async execute(callId: string, args: { uid: string; text: string; purpose?: "move" | "summary"; evidence?: { uid: string; version?: string }; targetVersion?: string }) {
      const result = store.resources.storage.transaction(() => {
        const actor = active();
        const executionId = actor.status.execution?.id;
        if (!executionId || actor.metadata.deletionTimestamp) throw new Error("Comment requires a live execution");
        const work = role === "task" || role === "routine";
        const topic = work ? store.topics.byRef((actor as import("../work/resources.ts").WorkResource).status.move!.parentRef)
          : actor.kind === "Topic" ? actor as TopicResource : store.topics.resource(GATE_TOPIC_ID);
        if (!topic) throw new Error("Comment context unavailable");
        const fs = new NodeDirectory(store, work ? "domain" : role, topic);
        const entry = fs.entry(args.uid);
        const peer = role === "domain" && entry?.ref.kind === "Topic" && store.topics.byRef(entry.ref);
        if (!entry || !(peer && isDomainTopic(peer)) && !fs.visibleEntry(args.uid))
          throw new Error("Comment target unavailable in this World");
        if (args.evidence && !fs.visibleEntry(args.evidence.uid)) throw new Error("Comment evidence unavailable in this World");
        return appendComment(store.resources, entry.ref, callId, { text: args.text,
          author: { kind: "agent", role: role === "gate" ? "Gate" : actor.kind === "Topic" ? "Chief" : actor.kind, uid: actor.metadata.uid, executionId },
          ...(args.purpose && { purpose: args.purpose }), ...(args.evidence && { evidence: args.evidence }),
          ...(args.targetVersion && { targetVersion: args.targetVersion }) });
      });
      if (!result) throw new Error("Comment target no longer available");
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: {} };
    },
  };
}
