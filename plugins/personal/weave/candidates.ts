import { attachment } from "../node/move.ts";
import { commentId, commentLifetime, concentrated, type Comment, type CommentPressure } from "../node/comment.ts";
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

/** @spec Only keep_domain records a review. Ordinary comment_node advice never restarts the clock.
 * @link docs/personal/weave.md#扫描与触发
 * @case tests/weave.test.ts
 */
export function lastPlacementReview(topic: TopicResource, comments: readonly Comment[], now: number) {
  const since = topic.status.move?.since;
  if (!since) return;
  return comments.findLast(c => c.purpose === "move" && c.targetVersion && c.at >= since
    && Date.parse(c.at) <= now && Date.parse(c.at) > now - commentLifetime
    && (c.author.kind === "legacy" || c.author.kind === "agent" && c.author.role === "Weave")
    && c.id === commentId(topic.metadata.uid, c.author, "keep:" + c.targetVersion));
}

export function placementReviewDueAt(topic: TopicResource, lastReview?: Comment): string | undefined {
  const move = topic.status.move;
  if (!move?.since || topic.metadata.deletionTimestamp) return;
  const due = Date.parse(move.since) + PLACEMENT_REVIEW_DELAY_MS;
  if (!lastReview) return new Date(due).toISOString();
  if (lastReview.targetVersion !== candidateVersion(topic)) return new Date(Math.max(due, Date.parse(lastReview.at))).toISOString();
  return new Date(Math.max(Date.parse(move.since), Date.parse(lastReview.at)) + PLACEMENT_REVIEW_DELAY_MS).toISOString();
}
export interface PlacementCandidate {
  topic: TopicResource;
  priority: "low" | "normal" | "high";
  since: string;
  comments?: CommentPressure;
  workload?: boolean;
}

/** Scheduled scans combine attachment age with recent advice. A move starts a new edge.
 * @link docs/personal/comment.md#复核紧急度
 * @case tests/weave.test.ts
 */
export function placementCandidate(topic: TopicResource, now: number, interval: number, comments?: CommentPressure, lastReview?: Comment, burst?: string): PlacementCandidate | undefined {
  if (topic.metadata.deletionTimestamp || topic.spec.default || !topic.status.move || separationCoolingDown(topic, now)) return;
  const periodic = placementReviewDueAt(topic, lastReview);
  const workload = !!burst && burst > (lastReview?.at ?? topic.status.move.since ?? "") && Date.parse(burst) <= now;
  const since = [comments?.since, periodic, workload ? burst : undefined].filter((at): at is string => !!at && Date.parse(at) <= now).sort()[0];
  if (!since) return;
  const age = now - Date.parse(since);
  const ready = workload || !!comments?.matching || !!periodic && Date.parse(periodic) <= now;
  const high = age >= (ready ? interval : 2 * interval) || !!comments && concentrated(comments, now, interval);
  return { topic, since, comments, ...(workload && { workload: true }), priority: high || workload ? "high" : ready || age >= interval ? "normal" : "low" };
}

export function selectPlacement(topics: readonly TopicResource[], now: number, interval: number,
  pressures: ReadonlyMap<string, CommentPressure> = new Map(), reviews: ReadonlyMap<string, Comment> = new Map(), bursts: ReadonlyMap<string, string> = new Map()) {
  const candidates = topics.map(topic => placementCandidate(topic, now, interval, pressures.get(topic.metadata.uid), reviews.get(topic.metadata.uid), bursts.get(topic.metadata.uid))).filter(c => !!c);
  const rank = { high: 0, normal: 1, low: 2 };
  return candidates.sort((a, b) => rank[a.priority] - rank[b.priority] || a.since.localeCompare(b.since)
    || (b.comments?.count ?? 0) - (a.comments?.count ?? 0) || a.topic.metadata.uid.localeCompare(b.topic.metadata.uid))[0];
}

/** @why Review receipts depend on the candidate-view contract as well as Topic understanding.
 * Changing this contract invalidates old checks once, without repeatedly resetting scan progress.
 * @case tests/weave.test.ts
 */
const REVIEW_CONTRACT = "topic-fs-v4";
// Keep the empty slots in the v4 digest so existing reviews of unchanged Topics stay valid.
export function candidateVersion(topic: TopicResource) {
  return createHash("sha256").update(JSON.stringify([REVIEW_CONTRACT, topic.spec.name, summaryVersion(topic), topic.status.organization,
    [topic.status.move?.parentRef.uid, topic.status.move?.since, topic.status.move?.reason, null, null], null])).digest("hex");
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
      move: topic.status.move && attachment(topic.status.move), summaryUid: content?.summaryUid, summaryNote: previewNoteReference(content?.summaryNote), summaryNotes: previewSummaryParts(content?.summaryNotes, 1200),
      lastInputAt: topic.status.lastInputAt, organization: topic.status.organization };
  }, 0, limit);
}
