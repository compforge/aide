import { randomUUID } from "node:crypto";
import { digest } from "../identity.ts";
import { TOPIC_TYPE, changedTree, type TopicResource, type TopicSpec, type TopicStatus } from "./model.ts";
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
async function activeDomain(resources: ResourceClient, actor: TopicResource) {
  const root = await resources.get<TopicSpec, TopicStatus>(resourceRef(actor));
  if (!root || !isDomainTopic(root) || !root.status.execution || root.status.execution.id !== actor.status.execution?.id)
    throw new Error("Organization requires the active domain Chief");
  return root;
}

/** @spec Split one sustained subject at a time. The source keeps its fallback and all original receipts.
 * @why The organization writer and the parent are checked again in the creation transaction.
 * @link docs/personal/topic.md#从已有材料组织出新主题
 * @case tests/route.test.ts
 */
export async function splitTopic(resources: ResourceClient, actor: TopicResource,
  args: { uid: string; version: string; name: string; reason: string }) {
  const root = await activeDomain(resources, actor);
  const parent = await readTopicInScope(resources, root, args.uid);
  if (!parent) throw new Error("Split Topic is outside this domain");
  const name = args.name.trim();
  if (!name) throw new Error("A split Topic needs a name");
  const reason = ParentRationaleSchema.parse(args.reason);
  const at = new Date().toISOString(), id = randomUUID(), parentRef = resourceRef(parent);
  const organization = OrganizationSchema.parse({ at, reason, actorUid: root.metadata.uid, executionId: root.status.execution!.id,
    reviewedVersion: args.version, toUid: parent.metadata.uid });
  await commitStatus(resources, [
    { operation: "patchStatus", resource: root, patch: changedTree(root.status, at) },
    { operation: "create", type: TOPIC_TYPE, name: digest(id),
      spec: { id, name, parentRef, ...(parent.spec.topicKey && { topicKey: parent.spec.topicKey, primary: false }) },
      status: { receipts: [], organization, move: { parentRef, reason } } },
  ]);
  return (await resources.get<TopicSpec, TopicStatus>({ ...TOPIC_TYPE, namespace: "v1", name: digest(id) }))!;
}

export async function moveTopicWithinDomain(resources: ResourceClient, actor: TopicResource,
  args: { uid: string; parentUid: string; version: string; reason: string }) {
  const root = await activeDomain(resources, actor);
  const [topic, target] = await Promise.all([readTopicInScope(resources, root, args.uid), readTopicInScope(resources, root, args.parentUid)]);
  if (!topic?.status.move?.parentRef || topic.metadata.uid === root.metadata.uid || !target)
    throw new Error("Move a child Topic to another parent within this domain");
  if (understandingVersion(topic, await readNotes(resources, topic.metadata.uid, "subject")) !== args.version)
    throw new Error("Topic understanding changed; read again");
  if (topic.status.move?.parentRef.uid === target.metadata.uid) return topic;
  const reason = ParentRationaleSchema.parse(args.reason);
  const at = new Date().toISOString();
  const organization = OrganizationSchema.parse({ at, reason, actorUid: root.metadata.uid, executionId: root.status.execution!.id,
    reviewedVersion: args.version, fromUid: topic.status.move?.parentRef.uid, toUid: target.metadata.uid });
  await commitStatus(resources, [
    { operation: "patchStatus", resource: root, patch: changedTree(root.status, at) },
    { operation: "replace", resource: topic, spec: topic.spec,
      status: { ...topic.status, organization, move: { ...topic.status.move, parentRef: resourceRef(target), reason } } },
  ]);
  return (await resources.get<TopicSpec, TopicStatus>(resourceRef(topic)))!;
}
export async function moveMaterial(resources: ResourceClient, actor: TopicResource, args: { kind: "Input" | "Task" | "Routine"; id: string; topicUid: string; reason: string }) {
  const { root, topics } = await scope(resources, actor);
  const target = topics.find(t => t.metadata.uid === args.topicUid);
  if (!target) throw new Error("Target Topic is outside this root");
  const type = args.kind === "Input" ? INPUT_TYPE : DELEGATED_WORK_TYPES.find(t => t.kind === args.kind)!;
  const material = await resources.get<InputSpec | WorkResource["spec"], InputStatus | WorkResource["status"]>({ ...type, namespace: "v1", name: args.id });
  const owner = args.kind === "Input" ? (material?.status as InputStatus | undefined)?.topic : (material?.status as WorkResource["status"] | undefined)?.move?.parentRef;
  if (!material || !owner || material.metadata.deletionTimestamp || !topics.some(t => t.metadata.uid === owner.uid))
    throw new Error("Material is outside this root");
  if (args.kind !== "Input") {
    const work = material as WorkResource;
    const reason = ParentRationaleSchema.parse(args.reason);
    if (owner.uid === target.metadata.uid && work.status.move?.reason === reason) return work;
    const at = new Date().toISOString();
    const organization = OrganizationSchema.parse({ at, reason, actorUid: root.metadata.uid, executionId: root.status.execution!.id,
      fromUid: owner.uid, toUid: target.metadata.uid });
    await commitStatus(resources, [{ operation: "replace", resource: work, spec: work.spec,
      status: { ...work.status, move: { ...work.status.move, parentRef: resourceRef(target), reason }, organization } }]);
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
