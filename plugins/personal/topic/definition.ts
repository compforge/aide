import { moveStatusForWrite, MoveSchema } from "../node/move.ts";
import { validateTopicName } from "./names.ts";
import { TopicNode, topicDirectories } from "../node/model.ts";
import { ONGOING_TYPE } from "../ongoing/model.ts";
import { ChiefWorkloadSchema } from "./workload.ts";
import { isRootTopic, isDomainTopic, isProcessingRoot } from "./boundary.ts";
import { NotePressureSchema } from "../note/pressure.ts";
import { PersonRefsSchema } from "../person/model.ts";
import { validateSummary } from "../note/summary.ts";
import { candidateVersion, placementReviewDueAt, requestedTarget } from "../weave/candidates.ts";
import { NoteWriterSchema } from "../note/model.ts";
import { knowledgeReleased, canReclaimTopic, reclamationVersion } from "./retention.ts";
import { isDeepStrictEqual } from "node:util";
import { notes } from "../note/query.ts";
import { requireContentWriter } from "../context-write.ts";
import { guardContext } from "../context-write.ts";
import { guardTopicOrganization } from "./organization.ts";
import { requireTopic } from "./ownership.ts";
import { ConditionsSchema } from "../conditions.ts";
import { OrganizationSchema, PlacementSchema } from "../topic/ref.ts";
import { digest } from "../identity.ts";
import { AgentStatusSchema } from "../execution/session.ts";
import { ContextFields } from "../context.ts";
import { z } from "zod";
import { TopicReviewSchema } from "./review.ts";
import type { ResourceDefinition, ResourceValidationContext } from "@compforge/aide-plugin";
import { AddressRefSchema } from "../address/model.ts";
import { topicName, TOPIC_TYPE, TopicDeletionBlocked, DEFAULT_TOPIC_ID, GATE_TOPIC_ID, type TopicStatus, type TopicSpec, type TopicResource } from "./model.ts";
import { LoopExecutionSchema } from "../execution/loop.ts";
import { ResourceRefSchema } from "../topic/ref.ts";
import { BATCH_TYPE } from "../batch/model.ts";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";
import { DELEGATED_WORK_TYPES, type WorkResource } from "../work/resources.ts";
import { understandingVersion } from "./tree.ts";
/** @spec Default is a system-owned singleton; ordinary Topics cannot adopt or relinquish that role.
 * @why Only creation checks the singleton index; updates preserve the reserved immutable identity.
 * @case tests/resource-validation-scope.test.ts
 * @link docs/personal/topic.md#默认主题
 */
function validateDefault(resource: Readonly<TopicResource>, context: ResourceValidationContext, previous?: Readonly<TopicResource>) {
  const gate = isRootTopic(resource);
  if ((gate && resource.metadata.namespace !== "v1") || gate !== (resource.spec.id === GATE_TOPIC_ID) || gate !== (resource.metadata.name === digest(GATE_TOPIC_ID)))
    throw new Error("Gate Topic identity is reserved for the system");
  if (gate && (resource.status.move || resource.spec.parentRef || resource.spec.default || resource.spec.topicKey || resource.spec.address || resource.spec.review?.enabled))
    throw new Error("Gate Topic cannot have a parent or enable domain maintenance");
  const systemDefault = !!resource.spec.default;
  if (systemDefault !== (resource.spec.id === DEFAULT_TOPIC_ID) || systemDefault !== (resource.metadata.name === digest(DEFAULT_TOPIC_ID)))
    throw new Error("Default Topic identity is reserved for the system");
  if (systemDefault && (resource.spec.address || resource.spec.topicKey)) throw new Error("Default Topic cannot have a source address or key");
  if (resource.spec.default && !isDomainTopic(resource)) throw new Error("Default Topic must remain a root");
  if (resource.spec.topicKey && !resource.metadata.deletionTimestamp && context.list<TopicSpec, TopicStatus>(TOPIC_TYPE, { matchIndex: { name: "topicKey", value: resource.spec.topicKey } }).some(c => c.metadata.uid !== resource.metadata.uid && !c.metadata.deletionTimestamp && c.spec.topicKey === resource.spec.topicKey))
    throw new Error("Topic key already exists");
  const visited = new Set([resource.metadata.uid]);
  let parent = resource.status.move?.parentRef;
  while (parent) {
    if (visited.has(parent.uid)) throw new Error("Topic parent cycle");
    visited.add(parent.uid);
    const value = requireTopic(parent, context);
    parent = value.status.move?.parentRef;
  }
  // Default identity cannot change after creation; status writes need no uniqueness lookup.
  if (!previous && resource.spec.default && !resource.metadata.deletionTimestamp && context.list<TopicSpec, TopicStatus>(TOPIC_TYPE,
    { matchIndex: { name: "default", value: "default" } })
    .some(c => c.spec.default && !c.metadata.deletionTimestamp && c.metadata.uid !== resource.metadata.uid)) {
    throw new Error("Default Topic already exists");
  }
}
export const TopicDefinition: ResourceDefinition<TopicSpec, TopicStatus> = {
  fs: { directories: topicDirectories, catalog: "topics", mountRoot: true, open: r => new TopicNode(r) },
  type: TOPIC_TYPE, statusForWrite: moveStatusForWrite, indexVersion: 16,
  schema: { spec: z.object({ maxNotes: z.number().int().min(1).max(999).optional(), id: z.string(), address: AddressRefSchema.optional(), name: z.string().optional(), default: z.boolean().optional(),
    people: PersonRefsSchema(1000).optional(), review: TopicReviewSchema.optional(), topicKey: z.string().min(1).max(500).optional(), parentRef: ResourceRefSchema.optional() }).strict(),
    status: z.object({ move: MoveSchema.optional(), conditions: ConditionsSchema, organization: OrganizationSchema.optional(), receipts: z.array(z.object({ key: z.string(), responseId: z.string() }).strict()).default([]),
      weaveReview: z.object({ reviewedVersion: z.string().optional(), reason: z.string().trim().min(1).max(2000).optional(), version: z.string(), at: z.string().datetime() }).strict().optional(),
      placements: z.record(z.string(), PlacementSchema).optional(),
      organizeSince: z.iso.datetime().optional(), weaveSince: z.iso.datetime().optional(),
      weaveRevision: z.number().int().nonnegative().optional(),
      notifiedWeaveRevision: z.number().int().nonnegative().optional(), lastError: z.string().nullable().optional(),
      chiefWorkload: ChiefWorkloadSchema.optional(),
      maintenanceRequests: z.unknown().optional(),
      maintenanceChecks: z.partialRecord(z.enum(["aide:curate", "aide:organize", "material_distribution", "placement_review"]), z.object({ checkedAt: z.string().datetime(), fingerprint: z.string(), attempts: z.number().int().nonnegative().max(14) }).strict()).optional(),
      notePressure: NotePressureSchema.optional(),
      // Discard the retired queue when decoding older Topic resources.
      noteReviewQueue: z.unknown().optional(),
      reclamation: z.object({ version: z.string(), reason: z.string().trim().min(1), writer: NoteWriterSchema }).strict().optional(),
      assignmentRefresh: z.object({ version: z.string(), cursor: z.string(), complete: z.boolean() }).strict().optional(),
      yieldToInput: z.boolean().optional(),
      idleReviewReset: z.object({ at: z.string().datetime(), previousCount: z.number().int().nonnegative() }).strict().nullable().optional(),
      // Decode retired scheduling fields from persisted Topics and drop them below.
      phase: z.enum(["active", "dormant"]).optional(), compactOnWake: z.boolean().optional(), closeoutFor: z.iso.datetime().optional(),
      lastInputAt: z.string().datetime().optional(),
      summaryCheckAt: z.iso.datetime().optional(),
      reviewCheckedAt: z.string().datetime().nullable().optional(), idleReviewCount: z.number().int().nonnegative().optional(), idleSince: z.string().datetime().optional(), agent: AgentStatusSchema.extend({ promptTokens: z.number().int().nonnegative().optional(), stowSince: z.iso.datetime().optional(), stowInputId: z.string().optional() }).optional(), execution: LoopExecutionSchema.nullable().optional(), ...ContextFields }).strict().transform(({ phase: _phase, compactOnWake: _wake, closeoutFor: _closeout, noteReviewQueue: _queue, maintenanceRequests: _requests, ...status }) => status) },
  validator: { create: (resource, context) => { validateSummary(resource, context); validateDefault(resource, context); validateTopicName(resource, context); guardTopicOrganization(resource, context); }, update: (previous, current, context) => {
    guardContext(previous, current, context);
    if (current.status.reclamation && !isDeepStrictEqual(previous.status.reclamation, current.status.reclamation)) {
      requireContentWriter(current, current.status.reclamation.writer, context);
      if (current.status.reclamation.version !== reclamationVersion(current, context))
        throw new Error("Topic understanding changed before release");
    }
    const reviewed = !isDeepStrictEqual(previous.status.organization, current.status.organization) ? current.status.organization?.reviewedVersion
      : !isDeepStrictEqual(previous.status.weaveReview, current.status.weaveReview) ? current.status.weaveReview?.reviewedVersion : undefined;
    if (reviewed && understandingVersion(previous, notes(context, previous.metadata.uid, "subject")) !== reviewed)
      throw new Error("Topic understanding changed before organization");
    if (previous.spec.id !== current.spec.id || previous.spec.topicKey !== current.spec.topicKey) throw new Error("Topic identity is immutable");
    if (!isProcessingRoot(current) && current.status.execution && current.status.execution.id !== previous.status.execution?.id)
      throw new Error("Only the root Topic or a domain Topic can start a Chief");
    validateDefault(current, context, previous);
    validateTopicName(current, context, previous);
    guardTopicOrganization(current, context, previous);
  }, delete: (resource, context) => {
    // @spec Deletion checks current indexed dependents in the write transaction, including preceding writes.
    // @case tests/resource-validation-scope.test.ts
    // @link docs/personal/topic.md#回收资格
    if (isRootTopic(resource)) throw new TopicDeletionBlocked("gate", "Gate Topic cannot be deleted");
    if (resource.spec.default) throw new TopicDeletionBlocked("default", "Default Topic cannot be deleted");
    if (context.page(ONGOING_TYPE, { limit: 1, matchIndex: { name: "openTopic", value: resource.metadata.uid } }).items.length) throw new TopicDeletionBlocked("busy", "Topic has open ongoing matters");
    if (context.page(BATCH_TYPE, { limit: 1, matchIndex: { name: "open", value: resource.metadata.uid } }).items.length) throw new TopicDeletionBlocked("busy", "Topic has pending Batch");
    if (resource.status.execution) throw new TopicDeletionBlocked("busy", "Topic is busy");
    if (context.page(TOPIC_TYPE, { limit: 1, matchIndex: { name: "parent", value: resource.metadata.uid } }).items.length) throw new TopicDeletionBlocked("children", "Topic still has children");
    const pending = context.page(INPUT_TYPE, { limit: 1, matchIndex: { name: "assessPending", value: resource.metadata.uid } }).items.length;
    if (pending) throw new TopicDeletionBlocked("busy", "Topic has pending Input");
    if (DELEGATED_WORK_TYPES.some(type => context.page(type, { limit: 1, matchIndex: { name: "topic", value: resource.metadata.uid } }).items.length)) throw new TopicDeletionBlocked("work", "Topic still owns Work");
    if (!isDomainTopic(resource) && !knowledgeReleased(resource, context))
      throw new TopicDeletionBlocked("knowledge", "Release this Topic's current knowledge before deletion");
  } },
  indexes: { weaveRootName: r => !r.metadata.deletionTimestamp && isDomainTopic(r) && !r.spec.default ? [topicName(r)] : [],
    liveId: r => r.metadata.deletionTimestamp ? [] : [r.spec.id], domain: r => !r.metadata.deletionTimestamp && !isRootTopic(r) ? ["domain"] : [], address: r => !r.metadata.deletionTimestamp && r.spec.address ? [r.spec.address.uid] : [], uid: r => [r.metadata.uid], default: r => r.spec.default && !r.metadata.deletionTimestamp ? ["default"] : [],
    topicKey: r => r.metadata.deletionTimestamp || !r.spec.topicKey ? [] : [r.spec.topicKey],
    liveParent: r => !r.metadata.deletionTimestamp && r.status.move?.parentRef ? [r.status.move!.parentRef.uid] : [],
    parent: r => r.status.move?.parentRef ? [r.status.move!.parentRef.uid] : [], weaveRoot: r => !r.metadata.deletionTimestamp && isDomainTopic(r) && !r.spec.default ? ["root"] : [], root: r => !r.metadata.deletionTimestamp && isDomainTopic(r) ? ["root"] : [] },
  orderedIndexes: {
    summaryReview: r => !r.metadata.deletionTimestamp && !isRootTopic(r) ? [{ value: "owner", order: r.status.summaryReviewedAt ?? "0" }] : [],
    notePressure: r => !r.metadata.deletionTimestamp && r.status.notePressure
      ? [{ value: r.status.notePressure.rootUid, order: r.status.notePressure.nextAt }] : [],
    weavePlacementDue: r => {
      const at = placementReviewDueAt(r);
      return at ? [{ value: "topic", order: at + "/" + r.metadata.uid }] : [];
    },
    weaveChildRequestTarget: r => {
      const target = requestedTarget(r);
      return target && r.status.move?.requestAt ? [{ value: JSON.stringify([r.status.move.parentRef.uid, target]), order: r.status.move.requestAt + "/" + r.metadata.uid }] : [];
    },
    weavePlacementRequest: r => {
      const move = r.status.move;
      if (r.metadata.deletionTimestamp || r.spec.default || !move?.requestAt || !move.request) return [];
      const periodic = placementReviewDueAt(r);
      const since = periodic && periodic < move.requestAt ? periodic : move.requestAt;
      return [{ value: "topic", order: since + "/" + r.metadata.uid }];
    },
    weavePending: r => !r.metadata.deletionTimestamp && isDomainTopic(r) && !r.spec.default && r.status.weaveReview?.version !== candidateVersion(r)
      ? [{ value: "root", order: r.status.weaveReview?.at ?? "" }] : [],
    weaveReviewed: r => !r.metadata.deletionTimestamp && isDomainTopic(r) && !r.spec.default && r.status.weaveReview?.version === candidateVersion(r)
      ? [{ value: "root", order: r.status.weaveReview.at }] : [],
  },
  retention: { releasedAt: r => !isRootTopic(r) && !r.spec.default && !r.status.execution && !r.status.agent?.sessionId
    ? r.status.lastInputAt ?? r.metadata.creationTimestamp : undefined,
    canEvict: canReclaimTopic, references: () => [] },
};
