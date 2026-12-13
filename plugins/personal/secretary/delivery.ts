import type { PluginContext, ReconcileContext } from "@compforge/aide-plugin";
import type { TopicResource } from "../topic/model.ts";
import { isRootTopic } from "../topic/boundary.ts";
import { immediate } from "../execution/input.ts";
import { topicPolicy } from "../topic/config.ts";
import { preparedInputs } from "./queue.ts";

export async function submitTopicPending(context: PluginContext, execution: ReconcileContext, owner: Readonly<TopicResource>) {
  if (!owner.status.execution || owner.status.execution.inputOrigin === "aide:stow") return;
  const gate = isRootTopic(owner);
  const inputs = await preparedInputs(context.resources, owner, gate ? 10 : 1, true, topicPolicy(context.instance.config.topic).trigger.intervalSeconds * 1000);
  if (inputs.length) {
    const operation = immediate(inputs[0]!.spec) ? "steer" : "followUp";
    const queuedMs = Date.now() - Date.parse(inputs[0]!.metadata.creationTimestamp);
    const result = await execution.verbs.action<{ accepted: boolean; reason?: string }>("submit_topic", {
      inputId: inputs[0]!.metadata.name, inputIds: inputs.map(i => i.metadata.name), operation,
    });
    if (result.state === "failure") throw new Error(`Agent Input admission failed: ${result.error ?? "unknown error"}`);
    context.logger.info("Topic direct Input notification", { attributes: { topicUid: owner.metadata.uid,
      queuedMs,
      inputId: inputs[0]!.metadata.name, executionId: owner.status.execution.id, activeOrigin: owner.status.execution.inputOrigin ?? null,
      reason: result.state === "success" ? result.value.reason ?? null : result.state, count: inputs.length,
      operation, accepted: result.state === "success" && result.value.accepted } });
    return result.state === "success" && (result.value.accepted || ["not_running", "admission_conflict"].includes(result.value.reason ?? ""))
      ? { requeueAfterMs: 100 } : undefined;
  }
}
