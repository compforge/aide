import { gateDelegation } from "../gate/input.ts";
import type { PluginContext, Watch } from "@compforge/aide-plugin";
import { digest } from "../identity.ts";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";
import { resourceRef, type Input } from "../input/state.ts";
import { outputWrite } from "../output.ts";
import { OUTPUT_TYPE, type Output, type OutputSpec, type OutputStatus } from "../output/model.ts";
import { commitStatus } from "../status.ts";
import type { TopicResource } from "../topic/model.ts";
import { topicPolicy } from "../topic/config.ts";

/** A delivery can fail after an earlier silent-turn notice. Wake just the contributing Inputs. */
export const gateReplyWatch: Watch = { resourceType: OUTPUT_TYPE, handler: {
  create: async () => [], delete: async () => [],
  update: async ({ oldObject, newObject }) => {
    const output = newObject as Output;
    if (!output.spec.conversation || output.spec.conversation.uid === output.spec.topic.uid ||
        (oldObject as Output).status.phase === output.status.phase) return [];
    return Object.keys(output.spec.inputUids ?? {}).map(name => ({ name, namespace: output.metadata.namespace }));
  },
} };

/** @spec Gate reports a delayed handoff or a missing result once in the original conversation.
 * Native delivery confirms receipt only. A domain reply owns its own transport lifecycle.
 * @link docs/personal/gate.md
 */
export async function followGateHandoff(context: PluginContext, observed: Input, now = Date.now()) {
  const handoff = gateDelegation(observed);
  if (!handoff?.requestId || observed.metadata.deletionTimestamp) return;
  const input = await context.resources.get<InputSpec, InputStatus>(resourceRef(observed));
  if (!input?.spec.source || input.metadata.deletionTimestamp || input.status.gateNotice === "failed") return;
  const resources = context.resources;
  const latest = await resources.page<InputSpec, InputStatus>(INPUT_TYPE, { limit: 1, direction: "desc",
    matchIndex: { name: "gateRequest", value: handoff.requestId } });
  if (latest.items[0]?.metadata.uid !== input.metadata.uid) return;
  const receipt = input.status.assess;
  const topic = receipt?.topic ?? input.status.topic;
  const chief = topic && await resources.get<TopicResource["spec"], TopicResource["status"]>(topic);
  const reply = (await resources.page<OutputSpec, OutputStatus>(OUTPUT_TYPE, { limit: 1, direction: "desc",
    matchIndex: { name: "gateReply", value: JSON.stringify([input.metadata.uid, input.spec.source?.uid]) } })).items[0];
  const redirected = reply?.status.phase === "delivered" && (reply.status.delivery?.address?.uid !== input.spec.source.uid ||
    reply.status.delivery?.notice === "muted" || reply.status.disclosure?.decision === "denied");
  if (reply?.status.phase === "delivered" && !redirected) return;
  const interval = topicPolicy(context.instance.config.topic).trigger.intervalSeconds * 1000;
  const recheck = { requeueAfterMs: interval };
  const failed = redirected || !chief || chief.metadata.uid !== topic?.uid || !!chief.metadata.deletionTimestamp ||
    receipt?.result?.disposition === "cancelled" || receipt?.result?.disposition === "rejected" ||
    !!receipt?.lastError && !receipt.retryable || ["failed", "uncertain", "cancelled"].includes(reply?.status.phase ?? "");
  const age = now - Date.parse(receipt?.completedAt ?? input.metadata.creationTimestamp);
  if (!failed && age < interval * 2) return { requeueAfterMs: interval * 2 - age };
  const working = chief?.status.execution && chief.status.execution.id === receipt?.executionId
    || Object.values(input.status.handle ?? {}).some(work => !work.completedAt && !work.lastError);
  if (!failed && (reply || working && receipt?.completedAt)) return recheck;
  const notice = failed ? "failed" : receipt?.completedAt ? "missingReply" : "waiting";
  if (input.status.gateNotice === notice) return notice === "waiting" ? recheck : undefined;
  const gate = await resources.get<TopicResource["spec"], TopicResource["status"]>(handoff.gate);
  if (!gate || gate.metadata.uid !== handoff.gate.uid) return;
  const name = chief?.spec.name ?? input.spec.topicId;
  const text = failed ? (reply ? `${name} 的答复未确认送达。` : `给 ${name} 的交办遇到异常，尚无已确认的结果。`)
    : notice === "waiting" ? `已邀请 ${name}，尚未收到 Chief 接收这条消息的回执。`
    : `${name} 已收到请求，但尚未在这里给出结果。`;
  const id = digest(["gate-notice", input.metadata.uid, notice]);
  await commitStatus(resources, [
    { operation: "patchStatus", resource: input, patch: { gateNotice: notice } },
    outputWrite(gate, { id, topicId: gate.spec.id, text, workId: null }, { target: input.spec.source, conversation: handoff.gate,
      receivers: input.spec.sender ? [input.spec.sender] : undefined, replyToMessageId: input.spec.replyToMessageId,
      inputIds: [input.metadata.name], inputUids: { [input.metadata.name]: input.metadata.uid } }),
  ]);
  context.logger.info("Gate handoff notice created", { attributes: { inputId: input.metadata.name, requestId: handoff.requestId, notice, outputId: id } });
  return notice === "waiting" ? recheck : undefined;
}
