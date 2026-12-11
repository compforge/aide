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
import { ensureDefaultTopic } from "../topic/default.ts";
import { TOPIC_TYPE, type TopicResource } from "../topic/model.ts";
import { readProcessingOwner } from "../topic/scope.ts";

const interval = 15 * 60_000;
const reviewQuestions = {
  Topic: "When a new matter arises, what scope, constraints, decisions and reusable conclusions help someone understand how it relates to this Topic, what still applies, and what may have changed? Read the Topic in its current place in the tree. Keep child-specific details with the child and retain milestones only when they explain the current state.",
  Person: "When collaborating with this person on a different matter, what should you already know about their current responsibilities, expressed views, preferences or working style? Read their profile and Notes associated through people across Topics. Distinguish their own statements from others' accounts and one-off assignments from continuing roles.",
  Address: "When entering this communication place again, what do you need to know to decide whether it suits the discussion and how to communicate here? Read the Address and Notes associated through addresses. Keep its recurring purpose, audience and communication conventions. A conversation held here is evidence about the place only when it establishes a lasting use or convention. Known participants are partial evidence of audience and grant no disclosure authority.",
} as const;

async function oldestWithNotes(reader: ResourceReader, type: typeof TOPIC_TYPE | typeof PERSON_TYPE | typeof ADDRESS_TYPE, now: number) {
  const association = type.kind === "Person" ? "recentPeople" : type.kind === "Address" ? "recentAddresses" : "recentSubject";
  if (type.kind !== "Topic") {
    const shared = await reader.page<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE, { matchIndex: { name: "default", value: "default" }, limit: 1 });
    if (!inWorkWindow(shared.items[0], now)) return;
  }
  let cursor: string | undefined;
  do {
    const page = await reader.page<unknown, SummaryResource["status"]>(type, { namespace: "v1", limit: 32, continue: cursor,
      matchIndex: { name: "summaryReview", value: "owner" }, direction: "asc" });
    for (const owner of page.items) {
      if (owner.kind === "Topic" && !inWorkWindow(await readProcessingOwner(reader, resourceRef(owner)), now)) continue;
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
  const candidates = await Promise.all([TOPIC_TYPE, PERSON_TYPE, ADDRESS_TYPE].map(type => oldestWithNotes(context.resources, type, now)));
  const [owner] = candidates.filter(item => !!item).sort((a, b) =>
    (a.status.summaryReviewedAt ?? "").localeCompare(b.status.summaryReviewedAt ?? "") || a.metadata.uid.localeCompare(b.metadata.uid));
  if (!owner) {
    if (!dispatchRoot) await commitStatus(context.resources, [clock]);
    return { requeueAfterMs: next };
  }
  const chief = owner.kind === "Topic" ? await readProcessingOwner(context.resources, resourceRef(owner)) : await ensureDefaultTopic(context.resources);
  if (!chief || dispatchRoot?.metadata.uid !== chief.metadata.uid || chief.status.execution) return { requeueAfterMs: next };
  const createdAt = new Date(Math.max(last, Date.parse(owner.status.summaryReviewedAt ?? owner.metadata.creationTimestamp))).toISOString();
  const candidate = summaryReview(context, chief, owner, at, createdAt, now, `summary-${digest([gate.metadata.uid, at])}`, clock);
  return { requeueAfterMs: next, candidate };
}

/** @spec Curate commits evidence with its Note receipts. A single version-checked dispatch drains up to 32 Notes for one Person. */
export async function personSummaryCandidate(context: Pick<PluginContext, "resources" | "logger">, chief: TopicResource, now = Date.now()) {
  if (!chief.spec.default) return;
  const { items: [person] } = await context.resources.page<PersonResource["spec"], PersonResource["status"]>(PERSON_TYPE, {
    namespace: "v1", matchIndex: { name: "pendingSummary", value: "pending" }, direction: "asc", limit: 1 });
  const request = person?.status.pendingSummary;
  if (!person || !request) return;
  const notes = request.notes.slice(0, 32), remaining = request.notes.slice(32);
  return summaryReview(context, chief, person, new Date(now).toISOString(), request.since, now,
    `summary-${digest([person.metadata.uid, person.metadata.resourceVersion, notes])}`,
    { operation: "patchStatus", resource: person, patch: { pendingSummary: remaining.length ? { ...request, notes: remaining } : undefined } }, notes);
}

export function personSummaryWatch(context: PluginContext): Watch {
  return { resourceType: PERSON_TYPE, handler: {
    create: async () => [], delete: async () => [],
    update: async ({ oldObject, newObject }) => {
      if ((oldObject as PersonResource).status.pendingSummary || !(newObject as PersonResource).status.pendingSummary) return [];
      const root = await ensureDefaultTopic(context.resources);
      return [{ name: root.metadata.name, namespace: root.metadata.namespace }];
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
      if (!isResourceVersionConflict(error) && !String(error).includes("Chief has queued work") && !String(error).includes("Resource capacity exhausted")) throw error;
      context.logger.debug?.("Secretary skipped Summary check", { attributes: { at, chiefUid: topic.uid, reason: String(error) } });
      return;
    }
    context.logger.info("Secretary scheduled Summary review", { attributes: { at, inputId: name, attention, candidateSince: createdAt, chiefUid: topic.uid, ownerKind: target.kind, ownerUid: target.uid, evidenceCount: evidence.length } });
    return context.resources.get<InputSpec, InputStatus>(inputRef(name));
  };
  return { attention, createdAt, dispatch };
}
