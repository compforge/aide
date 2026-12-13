import type { ResourceContext } from "../context.ts";
import type { Resource, Address, ResourceRef } from "@compforge/aide-plugin";
import type { InputSpec, InputStatus } from "../input/model.ts";
import type { OutputView } from "../output/view.ts";
import type { LoopExecution } from "../execution/loop.ts";
import type { TopicReview } from "./review.ts";
export const TOPIC_TYPE = { apiVersion: "aide.dev/v1alpha5", kind: "Topic" } as const;
export const DEFAULT_TOPIC_ID = "default";
export const GATE_TOPIC_ID = "gate";
export interface TopicSpec { maxNotes?: number; address?: import("../address/model.ts").AddressRef; id: string; name?: string; default?: boolean; review?: TopicReview;
  people?: import("../person/model.ts").PersonRefs; topicKey?: string; primary?: boolean; parentRef?: ResourceRef & { uid: string } }
export interface TopicStatus extends ResourceContext {
  move?: import("../node/move.ts").Move & { reviewedContentVersion?: string };
  notePressure?: import("../note/pressure.ts").NotePressure;
  reclamation?: { version: string; reason: string; writer: NonNullable<import("../note/model.ts").NoteStatus["writer"]> };
  assignmentRefresh?: { version: string; cursor: string; complete: boolean };
  conditions?: import("../conditions.ts").Condition[];
  organization?: import("./ref.ts").Organization;
  lastInputAt?: string;
  organizeSince?: string;
  organizedAt?: string;
  /** Domain handoffs are acknowledged on Organize delivery. Local Chief edits do not request another handoff. */
  weaveSince?: string;
  weaveRevision?: number;
  notifiedWeaveRevision?: number;
  lastError?: string | null;
  agent?: import("@compforge/aide-plugin").AgentStatus & { promptTokens?: number; stowSince?: string; stowInputId?: string };
  chiefWorkload?: import("./workload.ts").ChiefWorkload;
  /** Secretary retains request identity and no-progress backoff independently of Input retention. */
  maintenanceChecks?: Partial<Record<"aide:curate" | "aide:organize" | "material_distribution", { checkedAt: string; fingerprint: string; attempts: number }>>;
  yieldToInput?: boolean;
  summaryCheckAt?: string;
  reviewCheckedAt?: string | null;
  idleReviewCount?: number;
  idleReviewReset?: { at: string; previousCount: number } | null;
  idleSince?: string;
  execution?: LoopExecution | null;
  receipts: Array<{ key: string; responseId: string }>;
}
export function changedTree(status: TopicStatus, at: string) {
  const revision = status.weaveRevision ?? 0;
  const outstanding = revision > (status.notifiedWeaveRevision ?? 0);
  return { weaveRevision: revision + 1, weaveSince: outstanding ? status.weaveSince ?? at : at };
}
export type TopicResource = Resource<TopicSpec, TopicStatus>;
/** @spec A key's original Topic remains its fallback across moves. Existing single bindings predate the flag. */
export const isPrimaryTopic = (topic: Pick<TopicResource, "spec">) => !!topic.spec.topicKey && topic.spec.primary !== false;

export function topicName(topic: TopicResource): string {
  return topic.spec.name || topic.spec.id || topic.metadata.name;
}
export type TopicDeletionBlock = "busy" | "work" | "default" | "gate" | "children" | "knowledge";
export type TopicDeletion = { deleted: true } | { deleted: false; reason: "missing" | "changed" | TopicDeletionBlock };
/** The transactional validator owns deletion rules; callers can present expected refusals without duplicating them. */
export class TopicDeletionBlocked extends Error {
  constructor(readonly reason: TopicDeletionBlock, message: string) { super(message); }
}
export interface Topic extends TopicSpec {
  revision: number; createdAt: string; pendingInputIds: string[]; outputs: OutputView[];
}
/** Presentation only: never overwrite an Input's resource version or routing status with Topic state. */
export interface Consumption { phase?: "running" | "done" | "failed"; executionId?: string; summary?: string; error?: string }
export type TopicInput = Resource<InputSpec, InputStatus> & { topicId: string; consumption: Consumption };
export interface TopicRun { id: string; topicId: string; input?: TopicInput; status: Consumption }
export function initialTopicName(text: string): string { return text.replace(/\s+/g, " ").trim().slice(0, 80); }
