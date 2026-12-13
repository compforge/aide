import { commentsFor, discussionPreview } from "../../plugins/personal/node/comment.ts";
import { topicName } from "../../plugins/personal/topic/model.ts";
import { ownerSummary } from "../../plugins/personal/note/summary.ts";
import { notes } from "../../plugins/personal/note/query.ts";
import type { TopicStore } from "../../plugins/personal/topic/store.ts";
export { browseTopicNotes } from "../../plugins/personal/topic/notes.ts";

/** @spec Summary and recent Notes are independent indexed reads; neither projects dialogue or execution history. */
export function topicSummary(store: TopicStore, id: string) {
  const topic = store.resource(id);
  if (!topic) return { uid: undefined, summary: "", summaryNotes: [], summaryNote: undefined };
  return { ...ownerSummary(store.resources, topic), uid: topic.metadata.uid, title: topicName(topic),
    discussion: discussionPreview(commentsFor(store.resources, topic.metadata.uid)) };
}
export function topicRecent(store: TopicStore, id: string) {
  const topic = store.resource(id);
  return topic ? notes(store.resources, topic.metadata.uid, "subject") : [];
}
