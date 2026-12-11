import { z } from "zod";
import { ResourceAlreadyExists, type ResourceClient } from "@compforge/aide-plugin";
import { digest } from "../identity.ts";
import { resourceRef } from "../input/state.ts";
import { OrganizationSchema, ResourceRefSchema } from "../topic/ref.ts";
import { isRootTopic } from "../topic/boundary.ts";
import { readTopicInScope } from "../topic/scope.ts";
import type { TopicResource } from "../topic/model.ts";
import { DEFAULT_CHECK_INTERVAL_MS, ONGOING_TYPE, OngoingSpecSchema, OngoingStatusSchema, ongoingView, type OngoingSpec, type OngoingStatus } from "./model.ts";

const UpdateSchema = z.object({
  topicUid: z.string().min(1).optional(), ongoingId: z.string().min(1).optional(), uid: z.string().min(1).optional(), version: z.string().min(1).optional(), title: OngoingSpecSchema.shape.title.optional(),
  question: OngoingSpecSchema.shape.question.nullable(), checkAt: OngoingStatusSchema.shape.nextCheckAt.nullable(),
  progress: OngoingStatusSchema.shape.progress, outcome: z.string().trim().min(1).max(2000).optional(),
}).strict();

export async function readOngoing(resources: ResourceClient, actor: TopicResource, id: string) {
  const matter = await resources.get<OngoingSpec, OngoingStatus>({ ...ONGOING_TYPE, namespace: "v1", name: id });
  if (!matter || matter.metadata.deletionTimestamp || (!isRootTopic(actor) && !await readTopicInScope(resources, actor, matter.status.move!.parentRef.uid)))
    throw new Error("Ongoing is unavailable in this Chief's scope");
  return matter;
}

export async function upsertOngoing(resources: ResourceClient, actor: TopicResource, raw: unknown, callId: string, sourceUid?: string, initialInputId?: string) {
  const args = UpdateSchema.parse(raw);
  const executionId = actor.status.execution?.id;
  if (!executionId || !callId) throw new Error("Ongoing requires a Chief execution and tool-call identity");
  const writer = { resource: ResourceRefSchema.parse(resourceRef(actor)), executionId };
  const now = new Date();
  const updatedAt = now.toISOString();
  if (!args.ongoingId) {
    if (!args.title || args.outcome || args.checkAt === null || args.version) throw new Error("Creating an Ongoing requires a title and an open check");
    const id = `ongoing-${digest(sourceUid ? [actor.metadata.uid, sourceUid, args.title] : [actor.metadata.uid, executionId, callId]).slice(0, 32)}`;
    const ref = { ...ONGOING_TYPE, namespace: "v1" as const, name: id };
    const target = await readTopicInScope(resources, actor, args.topicUid);
    if (!target) throw new Error("Ongoing target is outside this Chief’s Topic subtree");
    const spec = { parentRef: ResourceRefSchema.parse(resourceRef(target)), ...(sourceUid ? { sourceUid } : {}), title: args.title, ...(args.question ? { question: args.question } : {}), ...(initialInputId ? { initialInputId } : {}) };
    const existing = await resources.get<OngoingSpec, OngoingStatus>(ref);
    if (existing) return ongoingView(await readOngoing(resources, actor, id));
    try {
      return ongoingView(await resources.create(ONGOING_TYPE, { name: id, spec, status: { writer, updatedAt, nextCheckAt: args.checkAt ?? new Date(now.getTime() + DEFAULT_CHECK_INTERVAL_MS).toISOString(), ...(args.progress ? { progress: args.progress } : {}) } }));
    } catch (error) {
      if (!(error instanceof ResourceAlreadyExists) && !(error instanceof Error && error.name === "ResourceAlreadyExists")) throw error;
      return ongoingView(await readOngoing(resources, actor, id));
    }
  }
  if (args.topicUid) throw new Error("Use move_work to change Ongoing ownership");
  const matter = await readOngoing(resources, actor, args.ongoingId);
  if ((args.uid && matter.metadata.uid !== args.uid) || matter.status.closure || matter.metadata.resourceVersion !== args.version) throw new Error("Ongoing closed or version changed; read it again");
  if (args.outcome && (args.checkAt || args.question)) throw new Error("Close or schedule Ongoing separately");
  const checkAt = args.outcome || args.checkAt === null ? undefined : args.checkAt ?? matter.status.nextCheckAt;
  const question = args.outcome || args.question === null ? undefined : args.question ?? matter.spec.question;
  const revised = checkAt !== matter.status.nextCheckAt || question !== matter.spec.question;
  const { question: _oldQuestion, ...identity } = matter.spec;
  const spec = { ...identity, title: args.title ?? matter.spec.title, ...(question ? { question } : {}) };
  const { nextCheckAt: _oldTime, followupInputId, ...history } = matter.status;
  const status = { ...history, ...(checkAt ? { nextCheckAt: checkAt } : {}), ...(!revised && followupInputId ? { followupInputId } : {}), writer, updatedAt, ...(args.progress ? { progress: args.progress } : {}),
    ...(args.outcome ? { closure: { at: updatedAt, outcome: args.outcome } } : {}) };
  return ongoingView(await resources.replace(matter, spec, status));
}

/** @spec Filing an Ongoing changes its owner while preserving the appointment and original author.
 * @case tests/note-knowledge.test.ts
 */
export async function moveOngoing(resources: ResourceClient, actor: TopicResource, args: { id: string; topicUid: string; reason: string; version?: string }) {
  const matter = await readOngoing(resources, actor, args.id);
  const target = await readTopicInScope(resources, actor, args.topicUid);
  if (!target || !actor.status.execution || isRootTopic(actor)) throw new Error("Ongoing move requires an active domain Chief and an in-scope target");
  if (matter.status.move!.parentRef.uid === target.metadata.uid && matter.status.move?.reason === args.reason.trim()) return matter;
  if (args.version !== matter.metadata.resourceVersion) throw new Error("Ongoing version changed; read it again");
  const organization = OrganizationSchema.parse({ at: new Date().toISOString(), reason: args.reason, actorUid: actor.metadata.uid,
    executionId: actor.status.execution.id, fromUid: matter.status.move!.parentRef.uid, toUid: target.metadata.uid });
  return resources.replace(matter, matter.spec, { ...matter.status, move: { ...matter.status.move, parentRef: ResourceRefSchema.parse(resourceRef(target)), reason: args.reason.trim() }, organization });
}
