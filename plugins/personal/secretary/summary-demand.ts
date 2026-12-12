import { isResourceVersionConflict, type PluginContext } from "@compforge/aide-plugin";
import { NOTE_TYPE, noteVersion, SUMMARY_SPLIT_CHARS, type NoteResource } from "../note/model.ts";
import { readSummaryNotes, type SummaryResource } from "../note/summary.ts";
import { ADDRESS_TYPE } from "../address/model.ts";
import { PERSON_TYPE } from "../person/model.ts";
import { INPUT_TYPE, InputAttention, type InputSpec, type InputStatus } from "../input/model.ts";
import { inputRef, resourceRef } from "../input/state.ts";
import { participatingProfiles } from "../input/participation.ts";
import { SummaryOwnerSchema } from "../input/review.ts";
import type { TopicResource } from "../topic/model.ts";
import { digest } from "../identity.ts";
import { summaryGuidance } from "./summary.ts";
import type { InternalCandidate } from "./candidate.ts";

/** @spec A long individual Summary goes to summary. Multiple parts go to organize under their actual owner.
 * @why Length prompts a fresh judgment about what belongs in this owner's default context before splitting.
 * @why Dispatch and the observed revision commit together; a pending Input owns delivery retries.
 * @link docs/personal/note.md#作为-summary-的-note
 */
export async function summaryDemands(context: PluginContext, root: TopicResource, topics: readonly TopicResource[]): Promise<InternalCandidate[]> {
  const owners = new Map<string, SummaryResource>();
  const scope = new Map(topics.map(t => [t.metadata.uid, t]));
  for (const t of topics) if (t.status.summaryRevision?.startsWith("group-")) owners.set(t.metadata.uid, t);
  for (const type of [PERSON_TYPE, ADDRESS_TYPE]) {
    let cursor = "", remaining = 8;
    do {
      const page = await context.resources.page<unknown, SummaryResource["status"]>(type, {
        matchIndex: { name: "multipleSummaries", value: "pending" }, limit: 32, continue: cursor });
      const eligible = await participatingProfiles(context.resources, topics, page.items.map(o => o.metadata.uid));
      for (const owner of page.items) {
        if (!eligible.has(owner.metadata.uid)) continue;
        owners.set(owner.metadata.uid, owner);
        remaining--;
        if (!remaining) break;
      }
      cursor = page.metadata.continue;
    } while (cursor && remaining);
  }
  const keys = topics.filter(t => t.status.summaryRevision && !owners.has(t.metadata.uid) && t.status.summaryRevision !== t.status.summaryDemandSeen)
    .map(t => t.metadata.uid);
  keys.push("Person", "Address");
  for (const key of keys) {
    let cursor = "";
    do {
      const page = await context.resources.page<NoteResource["spec"], NoteResource["status"]>(NOTE_TYPE, {
        matchIndex: { name: "oversizedSummary", value: key }, limit: 32, continue: cursor });
      const eligible = await participatingProfiles(context.resources, topics,
        page.items.flatMap(n => n.spec.summaryOf!.kind === "Topic" ? [] : [n.spec.summaryOf!.uid]));
      for (const note of page.items) {
        const ref = note.spec.summaryOf!;
        if (!scope.has(ref.uid) && !eligible.has(ref.uid)) continue;
        const owner = scope.get(ref.uid) ?? await context.resources.get<unknown, SummaryResource["status"] & { retiring?: boolean }>(ref);
        if (owner?.metadata.uid === ref.uid && !owner.metadata.deletionTimestamp && !("retiring" in owner.status && owner.status.retiring) && owner.status.summaryRevision === noteVersion(note))
          owners.set(ref.uid, owner);
      }
      cursor = page.metadata.continue;
    } while (cursor);
  }
  return [...owners.values()].filter(owner => !!owner.status.summaryRevision && owner.status.summaryDemandSeen !== owner.status.summaryRevision).map(owner => {
    const revision = owner.status.summaryRevision!;
    const multiple = revision.startsWith("group-");
    const origin = multiple ? "aide:organize" : "aide:summary";
    const target = SummaryOwnerSchema.parse(resourceRef(owner));
    const topic = resourceRef(root);
    const trigger = multiple ? "multiple_summaries" : "oversized_summary";
    const observedAt = new Date().toISOString();
    return { attention: InputAttention.Normal, createdAt: observedAt, dispatch: async () => {
      const pending = await context.resources.page(INPUT_TYPE, { limit: 1, matchIndex: { name: "internalPending", value: JSON.stringify([topic.uid, origin]) } });
      if (pending.items.length) return;
      const notes = await readSummaryNotes(context.resources, owner);
      const parts = notes.map(n => ({ noteId: n.metadata.name, version: noteVersion(n) }));
      const at = new Date().toISOString();
      const name = origin.slice(5) + "-" + digest([trigger, target.uid, revision, owner.metadata.resourceVersion]);
      const instructions = multiple
        ? "Read all parts together. Keep each part that future readers should know by default about this owner. Move a part specific to a narrower Topic intact to the deepest Topic covering its entire meaning. Use move_note with asSummary=false and nature for an ordinary fact or procedure."
        : [
          "Read the whole oversized Summary. Before splitting, reconsider every claim.",
          summaryGuidance(target, root),
          "Distill those insights and merge repetition. Keep the evidence, conditions and exceptions needed to interpret them. Preserve useful case details in ordinary Notes, using split_note with nature when needed.",
          "Only if the remaining insights still need separate parts, use split_note with asSummary=true under this owner. Each part, including the original, must independently answer a distinct question worth including in the owner's default context.",
          `Aim for at most ${SUMMARY_SPLIT_CHARS} characters per part and keep indivisible material intact.`,
        ].join(" ");
      try {
        await context.resources.commit([
          { operation: "create", type: INPUT_TYPE, name, spec: { origin, originId: "personal.topic", originRef: topic, topicId: root.spec.id, attention: InputAttention.Normal,
            text: "Read the owner and consider its comments alongside the evidence. " + instructions + " Owner: " + JSON.stringify(target) + ". Parts: " + JSON.stringify(parts),
            observation: { trigger, summaryOwner: target, summaryRevision: revision, notes: parts, checkedAt: at, candidateSince: observedAt } },
            status: { topic, route: { completedAt: at, result: { topics: [topic], reason: trigger } }, assess: { topic } } },
          { operation: "patchStatus", resource: owner, patch: { summaryDemandSeen: revision }, options: { resourceVersion: owner.metadata.resourceVersion } },
        ]);
      } catch (error) {
        if (isResourceVersionConflict(error) || (error instanceof Error && (error.name === "ResourceAlreadyExists" || error.message.includes("Chief has queued work")))) return;
        throw error;
      }
      context.logger.info("Secretary dispatched Summary maintenance", { attributes: { trigger, chiefUid: topic.uid, ownerKind: target.kind, ownerUid: target.uid, revision, count: parts.length, inputId: name } });
      return context.resources.get<InputSpec, InputStatus>(inputRef(name));
    } };
  });
}
