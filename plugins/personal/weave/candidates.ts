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

/** @why Review receipts depend on the candidate-view contract as well as Topic understanding.
 * Changing this contract invalidates old checks once, without repeatedly resetting scan progress.
 * @case tests/weave.test.ts
 */
const REVIEW_CONTRACT = "topic-fs-v4";
export function candidateVersion(topic: TopicResource) {
  return createHash("sha256").update(JSON.stringify([REVIEW_CONTRACT, topic.spec.name, summaryVersion(topic), topic.status.organization,
    topic.spec.parentRef?.uid, topic.status.parent, topic.status.placements?.[topic.metadata.uid]?.fingerprint])).digest("hex");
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
      parent: topic.status.parent, placementReview: topic.status.placements?.[topic.metadata.uid], summaryUid: content?.summaryUid, summaryNote: previewNoteReference(content?.summaryNote), summaryNotes: previewSummaryParts(content?.summaryNotes, 1200),
      lastInputAt: topic.status.lastInputAt, organization: topic.status.organization };
  }, 0, limit);
}
