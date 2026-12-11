import { fsChildNameIndex, type ResourceClient, type ResourceValidationContext } from "@compforge/aide-plugin";
import { topicName, TOPIC_TYPE, type TopicResource, type TopicSpec, type TopicStatus } from "./model.ts";

const conflict = "Topic name already exists under this parent";

/** @spec A live Topic claims its effective name when created, renamed or reparented. Existing collisions may drain in place.
 * @link docs/personal/topic.md#aide-fs-中的-personal-目录
 * @case tests/topic-ownership.test.ts
 */
export function validateTopicName(current: TopicResource, context: ResourceValidationContext, previous?: TopicResource) {
  const parent = current.status.move?.parentRef;
  if (!parent || current.metadata.deletionTimestamp) return;
  const name = topicName(current);
  if (previous?.status.move?.parentRef.uid === parent.uid && topicName(previous) === name) return;
  const siblings = context.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { namespace: current.metadata.namespace,
    matchIndex: fsChildNameIndex(parent, name), limit: 1 });
  if (siblings.items.length) throw new Error(`${conflict}: ${JSON.stringify(name)}`);
}

export const isTopicNameConflict = (error: unknown) => String(error).includes(conflict);

/** Inferred titles can repeat across independent sources. Only the later writer picks a numbered name. */
export async function createInferredTopic(resources: ResourceClient, init: { name: string; spec: TopicSpec; status: TopicStatus }): Promise<TopicResource> {
  const base = init.spec.name || init.spec.id || init.name;
  for (let number = 1; ; number++) {
    const spec = number === 1 ? init.spec : { ...init.spec, name: `${base} (${number})` };
    try { return await resources.create(TOPIC_TYPE, { ...init, spec }); }
    catch (error) { if (!isTopicNameConflict(error)) throw error; }
  }
}
