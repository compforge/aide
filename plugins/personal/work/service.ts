import { externalActivity } from "../topic/activity.ts";
import { OUTPUT_TYPE, type OutputSpec, type OutputStatus } from "../output/model.ts";
import { ongoingView, ONGOING_TYPE, type OngoingSpec, type OngoingStatus } from "../ongoing/model.ts";
import { commentDraft, commentInputId, type CommentContact, type CommentTarget } from "../input/comment.ts";
import { ResourceAlreadyExists } from "@compforge/aide-plugin";
import { NOTE_TYPE, type NoteSpec, type NoteStatus } from "../note/model.ts";
import { noteRoot } from "../note/reconcile.ts";
import { upsertOngoing } from "../ongoing/service.ts";
import { readProcessingOwner, readTopicInScope } from "../topic/scope.ts";
import { isRootTopic } from "../topic/boundary.ts";
import { commitStatus } from "../status.ts";
import { isDeepStrictEqual } from "node:util";
import type { TopicResource } from "../topic/model.ts";
import { INPUT_TYPE, isInternalInput, type InputStatus } from "../input/model.ts";
import { resourceRef } from "../input/state.ts";
import { WorkInputRequestSchema } from "./model.ts";
import { workObservation } from "./status.ts";
import { workType } from "./resources.ts";
import { domainWorkPage, type WorkPageQuery } from "./page.ts";
import { digest } from "../identity.ts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Logger } from "pino";
import { TriggerSchema, nextOccurrence, validateTrigger, type Work } from "./model.ts";
import type { Store } from "./store.ts";

export const WorkDefinitionSchema = z.object({
  kind: z.enum(["task", "routine"]), title: z.string().trim().min(1),
  instruction: z.string().trim().min(1), trigger: TriggerSchema.nullable(),
}).strict();
export class OngoingInputUnavailable extends Error {
  constructor(readonly reason: "missing" | "closed") { super(reason); }
}

export type WorkDefinition = z.infer<typeof WorkDefinitionSchema>;
type OngoingDefinition = { kind: "ongoing"; topicUid?: string; title: string; progress?: string; question?: string; checkAt?: string };
const decisionText = z.string().trim().min(1).max(32000);
const appendMaterial = z.object({ id: z.string().min(1).optional(), text: decisionText.optional() }).strict()
  .refine(input => input.id !== undefined || input.text !== undefined, "Supply input.id or input.text");

function chiefDecision(topic: TopicResource, text: string, at: string) {
  const ref = resourceRef(topic);
  return {
    spec: { origin: "chief" as const, originId: isRootTopic(topic) ? "personal.gate" : "personal.chief", text, topicId: topic.spec.id },
    status: { topic: ref, route: { completedAt: at, result: { topics: [ref], reason: "Independent Chief decision" } },
      assess: { completedAt: at } },
  };
}
export function newWork(topicId: string, definition: WorkDefinition, now = new Date()): Work {
  const desired = WorkDefinitionSchema.parse(definition);
  validateTrigger(desired.kind, desired.trigger, now);
  return { id: randomUUID(), topicId, ...desired,
    conditions: [], status: desired.kind === "routine" ? "scheduled" : "ready", revision: 1,
    nextAt: nextOccurrence(desired.trigger, now), question: null, summary: "", summaryUid: "", summaryRevision: "", recent: [] };
}

/**
 * @spec Work starts in its creating Chief Topic; explicit organization may move idle ownership. Writes notify all matching resource watches.
 * @link docs/personal/README.md
 */
export class WorkService {
  constructor(private readonly store: Store, readonly topicId: string, private readonly log: Logger) {
    if (!topicId.trim()) throw new Error("Work tools require a topicId");
  }

  private scope() {
    const topic = this.store.topics.resource(this.topicId);
    return topic ? this.store.topics.scope(topic.metadata.uid).map(t => t.metadata.uid) : [];
  }

  list() {
    return this.store.workResources(this.scope()).map(r => this.store.toWork(r));
  }

  listPage(query: WorkPageQuery) {
    return domainWorkPage(this.store, this.store.topics.resource(this.topicId), query);
  }

  listItems({ kind, includeClosed = false, scope = "subtree" }: {
    kind?: Work["kind"] | "ongoing"; includeClosed?: boolean; scope?: "topic" | "subtree";
  } = {}) {
    const topic = this.store.topics.resource(this.topicId);
    if (!topic) return [];
    const topicUids = scope === "topic" ? [topic.metadata.uid] : this.store.topics.scope(topic.metadata.uid).map(t => t.metadata.uid);
    const delegated = kind === "ongoing" ? [] : this.store.workResources(topicUids).map(r => this.store.toWork(r)).filter(w => !kind || w.kind === kind);
    const ongoing = kind && kind !== "ongoing" ? [] : this.store.ongoingResources(topicUids, includeClosed).map(ongoingView);
    return [...delegated, ...ongoing];
  }

  async readItem(id: string) {
    const matter = this.store.resources.find<OngoingSpec, OngoingStatus>(ONGOING_TYPE, id);
    if (!matter) return this.read(id);
    const actor = this.store.topics.resource(this.topicId);
    if (!actor || matter.metadata.deletionTimestamp || !await readTopicInScope(this.store.client, actor, matter.status.move!.parentRef.uid))
      throw new Error("Ongoing is unavailable in this Topic");
    return { ...ongoingView(matter),
      inputs: this.store.resources.page(INPUT_TYPE, { matchIndex: { name: "handle", value: matter.metadata.uid }, limit: 32 }).items.map(i => i.metadata.name),
      outputs: this.store.resources.page<OutputSpec, OutputStatus>(OUTPUT_TYPE, { matchIndex: { name: "work", value: matter.metadata.uid }, limit: 32 })
        .items.map(o => ({ outputId: o.metadata.name, purpose: o.spec.purpose, phase: o.status.phase, deliveredAt: o.status.deliveredAt })) };
  }

  read(id: string) {
    const resource = this.store.findResource(id);
    if (!resource || resource.metadata.deletionTimestamp || !this.scope().includes(resource.status.move!.parentRef.uid))
      throw new Error(`Unknown work in this topic: ${id}`);
    return this.store.toWork(resource);
  }

  async createInput(text: string, key: string = randomUUID()): Promise<{ inputId: string }> {
    const content = decisionText.parse(text);
    const topic = await this.store.topics.ensure(this.topicId);
    const inputId = digest([topic.metadata.uid, "chief-input", key]);
    await this.store.client.create(INPUT_TYPE, { name: inputId, ...chiefDecision(topic, content, new Date().toISOString()) });
    this.log.info({ inputId, topicId: this.topicId }, "Chief decision recorded");
    return { inputId };
  }

  async resolveSource(id: string): Promise<{ uid: string; inputId?: string }> {
    const input = this.store.topics.inputStore.get(id);
    if (input) {
      if (isInternalInput(input.spec) || input.metadata.deletionTimestamp || !input.status.topic || !this.scope().includes(input.status.topic.uid))
        throw new Error("Work requires a business Input in this Topic");
      return { uid: input.metadata.uid, inputId: input.metadata.name };
    }
    const note = this.store.resources.find<NoteSpec, NoteStatus>(NOTE_TYPE, id);
    if (note) {
      const root = await noteRoot({ resources: this.store.client }, note);
      if (note.metadata.deletionTimestamp || !root || !this.scope().includes(root.metadata.uid)) throw new Error("Source Note unavailable in this Topic");
      return { uid: note.metadata.uid };
    }
    const work = await this.readItem(id);
    if (!work.uid) throw new Error("Source Work unavailable");
    return { uid: work.uid };
  }

  async updateOngoing(id: string, version: string, changes: { title?: string; progress?: string; outcome?: string; question?: string | null; checkAt?: string | null }, key: string) {
    const actor = this.store.topics.resource(this.topicId);
    if (!actor) throw new Error("Ongoing requires an active domain Chief");
    const matter = await upsertOngoing(this.store.client, actor, { ...changes, ongoingId: id, version }, key);
    this.log.info({ workId: id, topicId: this.topicId, checkAt: matter.checkAt, closed: !!matter.closure }, "Ongoing updated");
    return matter;
  }

  async create(definition: WorkDefinition, inputId?: string, key?: string, sourceUid?: string): Promise<Work>;
  async create(definition: OngoingDefinition, inputId?: string, key?: string, sourceUid?: string): Promise<ReturnType<typeof ongoingView>>;
  async create(definition: WorkDefinition | OngoingDefinition, inputId?: string, key: string = randomUUID(), sourceUid?: string): Promise<Work | ReturnType<typeof ongoingView>> {
    const topic = await this.store.topics.ensure(this.topicId);
    if (definition.kind === "ongoing") {
      if (inputId) sourceUid ??= this.store.topics.inputStore.get(inputId)?.metadata.uid;
      const { kind, ...plan } = definition;
      const matter = await upsertOngoing(this.store.client, topic, plan, key, sourceUid, inputId);
      this.log.info({ workId: matter.id, topicId: this.topicId, kind }, "Work tool created work");
      return matter;
    }
    const work = newWork(this.topicId, definition);
    if (inputId) sourceUid ??= this.store.topics.inputStore.get(inputId)?.metadata.uid;
    const origin = sourceUid ? digest([sourceUid, work.title]) : key;
    const initialInputId = inputId ?? digest([topic.metadata.uid, "chief-task", origin]);
    work.id = digest([topic.metadata.uid, work.kind, origin, inputId ?? null]);
    const type = workType(work.kind);
    if (this.store.resources.find(type, work.id)) return this.read(work.id);
    const spec = { parentRef: resourceRef(topic), title: work.title, instruction: work.instruction, paused: false, ...(sourceUid ? { sourceUid } : {}) };
    const status = { waiting: null };
    try {
      await commitStatus(this.store.client, work.kind === "task" ? [
        ...(!inputId ? [{ operation: "create" as const, type: INPUT_TYPE, name: initialInputId,
          ...chiefDecision(topic, work.instruction, new Date().toISOString()) }] : []),
        { operation: "create", type, name: work.id, spec: { ...spec, initialInputId }, status },
      ] : [{ operation: "create", type, name: work.id, spec: { ...spec, trigger: work.trigger }, status: { ...status, ...workObservation(work, 1), summaryRevision: "" } }]);
    } catch (error) {
      if (!(error instanceof ResourceAlreadyExists || error instanceof Error && error.name === "ResourceAlreadyExists") || !this.store.resources.find(type, work.id)) throw error;
    }
    this.log.info({ workId: work.id, topicId: this.topicId, kind: work.kind, sourceUid }, "Work tool created work");
    return this.read(work.id);
  }

  async appendOngoingComment(target: CommentTarget, text: string, contact: CommentContact, key: string) {
    const { inputId } = await this.appendInput(target.id, { text }, {}, key, { target, contact });
    return { inputId };
  }

  /** @spec Each Work receives an original Input once. Concurrent appends retain each recipient's receipt.
   * @link docs/personal/input.md#投递与办理
   */
  async appendInput(id: string, material: z.input<typeof appendMaterial>, raw: z.input<typeof WorkInputRequestSchema> = {}, key: string = randomUUID(),
    comment?: { target: CommentTarget; contact: CommentContact }) {
    const request = WorkInputRequestSchema.parse(raw);
    const actor = this.store.topics.resource(this.topicId);
    if (!actor) throw new Error("Work Topic is unavailable");
    const { id: suppliedId, text } = appendMaterial.parse(material);
    const inputId = suppliedId ?? (comment ? commentInputId(comment.target, key) : digest([actor.metadata.uid, "chief-input", key]));
    const at = new Date().toISOString();
    const ref = resourceRef(actor);
    for (let attempt = 0; ; attempt++) {
      const matter = this.store.resources.find<OngoingSpec, OngoingStatus>(ONGOING_TYPE, id);
      if (comment && (!matter || matter.metadata.uid !== comment.target.uid || matter.metadata.deletionTimestamp || matter.status.move!.parentRef.uid !== actor.metadata.uid))
        throw new OngoingInputUnavailable("missing");
      const draft = text === undefined ? undefined : comment
        ? commentDraft(actor, resourceRef(matter!), text, comment.contact, at)
        : chiefDecision(actor, text, at);
      if (matter && (matter.metadata.deletionTimestamp || !this.scope().includes(matter.status.move!.parentRef.uid))) throw new Error("Ongoing is outside this Topic");
      const work = matter ? ongoingView(matter) : this.read(id);
      const ongoing = work.kind === "ongoing";
      const target = work.kind === "ongoing" ? matter! : this.store.resources.get(workType(work.kind), id);
      const input = this.store.topics.inputStore.get(inputId);
      if (input) {
        if (input.metadata.deletionTimestamp || !input.status.topic || !this.scope().includes(input.status.topic.uid))
          throw new Error("Input is unavailable in this Topic");
        if (draft && (input.spec.origin !== draft.spec.origin || input.spec.originId !== draft.spec.originId ||
          input.spec.topicId !== draft.spec.topicId || input.spec.text !== draft.spec.text))
          throw new ResourceAlreadyExists("Input identity already exists with different content or owner");
        if (isInternalInput(input.spec)) throw new Error("Maintenance Input cannot be delegated");
        if (input.spec.origin === "source" && request.action !== "context") throw new Error("Source facts cannot be control requests");
      } else if (!draft || this.store.topics.inputStore.receipt(inputId)) throw new Error(`Input missing: ${inputId}`);
      const previous = input?.status.handle?.[target.metadata.uid];
      if (previous) {
        if (!isDeepStrictEqual(previous.request, request)) throw new Error("Input already has a different Work request");
        return { ...work, inputId };
      }
      if (ongoing && (work.closure || !["answer", "context"].includes(request.action))) {
        if (comment) throw new OngoingInputUnavailable("closed");
        throw new Error("Only open Ongoing accepts material or answers");
      }
      const handle = { ...input?.status.handle, [target.metadata.uid]: { resource: resourceRef(target), assignedAt: at, request } };
      try {
        const root = comment && !input ? await readProcessingOwner(this.store.client, ref) : undefined;
        const [, saved] = await commitStatus(this.store.client, [
          { operation: "patchStatus", resource: target, patch: ongoing ? {} : { idleSince: null, agentStoppedAt: null } },
          input ? { operation: "patchStatus", resource: input, patch: { handle } }
            : { operation: "create", type: INPUT_TYPE, name: inputId, spec: draft!.spec, status: { ...draft!.status, handle } },
          ...(root ? [{ operation: "patchStatus" as const, resource: root, patch: externalActivity(root, at) }] : []),
        ]);
        // Admission can return another caller’s identical Input. Append to that version if it has other recipients.
        if (!input && !isDeepStrictEqual((saved?.status as InputStatus)?.handle?.[target.metadata.uid]?.request, request)) {
          if (attempt >= 8) throw new Error("Concurrent Input append did not settle");
          continue;
        }
      } catch (error) {
        if (attempt >= 8 || !/version conflict/.test(String(error))) throw error;
        continue;
      }
      this.log.info({ inputId, workId: id, topicId: this.topicId, action: request.action }, "Input appended to Work");
      return { ...(matter ? ongoingView(matter) : this.read(id)), inputId };
    }
  }

  async delete(id: string, revision: number): Promise<void> {
    const work = this.read(id);
    if (work.revision !== revision) throw new Error(`Work ${id} revision changed; read it again before deleting`);
    await this.store.delete(id);
    this.log.info({ workId: id, topicId: this.topicId, kind: work.kind, revision }, "Deleted work");
  }
}
