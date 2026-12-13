import { isRootTopicRef } from "../topic/boundary.ts";
import { inputIdentity } from "./identity.ts";
import { resourceRef, type Input } from "./state.ts";
import { GATE_TOPIC_ID, type TopicResource } from "../topic/model.ts";
import { inputClassification } from "../disclosure.ts";
import { InputAttention, type InputSpec, type InputSubmission } from "./model.ts";

/** @spec Only Web messages explicitly addressed to Gate enter it. A topicKey confines routing to its own source.
 * @link docs/personal/route.md
 * @case tests/gate.test.ts
 * @case tests/route.test.ts
 */
export function entersGate(spec: InputSubmission): boolean {
  return !spec.topicKey && spec.origin === "channel" && spec.originId === "web" && spec.topicId === GATE_TOPIC_ID;
}

/** @spec The first receiver fixes the conversation even when Route delegates the request.
 * @why Channel promotion can precede the first attachment of a Source observation.
 */
export function isGateInput({ spec, status }: Input): boolean {
  return status.initialTopic ? spec.origin === "channel" && isRootTopicRef(status.initialTopic) : entersGate(spec);
}

/** @spec Domain replies and reminders use the original Gate conversation across a Topic transfer. */
export function gateDelegation(input: Input): InputSpec["handoff"] {
  if (input.spec.handoff) return input.spec.handoff;
  const gate = input.status.initialTopic;
  if (!gate || !isGateInput(input) || !input.status.topic || input.status.topic.uid === gate.uid) return;
  return { gate, requestId: input.metadata.name, sourceInput: resourceRef(input) };
}

/** A follow-up keeps its own message identity and reply address inside the first delegated request. */
export function gateHandoff(source: Input, gate: TopicResource, topic: TopicResource, context?: string, requestId?: string) {
  const inputKey = JSON.stringify(["aide:handoff", source.metadata.uid, topic.metadata.uid]);
  const id = inputIdentity({ inputKey })!.name;
  const target = resourceRef(topic);
  const spec: InputSpec = {
    inputKey, origin: "aide:handoff", originId: "personal.gate", topicId: topic.spec.id,
    text: source.spec.text, attention: InputAttention.Immediate,
    handoff: { gate: resourceRef(gate), sourceInput: resourceRef(source), requestId: requestId ?? id },
    source: source.spec.source, sender: source.spec.sender, replyToMessageId: source.spec.replyToMessageId,
    observation: { originalText: source.spec.text, ...(context && context !== source.spec.text ? { gateContext: context } : {}) },
    ...inputClassification(source.spec),
  };
  return { id, spec, status: { topic: target, assess: { topic: target },
    route: { completedAt: new Date().toISOString(), result: { topics: [target], reason: "Gate handoff" } } } };
}
