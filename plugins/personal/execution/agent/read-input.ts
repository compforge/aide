import { sourceCandidates } from "../../background.ts";
import { commentFields } from "../../node/comment.ts";
import { isGateInput } from "../../input/conversation.ts";
import { recentInvitations } from "../../input/invitations.ts";
import { chiefInputs } from "../../chief/inputs.ts";
import { batchForInput } from "../../batch/view.ts";
import { ownerSummary } from "../../note/summary.ts";
import { contentVersion } from "../../context-write.ts";
import { notes } from "../../note/query.ts";
import type { Input } from "../../input/state.ts";
import type { TopicResource } from "../../topic/model.ts";
import { describeInput } from "../../input/printer.ts";
import { deliveryFinished, InputAttention, inputAttention } from "../../input/model.ts";
import type { Store } from "../../work/store.ts";

function evidencePage(materials: readonly Input[], offset: number, sourceIds = false) {
  const description = materials.map(input => describeInput(input, sourceIds)).join("\n\n");
  return { text: description.slice(offset, offset + 8000), nextOffset: offset + 8000 < description.length ? offset + 8000 : null };
}

/** @spec A Route execution can inspect its own admitted Inputs, including later steer/followUp deliveries.
 * @link docs/personal/route.md#工具与完成条件
 * @case tests/pi-agent.test.ts
 */
export function readRouteInput(store: Store, executionId: string, id: string | undefined, offset: number, candidateOffset = 0) {
  const inputs = store.topics.inputStore;
  if (id === undefined) {
    const pending = inputs.query("routeExecutionPending", executionId);
    return { inputs: pending.slice(offset, offset + 20).map(i => ({ inputId: i.metadata.name, batchId: i.status.batchId,
      attention: inputAttention(i.spec), status: i.status.route })), nextOffset: offset + 20 < pending.length ? offset + 20 : null };
  }
  const input = inputs.get(id);
  if (!input || input.metadata.deletionTimestamp || input.status.route?.executionId !== executionId)
    throw new Error("Input has not been admitted to this Route execution");
  const gate = isGateInput(input) && input.status.initialTopic && store.topics.byRef(input.status.initialTopic);
  return { ...(input.spec.topicKey && { sourceCandidates: sourceCandidates(store, input.spec.topicKey, candidateOffset) }),
    ...(gate && { recentInvitations: recentInvitations(store, gate) }), inputId: id, batch: batchForInput(store.resources, input), attention: inputAttention(input.spec),
    status: input.status.route, uid: input.metadata.uid, ...commentFields(store.resources, input.metadata.uid, offset), ...evidencePage([input], offset) };
}

export function readChiefInput(store: Store, topic: TopicResource, id: string | undefined, offset: number, maxChars: number) {
  if (!id) {
    const groups = chiefInputs(store.topics.pending(topic.metadata.uid));
    const items = Array.from(groups, ([inputId, materials]) => {
      const first = materials[0]!, batch = batchForInput(store.resources, first);
      return { inputId, attention: batch?.spec.attention ?? inputAttention(first.spec), status: batch?.status.assess ?? first.status.assess };
    }).filter(item => !deliveryFinished(item.status));
    const summary = ownerSummary(store.resources, topic);
    return { context: { version: contentVersion(topic), ...summary, recent: notes(store.resources, topic.metadata.uid, "subject"), maxChars }, inputs: items.slice(offset, offset + 20),
      nextOffset: offset + 20 < items.length ? offset + 20 : null };
  }
  const scope = new Set(store.topics.scope(topic.metadata.uid).map(t => t.metadata.uid));
  const attached = (i: Input) => !i.metadata.deletionTimestamp && !!i.status.topic && scope.has(i.status.topic.uid);
  const members = store.topics.inputStore.query("batch", id).filter(attached);
  if (members.length) {
    const first = members[0]!, batch = batchForInput(store.resources, first);
    return { inputId: id, attention: InputAttention.Normal, status: batch?.status.assess ?? first.status.assess, ...evidencePage(members, offset, true) };
  }
  const input = store.topics.inputStore.get(id);
  if (!input || !attached(input)) throw new Error("Input is not attached to this resource");
  return { inputId: id, attention: inputAttention(input.spec), status: input.status.assess, uid: input.metadata.uid, ...commentFields(store.resources, input.metadata.uid, offset), ...evidencePage([input], offset, !!input.status.batchId) };
}
