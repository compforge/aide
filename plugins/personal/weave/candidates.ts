import { separationCoolingDown } from "./config.ts";
import { createHash } from "node:crypto";
import { fsNameSegment } from "@compforge/aide-plugin";
import { previewNoteReference } from "../note/model.ts";
import { previewSummaryParts, type summaryContent } from "../note/summary.ts";
import { topicName, type TopicResource } from "../topic/model.ts";
import { summaryVersion } from "../topic/tree.ts";
import { topicPage } from "../background.ts";

function domainEntry(topic: TopicResource, qualify: boolean, path?: string) {
  return { uid: topic.metadata.uid, name: topicName(topic).slice(0, 200),
    path: path ?? "/topics/" + fsNameSegment(topicName(topic), qualify ? { ...topic, name: topic.metadata.name } : undefined) };
}

const PLACEMENT_REVIEW_DELAY_MS = 2 * 60 * 60_000;

/** @spec One age-based review is due per recorded placement, two hours after attachment.
 * @link docs/personal/weave.md#扫描与触发
 * @case tests/weave.test.ts
 */
export function placementReviewDueAt(topic: TopicResource): string | undefined {
  const since = topic.status.move?.since;
  if (!since || !topic.status.move?.parentRef || topic.spec.default || topic.metadata.deletionTimestamp) return;
  const due = Date.parse(since) + PLACEMENT_REVIEW_DELAY_MS;
  if (topic.status.weaveReview && Date.parse(topic.status.weaveReview.at) >= Date.parse(since)) return;
  return new Date(due).toISOString();
}
export interface PlacementCandidate {
  topic: TopicResource;
  priority: "low" | "normal" | "high";
  since: string;
  supportingChildren?: string[];
}

/** A request and an old attachment can nominate the same subtree. Waiting survives promotion.
 * @link docs/personal/weave.md#扫描与触发
 * @case tests/weave.test.ts
 */
export function placementCandidate(topic: TopicResource, now: number, interval: number): PlacementCandidate | undefined {
  if (topic.metadata.deletionTimestamp || topic.spec.default || !topic.status.move || separationCoolingDown(topic, now)) return;
  const move = topic.status.move;
  const requested = move.request && move.requestAt;
  const periodic = placementReviewDueAt(topic);
  const eligible = [requested, periodic].filter((at): at is string => !!at && Date.parse(at) <= now).sort();
  const since = eligible[0];
  if (!since) return;
  const age = now - Date.parse(since);
  const explicit = !!requested && Date.parse(requested) <= now;
  const high = age >= (explicit ? interval : 2 * interval);
  return { topic, since, priority: high ? "high" : explicit || age >= interval ? "normal" : "low" };
}

export function requestedTarget(topic: TopicResource) {
  const finding = topic.status.placements?.[topic.metadata.uid];
  if (!topic.metadata.deletionTimestamp && topic.status.move?.request && finding?.kind === "Topic"
      && finding.reason === topic.status.move.request && !finding.dispatchedAt) return finding.target;
}

export function selectPlacement(topics: readonly TopicResource[], now: number, interval: number,
  supportingChildren: ReadonlyMap<string, string[]> = new Map()) {
  const candidates = topics.flatMap(topic => {
    const candidate = placementCandidate(topic, now, interval);
    if (!candidate) return [];
    const children = supportingChildren.get(topic.metadata.uid);
    if (children && children.length >= 2) {
      candidate.priority = "high";
      candidate.supportingChildren = children;
    }
    return [candidate];
  });
  const rank = { high: 0, normal: 1, low: 2 };
  return candidates.sort((a, b) => rank[a.priority] - rank[b.priority] || a.since.localeCompare(b.since)
    || a.topic.metadata.uid.localeCompare(b.topic.metadata.uid))[0];
}

/** @why Review receipts depend on the candidate-view contract as well as Topic understanding.
 * Changing this contract invalidates old checks once, without repeatedly resetting scan progress.
 * @case tests/weave.test.ts
 */
const REVIEW_CONTRACT = "topic-fs-v4";
export function candidateVersion(topic: TopicResource) {
  return createHash("sha256").update(JSON.stringify([REVIEW_CONTRACT, topic.spec.name, summaryVersion(topic), topic.status.organization,
    [topic.status.move?.parentRef.uid, topic.status.move?.since, topic.status.move?.reason, topic.status.move?.request, topic.status.move?.requestAt], topic.status.placements?.[topic.metadata.uid]?.fingerprint])).digest("hex");
}
/** @spec Discovery pages expose no grouping version; read_node supplies the reviewed Note-inclusive version.
 * @case tests/weave.test.ts
 * @spec Scan progress measures the actual bounded snapshot supplied to inference, never the requested page size.
 * @link docs/personal/weave.md
 */
export function candidatePage(topics: readonly TopicResource[], limit: number, summary: (topic: TopicResource) => ReturnType<typeof summaryContent> | undefined,
  duplicates: ReadonlySet<string> = new Set(), paths: ReadonlyMap<string, string> = new Map()) {
  return topicPage(topics, topic => {
    const content = summary(topic);
    return { ...domainEntry(topic, duplicates.has(topicName(topic)), paths.get(topic.metadata.uid)), reviewVersion: candidateVersion(topic), summary: content?.summary.slice(0, 1200) ?? "",
      move: topic.status.move, placementReview: topic.status.placements?.[topic.metadata.uid], summaryUid: content?.summaryUid, summaryNote: previewNoteReference(content?.summaryNote), summaryNotes: previewSummaryParts(content?.summaryNotes, 1200),
      lastInputAt: topic.status.lastInputAt, organization: topic.status.organization };
  }, 0, limit);
}
