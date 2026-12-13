import { gateDelegation } from "./conversation.ts";
import { followGateHandoff, gateReplyWatch } from "./handoff-notice.ts";
import { batchDelivery } from "../batch/membership.ts";
import { batchById, batchMembers } from "../batch/members.ts";
import { BATCH_TYPE, batchFinished, type Batch } from "../batch/model.ts";
import { reconcileInputRetention } from "./retention.ts";
import { retryOnConflict, type PluginContext, type ResourceValidationContext, type Watch } from "@compforge/aide-plugin";
import { INPUT_TYPE, deliveryFinished, isInternalInput } from "./model.ts";
import { resourceRef, type Input } from "./state.ts";
import { patchStatus } from "../status.ts";
import { readProcessingOwner } from "../topic/scope.ts";
import { requireProcessingRoot, requireTopic } from "../topic/ownership.ts";

/** @spec Assignment is separate from material ownership and never resets admission or completion.
 * @link docs/personal/input.md#挂载分派与执行
 * @case tests/input-assignment.test.ts
 */
export async function assignInput(context: Pick<PluginContext, "resources" | "logger">, input: Input) {
  return retryOnConflict(async () => {
    const current = await context.resources.get<Input["spec"], Input["status"]>(resourceRef(input));
    if (!current) return;
    if (current.status.batchId || current.metadata.deletionTimestamp || !current.status.topic || !current.status.assess || current.status.assess.completedAt || current.status.assess.executionId) return;
    const root = await readProcessingOwner(context.resources, current.status.topic);
    if (!root || current.status.assess?.topic?.uid === root.metadata.uid) return;
    // @rule Only a released, retryable business attempt can shed the previous owner's cooldown.
    // @why A session can be bound before the Input reaches it. The execution receipt decides retryability.
    // @case tests/input-assignment.test.ts
    const previous = current.status.assess;
    const restart = previous.retryable && !isInternalInput(current.spec);
    await patchStatus(context.resources, current, { assess: { ...(restart ? {} : previous), topic: resourceRef(root) } });
    context.logger.info("Input processing assigned", { attributes: { inputId: current.metadata.name,
      topicUid: current.status.topic.uid, previousAssigneeUid: current.status.assess?.topic?.uid ?? null,
      assigneeUid: root.metadata.uid, resetRetryDelay: !!restart } });
  });
}

/** Validate the real ancestry in the same transaction as assignment/admission, including ancestor-only moves. */
export function guardDelivery(previous: Input, current: Input, context: ResourceValidationContext) {
  const changed = previous.status.assess?.topic?.uid !== current.status.assess?.topic?.uid;
  const admitted = !previous.status.assess?.executionId && !!current.status.assess?.executionId;
  if (changed && (previous.status.assess?.executionId || previous.status.assess?.completedAt))
    throw new Error("Admitted assessment owner is immutable");
  if (!changed && !admitted) return;
  if (!current.status.assess?.topic) {
    if (previous.status.assess?.executionId || previous.status.assess?.completedAt || admitted) throw new Error("Cannot invalidate an admitted assessment");
    return;
  }
  const root = requireProcessingRoot(current.status.topic, context);
  if (root.metadata.uid !== requireTopic(current.status.assess.topic, context).metadata.uid)
    throw new Error("Input processing assignment changed; reconcile again");
  if (admitted && root.status.execution?.id !== current.status.assess.executionId)
    throw new Error("Input admission requires the assigned Chief execution");
}

/** @spec Batch results converge through Input reconciliation, including restart after Chief completion. */
export async function reconcileBatchMember(context: Pick<PluginContext, "resources" | "logger">, input: Input) {
  const current = await context.resources.get<Input["spec"], Input["status"]>(resourceRef(input));
  if (!current?.status.batchId || deliveryFinished(current.status.assess)) return;
  const batch = await batchById(context.resources, current.status.batchId);
  if (!batch || !batchFinished(batch)) return;
  await patchStatus(context.resources, current, { assess: batchDelivery(batch) });
  context.logger.info("Batch result projected to Input", { attributes: { inputId: current.metadata.name, batchId: batch.metadata.uid, phase: batch.status.phase } });
}

export function registerInputs(context: PluginContext) {
  const changed: Watch = { resourceType: INPUT_TYPE, handler: { create: async () => [], delete: async () => [], update: async ({ oldObject, newObject }) => {
    const a = oldObject as Input, b = newObject as Input;
    // A move can finish while assignment repair still excludes a claimed Input.
    const released = a.status.assess?.executionId && !b.status.assess?.executionId && b.status.assess?.retryable;
    return released || a.status.topic?.uid !== b.status.topic?.uid || a.status.batchId !== b.status.batchId ||
      (gateDelegation(b)?.requestId && JSON.stringify(a.status.assess) !== JSON.stringify(b.status.assess)) || (!!a.status.assess?.topic && !b.status.assess?.topic)
      ? [{ name: b.metadata.name, namespace: b.metadata.namespace }] : [];
  } } };
  const members = async (batch: Batch) => (await batchMembers(context.resources, batch)).map(i => ({ name: i.metadata.name, namespace: i.metadata.namespace }));
  const batches: Watch = { resourceType: BATCH_TYPE, handler: { create: async () => [], delete: async ({ object }) => members(object as Batch),
    update: async ({ newObject }) => { const batch = newObject as Batch; return batch.metadata.deletionTimestamp || batchFinished(batch) ? members(batch) : []; } } };
  context.controllers.register({ resourceType: INPUT_TYPE, maxConcurrency: 4, watches: [changed, batches, gateReplyWatch],
    reconcile: async (_execution, input: Input) => { await reconcileBatchMember(context, input); await assignInput(context, input); await reconcileInputRetention(context, input); return followGateHandoff(context, input); } });
}

/** Invalidation is durable; the Input Watch and Topic repair both rebuild missing assignments. */
export async function invalidateAssignment(context: Pick<PluginContext, "resources">, input: Input) {
  if (input.status.batchId) return;
  if (!input.status.assess?.topic || input.status.assess.executionId || input.status.assess.completedAt) return;
  const { topic: _, ...assess } = input.status.assess;
  await patchStatus(context.resources, input, { assess });
}
