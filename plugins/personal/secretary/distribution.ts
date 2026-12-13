import type { PluginContext } from "@compforge/aide-plugin";
import { digest } from "../identity.ts";
import { InputAttention } from "../input/model.ts";
import type { TopicPolicy } from "../topic/config.ts";
import { topicMaterialCounts, type TopicMaterialCounts } from "../topic/material-counts.ts";
import { isPrimaryTopic, type TopicResource } from "../topic/model.ts";
import type { InternalCandidate } from "./candidate.ts";
import { tryCreateMaintenanceInput } from "./input.ts";

export interface DistributionFacts {
  reason: "material_distribution";
  parent: TopicMaterialCounts;
  children: TopicMaterialCounts[];
  childCount: number;
  groupings?: { uid: string; childCount: number; soleChildUid?: string; quiet: boolean; summaryRevision?: string; releasedVersion?: string }[];
}

/** @spec Compare each child subtree's share of Inputs separately with Notes and Work. The parent total includes its direct material.
 * @why A two-item difference and a 25 percentage-point gap are a review hint. Repeated low-information Inputs can justify the existing filing.
 * @link docs/personal/secretary.md#容量与维护请求
 */
function discrepancy(parent: TopicMaterialCounts, child: TopicMaterialCounts) {
  const inputShare = child.subtreeInputCount / parent.subtreeInputCount;
  let gap = 0;
  for (const key of ["subtreeNoteCount", "subtreeWorkCount"] as const) {
    const total = parent[key];
    if (total && Math.abs(child[key] - inputShare * total) >= 2)
      gap = Math.max(gap, Math.abs(child[key] / total - inputShare));
  }
  return gap;
}

export async function distributionCandidates(context: PluginContext, topics: readonly TopicResource[], policy: TopicPolicy) {
  const result: InternalCandidate[] = [];
  if (topics.length < 2) return result;
  const counts = await topicMaterialCounts(context.resources, topics);
  const children = new Map<string, TopicMaterialCounts[]>();
  for (const topic of topics) {
    const parent = topic.status.move?.parentRef.uid;
    if (!parent || !counts.has(parent)) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(counts.get(topic.metadata.uid)!);
    children.set(parent, siblings);
  }
  const byUid = new Map(topics.map(t => [t.metadata.uid, t]));
  const now = Date.now();
  for (const topic of topics) {
    const parent = counts.get(topic.metadata.uid)!, siblings = children.get(parent.uid);
    if (!siblings) continue;
    const ranked = parent.subtreeInputCount < 8 ? [] : siblings.map(child => ({ child, gap: discrepancy(parent, child) }))
      .sort((a, b) => b.gap - a.gap || a.child.uid.localeCompare(b.child.uid));
    const uneven = (ranked[0]?.gap ?? 0) >= 0.25;
    // Address the parent so the review Input itself never pins the grouping being considered.
    const groupings: NonNullable<DistributionFacts["groupings"]> = [];
    for (const child of siblings) {
      const group = byUid.get(child.uid)!;
      if (isPrimaryTopic(group) || group.spec.address || child.directInputCount || child.directWorkCount
        || now - Date.parse(group.status.move?.since ?? group.metadata.creationTimestamp) < 2 * 3600_000) continue;
      const nested = children.get(child.uid);
      const childCount = nested?.length ?? 0;
      const quiet = now - Date.parse(group.status.lastInputAt ?? group.metadata.creationTimestamp) >= policy.idleMs;
      if (childCount <= 1 || quiet) groupings.push({ uid: child.uid, childCount, quiet,
        ...(childCount === 1 && { soleChildUid: nested![0]!.uid }),
        summaryRevision: group.status.summaryRevision, releasedVersion: group.status.reclamation?.version });
      if (groupings.length === 8) break;
    }
    if (!uneven && !groupings.length) continue;
    const facts: DistributionFacts = { reason: "material_distribution", parent,
      children: uneven ? ranked.slice(0, 8).map(item => item.child) : [], childCount: siblings.length,
      ...(groupings.length && { groupings }) };
    const fingerprint = digest(uneven ? facts : groupings);
    if (topic.status.maintenanceChecks?.material_distribution?.fingerprint === fingerprint) continue;
    const createdAt = new Date().toISOString();
    result.push({ attention: InputAttention.Deferred, createdAt, dispatch: () => tryCreateMaintenanceInput(
      context, topic, createdAt, facts, "aide:organize", "material_distribution", undefined, policy, fingerprint, InputAttention.Normal) });
  }
  return result;
}
