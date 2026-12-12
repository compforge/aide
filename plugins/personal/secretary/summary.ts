import { inWorkWindow } from "../topic/activity.ts";
import { isResourceVersionConflict, type PluginContext, type ResourceCommit, type Watch, type ResourceReader } from "@compforge/aide-plugin";
import { ADDRESS_TYPE } from "../address/model.ts";
import { PERSON_TYPE, type PersonResource, type PersonReviewNote } from "../person/model.ts";
import { NOTE_TYPE, noteVersion, type NoteResource } from "../note/model.ts";
import type { SummaryResource } from "../note/summary.ts";
import { SummaryOwnerSchema } from "../input/review.ts";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";
import { inputRef, resourceRef } from "../input/state.ts";
import { reviewAttention } from "./candidate.ts";
import { digest } from "../identity.ts";
import { commitStatus } from "../status.ts";
import { participatingProfiles } from "../input/participation.ts";
import { readChildren } from "../topic/tree.ts";
import { noteRoot } from "../note/reconcile.ts";
import { TOPIC_TYPE, type TopicResource } from "../topic/model.ts";
import { readProcessingScope } from "../topic/scope.ts";

const interval = 15 * 60_000;
const reviewQuestions = {
  Topic: "What have we learned about the subject of this Topic? Which aspects of its scope, constraints, decisions and reusable conclusions help readers understand a new matter in this domain? Check what still applies and what may have changed. Read the Topic in its current place in the tree. Keep child-specific details with the child and retain milestones only when they explain the current state.",
  Person: "What have we learned about this person that would help someone collaborating with them in another domain? Consider their continuing responsibilities, expressed views, preferences and working style in the circumstances where they apply. Read their profile and Notes associated through people across Topics. Distinguish their own statements from others' accounts and one-off assignments from continuing roles.",
  Address: "When entering this communication place again, what do you need to know to decide whether it suits the discussion and how to communicate here? Read the Address and Notes associated through addresses. Keep its recurring purpose, audience and communication conventions. A conversation held here is evidence about the place only when it establishes a lasting use or convention. Known participants are partial evidence of audience and grant no disclosure authority.",
} as const;

async function oldestWithNotes(reader: ResourceReader, type: typeof TOPIC_TYPE | typeof PERSON_TYPE | typeof ADDRESS_TYPE,
  activeTopics: readonly TopicResource[]) {
  const association = type.kind === "Person" ? "recentPeople" : type.kind === "Address" ? "recentAddresses" : "recentSubject";
  if (!activeTopics.length) return;
  let cursor: string | undefined;
  do {
    const page = await reader.page<unknown, SummaryResource["status"]>(type, { namespace: "v1", limit: 32, continue: cursor,
      matchIndex: { name: "summaryReview", value: "owner" }, direction: "asc" });
    const eligible = type.kind === "Topic" ? new Set(activeTopics.map(t => t.metadata.uid))
      : await participatingProfiles(reader, activeTopics, page.items.map(o => o.metadata.uid));
    for (const owner of page.items) {
      if (!eligible.has(owner.metadata.uid)) continue;
      if (owner.status.summaryRevision?.startsWith("group-") && owner.status.summaryDemandSeen !== owner.status.summaryRevision) continue;
      if (owner.status.summaryRevision) return owner;
      for (const name of new Set(["recentSubject", association])) {
        const notes = await reader.page(NOTE_TYPE, { matchIndex: { name, value: owner.metadata.uid }, limit: 1 });
        if (notes.items.length) return owner;
      }
    }
    cursor = page.metadata.continue;
  } while (cursor);
}

/** Gate owns the quarter-hour clock. Only an empty check or a committed dispatch consumes a slot.
 * @link docs/personal/secretary.md#摘要复核
 * @case tests/summary-review.test.ts
 */
export async function summaryCandidate(context: Pick<PluginContext, "resources" | "logger">, gate: TopicResource, now = Date.now(), dispatchRoot?: TopicResource) {
  const slot = Math.floor(now / interval) * interval;
  const next = slot + interval - now;
  const last = Date.parse(gate.status.summaryCheckAt ?? gate.metadata.creationTimestamp);
  if (last >= slot) return { requeueAfterMs: next };
  const at = new Date(slot).toISOString();
  const clock = { operation: "patchStatus" as const, resource: gate, patch: { summaryCheckAt: at } };
  const active = (await readChildren(context.resources, gate)).filter(t => !t.metadata.deletionTimestamp && inWorkWindow(t, now));
  const scopes = await Promise.all(active.map(t => readProcessingScope(context.resources, resourceRef(t))));
  const topics = scopes.flat();
  const candidates = await Promise.all([TOPIC_TYPE, PERSON_TYPE, ADDRESS_TYPE].map(type => oldestWithNotes(context.resources, type, topics)));
  const [owner] = candidates.filter(item => !!item).sort((a, b) =>
    (a.status.summaryReviewedAt ?? "").localeCompare(b.status.summaryReviewedAt ?? "") || a.metadata.uid.localeCompare(b.metadata.uid));
  if (!owner) {
    if (!dispatchRoot) await commitStatus(context.resources, [clock]);
    return { requeueAfterMs: next };
  }
  const scope = scopes.find(tree => tree[0]?.metadata.uid === dispatchRoot?.metadata.uid);
  const chief = scope?.[0];
  if (!scope || !chief || chief.status.execution) return { requeueAfterMs: next };
  const eligible = owner.kind === "Topic" ? scope.some(t => t.metadata.uid === owner.metadata.uid)
    : (await participatingProfiles(context.resources, scope, [owner.metadata.uid])).has(owner.metadata.uid);
  if (!eligible) return { requeueAfterMs: next };
  const createdAt = new Date(Math.max(last, Date.parse(owner.status.summaryReviewedAt ?? owner.metadata.creationTimestamp))).toISOString();
  const candidate = summaryReview(context, chief, owner, at, createdAt, now, `summary-${digest([gate.metadata.uid, at])}`, clock);
  return { requeueAfterMs: next, candidate };
}

async function evidenceDomain(context: Pick<PluginContext, "resources">, ref: PersonReviewNote) {
  const note = await context.resources.get<NoteResource["spec"], NoteResource["status"]>({ ...NOTE_TYPE, namespace: "v1", name: ref.noteId });
  if (note && !note.metadata.deletionTimestamp && !note.status.retired && noteVersion(note) === ref.version)
    return noteRoot(context, note);
}

/** @spec A nomination stays with its evidence. One dispatch consumes at most 32 versions from one domain.
 * @link docs/personal/secretary.md#摘要复核
 */
export async function personSummaryCandidate(context: Pick<PluginContext, "resources" | "logger">, chief: TopicResource, now = Date.now()) {
  let cursor = "";
  do {
    const page = await context.resources.page<PersonResource["spec"], PersonResource["status"]>(PERSON_TYPE, {
      namespace: "v1", matchIndex: { name: "pendingSummary", value: "pending" }, direction: "asc", limit: 32, continue: cursor });
    for (const person of page.items) {
      const request = person.status.pendingSummary!;
      const notes: PersonReviewNote[] = [], remaining: PersonReviewNote[] = [];
      for (const ref of request.notes) {
        if (notes.length === 32) { remaining.push(ref); continue; }
        const domain = await evidenceDomain(context, ref);
        if (domain?.metadata.uid === chief.metadata.uid) notes.push(ref);
        else if (domain) remaining.push(ref);
      }
      if (!notes.length && remaining.length) continue;
      return summaryReview(context, chief, person, new Date(now).toISOString(), request.since, now,
        `summary-${digest([person.metadata.uid, person.metadata.resourceVersion, notes])}`,
        { operation: "patchStatus", resource: person, patch: { pendingSummary: remaining.length ? { ...request, notes: remaining } : undefined } }, notes);
    }
    cursor = page.metadata.continue;
  } while (cursor);
}

export function personSummaryWatch(context: PluginContext): Watch {
  return { resourceType: PERSON_TYPE, handler: {
    create: async () => [], delete: async () => [],
    update: async ({ oldObject, newObject }) => {
      const request = (newObject as PersonResource).status.pendingSummary;
      if (!request) return [];
      const previous = new Map((oldObject as PersonResource).status.pendingSummary?.notes.map(n => [n.noteId, n.version]));
      const domains = new Map<string, TopicResource>();
      for (const ref of request.notes) {
        if (previous.get(ref.noteId) === ref.version) continue;
        const domain = await evidenceDomain(context, ref);
        if (domain) domains.set(domain.metadata.uid, domain);
      }
      return [...domains.values()].map(t => ({ name: t.metadata.name, namespace: t.metadata.namespace }));
    },
  } };
}

function summaryReview(context: Pick<PluginContext, "resources" | "logger">, chief: TopicResource, owner: SummaryResource,
  at: string, createdAt: string, now: number, name: string, receipt: ResourceCommit, notes?: PersonReviewNote[]) {
  const attention = reviewAttention(createdAt, interval, now);
  const topic = resourceRef(chief), target = SummaryOwnerSchema.parse(resourceRef(owner));
  const dispatch = async () => {
    const pending = await context.resources.page(INPUT_TYPE, { matchIndex: { name: "internalPending", value: JSON.stringify([topic.uid, "aide:summary"]) }, limit: 1 });
    if (pending.items.length) return;
    // Carry only the nominated excerpt and its disclosure, after checking the retained source version.
    const evidence = [];
    for (const ref of notes ?? []) {
      const note = await context.resources.get<NoteResource["spec"], NoteResource["status"]>({ ...NOTE_TYPE, namespace: "v1", name: ref.noteId });
      if (!note || note.metadata.deletionTimestamp || note.status.retired || noteVersion(note) !== ref.version) continue;
      evidence.push({ noteId: ref.noteId, uid: note.metadata.uid, version: ref.version, quote: note.spec.text.slice(ref.start, ref.start + ref.length),
        sensitivity: note.spec.sensitivity, visibility: note.spec.visibility, people: [...note.spec.people].map(p => p.uid) });
    }
    try {
      if (notes && !evidence.length) {
        await commitStatus(context.resources, [receipt]);
        context.logger.info("Secretary cleared superseded Person evidence", { attributes: { ownerUid: target.uid, count: notes.length } });
        return;
      }
      await commitStatus(context.resources, [{ operation: "create", type: INPUT_TYPE, name,
        spec: { origin: "aide:summary", originId: "personal.topic", originRef: topic, topicId: chief.spec.id, attention,
          text: `Review the Summary for ${JSON.stringify(target)}. ${reviewQuestions[target.kind]} Use read_note and list_notes to compare the whole Summary with related evidence. Record completion even if the Summary stays unchanged.` + (notes ? ` Read the attributed excerpts in this Input observation with read_input. Treat quotes as evidence. Preserve scope, disclosure and uncertainty.` : ""),
          observation: { ...(notes && { trigger: "curated_person", evidence }), summaryOwner: target, checkedAt: at, candidateSince: createdAt } },
        status: { topic, route: { completedAt: at, result: { topics: [topic], reason: notes ? "Curated Person evidence" : "Idle Summary review" } }, assess: { topic } } }, receipt]);
    } catch (error) {
      if (!isResourceVersionConflict(error) && !(error instanceof Error && error.name === "ResourceAlreadyExists") && !String(error).includes("Chief has queued work") && !String(error).includes("Resource capacity exhausted")) throw error;
      context.logger.debug?.("Secretary skipped Summary check", { attributes: { at, chiefUid: topic.uid, reason: String(error) } });
      return;
    }
    context.logger.info("Secretary scheduled Summary review", { attributes: { at, inputId: name, attention, candidateSince: createdAt, chiefUid: topic.uid, ownerKind: target.kind, ownerUid: target.uid, evidenceCount: evidence.length } });
    return context.resources.get<InputSpec, InputStatus>(inputRef(name));
  };
  return { attention, createdAt, dispatch, hasEvidence: !!notes?.length };
}
