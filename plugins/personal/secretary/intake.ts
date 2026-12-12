import { personSummaryCandidate } from "./summary.ts";
import { listInternalCandidates } from "./reconcile.ts";
import { selectIntake, type DispatchCandidate } from "./candidate.ts";
import { inWorkWindow } from "../topic/activity.ts";
import { topicPolicy } from "../topic/config.ts";
import type { PluginContext, ResourceReader } from "@compforge/aide-plugin";
import { deliveryRetryDue, compareInputPriority, InputAttention, inputAttention } from "../input/model.ts";
import { resourceRef, type Input } from "../input/state.ts";
import { preparedInputs } from "../chief/queue.ts";
import type { TopicResource } from "../topic/model.ts";
import { isRootTopic, isProcessingRoot, isDomainTopic } from "../topic/boundary.ts";
import { BATCH_TYPE, type Batch, type BatchSpec, type BatchStatus } from "../batch/model.ts";
import { expandBatch } from "../batch/admission.ts";

/** Select one domain request (including its queued Gate supplements) or one Deferred Batch. Gate retains conversational batching. Immediate always takes priority. */
export interface PreparedIntake { inputs: readonly Input[]; batch?: Batch }
/** @spec Among eligible items of equal attention, the resource creation timestamp decides.
 * @case tests/input-batch.test.ts
 */
export async function preparedIntake(resources: ResourceReader, topic: TopicResource, businessOnly = false, retryDelayMs = 60_000, allowInternal?: (input: Input) => boolean): Promise<PreparedIntake> {
  const inputs = await preparedInputs(resources, topic, 10, businessOnly, retryDelayMs, allowInternal);
  if (!isDomainTopic(topic) || (inputs[0] && inputAttention(inputs[0].spec) === InputAttention.Immediate)) return { inputs };
  const active = await resources.page<BatchSpec, BatchStatus>(BATCH_TYPE, { matchIndex: { name: "active", value: topic.metadata.uid }, limit: 1 });
  if (active.items.length) return { inputs };
  let cursor: string | undefined;
  do {
    const page = await resources.page<BatchSpec, BatchStatus>(BATCH_TYPE, {
      matchIndex: { name: "ready", value: topic.metadata.uid }, direction: "asc", limit: 10, continue: cursor });
    for (const batch of page.items) {
      const input = inputs[0];
      if (input && compareInputPriority({ attention: inputAttention(input.spec), createdAt: input.metadata.creationTimestamp },
        { attention: batch.spec.attention, createdAt: batch.metadata.creationTimestamp }) <= 0) return { inputs };
      if (deliveryRetryDue(batch.status.assess, retryDelayMs)) return { inputs: await expandBatch(resources, batch), batch };
    }
    cursor = page.metadata.continue;
  } while (cursor);
  return { inputs };
}

/** An idle Chief compares accumulated arrivals, sealed Batches and eligible maintenance.
 * Only a selected maintenance candidate needs a new Input. Active business arrivals use the active Chief invocation.
 */
export async function selectChiefIntake(context: PluginContext, initial: TopicResource, policy = topicPolicy(context.instance.config.topic)) {
  const interval = policy.trigger.intervalSeconds * 1000;
  const topic = await context.resources.get<TopicResource["spec"], TopicResource["status"]>(resourceRef(initial));
  if (!topic || topic.metadata.deletionTimestamp || topic.status.execution || !isProcessingRoot(topic)) return { requeueAfterMs: interval };
  // Domain maintenance runs only within its own work window.
  const open = !isRootTopic(topic) && inWorkWindow(topic);
  const personReview = isDomainTopic(topic) ? await personSummaryCandidate(context, topic) : undefined;
  // An older queued Summary must drain before the pending Person can take the single Summary slot.
  const allowSummary = (input: Input) => isDomainTopic(topic) && input.spec.origin === "aide:summary"
    && (!!personReview?.hasEvidence || input.spec.observation?.trigger === "curated_person");
  const ready = await preparedIntake(context.resources, topic, !open, interval, allowSummary);
  const first = ready.inputs[0], attention = ready.batch?.spec.attention ?? (first && inputAttention(first.spec));
  const internal = open ? await listInternalCandidates(context, topic, policy, !!first) : { candidates: [], requeueAfterMs: interval };
  const candidates: DispatchCandidate[] = [];
  if (first && attention) candidates.push({ attention, createdAt: (ready.batch ?? first).metadata.creationTimestamp, intake: ready });
  if (personReview) candidates.push(personReview);
  candidates.push(...internal.candidates);
  return { requeueAfterMs: internal.requeueAfterMs, intake: await selectIntake(candidates) };
}
