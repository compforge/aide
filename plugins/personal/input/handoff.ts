import { externalActivity } from "../topic/activity.ts";
import { resourceRef } from "./state.ts";
import { isRootTopic, isDomainTopic } from "../topic/boundary.ts";
import { TOPIC_TYPE, type TopicResource } from "../topic/model.ts";
import type { Store } from "../work/store.ts";
import { gateHandoff, gateDelegation, isGateInput } from "./conversation.ts";

/** @spec One authorized Gate Input is forwarded once per domain Topic, including retries after payload eviction.
 * @link docs/personal/chief.md
 */
export function appendGateInput(store: Store, gate: TopicResource, args: { inputId: string; topicUid: string; text?: string; continueFrom?: string }) {
  const inputs = store.topics.inputStore;
  return inputs.storage.transaction(() => {
    const source = inputs.get(args.inputId);
    const active = store.topics.byRef(resourceRef(gate));
    if (!active || !isRootTopic(active) || !active.status.execution || active.status.execution.id !== gate.status.execution?.id ||
        !source || !source.status.route?.completedAt || source.metadata.deletionTimestamp || source.status.topic?.uid !== gate.metadata.uid || !isGateInput(source.spec, source.status.initialTopic) || !source.spec.source)
      throw new Error("Gate handoff requires an original user Input in the active Gate");
    const topic = store.resources.page<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE,
      { limit: 1, matchIndex: { name: "uid", value: args.topicUid } }).items[0];
    if (!topic || topic.metadata.deletionTimestamp || !isDomainTopic(topic)) throw new Error("Choose an available domain Topic");
    const prior = args.continueFrom ? inputs.get(args.continueFrom) : undefined;
    const invitation = prior && gateDelegation(prior);
    if (args.continueFrom && (!invitation || invitation.gate.uid !== gate.metadata.uid || prior?.status.topic?.uid !== topic.metadata.uid))
      throw new Error("Choose a retained handoff from the same Gate and domain Topic");
    const draft = gateHandoff(source, gate, topic, args.text, invitation?.requestId ?? prior?.metadata.name);
    const input = inputs.submit(topic.spec.id, draft.id, draft.spec, draft.status);
    if (input.status.topic && (!topic.status.lastInputAt || input.metadata.creationTimestamp > topic.status.lastInputAt))
      store.resources.patchStatus(TOPIC_TYPE, topic.metadata.name, externalActivity(topic, input.metadata.creationTimestamp));
    return { chief: topic.spec.name || topic.spec.id, status: input.status.assess?.completedAt ? "received" : "invited", inputId: input.metadata.name, topicId: topic.spec.id, topicUid: topic.metadata.uid, requestId: input.spec.handoff?.requestId ?? input.metadata.name };
  });
}
