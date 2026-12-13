import { z } from "zod";
import { notes } from "../note/query.ts";
import { understandingVersion } from "./tree.ts";
import { entersGate } from "../input/conversation.ts";
import type { Input } from "../input/state.ts";
import { isProcessingRoot, isRootTopic, isRootTopicRef } from "./boundary.ts";
import { isDeepStrictEqual } from "node:util";
import type { ResourceValidationContext } from "@compforge/aide-plugin";
import { TOPIC_TYPE, topicName, type TopicResource, type TopicSpec, type TopicStatus } from "./model.ts";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";
import { DELEGATED_WORK_TYPES, type WorkResource } from "../work/resources.ts";
import { requireOrganization, requireTopic } from "./ownership.ts";

const decisionTopicSchema = z.object({ id: z.string(), name: z.string() });
export const TopicDecisionsSchema = z.array(z.discriminatedUnion("action", [
  z.object({ action: z.enum(["move", "promote", "group", "split"]), topic: decisionTopicSchema, parent: decisionTopicSchema }),
  z.object({ action: z.literal("keep"), topic: decisionTopicSchema }),
  z.object({ action: z.literal("dissolve"), topic: decisionTopicSchema }),
])).max(8);
export type TopicDecision = z.infer<typeof TopicDecisionsSchema>[number];

export const decisionTopic = (topic: TopicResource) => ({ id: topic.spec.id, name: topicName(topic) });

/** @spec Only Me's original Web Input admitted to this Gate execution can authorize a tree change.
 * @link docs/personal/topic.md#按-me-的指令调整主题树
 * @case tests/gate.test.ts
 */
export function requireGateDirective(gate: TopicResource | undefined, executionId: string | undefined, input: Input | undefined) {
  if (!gate || !isRootTopic(gate) || gate.metadata.deletionTimestamp || !executionId || gate.status.execution?.id !== executionId ||
      !input || input.metadata.deletionTimestamp || !entersGate(input.spec) || input.spec.relation !== "sent" ||
      input.status.initialTopic?.uid !== gate.metadata.uid || input.status.topic?.uid !== gate.metadata.uid ||
      !input.status.route?.completedAt || input.status.assess?.executionId !== executionId)
    throw new Error("Topic changes require Me's original Input in this Gate execution");
  return input;
}

/** @spec Reparenting a descendant requires a quiescent subtree at commit time, including newly arrived work.
 * @why Querying current indexed dependencies rejects intake races and phantom children without writing them.
 * @link docs/personal/topic.md#归属调整与责任交接
 * @case tests/topic-ownership.test.ts
 */
export function guardTopicOrganization(current: TopicResource, context: ResourceValidationContext, previous?: TopicResource) {
  const changed = !previous || !isDeepStrictEqual(previous.status.move?.parentRef, current.status.move?.parentRef);
  if (!changed) return;
  const organization = current.status.organization;
  if (organization?.gateInputUid) {
    requireGateDirective(context.get<TopicSpec, TopicStatus>(TOPIC_TYPE, organization.actorUid), organization.executionId,
      context.get<InputSpec, InputStatus>(INPUT_TYPE, organization.gateInputUid));
  } else if (organization?.executionId && (!previous || !isDeepStrictEqual(previous.status.organization, organization))) {
    const topics = previous ? [previous] : [];
    if (current.status.move?.parentRef && !isRootTopicRef(current.status.move?.parentRef)) topics.push(requireTopic(current.status.move?.parentRef, context));
    const actor = requireOrganization(organization, context, topics);
    if (!previous && organization.reviewedVersion) {
      const parent = topics[0];
      if (!parent || understandingVersion(parent, notes(context, parent.metadata.uid, "subject")) !== organization.reviewedVersion)
        throw new Error("Topic understanding changed before split");
    }
    if (previous?.metadata.uid === actor.metadata.uid) throw new Error("Only a descendant may move or become independent");
  }
  // A domain can be attached while active; its existing Chief drains naturally. Descendant handoff must be idle.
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
