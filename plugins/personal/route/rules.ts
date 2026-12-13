import { createInferredTopic } from "../topic/names.ts";
import { resourceRef } from "../input/state.ts";
import { patchStatus } from "../status.ts";
import { routeGateMention } from "./mentions.ts";
import { isGateInput } from "../input/conversation.ts";
import { isRootTopic } from "../topic/boundary.ts";
import { ensureGateTopic } from "../topic/root.ts";
import { ensureDefaultTopic } from "../topic/default.ts";
import { digest } from "../identity.ts";
import { DEFAULT_TOPIC_ID, GATE_TOPIC_ID, TOPIC_TYPE, initialTopicName, type TopicSpec, type TopicStatus } from "../topic/model.ts";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";
import { deliver, routed, type RoutingContext, type RoutingInput } from "./delivery.ts";
import type { Destination } from "./model.ts";
import { ensureSourceTopic } from "../topic/tree.ts";

/**
 * @spec A source key confines routing to its live candidates. Only a split source needs semantic selection.
 * @spec Without any live non-Default candidate, fallback is deterministic; explicit topic creation takes precedence.
 * @link docs/personal/route.md
 * @link docs/connector/lark-messages.md#topic-创建与归属
 * @case tests/route.test.ts
 */
export async function routeByRules(context: RoutingContext, original: RoutingInput): Promise<boolean> {
  const input = (await context.resources.get<InputSpec, InputStatus>({ ...INPUT_TYPE, ...original.metadata }))!;
  if (routed(input)) return true;
  if (input.spec.topicKey) {
    const candidates = await context.resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, {
      matchIndex: { name: "topicKey", value: input.spec.topicKey }, limit: 2,
    });
    if (candidates.items.length > 1) return false;
    const topic = candidates.items[0] ?? await ensureSourceTopic(context.resources, input.spec.topicKey, input.spec.text, input.spec.topicName);
    await deliver(context, input, [topic.metadata], "Source topic key");
    return true;
  }
  if (isGateInput(input)) {
    const gate = await ensureGateTopic(context.resources);
    if (!input.status.topic) await patchStatus(context.resources, input, { initialTopic: resourceRef(gate), topic: resourceRef(gate) });
    if (await routeGateMention(context, input, gate)) return true;
    if (!input.spec.text.trimStart().startsWith("@")) {
      // At most one root can be Default.
      const roots = await context.resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { limit: 2, matchIndex: { name: "root", value: "root" } });
      if (roots.items.some(topic => !topic.spec.default)) return false;
    }
    await deliver(context, input, [gate.metadata], "Direct Gate conversation");
    return true;
  }
  if (input.spec.topicId === GATE_TOPIC_ID) throw new Error("Gate accepts only Me and Aide direct conversations");
  const destinations = new Map<string, Destination>();
  if (input.spec.topicId) {
    const address = input.spec.source && await context.resources.get<import("../address/model.ts").AddressSpec, import("../address/model.ts").AddressStatus>(input.spec.source);
    let topic = input.spec.topicId === DEFAULT_TOPIC_ID ? await ensureDefaultTopic(context.resources) : (await context.resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { limit: 1, matchIndex: { name: "liveId", value: input.spec.topicId } })).items[0];
    if (!topic && input.spec.origin === "channel") {
      try {
        topic = await createInferredTopic(context.resources, { name: digest(input.spec.topicId),
          spec: { id: input.spec.topicId, name: initialTopicName(input.spec.topicName || input.spec.text), ...(address && address.metadata.uid === input.spec.source?.uid ? { address: input.spec.source } : {}) },
          status: { receipts: [] } });
      } catch (error) {
        if (!String(error).includes("resource already exists")) throw error;
        topic = await context.resources.get<TopicSpec, TopicStatus>({ ...TOPIC_TYPE, namespace: "v1", name: digest(input.spec.topicId) });
      }
    }
    if (!topic || topic.metadata.deletionTimestamp) throw new Error("Explicit Topic unavailable");
    destinations.set(topic.metadata.uid, topic.metadata);
  }
  const originalId = input.spec.observation?.originalInputId;
  if (!destinations.size && typeof originalId === "string" && originalId !== input.metadata.name) {
    const preceding = await context.resources.get<InputSpec, InputStatus>({ ...INPUT_TYPE, namespace: "v1", name: originalId });
    const ref = preceding?.status.topic;
    const topic = ref && await context.resources.get<TopicSpec, TopicStatus>(ref);
    if (topic && topic.metadata.uid === ref?.uid && !topic.metadata.deletionTimestamp && !isRootTopic(topic))
      destinations.set(topic.metadata.uid, topic.metadata);
  }
  if (!destinations.size) {
    const roots = await context.resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { limit: 2, matchIndex: { name: "root", value: "root" } });
    if (roots.items.some(c => !c.spec.default)) return false;
    await deliver(context, input, [await defaultDestination(context)], "No non-Default Topic candidates");
    return true;
  }
  await deliver(context, input, [...destinations.values()].map(({ name, uid }) => ({ name, uid })), "Deterministic topic or original Input");
  return true;
}

/** @spec Unmatched inputs always have a durable fallback; an observed address is never adopted as its reply address. */
export async function defaultDestination(context: RoutingContext, input?: RoutingInput): Promise<Destination> {
  const topic = input?.spec.topicKey
    ? await ensureSourceTopic(context.resources, input.spec.topicKey, input.spec.text, input.spec.topicName)
    : input && isGateInput(input) ? await ensureGateTopic(context.resources) : await ensureDefaultTopic(context.resources);
  return { name: topic.metadata.name, uid: topic.metadata.uid };
}
