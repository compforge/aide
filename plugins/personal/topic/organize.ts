import { changedTree } from "./model.ts";
import { externalInput } from "./activity.ts";
import { ensureGateTopic } from "./root.ts";
import { isDomainTopic } from "./boundary.ts";
import { commitStatus } from "../status.ts";
import { ORGANIZATION_COOLDOWN_MS } from "../weave/config.ts";
import { OrganizationSchema, ParentRationaleSchema } from "./ref.ts";
import { z } from "zod";
import type { ResourceClient } from "@compforge/aide-plugin";
import { digest } from "../identity.ts";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";
import { resourceRef } from "../input/state.ts";
import { DELEGATED_WORK_TYPES, type WorkResource } from "../work/resources.ts";
import { TOPIC_TYPE, type TopicResource } from "./model.ts";
import { readTopicSubtree, topicPath } from "./tree.ts";
import { readProcessingScope } from "./scope.ts";

const reasonSchema = z.string().trim().min(1).max(2000);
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
export async function createChildTopic(resources: ResourceClient, actor: TopicResource, args: { parentUid?: string; name: string; reason: string; parentRationale?: string }, callId: string) {
  const { root, topics } = await scope(resources, actor);
  const parent = topics.find(t => t.metadata.uid === (args.parentUid ?? root.metadata.uid));
  if (!parent) throw new Error("Child parent is unavailable");
  const id = `chief-${digest([root.metadata.uid, root.status.execution!.id, callId])}`, name = digest(id);
  const existing = await resources.get<TopicResource["spec"], TopicResource["status"]>({ ...TOPIC_TYPE, namespace: "v1", name });
  if (existing) {
    if (!topics.some(t => t.metadata.uid === existing.metadata.uid)) throw new Error("Created Topic has moved; reread the tree");
    return existing;
  }
  const parentRationale = ParentRationaleSchema.optional().parse(args.parentRationale);
  const organization = OrganizationSchema.parse({ at: new Date().toISOString(), reason: args.reason, actorUid: root.metadata.uid, executionId: root.status.execution!.id, toUid: parent.metadata.uid });
  await commitStatus(resources, [{ operation: "create", type: TOPIC_TYPE, name,
    spec: { id, name: z.string().trim().min(1).max(200).parse(args.name), parentRef: resourceRef(parent),
      ...(parentRationale && { parentRationale }) },
    status: { receipts: [], organization } }]);
  return (await resources.get<TopicResource["spec"], TopicResource["status"]>({ ...TOPIC_TYPE, namespace: "v1", name }))!;
}
export async function moveMaterial(resources: ResourceClient, actor: TopicResource, args: { kind: "Input" | "Task" | "Routine"; id: string; topicUid: string; reason: string }) {
  const { root, topics } = await scope(resources, actor);
  const target = topics.find(t => t.metadata.uid === args.topicUid);
  if (!target) throw new Error("Target Topic is outside this root");
  const type = args.kind === "Input" ? INPUT_TYPE : DELEGATED_WORK_TYPES.find(t => t.kind === args.kind)!;
  const material = await resources.get<InputSpec | WorkResource["spec"], InputStatus | WorkResource["status"]>({ ...type, namespace: "v1", name: args.id });
  if (!material || material.metadata.deletionTimestamp || !topics.some(t => t.metadata.uid === material.status.topic?.uid))
    throw new Error("Material is outside this root");
  if (material.status.topic!.uid === target.metadata.uid) return material;
  const organization = OrganizationSchema.parse({ at: new Date().toISOString(), reason: args.reason, actorUid: root.metadata.uid, executionId: root.status.execution!.id,
    fromUid: material.status.topic!.uid, toUid: target.metadata.uid });
  const assessment = args.kind === "Input" ? (material.status as InputStatus).assess : undefined;
  const { topic: _assignee, ...unassigned } = assessment ?? {};
  await commitStatus(resources, [
    { operation: "patchStatus", resource: material, patch: { topic: resourceRef(target), organization,
      ...(assessment && !assessment.executionId && !assessment.completedAt ? { assess: unassigned } : {}) } },
    ...(args.kind === "Input" && externalInput(material.spec as InputSpec) ? [{ operation: "patchStatus" as const, resource: target,
      patch: { lastInputAt: [target.status.lastInputAt ?? "", material.metadata.creationTimestamp].sort().at(-1)! } }] : []),
  ]);
  return (await resources.get<InputSpec | WorkResource["spec"], InputStatus | WorkResource["status"]>(resourceRef(material)))!;
}
export async function moveTopic(resources: ResourceClient, actor: TopicResource, args: { uid: string; parentUid: string | null; reason: string; parentRationale?: string }) {
  const { root, topics } = await scope(resources, actor);
  const topic = topics.find(t => t.metadata.uid === args.uid);
  const parent = args.parentUid ? topics.find(t => t.metadata.uid === args.parentUid) : undefined;
  if (!topic || topic.metadata.uid === root.metadata.uid || topic.spec.default) throw new Error("Only a descendant may move or become independent");
  if (args.parentUid && !parent) throw new Error("Parent is outside this root");
  const parentRationale = ParentRationaleSchema.optional().parse(args.parentRationale);
  if (parent && topic.spec.parentRef?.uid === parent.metadata.uid) {
    if (parentRationale === undefined || parentRationale === topic.spec.parentRationale) return topic;
    // Fence the active Chief and the path it owns without recording a responsibility handoff.
    const ancestors = topicPath(topics, parent, root.metadata.uid);
    const [updated] = await resources.commit([
      { operation: "replace", resource: topic, spec: { ...topic.spec, parentRationale }, status: topic.status },
      ...ancestors.map(resource => ({ operation: "patch" as const, resource, patch: { type: "json" as const, value: [] },
        options: { resourceVersion: resource.metadata.resourceVersion } })),
    ]);
    return updated as TopicResource;
  }
  if (topic.status.organization && topic.status.organization.actorUid !== root.metadata.uid
    && Date.parse(topic.status.organization.at) + ORGANIZATION_COOLDOWN_MS > Date.now())
    throw new Error("Topic organization is cooling down; review its recorded reason before reversing");
  const subtree = await readTopicSubtree(resources, resourceRef(topic));
  if (subtree.some(t => t.metadata.uid === parent?.metadata.uid)) throw new Error("Topic parent cycle");
  const { parentRationale: _oldRationale, ...spec } = topic.spec;
  const organization = OrganizationSchema.parse({ at: new Date().toISOString(), reason: reasonSchema.parse(args.reason), actorUid: root.metadata.uid, executionId: root.status.execution!.id,
    fromUid: topic.spec.parentRef?.uid, ...(parent ? { toUid: parent.metadata.uid } : {}) });
  await commitStatus(resources, [
    { operation: "replace", resource: topic, spec: { ...spec, parentRef: resourceRef(parent ?? await ensureGateTopic(resources)), ...(parentRationale && { parentRationale }) },
      status: { ...topic.status, organization, reviewCheckedAt: null, idleReviewCount: 0, idleReviewReset: null, idleSince: organization.at,
        ...changedTree(topic.status, organization.at) } },
    // Notify the old root of changed responsibility and reject admissions prepared against its previous tree.
    { operation: "patchStatus", resource: root, patch: changedTree(root.status, organization.at) },
  ]);
  return (await resources.get<TopicResource["spec"], TopicResource["status"]>(resourceRef(topic)))!;
}
