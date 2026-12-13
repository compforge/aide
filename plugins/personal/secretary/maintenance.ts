import { recentDiscussions, commentPressure, concentrated } from "../node/comment.ts";
import { reviewAttention } from "./candidate.ts";
import { tryCreateMaintenanceInput } from "./input.ts";
import { digest } from "../identity.ts";
import { isResourceVersionConflict, type PluginContext, type ResourceReader, type ResourceType } from "@compforge/aide-plugin";
import { INPUT_TYPE, InputAttention } from "../input/model.ts";
import { DELEGATED_WORK_TYPES } from "../work/resources.ts";
import { TOPIC_TYPE, type TopicResource } from "../topic/model.ts";
import { topicPolicy, type TopicPolicy } from "../topic/config.ts";

/** Only inspect enough indexed matches to distinguish <= threshold from > threshold. */
async function thresholdCount(resources: ResourceReader, type: ResourceType, name: string, value: string, threshold: number, namespace: TopicResource["metadata"]["namespace"]) {
  let count = 0, token = "";
  const ids: string[] = [];
  do {
    const page = await resources.page(type, { namespace, matchIndex: { name, value }, limit: Math.min(1000, threshold + 1 - count), continue: token });
    count += page.items.length;
    for (const item of page.items) if (ids.length < 8) ids.push(type.kind === "Topic" ? item.metadata.uid : item.metadata.name);
    token = page.metadata.continue;
  } while (token && count <= threshold);
  return { count, ids, truncated: !!token };
}

/** @spec Source Topics count direct business Inputs so a busy, still-unsplit source can request organization.
 * @spec Pressure facts are lower bounds; queries stop at threshold+1, and the agenda stops after eight affected Topics.
 * @why Complete counts and full material bodies are unnecessary to decide whether organization is due.
 * @link docs/personal/secretary.md#容量与维护请求
 * @case tests/topic-ownership.test.ts
 */
export async function maintenanceAgenda(resources: ResourceReader, topics: readonly TopicResource[], config?: unknown) {
  const policy = topicPolicy(config);
  const candidates = [];
  for (const topic of topics) {
    if (topic.metadata.deletionTimestamp) continue;
    const uid = topic.metadata.uid, namespace = topic.metadata.namespace;
    const inputs = await thresholdCount(resources, INPUT_TYPE, topic.spec.topicKey ? "businessTopic" : "unfiled", uid, policy.maxUnfiledInput, namespace);
    let work = 0, workTruncated = false;
    const workIds: string[] = [];
    for (const type of DELEGATED_WORK_TYPES) {
      if (work > policy.maxWork) { workTruncated = true; break; }
      const result = await thresholdCount(resources, type, "maintenance", uid, policy.maxWork - work, namespace);
      work += result.count; workTruncated ||= result.truncated; workIds.push(...result.ids);
    }
    const child = await thresholdCount(resources, TOPIC_TYPE, "liveParent", uid, policy.maxChildren, namespace);
    const facts = { uid, ...(topic.spec.name ? { name: topic.spec.name.slice(0, 200) } : {}),
      inputs: inputs.count, work, children: child.count,
      truncated: inputs.truncated || workTruncated || child.truncated, inputIds: inputs.ids, workIds: workIds.slice(0, 8), childUids: child.ids };
    if (inputs.count > policy.maxUnfiledInput || work > policy.maxWork || child.count > policy.maxChildren) candidates.push(facts);
    if (candidates.length === 8) break;
  }
  const reason = candidates.length ? "organize_capacity" : "review";
  return { reason, thresholds: { maxUnfiledInput: policy.maxUnfiledInput, maxWork: policy.maxWork, maxChildren: policy.maxChildren },
    affectedTopics: candidates.length, topics: candidates, countsAreLowerBounds: true };
}

/** @spec Both affected domains inspect their current scope. The receiving Chief chooses any deeper placement.
 * @why The current tree identifies arrivals even when several transfers share one review.
 * @link docs/personal/secretary.md#材料归属复核
 * @case tests/weave.test.ts
 */
export function domainChangeCandidate(context: PluginContext, topic: TopicResource, topics: readonly TopicResource[], policy: TopicPolicy, now: number) {
  const { weaveRevision, notifiedWeaveRevision = 0, weaveSince } = topic.status;
  if (!weaveRevision || weaveRevision <= notifiedWeaveRevision) return;
  const createdAt = weaveSince ?? new Date(now).toISOString();
  const attention = reviewAttention(createdAt, policy.review.idleSeconds * 1000, now);
  const incomingTopicUids = topics.filter(t => t.status.move?.parentRef.uid === topic.metadata.uid
    && t.status.organization?.toUid === topic.metadata.uid && t.status.organization.at >= createdAt && !t.status.organization.executionId)
    .slice(0, 8).map(t => t.metadata.uid);
  const facts = { reason: "domain_change" as const, weaveRevision, since: createdAt, incomingTopicUids };
  return { attention, createdAt, dispatch: () => tryCreateMaintenanceInput(context, topic, new Date().toISOString(), facts,
    "aide:organize", facts.reason, undefined, policy, digest([facts.reason, weaveRevision]), attention) };
}

/** Every Topic checks only direct capacity; the assigned root performs the requested work. */
export async function observeCapacity(context: PluginContext, topic: TopicResource, policy = topicPolicy(context.instance.config.topic)) {
  const agenda = await maintenanceAgenda(context.resources, [topic], policy);
  const facts = agenda.topics[0];
  const now = Date.now();
  const createdAt = topic.status.organizeSince ?? new Date(now).toISOString();
  try {
    if (!facts && topic.status.organizeSince) await context.resources.patch(topic,
      { type: "json", value: [{ op: "remove", path: "/status/organizeSince" }] }, { resourceVersion: topic.metadata.resourceVersion });
    if (facts && !topic.status.organizeSince) await context.resources.patchStatus(topic, { organizeSince: createdAt }, { resourceVersion: topic.metadata.resourceVersion });
  } catch (error) {
    if (isResourceVersionConflict(error)) return;
    throw error;
  }
  if (!facts) return;
  return { agenda, createdAt };
}

export async function organizationCandidate(context: PluginContext, topic: TopicResource, policy = topicPolicy(context.instance.config.topic)) {
  const observed = await observeCapacity(context, topic, policy);
  if (!observed) return;
  const { agenda } = observed;
  let createdAt = observed.createdAt;
  const now = Date.now(), interval = policy.review.idleSeconds * 1000;
  const suggestions = [];
  let burst = false;
  for (const thread of await recentDiscussions(context.resources, "materials", now)) {
    const ref = thread.metadata.owner!;
    const pressure = commentPressure(thread.status.items, topic.status.organizedAt, "move", now);
    if (!pressure) continue;
    const material = await context.resources.get<unknown, { retired?: unknown; topic?: { uid: string }; move?: { parentRef: { uid: string } } }>(ref);
    if (!material || material.metadata.uid !== ref.uid || material.metadata.deletionTimestamp || material.status.retired) continue;
    const parent = material.status.move?.parentRef ?? material.status.topic;
    if (ref.uid !== topic.metadata.uid && parent?.uid !== topic.metadata.uid) continue;
    if (pressure.since < createdAt) createdAt = pressure.since;
    burst ||= concentrated(pressure, now, interval);
    suggestions.push({ kind: ref.kind, id: ref.name, uid: ref.uid, ...pressure });
    if (suggestions.length >= 8) break;
  }
  const facts = agenda.topics[0]!;
  const attention = burst ? InputAttention.High : reviewAttention(createdAt, interval, now);
  const review = suggestions.length ? { ...agenda, suggestions } : agenda;
  // One request covers all exceeded limits. Only changes to an active pressure reset its backoff.
  const fingerprint = digest([
    facts.inputs > policy.maxUnfiledInput && [facts.inputs, facts.inputIds, policy.maxUnfiledInput],
    facts.work > policy.maxWork && [facts.work, facts.workIds, policy.maxWork],
    facts.children > policy.maxChildren && [facts.children, facts.childUids, policy.maxChildren],
  ]);
  return { attention, createdAt, dispatch: () => tryCreateMaintenanceInput(context, topic, new Date().toISOString(), review, "aide:organize", "capacity", undefined, policy, fingerprint, attention) };
}
