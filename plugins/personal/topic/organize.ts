import { changedTree, type TopicResource, type TopicSpec, type TopicStatus } from "./model.ts";
import { externalInput } from "./activity.ts";
import { isDomainTopic } from "./boundary.ts";
import { commitStatus } from "../status.ts";
import { OrganizationSchema, ParentRationaleSchema } from "./ref.ts";
import type { ResourceClient } from "@compforge/aide-plugin";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";
import { resourceRef } from "../input/state.ts";
import { DELEGATED_WORK_TYPES, type WorkResource } from "../work/resources.ts";
import { readProcessingScope, readTopicInScope } from "./scope.ts";
import { understandingVersion } from "./tree.ts";
import { readNotes } from "../note/query.ts";

/** @spec Chief reorganizes only its current tree. Transaction validators check current ancestry and active execution.
 * @why Only changed resources are written; current dependency checks protect responsibility handoff without whole-tree fences.
 * @link docs/personal/topic.md#归属调整与责任交接
 * @case tests/topic-ownership.test.ts
 */
async function scope(resources: ResourceClient, actor: TopicResource) {
  const topics = await readProcessingScope(resources, resourceRef(actor));
  const root = topics[0];
  if (!root || !isDomainTopic(root) || !root.status.execution || root.status.execution.id !== actor.status.execution?.id)
    throw new Error("Organization requires the active domain Chief");
  return { root, topics };
}
export async function moveTopicWithinDomain(resources: ResourceClient, actor: TopicResource,
  args: { uid: string; parentUid: string; version: string; reason: string }) {
  const root = await resources.get<TopicSpec, TopicStatus>(resourceRef(actor));
  if (!root || !isDomainTopic(root) || !root.status.execution || root.status.execution.id !== actor.status.execution?.id)
    throw new Error("Organization requires the active domain Chief");
  const [topic, target] = await Promise.all([readTopicInScope(resources, root, args.uid), readTopicInScope(resources, root, args.parentUid)]);
  if (!topic?.spec.parentRef || topic.metadata.uid === root.metadata.uid || !target)
    throw new Error("Move a child Topic to another parent within this domain");
  if (understandingVersion(topic, await readNotes(resources, topic.metadata.uid, "subject")) !== args.version)
    throw new Error("Topic understanding changed; read again");
  if (topic.spec.parentRef.uid === target.metadata.uid) return topic;
  const reason = ParentRationaleSchema.parse(args.reason);
  const at = new Date().toISOString();
  const organization = OrganizationSchema.parse({ at, reason, actorUid: root.metadata.uid, executionId: root.status.execution.id,
    reviewedVersion: args.version, fromUid: topic.spec.parentRef.uid, toUid: target.metadata.uid });
  await commitStatus(resources, [
    { operation: "patchStatus", resource: root, patch: changedTree(root.status, at) },
    { operation: "replace", resource: topic, spec: { ...topic.spec, parentRef: resourceRef(target) },
      status: { ...topic.status, organization, parent: { reason } } },
  ]);
  return (await resources.get<TopicSpec, TopicStatus>(resourceRef(topic)))!;
}
export async function moveMaterial(resources: ResourceClient, actor: TopicResource, args: { kind: "Input" | "Task" | "Routine"; id: string; topicUid: string; reason: string }) {
  const { root, topics } = await scope(resources, actor);
  const target = topics.find(t => t.metadata.uid === args.topicUid);
  if (!target) throw new Error("Target Topic is outside this root");
  const type = args.kind === "Input" ? INPUT_TYPE : DELEGATED_WORK_TYPES.find(t => t.kind === args.kind)!;
  const material = await resources.get<InputSpec | WorkResource["spec"], InputStatus | WorkResource["status"]>({ ...type, namespace: "v1", name: args.id });
  const owner = args.kind === "Input" ? (material?.status as InputStatus | undefined)?.topic : (material?.spec as WorkResource["spec"] | undefined)?.parentRef;
  if (!material || !owner || material.metadata.deletionTimestamp || !topics.some(t => t.metadata.uid === owner.uid))
    throw new Error("Material is outside this root");
  if (args.kind !== "Input") {
    const work = material as WorkResource;
    const reason = ParentRationaleSchema.parse(args.reason);
    if (owner.uid === target.metadata.uid && work.status.parent?.reason === reason) return work;
    const at = new Date().toISOString();
    const organization = OrganizationSchema.parse({ at, reason, actorUid: root.metadata.uid, executionId: root.status.execution!.id,
      fromUid: owner.uid, toUid: target.metadata.uid });
    const moved = owner.uid !== target.metadata.uid;
    const completion = work.status.completion;
    await commitStatus(resources, [{ operation: "replace", resource: work, spec: { ...work.spec, parentRef: resourceRef(target) },
      status: { ...work.status, parent: { ...work.status.parent, reason }, organization,
        ...(moved && completion?.observedGeneration === work.metadata.generation && { completion: { ...completion, observedGeneration: work.metadata.generation + 1 } }) } }]);
    return (await resources.get<WorkResource["spec"], WorkResource["status"]>(resourceRef(work)))!;
  }
  if (owner.uid === target.metadata.uid) return material;
  const organization = OrganizationSchema.parse({ at: new Date().toISOString(), reason: args.reason, actorUid: root.metadata.uid, executionId: root.status.execution!.id,
    fromUid: owner.uid, toUid: target.metadata.uid });
  const assessment = (material.status as InputStatus).assess;
  const { topic: _assignee, ...unassigned } = assessment ?? {};
  await commitStatus(resources, [
    { operation: "patchStatus", resource: material, patch: { topic: resourceRef(target), organization,
      ...(assessment && !assessment.executionId && !assessment.completedAt ? { assess: unassigned } : {}) } },
    ...(externalInput(material.spec as InputSpec) ? [{ operation: "patchStatus" as const, resource: target,
      patch: { lastInputAt: [target.status.lastInputAt ?? "", material.metadata.creationTimestamp].sort().at(-1)! } }] : []),
  ]);
  return (await resources.get<InputSpec | WorkResource["spec"], InputStatus | WorkResource["status"]>(resourceRef(material)))!;
}
