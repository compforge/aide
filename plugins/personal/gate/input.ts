import { inputIdentity } from "../input/identity.ts";
import { resourceRef, type Input } from "../input/state.ts";
import type { TopicResource } from "../topic/model.ts";
import { inputClassification } from "../disclosure.ts";
import { InputAttention, type InputSpec } from "../input/model.ts";

/** @spec Only Me's one-to-one conversation with Aide enters Gate. Group mentions and Source observations stay in domains.
 * @link docs/personal/gate.md
 * @case tests/gate.test.ts
 */
export function isGateInput(input: InputSpec): boolean {
  return input.origin === "channel" && (input.originId === "web"
    || input.relation === "sent" && input.originId === "lark" && input.observation?.chatType === "p2p");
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
