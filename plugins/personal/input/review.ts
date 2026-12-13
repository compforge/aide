import { summaryDemand } from "../context.ts";
import { SubjectSchema } from "../note/model.ts";
import { inputExpired } from "./retention.ts";
import { BATCH_TYPE, type BatchStatus, type BatchSpec } from "../batch/model.ts";
import { compareInputPriority, inputAttention, INPUT_TYPE, type InputSpec, type InputStatus } from "./model.ts";
import { domainTopics } from "../topic/scope.ts";
import { requireParticipation } from "./participation.ts";
import { z } from "zod";
import { requireProcessingRoot, requireTopic } from "../topic/ownership.ts";
import type { TopicResource } from "../topic/model.ts";
import { isDomainTopic } from "../topic/boundary.ts";
import { topicReview } from "../topic/review.ts";
import { ResourceVersionConflict, type ResourceValidationContext } from "@compforge/aide-plugin";

export const SummaryOwnerSchema = SubjectSchema.extend({ kind: z.enum(["Topic", "Person", "Address"]) });

/** Immutable trigger identities for review deduplication; scheduling state belongs to Topic.
 * @why A successful no-op acknowledges only the requested versions, never newer observations.
 */
export const ReviewEvidenceSchema = z.object({ completed: z.number().int().nonnegative(), weaveRevision: z.number().int().nonnegative().optional(),
  pressure: z.array(z.object({ uid: z.string(), version: z.string() }).strict()).max(8) }).strict();
export type ReviewEvidence = z.infer<typeof ReviewEvidenceSchema>;
export function reviewEvidence(spec: InputSpec): ReviewEvidence | undefined {
  return spec.origin === "aide:curate" && spec.originId === "personal.topic" && spec.observation?.review !== undefined
    ? ReviewEvidenceSchema.parse(spec.observation.review) : undefined;
}

/** @spec A domain handoff acknowledges only the tree revision offered to Organize, independently of Curate's workload. */
const DomainChangeSchema = z.object({ reason: z.literal("domain_change"), weaveRevision: z.number().int().positive(),
  since: z.iso.datetime(), incomingTopicUids: z.array(z.string()).max(8) }).strict();
export type DomainChange = z.infer<typeof DomainChangeSchema>;
export function pendingDomainChange(topic: TopicResource, revision: number) {
  return isDomainTopic(topic) && topic.status.weaveRevision === revision && revision > (topic.status.notifiedWeaveRevision ?? 0);
}
export function domainChange(spec: InputSpec) {
  if (spec.origin === "aide:organize" && spec.originId === "personal.topic" && spec.observation?.trigger === "domain_change")
    return DomainChangeSchema.parse(spec.observation.facts);
}

/** @spec Internal request admission checks current Topic identity and eligibility inside the creation transaction.
 * @case tests/note-knowledge.test.ts
 */
export function validateReviewRequest(input: { metadata: { name: string }; spec: InputSpec; status: InputStatus }, context: ResourceValidationContext) {
  reviewEvidence(input.spec);
  const topic = requireTopic(input.status.topic, context);
  if (input.spec.originRef?.uid !== topic.metadata.uid) throw new Error("Internal Input target changed");
  const change = domainChange(input.spec);
  if (change && !pendingDomainChange(topic, change.weaveRevision))
    throw new ResourceVersionConflict("Domain change already delivered or superseded");
  if (input.spec.origin === "aide:stow" && (!isDomainTopic(topic) || topic.status.execution
    || !topic.status.agent?.sessionId || topic.status.agent.sessionId !== input.spec.observation?.sessionId
    || topic.status.agent.promptTokens !== input.spec.observation?.promptTokens)) throw new ResourceVersionConflict("Stow observation has changed");
  const placement = input.spec.origin === "aide:organize" && input.spec.observation?.trigger === "multiple_summaries";
  if (input.spec.origin === "aide:summary" || placement) {
    const ref = SummaryOwnerSchema.parse(input.spec.observation?.summaryOwner);
    const owner = context.get(ref, ref.uid);
    if (!owner || owner.metadata.name !== ref.name || owner.metadata.deletionTimestamp || !isDomainTopic(topic))
      throw new Error("Summary review owner or domain unavailable");
    const scope = domainTopics(context, topic);
    const revision = input.spec.observation?.summaryRevision;
    if (revision !== undefined && ((owner.status as { summaryRevision?: string }).summaryRevision !== revision
      || summaryDemand(ref.kind, String(revision)).origin !== input.spec.origin)) throw new ResourceVersionConflict("Summary demand changed");
    if (ref.kind === "Topic") {
      if (requireProcessingRoot(ref, context).metadata.uid !== topic.metadata.uid) throw new Error("Summary review Topic moved");
    } else requireParticipation(context, scope, ref.uid);
    // The indexes and execution are read in the same transaction that hands the Input to Chief.
    const priority = { attention: inputAttention(input.spec), createdAt: String(input.spec.observation?.candidateSince ?? "") };
    const queued = (name: string, uid: string) => context.list<InputSpec, InputStatus>(INPUT_TYPE, { matchIndex: { name, value: uid } })
      .some(other => other.metadata.name !== input.metadata.name && !other.status.assess?.executionId
        && !other.status.assess?.lastError && !inputExpired(other) && compareInputPriority(
        { attention: inputAttention(other.spec), createdAt: other.metadata.creationTimestamp }, priority) < 0);
    if (topic.status.execution || queued("assignedPending", topic.metadata.uid)
      || context.list<BatchSpec, BatchStatus>(BATCH_TYPE, { matchIndex: { name: "open", value: topic.metadata.uid } })
        .some(b => b.status.phase === "ready" && !b.status.assess?.lastError && compareInputPriority({ attention: b.spec.attention, createdAt: b.metadata.creationTimestamp }, priority) < 0)
      || scope.some(child => queued("unassigned", child.metadata.uid)))
      throw new Error("Chief has queued work");
  }
  if (input.spec.origin === "aide:curate" && (!isDomainTopic(topic) || (!topicReview(topic.spec.review).enabled && !["note_pressure", "notes_changed"].includes(String(input.spec.observation?.trigger)))))
    throw new Error("Review requires an eligible domain Topic");
}
