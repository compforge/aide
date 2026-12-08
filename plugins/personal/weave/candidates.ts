import { previewSummaryParts } from "../note/summary.ts";
import { isDomainTopic } from "../topic/boundary.ts";
import { previewNoteReference, type NoteReference } from "../note/model.ts";
import type { TopicPersons } from "../topic/persons.ts";
import { createHash } from "node:crypto";
import type { TopicResource } from "../topic/model.ts";
import { summaryVersion } from "../topic/tree.ts";
import { topicPage } from "../background.ts";

export function weaveCandidates(topics: readonly TopicResource[]) {
  return topics.filter(t => !t.metadata.deletionTimestamp && isDomainTopic(t) && !t.spec.default)
    .sort((a, b) => (a.status.lastInputAt ?? a.metadata.creationTimestamp).localeCompare(b.status.lastInputAt ?? b.metadata.creationTimestamp) || a.metadata.uid.localeCompare(b.metadata.uid));
}
/** @why Review receipts depend on the candidate-view contract as well as Topic understanding.
 * Changing this contract invalidates old checks once, without repeatedly resetting scan progress.
 * @case tests/weave.test.ts
 */
const REVIEW_CONTRACT = "root-catalog-v3";
export function candidateVersion(topic: TopicResource) {
  return createHash("sha256").update(JSON.stringify([REVIEW_CONTRACT, topic.spec.name, summaryVersion(topic), topic.status.organization])).digest("hex");
}
/** @spec Discovery pages expose no grouping version; read_topic supplies the reviewed Note-inclusive version.
 * @case tests/weave.test.ts
 * @spec Scan progress measures the actual bounded snapshot supplied to inference, never the requested page size.
 * @link docs/personal/weave.md
 */
export function candidatePage(roots: readonly TopicResource[], offset: number, limit: number, persons?: (topic: TopicResource) => TopicPersons, summary: (topic: TopicResource) => string = () => "", references?: (topic: TopicResource) => readonly NoteReference[] | undefined) {
  return topicPage(roots, t => { const parts = references?.(t);
    const note = parts?.length === 1 ? parts[0] : undefined;
    return { uid: t.metadata.uid, name: t.spec.name?.slice(0, 200), summary: summary(t).slice(0, 1200), summaryUid: note?.uid, summaryNote: previewNoteReference(note), summaryNotes: previewSummaryParts(parts, 1200),
    ...(persons ? { persons: persons(t) } : {}), lastInputAt: t.status.lastInputAt, organization: t.status.organization }; }, offset, limit);
}

/** @spec Search counts describe matching roots, independently of the global catalog and pending review batch.
 * @case tests/weave.test.ts
 */
export function searchRootTopics(roots: readonly TopicResource[], query: string | undefined, offset: number, limit: number, persons?: (topic: TopicResource) => TopicPersons, summary: (topic: TopicResource) => string = () => "", references?: (topic: TopicResource) => readonly NoteReference[] | undefined) {
  const matching = roots.filter(t => !query || [t.spec.name, summary(t)].join(" ").toLowerCase().includes(query.toLowerCase()));
  const { total: matchingRootCount, ...page } = candidatePage(matching, offset, limit, persons, summary, references);
  return { rootCount: roots.length, matchingRootCount, query: query ?? null, ...page };
}
