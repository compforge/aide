import { InputAttention } from "../input/model.ts";
import { notePolicy, type NotePolicy } from "../note/config.ts";
import { summaryDemands } from "./summary-demand.ts";
import { reviewAttention, type InternalCandidate } from "./candidate.ts";
import { distributionCandidates } from "./distribution.ts";
import { selectStow } from "./stow.ts";
import { summaryCandidate } from "./summary.ts";
import { selectOngoing } from "./ongoing.ts";
import { readProcessingScope } from "../topic/scope.ts";
import { NOTE_TYPE, type NoteResource } from "../note/model.ts";
import { noteCandidate } from "./note.ts";
import { topicWatch, materialWatch } from "../topic/watch.ts";
import { notePressureWatch } from "../note/reconcile.ts";
import { digest } from "../identity.ts";
import { chiefWorkload } from "../topic/workload.ts";
import { tryCreateMaintenanceInput } from "./input.ts";
import { isResourceVersionConflict, type PluginContext, type ReconcileContext } from "@compforge/aide-plugin";
import { batchWatch, reconcileBatches } from "../batch/reconcile.ts";
import { prepareInputs } from "./batching.ts";
import { assignmentWatch, resourceRef } from "../input/state.ts";
import { dueNotePressure, refreshNotePressure } from "../note/pressure.ts";
import { commitStatus } from "../status.ts";
import { needsAssignmentRefresh, reconcileAssignments } from "../topic/assignment.ts";
import { activityWatch, refreshTopicActivity } from "../topic/conditions.ts";
import { submitTopicPending } from "./delivery.ts";
import { isRootTopic, isDomainTopic, isProcessingRoot } from "../topic/boundary.ts";
import { topicPolicy, type TopicPolicy } from "../topic/config.ts";
import { domainChangeCandidate, maintenanceAgenda, observeCapacity, organizationCandidate } from "./maintenance.ts";
import type { ReviewPreparation } from "./review.ts";
import { TOPIC_TYPE, type TopicResource } from "../topic/model.ts";
import { idleReviewSchedule } from "./review.ts";
import { topicReview } from "../topic/review.ts";

function maintenanceInstructions(plan: ReviewPreparation, policy: NotePolicy): string {
  return [
    "Inspect list_work for related or superseded responsibilities. Start from Work when its outcome or scope calls for revisiting a Note or another Work.",
    plan.notePressure.length ? `Note consolidation (reason: note_pressure): ${JSON.stringify(plan.notePressure.map(({ uid, pressure: p }) => ({ uid, maxNotes: p.maxNotes, count: p.count, oversized: p.oversized.slice(0, 3).map(n => n.noteId), moreOversized: p.oversized.length > 3 })))}. Counts are lower bounds. Page list_notes by each subject and read complete Notes. Budgets are soft limits, not deletion targets. Merge compatible matters, use split_note for mixed material and move misplaced Notes. Follow subject, people and addresses to locate related ordinary Notes. Confirm destination writes before pruning sources; preserve evidence, uncertainty, unresolved work and disclosure. Inspect at most 8 Notes per Topic.` : "",
    `Ordinary Note budget: ${policy.maxChars}. Summary budget: ${policy.summaryMaxChars}. Preparation is a snapshot; recheck current evidence before writing.`,
  ].filter(Boolean).join("\n");
}

/** Rules describe the demand and its age. Only the winning rule reserves its materials. */
export async function listInternalCandidates(context: PluginContext, initial: TopicResource, policy: TopicPolicy, readyAttention?: InputAttention) {
  let next = policy.trigger.intervalSeconds * 1000;
  const schedule = idleReviewSchedule(initial, policy.review);
  const topic = Object.keys(schedule.patch).length ? await context.resources.patchStatus(initial, schedule.patch) : initial;
  const candidates: InternalCandidate[] = [];
  // Preserve the arrival's review reset. Maintenance can reach High, so Immediate needs no tree scan.
  if (readyAttention === InputAttention.Immediate) return { candidates, requeueAfterMs: next };
  const now = Date.now();
  const topics = await readProcessingScope(context.resources, resourceRef(topic));
  candidates.push(...await summaryDemands(context, topic, topics));
  const followup = await selectOngoing(context, topics, policy);
  candidates.push(...followup.candidates);
  next = Math.min(next, followup.requeueAfterMs);
  const pending = await context.resources.page<NoteResource["spec"], NoteResource["status"]>(NOTE_TYPE, {
    matchIndex: { name: "pendingCuration", value: topic.metadata.uid }, direction: "asc", limit: 1 });
  if (pending.items[0]) {
    const result = await noteCandidate(context, pending.items[0], policy, now, topic.metadata.uid);
    if (result?.candidate) candidates.push(result.candidate);
    if (result) next = Math.min(next, result.requeueAfterMs);
  }
  const handoff = domainChangeCandidate(context, topic, topics, policy, now);
  if (handoff) candidates.push(handoff);
  for (const member of topics) {
    const candidate = await organizationCandidate(context, member, policy);
    if (candidate) candidates.push(candidate);
  }
  if (!readyAttention) candidates.push(...await distributionCandidates(context, topics, policy));
  const due = topicReview(topic.spec.review).enabled && Date.parse(schedule.dueAt) <= Date.now();
  const notePressure = await dueNotePressure(context.resources, topic, Date.now(), Math.max(1, Math.min(8, Math.floor((policy.contextChars - 3000) / 600))));
  const work = chiefWorkload(topic);
  const countDue = work.completed - work.reviewed >= policy.review.completedInputs;
  const timeDue = !!work.pendingSince && Date.parse(work.pendingSince) + policy.review.idleSeconds * 1000 <= Date.now();
  const workloadDue = topicReview(topic.spec.review).enabled && (countDue || timeDue);
  if (workloadDue || notePressure.length) {
    const plan: ReviewPreparation = { notePressure };
    const agenda = await maintenanceAgenda(context.resources, [], policy);
    if (notePressure.length) agenda.reason = "note_pressure";
    const fingerprint = digest([notePressure.map(entry => [entry.uid, entry.pressure.version]), workloadDue ? work.completed : null]);
    const observed = new Date(now).toISOString();
    const createdAt = [...(workloadDue && work.pendingSince ? [work.pendingSince] : []), ...notePressure.map(p => p.pressure.since ?? observed)].sort()[0] ?? observed;
    const attention = reviewAttention(createdAt, policy.review.idleSeconds * 1000, now);
    candidates.push({ attention, createdAt, dispatch: () => tryCreateMaintenanceInput(context, topic, observed, agenda, "aide:curate",
      notePressure.length ? "note_pressure" : countDue ? "workload" : "idle",
      { plan, instructions: maintenanceInstructions(plan, notePolicy(context.instance.config.note)), cooldownSeconds: policy.capacityCooldownSeconds }, policy, fingerprint, attention) });
  } else if (due && !candidates.length && !readyAttention) {
    const patch = { reviewCheckedAt: new Date().toISOString(), idleReviewReset: null,
      idleReviewCount: policy.review.backoff ? Math.min(Number.MAX_SAFE_INTEGER, schedule.count + 1) : 0 };
    try { await commitStatus(context.resources, [{ operation: "patchStatus", resource: topic, patch }]); }
    catch (error) { if (isResourceVersionConflict(error)) return { candidates, requeueAfterMs: 1 }; throw error; }
    context.logger.debug?.("Secretary review check found no work", { attributes: { topicUid: topic.metadata.uid,
      reason: "no_review_demand", completed: work.completed, reviewed: work.reviewed, idleReviewCount: patch.idleReviewCount,
      nextAt: idleReviewSchedule({ ...topic, status: { ...topic.status, ...patch } }, policy.review).dueAt } });
  }
  const gate = await context.resources.get<TopicResource["spec"], TopicResource["status"]>(topic.status.move!.parentRef);
  if (gate) {
    const summary = await summaryCandidate(context, gate, now, topic);
    if (summary.candidate) candidates.push(summary.candidate);
    next = Math.min(next, summary.requeueAfterMs);
  }
  const stow = await selectStow(context, topic, policy);
  if (stow) candidates.push(stow);
  return { requeueAfterMs: next, candidates };
}

/** @spec Deferred aggregation follows material count and oldest arrival even during an active Chief execution.
 * @case tests/input-batch.test.ts
 */
export async function prepareSecretary(context: PluginContext, topic: TopicResource, policy: TopicPolicy) {
  if (topic.metadata.deletionTimestamp) return;
  if (isRootTopic(topic)) return summaryCandidate(context, topic);
  await refreshNotePressure(context, topic);
  // Persist pressure onset even when no domain selection runs during a long Chief invocation.
  await observeCapacity(context, topic, policy);
  if (isDomainTopic(topic)) return { requeueAfterMs: await prepareInputs(context, topic, policy) };
  await reconcileBatches(context, topic);
}

/**
 * @spec Deliver to a live Chief before any tree walk or repair page. Only the agent controller owns session lifecycle.
 * @rule An accepted notification or admission race gets a short retry. Rejection waits for new facts or the next regular check.
 * @link docs/personal/secretary.md#reconciler
 * @case tests/input-admission.test.ts
 * @case tests/topic-loop.test.ts
 */
export async function reconcileSecretary(context: PluginContext, execution: ReconcileContext, initial: Readonly<TopicResource>,
  policy = topicPolicy(context.instance.config.topic)) {
  if (initial.metadata.deletionTimestamp) return;
  if (initial.status.execution && isProcessingRoot(initial)) {
    const delivery = await submitTopicPending(context, execution, initial);
    if (delivery) return delivery;
  }
  try {
    const topic = isRootTopic(initial) ? initial : await refreshTopicActivity(context.resources, initial);
    if (topic.metadata.resourceVersion !== initial.metadata.resourceVersion) context.logger.debug?.("Topic business activity updated", {
      attributes: { topicUid: topic.metadata.uid, lastInputAt: topic.status.lastInputAt! },
    });
    const prepared = await prepareSecretary(context, topic, policy);
    const interval = policy.trigger.intervalSeconds * 1000;
    const pending = await needsAssignmentRefresh(context, topic);
    if (pending) {
      const latest = await context.resources.get<TopicResource["spec"], TopicResource["status"]>(resourceRef(topic));
      if (!latest || latest.metadata.deletionTimestamp) return;
      if (await reconcileAssignments(context, latest)) return { requeueAfterMs: 1 };
    }
    // Idle descendants still repair missed events, without polling every trigger interval.
    const repair = pending || isProcessingRoot(topic) ? interval : Math.max(interval, 600_000);
    return { requeueAfterMs: Math.min(prepared?.requeueAfterMs ?? Infinity, repair) };
  } catch (error) {
    if (isResourceVersionConflict(error)) return { requeueAfterMs: 1 };
    throw error;
  }
}

export function registerSecretary(context: PluginContext): void {
  const policy = topicPolicy(context.instance.config.topic);
  context.controllers.register({ name: "secretary", resourceType: TOPIC_TYPE, maxConcurrency: 4,
    watches: [batchWatch(), notePressureWatch(context), topicWatch(context), activityWatch(), materialWatch(), assignmentWatch("assess", "Topic")],
    reconcile: (execution, topic: Readonly<TopicResource>) => reconcileSecretary(context, execution, topic, policy) });
}
