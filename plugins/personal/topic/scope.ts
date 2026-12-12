import type { ResourceReader, ResourceRef, ResourceValidationContext } from "@compforge/aide-plugin";
import { isRootTopic, isProcessingRoot } from "./boundary.ts";
import { TOPIC_TYPE, type TopicResource, type TopicSpec, type TopicStatus } from "./model.ts";
import { readChildren, readTopicSubtree, topicSubtree } from "./tree.ts";

/** @spec An independent Topic handles its own material and descendants up to the next independent Topic.
 * @why All direct children of the global root are independent today, so root intake needs no domain scan.
 * @link docs/personal/topic.md
 */
export function processingScope(owner: TopicResource, children: (parent: TopicResource) => readonly TopicResource[]) {
  return topicSubtree(owner, parent => isRootTopic(parent) ? [] : children(parent).filter(child => !isProcessingRoot(child)));
}

export function domainTopics(context: ResourceValidationContext, chief: TopicResource) {
  return processingScope(chief, parent => context.list<TopicSpec, TopicStatus>(TOPIC_TYPE,
    { matchIndex: { name: "parent", value: parent.metadata.uid } }));
}

export function readProcessingScope(resources: ResourceReader, owner: ResourceRef) {
  return readTopicSubtree(resources, owner, async parent =>
    isRootTopic(parent) ? [] : (await readChildren(resources, parent)).filter(child => !isProcessingRoot(child)));
}

/** Resolve wakeups by UID-pinned parent references, without discovering unrelated roots. */
export async function readProcessingOwner(resources: ResourceReader, ref: ResourceRef): Promise<TopicResource | undefined> {
  let topic = await resources.get<TopicSpec, TopicStatus>(ref);
  if (topic?.metadata.deletionTimestamp) return;
  const seen = new Set<string>();
  while (topic) {
    if (topic.metadata.deletionTimestamp || seen.has(topic.metadata.uid)) throw new Error("Topic path unavailable");
    seen.add(topic.metadata.uid);
    if (!topic.status.move?.parentRef || isProcessingRoot(topic)) return topic;
    topic = await resources.get<TopicSpec, TopicStatus>(topic.status.move?.parentRef);
    if (!topic) throw new Error("Topic parent no longer exists");
  }
}
/** @spec A single-target scope check follows only UID-pinned ancestors, never discovers the tree. */
export async function readTopicInScope(resources: ResourceReader, owner: TopicResource, uid = owner.metadata.uid): Promise<TopicResource | undefined> {
  const target = uid === owner.metadata.uid ? owner
    : (await resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { limit: 1, matchIndex: { name: "uid", value: uid } })).items[0];
  let current = target;
  const seen = new Set<string>();
  while (current && !current.metadata.deletionTimestamp && !seen.has(current.metadata.uid)) {
    if (current.metadata.uid === owner.metadata.uid) return target;
    seen.add(current.metadata.uid);
    current = current.status.move?.parentRef && !isProcessingRoot(current) ? await resources.get<TopicSpec, TopicStatus>(current.status.move?.parentRef) : undefined;
  }
}
