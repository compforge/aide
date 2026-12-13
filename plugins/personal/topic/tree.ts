import { attachment } from "../node/move.ts";
import { createInferredTopic } from "./names.ts";
import { createHash, randomUUID } from "node:crypto";
import type { ResourceClient, ResourceReader, ResourceRef } from "@compforge/aide-plugin";
import { TOPIC_TYPE, initialTopicName, type TopicResource, type TopicSpec, type TopicStatus } from "./model.ts";
import { digest } from "../identity.ts";

/** @spec Only parentRef stores hierarchy. Grouping preserves current Input ownership; explicit material moves change status.topic.
 * @link docs/personal/topic.md
 */
export function topicPath(all: readonly TopicResource[], leaf: TopicResource, throughUid?: string): TopicResource[] {
  const path: TopicResource[] = [];
  let current: TopicResource | undefined = leaf;
  while (current) {
    if (current.metadata.deletionTimestamp || path.some(t => t.metadata.uid === current!.metadata.uid)) throw new Error("Topic path unavailable");
    path.push(current);
    const parent: TopicSpec["parentRef"] = current.status.move?.parentRef;
    if (!parent || current.metadata.uid === throughUid) break;
    current = all.find(t => t.metadata.uid === parent.uid && t.metadata.name === parent.name);
    if (!current) throw new Error("Topic parent no longer exists");
  }
  return path;
}
/**
 * @spec Read only descendants reached through the parent index; unrelated Topic trees are never loaded.
 * @why 拓扑排序：按父子依赖逐层广度优先遍历，父节点先于子节点，无需加载全局 Topic。
 * @case tests/topic-tree.test.ts
 * @link docs/personal/chief.md#接纳与连续执行
 */
export function topicSubtree(root: TopicResource, children: (parent: TopicResource) => readonly TopicResource[]): TopicResource[] {
  if (root.metadata.deletionTimestamp) return [];
  const topics = [root], seen = new Set([root.metadata.uid]);
  for (let index = 0; index < topics.length; index++) {
    for (const child of children(topics[index]!)) {
      if (child.metadata.deletionTimestamp || seen.has(child.metadata.uid)) continue;
      seen.add(child.metadata.uid);
      topics.push(child);
    }
  }
  return topics;
}

export function readChildren(resources: ResourceReader, parent: TopicResource) {
  return resources.list<TopicSpec, TopicStatus>(TOPIC_TYPE, {
    namespace: parent.metadata.namespace, matchIndex: { name: "parent", value: parent.metadata.uid },
  });
}

/** Async Resource API traversal in parent-first order. */
export async function readTopicSubtree(resources: ResourceReader, ref: ResourceRef,
  children = (parent: TopicResource) => readChildren(resources, parent)): Promise<TopicResource[]> {
  const root = await resources.get<TopicSpec, TopicStatus>(ref);
  if (!root || root.metadata.deletionTimestamp) return [];
  const topics = [root], seen = new Set([root.metadata.uid]);
  for (let index = 0; index < topics.length; index++) {
    const parent = topics[index]!;
    for (const child of await children(parent)) {
      if (child.metadata.deletionTimestamp || seen.has(child.metadata.uid)) continue;
      seen.add(child.metadata.uid);
      topics.push(child);
    }
  }
  return topics;
}

/** Reclamation depends on knowledge. Weave also considers the current parent relationship. */
export const summaryVersion = (topic: TopicResource): string =>
  createHash("sha256").update(topic.status.summaryRevision ?? "").digest("hex");
export const knowledgeVersion = (topic: TopicResource, notes: readonly import("../note/model.ts").Note[] = []): string =>
  createHash("sha256").update(JSON.stringify([topic.status.summaryRevision ?? "", notes.map(n => [n.uid, n.version])])).digest("hex");

export function understandingVersion(topic: TopicResource, notes: readonly import("../note/model.ts").Note[] = []) {
  const knowledge = knowledgeVersion(topic, notes);
  const move = topic.status.move;
  return digest([knowledge, move?.parentRef.uid, move && attachment(move)]);
}

/** @spec Source identity is reusable; Topic identity is new after expiry. Uniqueness is checked in the storage transaction.
 * @spec A source name initializes a new Topic; Address discovery separately tracks inherited group names.
 * @case tests/route.test.ts
 * @link docs/personal/topic.md#topiclocator-能力
 */
export async function ensureSourceTopic(resources: ResourceClient, key: string, text: string, name?: string): Promise<TopicResource> {
  const find = async () => (await resources.list<TopicSpec, TopicStatus>(TOPIC_TYPE, { matchIndex: { name: "primaryKey", value: key } }))[0];
  const current = await find();
  if (current) return current;
  const id = randomUUID();
  try {
    return await createInferredTopic(resources, { name: digest(id), spec: { id, topicKey: key, primary: true, name: initialTopicName(name?.trim() || text) },
      status: { receipts: [] } });
  } catch (error) {
    if (!String(error).includes("Topic key already exists")) throw error;
    const created = await find();
    if (!created) throw error;
    return created;
  }
}
