import { gateDelegation } from "../gate/input.ts";
import type { Store } from "../work/store.ts";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";
import { OUTPUT_TYPE, type OutputSpec, type OutputStatus } from "../output/model.ts";
import { mailView } from "../stream/writer.ts";
import type { TopicResource } from "../topic/model.ts";

/** Restore the invitation and the Chief's actual reply even when Gate was idle when the reply arrived. */
export function recentInvitations(store: Store, gate: TopicResource) {
  const invitations = store.resources.page<InputSpec, InputStatus>(INPUT_TYPE, { limit: 10, direction: "desc",
    matchIndex: { name: "gateInvitations", value: gate.metadata.uid } });
  return invitations.items.map(input => {
    const topic = input.status.assess?.topic ?? input.status.topic;
    const reply = store.resources.page<OutputSpec, OutputStatus>(OUTPUT_TYPE, { limit: 1, direction: "desc",
      matchIndex: { name: "gateReply", value: JSON.stringify([input.metadata.uid, input.spec.source?.uid]) } }).items[0];
    return { inputId: input.metadata.name, requestId: gateDelegation(input)?.requestId ?? input.metadata.name,
      topicUid: topic?.uid, chief: topic && store.topics.byRef(topic)?.spec.name, userText: input.spec.text.slice(0, 500),
      invitedAt: input.metadata.creationTimestamp, admittedAt: input.status.assess?.startedAt, deliveredToChiefAt: input.status.assess?.completedAt,
      error: input.status.assess?.lastError, reply: reply && { outputId: reply.metadata.name, phase: reply.status.phase,
        text: reply.status.phase === "delivered" ? mailView(store.topics.outputStore, reply, true).text.slice(0, 700) : undefined } };
  });
}
