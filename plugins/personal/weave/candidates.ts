import { createHash } from "node:crypto";
import { fsUidSegment, type ResourceValidationContext } from "@compforge/aide-plugin";
import { previewNoteReference } from "../note/model.ts";
import { previewSummaryParts, summaryText, type summaryContent } from "../note/summary.ts";
import { TOPIC_TYPE, type TopicResource, type TopicSpec, type TopicStatus } from "../topic/model.ts";
import { summaryVersion } from "../topic/tree.ts";
import { topicPage } from "../background.ts";

function domainEntry(topic: TopicResource) {
  return { uid: topic.metadata.uid, name: (topic.spec.name ?? topic.spec.id).slice(0, 200),
    path: "/topics/" + fsUidSegment(topic.metadata.uid) };
}

/** @why Review receipts depend on the candidate-view contract as well as Topic understanding.
 * Changing this contract invalidates old checks once, without repeatedly resetting scan progress.
 * @case tests/weave.test.ts
 */
const REVIEW_CONTRACT = "topic-fs-v1";
export function candidateVersion(topic: TopicResource) {
  return createHash("sha256").update(JSON.stringify([REVIEW_CONTRACT, topic.spec.name, summaryVersion(topic), topic.status.organization])).digest("hex");
}
/** @spec Discovery pages expose no grouping version; read_topic supplies the reviewed Note-inclusive version.
 * @case tests/weave.test.ts
 * @spec Scan progress measures the actual bounded snapshot supplied to inference, never the requested page size.
 * @link docs/personal/weave.md
 */
export function candidatePage(topics: readonly TopicResource[], limit: number, summary: (topic: TopicResource) => ReturnType<typeof summaryContent> | undefined) {
  return topicPage(topics, topic => {
    const content = summary(topic);
    return { ...domainEntry(topic), summary: content?.summary.slice(0, 1200) ?? "",
      summaryUid: content?.summaryUid, summaryNote: previewNoteReference(content?.summaryNote), summaryNotes: previewSummaryParts(content?.summaryNotes, 1200),
      lastInputAt: topic.status.lastInputAt, organization: topic.status.organization };
  }, 0, limit);
}

/** @spec Each search inspects one indexed page, including when it has no matches.
 * @case tests/weave.test.ts
 */
export function searchDomains(resources: Pick<ResourceValidationContext, "page">, query: string, limit: number, after?: string) {
  const term = query.trim().toLowerCase();
  if (!term) throw new Error("Enter a keyword or browse /topics with ls_nodes");
  const page = resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, {
    matchIndex: { name: "weaveRoot", value: "root" }, limit, continue: after, consistency: "live",
  });
  const items = page.items.filter(topic => (topic.spec.name ?? topic.spec.id).toLowerCase().includes(term)
    || summaryText(resources, topic).toLowerCase().includes(term)).map(domainEntry);
  return { items, scanned: page.items.length, next: page.metadata.continue || null };
}
