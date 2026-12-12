import { ResourceVersionConflict, type ResourceReader, type ResourceValidationContext } from "@compforge/aide-plugin";
import { INPUT_TYPE } from "./model.ts";
import type { TopicResource } from "../topic/model.ts";

/** @spec A retained business Input connects its sender and source to its current Topic. Mentions and recipients do not count.
 * @why Moving an Input or regrouping Topics changes participation without rewriting historical delivery receipts.
 * @link docs/personal/secretary.md#摘要复核
 * @case tests/summary-review.test.ts
 */
export const summaryParticipationKey = (topicUid: string, ownerUid: string) => JSON.stringify([topicUid, ownerUid]);

export async function participatingProfiles(reader: ResourceReader, topics: readonly TopicResource[], ownerUids: readonly string[]) {
  if (!topics.length || !ownerUids.length) return new Set<string>();
  const keys = new Map(ownerUids.map(uid => [uid, topics.map(t => summaryParticipationKey(t.metadata.uid, uid))]));
  const counts = await reader.countByIndex(INPUT_TYPE, {
    namespace: "v1", name: "summaryParticipation", values: [...keys.values()].flat(),
  });
  return new Set([...keys].filter(([, values]) => values.some(key => counts[key])).map(([uid]) => uid));
}

export function requireParticipation(context: ResourceValidationContext, topics: readonly TopicResource[], uid: string) {
  if (!topics.some(t => context.page(INPUT_TYPE, { limit: 1, matchIndex: {
    name: "summaryParticipation", value: summaryParticipationKey(t.metadata.uid, uid),
  } }).items.length)) throw new ResourceVersionConflict("Shared Summary requires domain participation");
}
