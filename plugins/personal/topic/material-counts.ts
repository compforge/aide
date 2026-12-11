import { readTopicSubtree } from "./tree.ts";
import { resourceRef } from "../input/state.ts";
import type { ResourceReader } from "@compforge/aide-plugin";
import { INPUT_TYPE } from "../input/model.ts";
import { NOTE_TYPE } from "../note/model.ts";
import { ONGOING_TYPE } from "../ongoing/model.ts";
import { ROUTINE_TYPE } from "../routine/model.ts";
import { TASK_TYPE } from "../task/model.ts";
import type { TopicResource } from "./model.ts";

export interface TopicMaterialCounts {
  uid: string;
  directInputCount: number;
  directNoteCount: number;
  directWorkCount: number;
  subtreeInputCount: number;
  subtreeNoteCount: number;
  subtreeWorkCount: number;
}

/** @spec Aggregate current ownership bottom-up over a live parent-first tree, including the selected node.
 * @why Business Inputs, ordinary Topic Notes and retained Work measure different things. Reading their indexes avoids loading bodies.
 * @link docs/personal/secretary.md#容量与维护请求
 */
export async function topicMaterialCounts(reader: ResourceReader, topics: readonly TopicResource[]) {
  const counts = new Map<string, TopicMaterialCounts>();
  if (!topics.length) return counts;
  const values = topics.map(t => t.metadata.uid), namespace = topics[0]!.metadata.namespace;
  const [inputs, notes, tasks, routines, ongoing] = await Promise.all([
    reader.countByIndex(INPUT_TYPE, { namespace, values, name: "businessTopic" }),
    reader.countByIndex(NOTE_TYPE, { namespace, values, name: "recentSubject" }),
    reader.countByIndex(TASK_TYPE, { namespace, values, name: "liveTopic" }),
    reader.countByIndex(ROUTINE_TYPE, { namespace, values, name: "maintenance" }),
    reader.countByIndex(ONGOING_TYPE, { namespace, values, name: "liveTopic" }),
  ]);
  for (const uid of values) {
    const directInputCount = inputs[uid] ?? 0, directNoteCount = notes[uid] ?? 0;
    const directWorkCount = (tasks[uid] ?? 0) + (routines[uid] ?? 0) + (ongoing[uid] ?? 0);
    counts.set(uid, { uid, directInputCount, directNoteCount, directWorkCount,
      subtreeInputCount: directInputCount, subtreeNoteCount: directNoteCount, subtreeWorkCount: directWorkCount });
  }
  for (const topic of topics.toReversed()) {
    const parent = topic.status.move?.parentRef && counts.get(topic.status.move?.parentRef.uid);
    if (!parent) continue;
    const own = counts.get(topic.metadata.uid)!;
    parent.subtreeInputCount += own.subtreeInputCount;
    parent.subtreeNoteCount += own.subtreeNoteCount;
    parent.subtreeWorkCount += own.subtreeWorkCount;
  }
  return counts;
}

export async function readTopicMaterialCounts(reader: ResourceReader, topic: TopicResource) {
  const tree = await readTopicSubtree(reader, resourceRef(topic));
  return (await topicMaterialCounts(reader, tree)).get(topic.metadata.uid);
}
