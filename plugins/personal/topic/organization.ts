import { isProcessingRoot, isRootTopicRef } from "./boundary.ts";
import { isDeepStrictEqual } from "node:util";
import type { ResourceValidationContext } from "@compforge/aide-plugin";
import { TOPIC_TYPE, type TopicResource, type TopicSpec, type TopicStatus } from "./model.ts";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";
import { DELEGATED_WORK_TYPES, type WorkResource } from "../work/resources.ts";
import { requireOrganization, requireTopic } from "./ownership.ts";

/** @spec Reparenting a descendant requires a quiescent subtree at commit time, including newly arrived work.
 * @why Querying current indexed dependencies rejects intake races and phantom children without writing them.
 * @link docs/personal/topic.md#归属调整与责任交接
 * @case tests/topic-ownership.test.ts
 */
export function guardTopicOrganization(current: TopicResource, context: ResourceValidationContext, previous?: TopicResource) {
  const changed = !previous || !isDeepStrictEqual(previous.status.move?.parentRef, current.status.move?.parentRef);
  if (!changed) return;
  const organization = current.status.organization;
  if (organization?.executionId && (!previous || !isDeepStrictEqual(previous.status.organization, organization))) {
    const topics = previous ? [previous] : [];
    if (current.status.move?.parentRef && !isRootTopicRef(current.status.move?.parentRef)) topics.push(requireTopic(current.status.move?.parentRef, context));
    const actor = requireOrganization(organization, context, topics);
    if (previous?.metadata.uid === actor.metadata.uid) throw new Error("Only a descendant may move or become independent");
  }
  // Weave can attach an active root; its existing Chief drains naturally. Descendant handoff must be idle.
  if (!previous || isProcessingRoot(previous)) return;
  const subtree = [previous], seen = new Set([previous.metadata.uid]);
  for (const topic of subtree) {
    if (topic.status.execution) throw new Error("Subtree still has active processing; retry after completion");
    const inputs = context.page<InputSpec, InputStatus>(INPUT_TYPE, { limit: 1, matchIndex: { name: "assessActive", value: topic.metadata.uid } }).items;
    if (inputs.length) throw new Error("Subtree still has active processing; retry after completion");
    for (const type of DELEGATED_WORK_TYPES) {
      if (context.page(type, { limit: 1, matchIndex: { name: "active", value: topic.metadata.uid } }).items.length) throw new Error("Subtree still has active processing; retry after completion");
    }
    for (const child of context.list<TopicSpec, TopicStatus>(TOPIC_TYPE, { matchIndex: { name: "parent", value: topic.metadata.uid } })) {
      if (!seen.has(child.metadata.uid)) { seen.add(child.metadata.uid); subtree.push(child); }
    }
  }
}
