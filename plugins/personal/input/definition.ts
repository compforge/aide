import { gateDelegation } from "./conversation.ts";
import { validateMembership, memberCanEvict } from "../batch/membership.ts";
import { InputPolicySchema } from "./config.ts";
import { inputExpiry, inputHardExpiry, inputPressure } from "./retention.ts";
import { InputClassificationFields } from "../disclosure.ts";
import { channelPromotion } from "./identity.ts";
import { obsoleteReplies, replyIdentity } from "../address/reply.ts";
import { summaryParticipationKey } from "./participation.ts";
import { validateReviewRequest } from "./review.ts";
import { PersonRefSchema } from "../person/model.ts";
import { ConditionsSchema } from "../conditions.ts";
import { AttemptSchema, ReceiptSchema } from "./receipt.ts";
import { WorkInputRequestSchema } from "../work/model.ts";
import { ResourceRefSchema, OrganizationSchema } from "../topic/ref.ts";
import { guardDelivery } from "./assignment.ts";
import { guardInputTopic } from "../topic/ownership.ts";
import { z } from "zod";
import { equalResourceValue } from "../../../src/resource/value.ts";
import { ResourceVersionConflict, type ResourceDefinition } from "@compforge/aide-plugin";
import { deliveryFinished, INPUT_TYPE, INPUT_ORIGINS, InputAttention, isInternalInput, inputAttention, type InputSpec, type InputStatus } from "./model.ts";
import { AddressRefSchema } from "../address/model.ts";
import { parseResourceNamespace } from "../../../src/host/plugin/namespace.ts";
import { commentIndex } from "./comment.ts";
import { describeInput, inputPrinter } from "./printer.ts";

export const InputSpecSchema = z.object({ ...InputClassificationFields, inputKey: z.string().min(1).max(2000).optional(), source: AddressRefSchema.optional(), replyToMessageId: z.string().optional(), topicKey: z.string().min(1).max(500).optional(), topicId: z.string().min(1).optional(), origin: z.enum(INPUT_ORIGINS),
  handoff: z.object({ requestId: z.string().min(1).optional(), gate: ResourceRefSchema, sourceInput: z.object({ apiVersion: z.string(), kind: z.literal("Input"), namespace: z.literal("v1"), name: z.string().min(1), uid: z.string().min(1) }) }).optional(),
  topicName: z.string().trim().min(1).max(80).optional(),
  originId: z.string().min(1), relation: z.enum(["sent", "received", "observed"]).optional(),
  sender: PersonRefSchema.optional(), receiver: PersonRefSchema.optional(),
  attention: z.enum(InputAttention).optional(),
  originRef: z.object({ apiVersion: z.string(), kind: z.string(), namespace: z.string().transform((value) => value === "v1" ? value : parseResourceNamespace(value)), name: z.string(), uid: z.string() }).strict().optional(),
  text: z.string().min(1).max(32_000), timezone: z.string().optional(),
  observation: z.record(z.string(), z.unknown()).optional() }).strict();

const ref = z.object({ apiVersion: z.string(), kind: z.string(), namespace: z.string().transform(parseResourceNamespace), name: z.string(), uid: z.string() }).strict();
/** @spec A legacy route receipt may identify the first Topic without carrying current ownership.
 * @case tests/input-browse.test.ts
 * @link docs/personal/input.md#status
 */
function recordedInitialTopic(status: InputStatus) {
  return status.topic ?? status.route?.result?.topics[0];
}
/**
 * @spec Internal request deduplication covers queued, running and retryable assessments.
 * @why An unfinished request retries in place; later maintenance starts a new Input after a terminal result.
 * @link docs/personal/secretary.md#容量与维护请求
 * @case tests/topic-review.test.ts
 */
export const InputDefinition: ResourceDefinition<InputSpec, InputStatus> = {
  fs: { catalog: "inputs", entryType: "file", open: input => ({
    name: input.metadata.name, parentRef: null, links: input.status.topic ? [input.status.topic] : [],
    stat: () => ({ origin: input.spec.origin, receivedAt: input.metadata.creationTimestamp }),
    read: () => describeInput(input), searchText: () => input.spec.text,
  }) },
  type: INPUT_TYPE, indexVersion: 11,
  schema: { spec: InputSpecSchema, status: z.object({
    gateNotice: z.enum(["waiting", "missingReply", "failed"]).optional(),
    batchId: z.string().min(1).optional(), batchAt: z.iso.datetime().optional(),
    retention: InputPolicySchema.shape.retention.optional(), conditions: ConditionsSchema, initialTopic: ResourceRefSchema.optional(), topic: ResourceRefSchema.optional(), organization: OrganizationSchema.optional(),
    route: AttemptSchema.extend({ nextAttemptAt: z.string().optional(), attempts: z.number().int().nonnegative().optional(),
      result: z.object({ topics: z.array(ref), reason: z.string() }).strict().optional() }).optional(),
    assess: ReceiptSchema.extend({ topic: ResourceRefSchema.optional() }).optional(),
    handle: z.record(z.string(), ReceiptSchema.extend({ resource: ref, assignedAt: z.string(), appliedAt: z.string().optional(), request: WorkInputRequestSchema })).optional(),
  }).strict().refine(s => !!s.batchId === !!s.batchAt, { message: "batchId and batchAt must be set or cleared together" }).transform(s => {
    const first = s.initialTopic ?? s.route?.result?.topics[0] ?? s.topic;
    return first ? { ...s, initialTopic: first } : s;
  }) },
  validator: { create(current, context) {
    if (!equalResourceValue(current.status.initialTopic, recordedInitialTopic(current.status))) throw new Error("Initial Topic must match the first attachment");
    if (current.spec.origin === "comment") {
      const target = current.spec.originRef;
      if (current.spec.originId !== "web" || !target?.uid || (target.kind !== "Output" && target.kind !== "Ongoing"))
        throw new Error("A Web comment requires an exact Output or Ongoing reference");
    }
    if (current.status.batchId) throw new Error("Assign Batch membership after Input creation");
    if (["aide:stow", "aide:summary"].includes(current.spec.origin) && current.spec.originId !== "personal.topic") throw new Error("This Input requires Secretary scheduling");
    if (isInternalInput(current.spec) && current.spec.originId === "personal.topic") validateReviewRequest(current, context);
    if (isInternalInput(current.spec) && current.status.topic && !deliveryFinished(current.status.assess)
      && context.list<InputSpec, InputStatus>(INPUT_TYPE, { matchIndex: { name: "internalPending", value: JSON.stringify([current.status.topic.uid, current.spec.origin]) } })
        .some(i => i.metadata.uid !== current.metadata.uid)) throw new ResourceVersionConflict("Topic already has this internal Input pending");
  }, update(previous, current, context) {
    const first = previous.status.initialTopic;
    if (first && !equalResourceValue(first, current.status.initialTopic)) throw new Error("Initial Topic is immutable");
    if (!first && !equalResourceValue(current.status.initialTopic, recordedInitialTopic(current.status))) throw new Error("Initial Topic must match the first attachment");
    validateMembership(previous, current, context);
    if (deliveryFinished(previous.status.assess) && !equalResourceValue({ ...previous.status.assess, topic: undefined }, { ...current.status.assess, topic: undefined })) throw new Error(previous.status.assess?.lastError ? "Input assessment has failed; submit a new Input" : "Input assessment is already completed");
    if (previous.status.assess?.lastError && !previous.status.assess.retryable && !previous.status.assess.completedAt
      && Object.keys(current.status.handle ?? {}).some(uid => !previous.status.handle?.[uid]))
      throw new Error("Failed Input cannot be assigned to new Work");
    guardInputTopic(previous, current, context);
    if (previous.status.topic && previous.status.topic.uid !== current.status.topic?.uid
      && current.status.assess && !current.status.assess.executionId && !current.status.assess.completedAt && current.status.assess.topic)
      throw new Error("Moving pending Input requires invalidating processing assignment");
    if (!current.status.batchId) guardDelivery(previous, current, context);
    if (previous.status.assess?.executionId && current.status.assess?.executionId
      && previous.status.assess.executionId !== current.status.assess.executionId) throw new Error("Input is already admitted to a Chief execution");
    if (!equalResourceValue(previous.spec, current.spec) && !(channelPromotion(previous.spec, current.spec) && equalResourceValue(previous.status, current.status))) throw new Error("Input content is immutable except Channel promotion of the same platform message");
    if (previous.status.route?.completedAt && !equalResourceValue(previous.status.route.result, current.status.route?.result)) throw new Error("Input routing receipt is immutable");
  }, delete(current, context) { if (!memberCanEvict(current, context)) throw new Error(current.status.batchId ? "Finish or cancel Batch and release its Chief execution before deleting a member" : "Release the Chief execution before deleting its Input"); } },
  printer: inputPrinter,
  indexes: {
    commentTarget: r => {
      const target = r.spec.originRef;
      return r.spec.origin === "comment" && !r.metadata.deletionTimestamp && target?.uid && (target.kind === "Output" || target.kind === "Ongoing")
        ? [commentIndex({ kind: target.kind, uid: target.uid })] : [];
    },
    gateSource: r => {
      const handoff = gateDelegation(r);
      return handoff && !r.metadata.deletionTimestamp ? [handoff.sourceInput.uid] : [];
    },
    followup: r => r.spec.origin === "aide:followup" ? [r.metadata.name] : [],
    batch: r => r.status.batchId ? [r.status.batchId] : [],
    obsoleteReply: r => obsoleteReplies(r.spec),
    message: r => { const identity = replyIdentity(r); return identity ? [identity.key] : []; },
    address: r => r.spec.source ? [r.spec.source.uid] : [],
    assessActive: r => r.status.topic && r.status.assess?.executionId && !deliveryFinished(r.status.assess) ? [r.status.topic.uid] : [],
    initialTopic: r => r.status.initialTopic ? [r.status.initialTopic.uid] : [],
    topic: r => r.status.topic ? [r.status.topic.uid] : [],
    assignmentPending: r => !r.status.batchId && !r.metadata.deletionTimestamp && r.status.topic && r.status.assess && !r.status.assess.executionId && !deliveryFinished(r.status.assess) ? [r.status.topic.uid] : [],
    unassigned: r => !r.status.batchId && !r.metadata.deletionTimestamp && r.status.topic && r.status.assess && !r.status.assess.topic && !r.status.assess.executionId && !deliveryFinished(r.status.assess) ? [r.status.topic.uid] : [],
    summaryParticipation: r => {
      const topic = r.status.topic;
      if (!topic || r.metadata.deletionTimestamp || isInternalInput(r.spec)) return [];
      return [r.spec.sender, r.spec.source].flatMap(ref => ref?.uid ? [summaryParticipationKey(topic.uid, ref.uid)] : []);
    },
    businessTopic: r => !r.metadata.deletionTimestamp && !isInternalInput(r.spec) && r.status.topic ? [r.status.topic.uid] : [],
    unfiled: r => !r.metadata.deletionTimestamp && !isInternalInput(r.spec) && !r.spec.topicKey && r.status.topic ? [r.status.topic.uid] : [],
    internalPending: r => !r.metadata.deletionTimestamp && isInternalInput(r.spec) && r.status.topic && !deliveryFinished(r.status.assess)
      ? [JSON.stringify([r.status.topic.uid, r.spec.origin])] : [],
    assignedPending: r => !r.status.batchId && !r.metadata.deletionTimestamp && r.status.assess?.topic && !deliveryFinished(r.status.assess) ? [r.status.assess.topic.uid] : [],
    routeExecutionPending: r => !r.metadata.deletionTimestamp && r.status.route?.executionId && !r.status.route.completedAt ? [r.status.route.executionId] : [],
    routePending: r => r.metadata.deletionTimestamp || r.status.route?.completedAt ? [] : ["pending"],
    assessPending: r => !r.metadata.deletionTimestamp && r.status.assess && !deliveryFinished(r.status.assess) ? (r.status.topic ? [r.status.topic.uid] : []) : [],
    deliveryExecution: r => !r.status.batchId && !r.metadata.deletionTimestamp && r.status.assess?.executionId ? [r.status.assess.executionId] : [],
    handle: r => Object.keys(r.status.handle ?? {}),
    handlePending: r => r.metadata.deletionTimestamp ? [] : Object.entries(r.status.handle ?? {}).filter(([, s]) => !s.completedAt).map(([uid]) => uid),
  },
  orderedIndexes: {
    gateInvitations: r => {
      const handoff = gateDelegation(r);
      return handoff && !r.metadata.deletionTimestamp ? [{ value: handoff.gate.uid, order: r.metadata.creationTimestamp }] : [];
    },
    gateRequest: r => {
      const id = gateDelegation(r)?.requestId;
      return id && !r.metadata.deletionTimestamp ? [{ value: id, order: r.metadata.creationTimestamp }] : [];
    },
    gateInbox: r => r.status.initialTopic && r.status.initialTopic.uid !== r.status.topic?.uid && !r.metadata.deletionTimestamp && gateDelegation(r)
      ? [{ value: r.status.initialTopic.uid, order: r.metadata.creationTimestamp }] : [],
    secretaryPending: r => r.spec.attention === InputAttention.Deferred && !isInternalInput(r.spec) && !r.spec.handoff && !r.status.batchId && !r.metadata.deletionTimestamp && r.status.assess?.topic
      && !deliveryFinished(r.status.assess) && !r.status.assess.executionId
      ? [{ value: r.status.assess.topic.uid, order: r.metadata.creationTimestamp }] : [],
    assessReadyArrival: r => !r.status.batchId && !r.metadata.deletionTimestamp && r.status.assess?.topic
      && !deliveryFinished(r.status.assess) && !r.status.assess.executionId
      ? [{ value: JSON.stringify([r.status.assess.topic.uid, inputAttention(r.spec)]), order: r.metadata.creationTimestamp }] : [],
    topicActivity: r => !r.metadata.deletionTimestamp && r.status.topic
    ? [{ value: r.status.topic.uid, order: r.metadata.creationTimestamp }] : [] },
  retention: { collectOnRelease: true, expiresAt: inputHardExpiry, pressure: inputPressure,
    releasedAt: r => r.status.retention ? inputExpiry(r.status, r.status.retention) : undefined,
    references: r => r.status.batchId ? [r.status.batchId] : [], canEvict: memberCanEvict },
};
