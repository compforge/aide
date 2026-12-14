import { entersGate, gateDelegation } from "../input/conversation.ts";
import { DELEGATED_WORK_TYPES, type WorkResource } from "../work/resources.ts";
import { BATCH_TYPE, type BatchStatus } from "../batch/model.ts";
import { ONGOING_TYPE, type OngoingSpec, type OngoingStatus } from "../ongoing/model.ts";
import { isDomainTopic, isRootTopic } from "./boundary.ts";
import { externalActivity } from "./activity.ts";
import { AddressRefSchema, type AddressRef } from "../address/model.ts";
import { OUTPUT_TYPE } from "../output/model.ts";
import { Addresses, type AddressTarget } from "../address/service.ts";
import { replyIdentity } from "../address/reply.ts";
import { commitStatus } from "../status.ts";
import { agentCall } from "../observation/reference.ts";
import { ensureGateTopic } from "./root.ts";
import { ensureDefaultTopic } from "./default.ts";
import { processingScope } from "./scope.ts";
import { resourceRef, belongsToTopic } from "../input/state.ts";
import { randomUUID } from "node:crypto";
import type { ResourceClient } from "@compforge/aide-plugin";
import { InputAttention, isInternalInput, inputAttention, type InputSpec, type InputSubmission } from "../input/model.ts";
import { isDeepStrictEqual } from "node:util";
import { receiverIdentity, type SayInput, type SayReceipt } from "../output/model.ts";
import { InputStore } from "../input/store.ts";
import { PluginResourceStore } from "../../../src/host/plugin/resource/store.ts";
import { DEFAULT_TOPIC_ID, GATE_TOPIC_ID, TOPIC_TYPE, initialTopicName, type Topic, type TopicResource, type TopicInput, type TopicRun, type TopicSpec, type TopicStatus } from "./model.ts";
import { outputView, type OutputDraft, type OutputView } from "../output/view.ts";
import { OutputStore } from "../output/store.ts";
import { outputWrite } from "../output.ts";
import { digest } from "../identity.ts";
import { topicReview } from "./review.ts";
export const topicKey = digest;

function replyApp(spec: InputSpec) {
  const app = spec.observation?.accountId;
  return spec.origin === "channel" && spec.originId === "lark" && typeof app === "string" ? app : undefined;
}

/** @spec Topic is a Personal Resource. Input assessment is global; Topic routing determines material visibility and each Output records its producer. */
export class TopicStore {
  constructor(readonly resources: PluginResourceStore, private readonly client: ResourceClient, readonly inputStore: InputStore, readonly outputStore = new OutputStore(resources.storage.home),
    private readonly resolveContact?: () => Promise<{ target: AddressRef; receivers: import("@compforge/aide-plugin").ResourceRef[] }>) {}

  /** @spec A late Chief observation never updates a replacement Topic or a new session.
   * @link docs/personal/topic.md#更新范围
   * @case tests/topic.test.ts
   */
  recordPromptUsage(topic: TopicResource, sessionId: string, promptTokens: number | null, threshold: number): void {
    const current = this.byRef(resourceRef(topic));
    if (!current || !isDomainTopic(current) || current.status.agent?.sessionId !== sessionId) return;
    const agent = current.status.agent;
    if (!agent.stowInputId && (agent.promptTokens ?? null) === promptTokens) return;
    const stowSince = promptTokens !== null && promptTokens > threshold
      ? (agent.stowInputId ? undefined : agent.stowSince) ?? new Date().toISOString() : null;
    this.resources.patchStatus(TOPIC_TYPE, current.metadata.name, { agent: { promptTokens, stowSince, stowInputId: null } },
      { namespace: current.metadata.namespace, expectedUid: current.metadata.uid, expectedResourceVersion: current.metadata.resourceVersion });
  }

  /** Gate records arrival in the handoff transaction. Older replays cannot move the work window back. */
  recordExternalActivity(topic: TopicResource, at: string): void {
    if (topic.status.lastInputAt && topic.status.lastInputAt >= at) return;
    this.resources.patchStatus(TOPIC_TYPE, topic.metadata.name, externalActivity(topic, at),
      { namespace: topic.metadata.namespace, expectedUid: topic.metadata.uid, expectedResourceVersion: topic.metadata.resourceVersion });
  }

  resource(id: string): TopicResource | undefined {
    const resource = this.resources.find<TopicSpec, TopicStatus>(TOPIC_TYPE, topicKey(id));
    return resource?.metadata.deletionTimestamp ? undefined : resource;
  }
  byRef(ref: import("@compforge/aide-plugin").ResourceRef): TopicResource | undefined {
    const topic = this.resources.find<TopicSpec, TopicStatus>(TOPIC_TYPE, ref.name, ref.namespace);
    return topic && topic.metadata.uid === ref.uid && !topic.metadata.deletionTimestamp ? topic : undefined;
  }
  byKey(key: string): TopicResource | undefined {
    return this.resources.list<TopicSpec, TopicStatus>(TOPIC_TYPE, { matchIndex: { name: "primaryKey", value: key } })[0];
  }
  list(): Topic[] { return this.resources.list<TopicSpec, TopicStatus>(TOPIC_TYPE).filter((r) => !r.metadata.deletionTimestamp && !isRootTopic(r)).map((r) => this.project(r as TopicResource)); }
  get(id: string): Topic | undefined { const r = this.resource(id); return r && this.project(r); }
  /** @spec The creating Channel supplies its address and first-input name before asynchronous routing; later attachment cannot replace either. */
  async ensure(id: string, address?: AddressTarget, name?: string): Promise<TopicResource> {
    if (id === GATE_TOPIC_ID) return ensureGateTopic(this.client);
    if (id === DEFAULT_TOPIC_ID) return ensureDefaultTopic(this.client);
    const previous = this.resources.find<TopicSpec, TopicStatus>(TOPIC_TYPE, topicKey(id));
    if (previous?.metadata.deletionTimestamp) throw new Error("Topic is being deleted; retry after deletion completes");
    if (previous) return previous;
    return this.client.create(TOPIC_TYPE, { name: topicKey(id), spec: { id, ...(name ? { name } : {}), ...(address ? { address: new Addresses(this.resources.storage.home).ref(address) } : {}), review: topicReview() }, status: { receipts: [] } });
  }
  /**
   * @spec Presentation follows the completing execution when recorded; the original admission stays on Input for recovery.
   * @link docs/personal/input.md#归属与-chief-通知
   * @case tests/input-assessment.test.ts
   */
  inputs(topicId?: string): TopicInput[] {
    const selected = topicId ? this.resource(topicId) : undefined;
    if (topicId && !selected) return [];
    const all = selected ? this.scope(selected.metadata.uid) : this.listResources();
    const members = new Set(all.map(t => t.metadata.uid));
    const outputExecutions = new Map(this.outputStore.list().flatMap(o => o.spec.executionId
      ? Object.values(o.spec.inputUids ?? {}).map(uid => [uid, o.spec.executionId!] as const) : []));
    const inputs = selected
      ? [...new Map(all.flatMap(t => this.inputStore.query("topic", t.metadata.uid)).map(i => [i.metadata.uid, i])).values()]
      : this.inputStore.list();
    return inputs.flatMap(input => {
      const binding = input.status.topic && members.has(input.status.topic.uid) ? input.status.topic : undefined;
      if (!binding) return [];
      const topic = selected ?? all.find(t => t.metadata.uid === binding?.uid);
      if (!topic) return [];
      const receipt = input.status.assess;
      return [{ ...input, topicId: topic.spec.id, consumption: {
        phase: receipt?.completedAt ? "done" as const : undefined,
        executionId: receipt?.completedBy?.executionId ?? receipt?.executionId ?? outputExecutions.get(input.metadata.uid), summary: receipt?.result?.summary,
      } }];
    });
  }
  input(id: string, topicId?: string): TopicInput | undefined {
    const inputs = this.inputs(topicId).filter((i) => i.metadata.name === id);
    if (inputs.length > 1) throw new Error("Specify Topic when reading shared Input processing");
    return inputs[0];
  }
  async submit(id: string, spec: InputSubmission): Promise<ReturnType<InputStore["submit"]>> {
    const initialTopic = entersGate(spec) ? resourceRef(await ensureGateTopic(this.client)) : undefined;
    return this.inputStore.submit(spec.topicKey ?? spec.topicId ?? "personal", id, spec, initialTopic ? { initialTopic, topic: initialTopic } : {});
  }
  /** @spec A scoped progress query reads only its Topic and subtree, never projects unrelated Topics.
   * @case tests/lark-progress.test.ts
   * @link docs/channel/lark.md
   */
  runs(topicId?: string): TopicRun[] {
    const runs: TopicRun[] = this.inputs(topicId).map((input) => ({ id: input.metadata.name, topicId: input.topicId, input, status: input.consumption }));
    const selected = topicId ? this.resource(topicId) : undefined;
    const topics = topicId ? selected ? [selected] : [] : this.listResources();
    for (const topic of topics) {
      const execution = topic.status.execution;
      if (execution) runs.push({ id: execution.id, topicId: topic.spec.id, status: { phase: "running", executionId: execution.id } });
    }
    return runs;
  }
  async setReviewEnabled(id: string, enabled: boolean): Promise<import("./review.ts").TopicReview> {
    const c = this.resource(id); if (!c) throw new Error("Topic does not exist");
    const review = topicReview(c.spec.review);
    if (review.enabled === enabled) return review;
    review.enabled = enabled;
    await this.client.replace(c, { ...c.spec, review }, { ...c.status, reviewCheckedAt: null, idleReviewCount: 0, idleReviewReset: null,
      ...(enabled ? { idleSince: new Date().toISOString() } : {}) });
    return review;
  }
  outputs(topicId?: string): OutputView[] {
    const selected = topicId ? this.resource(topicId) : undefined;
    const resources = topicId ? selected ? this.scope(selected.metadata.uid) : [] : this.listResources();
    return resources.flatMap((c) => this.outputStore.list({ topicUid: c.metadata.uid }).map(output => outputView(output, this.outputStore.streams)))
      .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
  }
  private listResources(id?: string): TopicResource[] {
    return this.resources.list<TopicSpec, TopicStatus>(TOPIC_TYPE)
      .filter((c) => !c.metadata.deletionTimestamp && (!id || c.spec.id === id));
  }
  async archive(id: string, outputs: OutputDraft[], receipts: Array<{ key: string; responseId: string }> = []): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const c = await this.ensure(id);
      try {
        await commitStatus(this.client, [
          { operation: "patchStatus", resource: c, patch: { receipts: [...new Map([...c.status.receipts, ...receipts].map((r) => [r.key, r])).values()].slice(-100) } },
          ...outputs.map((o) => outputWrite(c, o)),
        ]);
        return;
      } catch (error) {
        if (attempt >= 8 || !/version conflict/.test(String(error))) throw error;
      }
    }
  }
  response(key: string): OutputView | undefined {
    for (const c of this.listResources()) {
      const receipt = c.status.receipts.find((r) => r.key === key);
      const output = receipt && this.outputStore.get(receipt.responseId);
      if (output) return outputView(output, this.outputStore.streams);
    }
  }
  async say(topicId: string, inputId: string | undefined, text: string, executionId?: string,
    options: Omit<SayInput, "text"> & { contentKind?: "agent" } = {}, owner?: import("@compforge/aide-plugin").Resource<unknown, { agent?: import("@compforge/aide-plugin").AgentStatus; execution?: { id: string } | null }>): Promise<SayReceipt> {
    const initial = await this.ensure(topicId);
    const evidence = [...new Set(options.inputIds)].map(id => {
      const input = this.inputStore.get(id);
      if (!input) throw new Error(`say Input is not attached to this Topic: ${id}`);
      return input;
    });
    const reminders = evidence.filter(i => i.spec.origin === "aide:followup");
    const asking = options.purpose === "question";
    if (reminders.length && !asking) throw new Error("Use ask_me to ask about an Ongoing");
    if (asking && (!options.workId || owner || !executionId || initial.status.execution?.id !== executionId || !evidence.length
      || !options.to?.me || options.target || options.receivers || options.respondToInputId))
      throw new Error("Only the active Chief may ask Me privately about an Ongoing");
    if (asking) {
      const batches = new Set(this.resources.list<unknown, BatchStatus>(BATCH_TYPE, { matchIndex: { name: "deliveryExecution", value: executionId! } }).map(b => b.metadata.uid));
      if (evidence.some(i => i.status.assess?.executionId !== executionId && !batches.has(i.status.batchId ?? "")
        || isInternalInput(i.spec) && i.spec.origin !== "aide:followup"))
        throw new Error("Question requires an admitted business Input or Ongoing followup");
    }
    const readSubject = () => {
      if (!options.workId) return;
      const matter = this.resources.find<OngoingSpec, OngoingStatus>(ONGOING_TYPE, options.workId);
      const delegated = !matter && !asking ? DELEGATED_WORK_TYPES.map(t => this.resources.find<WorkResource["spec"], WorkResource["status"]>(t, options.workId!)).find(w => w) : undefined;
      const work = matter ?? delegated;
      const topicUid = matter?.status.move!.parentRef.uid ?? delegated?.status.move!.parentRef.uid;
      if (!work || work.metadata.deletionTimestamp || owner && owner.metadata.uid !== work.metadata.uid || !this.scope(initial.metadata.uid).some(t => t.metadata.uid === topicUid))
        throw new Error("Work is unavailable in this scope");
      if (asking && (!matter || matter.status.closure)) throw new Error("Question requires an open Ongoing");
      if (asking && reminders.some(i => i.spec.observation?.ongoingUid !== matter?.metadata.uid))
        throw new Error("Use the Ongoing assigned to this followup");
      return { work, question: matter?.spec.question };
    };
    const subject = readSubject();
    // Legacy questions used the reminder name as their Output identity.
    const legacy = reminders.find(i => this.outputStore.get(i.metadata.name)?.spec.work?.uid === subject?.work.metadata.uid
      || this.outputStore.storage.receipt(`output:${i.metadata.name}`));
    const id = legacy?.metadata.name ?? (asking && subject ? digest([subject.work.metadata.uid, subject.question ?? null, evidence.map(i => i.metadata.uid).sort()])
      : options.idempotencyKey ? digest([initial.metadata.uid, executionId ?? "", options.idempotencyKey]) : randomUUID());
    const previous = this.outputStore.get(id);
    if (options.respondToInputId && options.to) throw new Error("say cannot combine respondToInputId with to");
    const inputIds = [...new Set([...(options.inputIds ?? (inputId ? [inputId] : [])), ...(options.respondToInputId ? [options.respondToInputId] : [])])];
    const attached = (id: string) => {
      const input = this.inputStore.get(id);
      const members = new Set(this.scope(initial.metadata.uid).map(t => t.metadata.uid));
      const assigned = owner ? input?.status.handle?.[owner.metadata.uid] : input &&
        (belongsToTopic(input, resourceRef(initial), members));
      if (!input || !assigned) throw new Error(`say Input is not attached to this Topic: ${id}`);
      return input;
    };
    for (const id of inputIds) attached(id);
    let target = options.target && AddressRefSchema.parse(options.target);
    let replyToMessageId: string | undefined;
    let replyAppId: string | undefined;
    let replyTo: import("../output/model.ts").OutputSpec["replyTo"];
    let conversation = isRootTopic(initial) ? resourceRef(initial) : undefined;
    let receivers = options.receivers === undefined ? undefined : [...options.receivers];
    if (options.to) {
      if (target || options.receivers !== undefined) throw new Error("say must choose contact Me or an explicit destination");
      if (!this.resolveContact) throw new Error("Me contact is unavailable");
      const destination = previous ? { target: previous.spec.target, receivers: previous.spec.receivers?.toJSON() } : await this.resolveContact();
      target = destination.target; receivers = destination.receivers;
    }
    if (options.respondToInputId) {
      const replyInput = attached(options.respondToInputId), reply = replyInput.spec;
      const identity = replyIdentity(replyInput);
      if (!reply.handoff && reply.origin !== "channel" && reply.origin !== "comment" && !(reply.origin === "source" && identity?.mentionMe))
        throw new Error("Source reply requires an original group mention of Me within existing authority");
      const delegated = gateDelegation(replyInput);
      if (delegated) conversation = delegated.gate;
      // A delegated Work can report after its Chief has already opened a live reply to the same message.
      replyTo = reply.handoff || delegated && owner ? undefined : { input: resourceRef(replyInput), key: identity?.key ?? replyInput.metadata.uid, ...(identity ? { messageId: identity.messageId } : {}) };
      const priorReply = replyTo && this.resources.page<import("../output/model.ts").OutputSpec, import("../output/model.ts").OutputStatus>(OUTPUT_TYPE, { limit: 1, matchIndex: { name: "reply", value: replyTo.key } }).items[0];
      if (priorReply && priorReply.metadata.name !== id) return { outputId: priorReply.metadata.name, accepted: true };
      if (reply.source && (!target || target.uid === reply.source.uid)) {
        target ??= reply.source;
        replyAppId = replyApp(reply);
        replyToMessageId = identity?.messageId ?? reply.replyToMessageId;
      }
      // A direct reply identifies its sender; explicit receivers (including []) remain the caller's decision.
      if (receivers === undefined && reply.sender) receivers = [reply.sender];
      if (!target) throw new Error(`Reply Input has no address: ${options.respondToInputId}`);
    }
    // A repeated tool call keeps its admitted destination even if new immediate Inputs have arrived.
    if (!target && previous) {
      target = previous.spec.target; replyAppId = previous.spec.replyAppId; replyToMessageId = previous.spec.replyToMessageId;
      receivers ??= previous.spec.receivers?.toJSON();
    }
    if (!target) {
      const candidates = (inputIds.length ? inputIds : owner ? [] : this.pending(initial.metadata.uid).map(i => i.metadata.name)).map(attached)
        .filter((i) => !!i.spec.handoff || i.spec.origin === "channel" && inputAttention(i.spec) === InputAttention.Immediate);
      if (candidates.length) {
        const first = candidates[0]!.spec.source;
        if (first && candidates.every(i => i.spec.source && first.uid === i.spec.source.uid)) {
          target = first;
          const delegated = candidates.map(gateDelegation).filter(h => !!h);
          if (delegated.length === candidates.length && delegated.every(h => h.gate.uid === delegated[0]!.gate.uid)) conversation = delegated[0]!.gate;
          if (receivers === undefined && candidates.every(i => i.spec.sender?.uid === candidates[0]!.spec.sender?.uid) && candidates[0]!.spec.sender) receivers = [candidates[0]!.spec.sender];
          const apps = new Set(candidates.map(i => replyApp(i.spec)));
          if (apps.size > 1) throw new Error("Replies across Lark apps require respondToInputId");
          replyAppId = replyApp(candidates[0]!.spec);
          const coordinates = new Set(candidates.map(i => i.spec.replyToMessageId));
          if (coordinates.size === 1) replyToMessageId = candidates[0]!.spec.replyToMessageId;
        }
      }
      // @spec Rules resolve an unambiguous reply; the Agent can choose an explicit address. An unresolved choice contacts Me.
      // @link docs/personal/output.md#地址与收件处
      if (!target && this.resolveContact) {
        const destination = await this.resolveContact();
        target = destination.target;
        if (receivers !== undefined && !isDeepStrictEqual(receiverIdentity({ receivers }), receiverIdentity({ receivers: destination.receivers })))
          throw new Error("Default say contacts Me; other receivers require an explicit target");
        receivers = destination.receivers;
      }
    }
    if (!target) throw new Error("say requires an explicit target or a configured default Address");
    for (let attempt = 0; ; attempt++) {
      const c = this.resource(topicId);
      if (!c || c.metadata.uid !== initial.metadata.uid) throw new Error("Output Topic was replaced");
      if (owner) {
        const latest = await this.client.get<unknown, { agent?: import("@compforge/aide-plugin").AgentStatus; execution?: { id: string } | null }>(resourceRef(owner));
        if (!latest || latest.metadata.deletionTimestamp) throw new Error("Output owner is no longer active");
        owner = latest;
      }
      if (executionId && (owner ? owner.status.execution?.id : c.status.execution?.id) !== executionId) throw new Error("Output execution is no longer active");
      const latestSubject = readSubject();
      const matter = latestSubject?.work;
      if (subject && (matter?.metadata.uid !== subject.work.metadata.uid || asking && latestSubject?.question !== subject.question))
        throw new Error("Ongoing question changed during submission");
      if (legacy && (this.outputStore.get(id) || this.outputStore.storage.receipt(`output:${id}`))) return { outputId: id, accepted: true };
      if (asking && this.outputStore.get(id)?.spec.work?.uid === matter?.metadata.uid) return { outputId: id, accepted: true };
      const draft: OutputDraft = { id, topicId, text, workId: null };
      // @spec Provenance belongs to the first admission. System notices have no agent execution;
      // their deduplication key is not a tool-call ID, even when this Topic has an active Chief.
      // @link docs/observation.md
      // @case tests/output.test.ts
      const accepted = this.outputStore.get(id);
      const createdBy = accepted ? accepted.spec.createdBy
        : executionId ? agentCall((owner ?? c).status, options.idempotencyKey) : undefined;
      const association = { ...(matter ? { work: resourceRef(matter), purpose: options.purpose } : {}), ...(conversation ? { conversation } : {}), ...(options.contentKind ? { contentKind: options.contentKind } : {}), ...(replyAppId ? { replyAppId } : {}), ...(replyToMessageId ? { replyToMessageId } : {}), ...(replyTo ? { replyTo } : {}), ...(options.references ? { references: options.references } : {}), ...(options.notes ? { notes: [...options.notes] } : {}), ...(createdBy ? { createdBy } : {}), ...(owner ? { producer: resourceRef(owner) } : {}), target, ...(receivers !== undefined ? { receivers } : {}), ...(executionId ? { executionId } : {}), ...(inputIds.length ? { inputIds, inputUids: Object.fromEntries(inputIds.map(id => [id, attached(id).metadata.uid])) } : {}) };
      try {
        await commitStatus(this.client, [
          { operation: "patchStatus", resource: c, patch: {} },
          ...(owner ? [{ operation: "patchStatus" as const, resource: owner, patch: {} }] : []),
          outputWrite(c, draft, association),
          ...(matter && matter.metadata.uid !== owner?.metadata.uid ? [{ operation: "patchStatus" as const, resource: matter, patch: {} }] : []),
        ]);
        return { outputId: id, accepted: true };
      } catch (error) {
        if (replyTo && /Message already has a reply Output/.test(String(error))) {
          const published = this.resources.page<import("../output/model.ts").OutputSpec, import("../output/model.ts").OutputStatus>(OUTPUT_TYPE,
            { limit: 1, matchIndex: { name: "reply", value: replyTo.key } }).items[0];
          if (published) return { outputId: published.metadata.name, accepted: true };
        }
        if (attempt >= 8 || !/version conflict/.test(String(error))) throw error;
      }
    }
  }
  async setPeople(id: string, uid: string, version: string, people: import("../person/model.ts").PersonRef[]) {
    const topic = this.resource(id);
    if (!topic || topic.metadata.uid !== uid) throw new Error("Topic no longer exists");
    return this.client.patch(topic, { type: "merge", value: { spec: { people } } }, { resourceVersion: version });
  }
  scope(uid: string) {
    const storage = this.resources.storage;
    const row = storage.db.prepare(`SELECT key FROM resources WHERE uid = ? AND scope = ? AND kind = 'aide.dev/Topic' AND json_extract(data, '$.object.apiVersion') = '${TOPIC_TYPE.apiVersion}'`)
      .get(uid, this.resources.scope);
    const root = row ? storage.read(row.key as string)?.object as TopicResource | undefined : undefined;
    return root && root.metadata.namespace === "v1" ? processingScope(root, parent => this.resources.list<TopicSpec, TopicStatus>(TOPIC_TYPE,
      { namespace: parent.metadata.namespace, matchIndex: { name: "parent", value: parent.metadata.uid } })) : [];
  }
  pending(uid: string) {
    const inputs = this.scope(uid).flatMap(t => this.inputStore.query("assessPending", t.metadata.uid));
    return [...new Map(inputs.map(i => [i.metadata.uid, i])).values()];
  }
  private project(r: TopicResource): Topic {
    const pending = this.pending(r.metadata.uid);
    return { ...r.spec, parentRef: r.status.move?.parentRef, name: r.spec.name || initialTopicName(pending[0]?.spec.text ?? ""), revision: Number(r.metadata.resourceVersion), createdAt: r.metadata.creationTimestamp,
      pendingInputIds: pending.map(i => i.metadata.name), outputs: this.outputStore.list({ topicUid: r.metadata.uid }).map(output => outputView(output, this.outputStore.streams)) };
  }
}
