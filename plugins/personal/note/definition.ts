import { moveStatusForWrite, onlyMoveRequestChanged } from "../node/move.ts";
import { NoteNode } from "../node/model.ts";
import { summaryName, type SummaryResource } from "./summary.ts";
import { domainTopics } from "../topic/scope.ts";
import { requireParticipation } from "../input/participation.ts";
import { INPUT_TYPE } from "../input/model.ts";
import type { InputSpec, InputStatus } from "../input/model.ts";
import { isRootTopic } from "../topic/boundary.ts";
import { equalResourceValue } from "../../../src/resource/value.ts";
import { requireOrganization, requireProcessingRoot, requireTopic } from "../topic/ownership.ts";
import { clearCurationSchedule, pendingCuration, noteTopicRef, noteMaterial, noteVersion, noteMaxChars, SUMMARY_SPLIT_CHARS } from "./model.ts";
import { requireContentWriter } from "../context-write.ts";
import type { ResourceDefinition, ResourceValidationContext } from "@compforge/aide-plugin";
import { noteIdPrefix, NOTE_TYPE, WriterResourceSchema, NoteSpecSchema, NoteStatusSchema, type NoteSpec, type NoteStatus, type NoteResource } from "./model.ts";

/** @spec Chief may capture an unclassified draft; delegated Work and split parts declare their knowledge nature on creation.
 * @spec Note is independent knowledge. summaryOf identifies the subject whose long-lived understanding it holds.
 * @case tests/notes.test.ts
 * @link docs/personal/note.md
 */
function validateAddresses(note: NoteResource, context: ResourceValidationContext) {
  for (const ref of note.spec.addresses) {
    const address = context.get(ref, ref.uid);
    if (!address || address.metadata.deletionTimestamp || address.metadata.name !== ref.name) throw new Error("Associated Address no longer exists");
  }
}
function validate(note: NoteResource, context: ResourceValidationContext) {
  if (note.metadata.deletionTimestamp) throw new Error("Note is being deleted");
  if (note.metadata.namespace !== "v1" || note.metadata.owner) throw new Error("Note requires the shared namespace and an independent lifecycle");
  const writer = note.status.writer;
  const subject = context.get<unknown, SummaryResource["status"]>(note.status.move!.parentRef, note.status.move!.parentRef.uid);
  if (!subject || subject.metadata.deletionTimestamp || subject.metadata.name !== note.status.move!.parentRef.name || subject.metadata.namespace !== note.status.move!.parentRef.namespace) throw new Error("Note subject no longer exists");
  if (subject.kind === "Topic" && isRootTopic(subject as import("../topic/model.ts").TopicResource) && !note.spec.summaryOf
    && !(note.metadata.name === summaryName(subject) && note.spec.text === "")) throw new Error("Gate keeps dialogue continuity, not domain Notes");
  if (note.spec.summaryOf && !note.status.retired) {
    if (!equalResourceValue(note.status.move!.parentRef, note.spec.summaryOf)) throw new Error("Summary Note subject must match summaryOf");
    const summaries = context.page<NoteSpec, NoteStatus>(NOTE_TYPE, { namespace: "v1", limit: 2,
      matchIndex: { name: "summaryOf", value: note.spec.summaryOf.uid } }).items;
    if (!["Topic", "Person", "Address"].includes(subject.kind) && summaries.some(n => n.metadata.uid !== note.metadata.uid)) throw new Error("Subject already has a summary Note");
  }
  if (writer) requireContentWriter(subject, writer, context);
  return subject;
}
/** Scope-relative visibility must still describe the same audience after extraction. */
function validateSplitPart(part: NoteResource, context: ResourceValidationContext) {
  const from = part.status.splitFrom;
  if (!from) return;
  const source = context.get<NoteSpec, NoteStatus>(NOTE_TYPE, from.uid);
  if (!source || source.metadata.deletionTimestamp || source.status.retired || noteVersion(source) !== from.version)
    throw new Error("Split source changed; read the Note again");
  const writer = part.status.writer;
  if (!writer || (part.spec.summaryOf && !equalResourceValue(source.spec.summaryOf, part.spec.summaryOf)) || source.spec.sensitivity !== part.spec.sensitivity || source.spec.visibility !== part.spec.visibility
    || !equalResourceValue(source.spec.people, part.spec.people) || !equalResourceValue(source.spec.addresses, part.spec.addresses))
    throw new Error("A split part requires a writer and the source Note's disclosure and associations");
  if (source.status.move!.parentRef.uid === part.status.move!.parentRef.uid) return;
  const visibility = source.spec.visibility;
  if (visibility !== "topic" && visibility !== "root") return;
  const topicOf = (subject: NonNullable<NoteSpec["parentRef"]>) => requireTopic(subject.kind === "Topic" ? subject
    : context.get<unknown, { move?: { parentRef: import("@compforge/aide-plugin").ResourceRef } }>(subject, subject.uid)?.status.move?.parentRef, context);
  const topics = [topicOf(source.status.move!.parentRef), topicOf(part.status.move!.parentRef)];
  if (visibility === "topic" && topics[0]!.metadata.uid !== topics[1]!.metadata.uid)
    throw new Error("Split would change the Note's topic disclosure audience");
  requireOrganization({ actorUid: writer.resource.uid, executionId: writer.executionId, at: part.status.updatedAt, reason: "Split Note" }, context, topics);
}
export const NoteDefinition: ResourceDefinition<NoteSpec, NoteStatus> = {
  fs: { entryType: "file", open: r => r.status.retired ? undefined : new NoteNode(r) },
  type: NOTE_TYPE, statusForWrite: moveStatusForWrite, indexVersion: 15, schema: { spec: NoteSpecSchema, status: NoteStatusSchema },
  validator: { create: (note, context) => {
    const owner = validate(note, context);
    const chiefDraft = note.status.writer?.resource.kind === "Topic" && !note.status.splitFrom && !!note.spec.text;
    if (!note.spec.summaryOf && !note.spec.nature && !chiefDraft) {
      // prepareSummary reserves the empty Note before publishing its summaryOf and owner revision together.
      if (note.spec.text !== "" || note.metadata.name !== summaryName(owner))
        throw new Error("Creating an ordinary Note requires nature (semantic or procedural)");
    }
    if (note.status.curationDelivery || note.status.curateAt || note.status.curationRetry || note.status.curated || note.status.retired || note.status.pruned) throw new Error("A new Note cannot have reduction receipts");
    validateAddresses(note, context); validateSplitPart(note, context);
  }, update: (before, after, context) => {
    if (!after.spec.summaryOf && !after.spec.nature && (before.spec.nature || (!before.spec.text && after.spec.text)))
      throw new Error("An ordinary Note must retain its nature");
    if (!equalResourceValue(before.status.splitFrom, after.status.splitFrom)) throw new Error("Split provenance is immutable");
    if (before.status.curationRoot !== after.status.curationRoot && equalResourceValue(before.spec, after.spec)
        && equalResourceValue({ ...before.status, curationRoot: after.status.curationRoot }, after.status)) {
      const subject = context.get<unknown, { move?: { parentRef: import("@compforge/aide-plugin").ResourceRef } }>(before.status.move!.parentRef, before.status.move!.parentRef.uid);
      const ref = noteTopicRef(before, subject);
      if (!pendingCuration(before) || ref?.kind !== "Topic" || after.status.curationRoot !== requireProcessingRoot(ref, context).metadata.uid)
        throw new Error("Curation index requires the current responsible root");
      return;
    }
    // Secretary schedules the next dispatch independently of the historical content writer.
    if (after.status.curateAt && after.status.curateAt !== before.status.curateAt
      && pendingCuration(before) && equalResourceValue(before.spec, after.spec)
      && equalResourceValue({ ...before.status, curateAt: after.status.curateAt }, after.status)) return;
    const delivery = after.status.curationDelivery;
    if (delivery && !equalResourceValue(before.status.curationDelivery, delivery)) {
      const input = context.get<InputSpec, InputStatus>(INPUT_TYPE, delivery.inputUid);
      const planned = input?.spec.observation?.notes;
      if (!input?.status.assess?.executionId || !input.status.assess.completedAt || input.spec.origin !== "aide:curate"
        || !Array.isArray(planned) || !planned.some(n => n?.noteId === before.metadata.name && n.version === noteVersion(before))
        || delivery.material !== noteMaterial(before.spec, before.status.move!.parentRef) || !equalResourceValue(before.spec, after.spec)
        || !equalResourceValue({ ...before.status, curationDelivery: delivery }, after.status))
        throw new Error("Note delivery requires the delivered curation Input and matching Note version");
      return;
    }
    if (!equalResourceValue(before.status.curationRetry, after.status.curationRetry)) {
      const retry = after.status.curationRetry;
      const input = retry && context.get<InputSpec, InputStatus>(INPUT_TYPE, retry.inputUid);
      const assess = input?.status.assess;
      if (!retry || input?.spec.origin !== "aide:curate" || !assess?.executionId || !assess.completedAt
        || retry.material !== noteMaterial(before.spec, before.status.move!.parentRef) || !equalResourceValue(before.spec, after.spec)
        || !equalResourceValue({ ...before.status, curationRetry: retry }, after.status))
        throw new Error("Curation deferral requires the corresponding assessment");
      const subject = context.get(before.status.move!.parentRef, before.status.move!.parentRef.uid);
      if (!subject) throw new Error("Note subject no longer exists");
      requireContentWriter(subject, { resource: WriterResourceSchema.parse(input.status.topic), executionId: assess.executionId }, context);
      return;
    }
    if (!equalResourceValue(before.status.curated, after.status.curated)) {
      const receipt = after.status.curated;
      const input = receipt && context.get<InputSpec, InputStatus>(INPUT_TYPE, receipt.inputUid);
      const executionId = input?.status.assess?.executionId;
      if (!input || input.spec.origin !== "aide:curate" || !input.status.assess?.completedAt || !executionId
        || !before.spec.nature || !pendingCuration(before) || receipt.material !== noteMaterial(before.spec, before.status.move!.parentRef)
        || !equalResourceValue(before.spec, after.spec) || !equalResourceValue({ ...before.status, curated: receipt }, after.status))
        throw new Error("Curation receipt requires the assessed Input and the reviewed Note material");
      const subject = context.get(before.status.move!.parentRef, before.status.move!.parentRef.uid);
      if (!subject) throw new Error("Note subject no longer exists");
      requireContentWriter(subject, { resource: WriterResourceSchema.parse(input.status.topic), executionId }, context);
      return;
    }
    if (!equalResourceValue(before.status.retired, after.status.retired)) {
      if (!after.status.retired || !equalResourceValue(before.spec, after.spec) || before.status.updatedAt !== after.status.updatedAt)
        throw new Error("Retirement must preserve Note content and age");
      const subject = context.get(after.status.move!.parentRef, after.status.move!.parentRef.uid);
      if (!subject) throw new Error("Note subject no longer exists");
      if (after.status.retired.writer) requireContentWriter(subject, after.status.retired.writer, context);
      else {
        const ref = after.status.retired.replacedBy;
        const replacement = ref && context.get<NoteSpec, NoteStatus>(NOTE_TYPE, ref.uid);
        if (before.status.retired || !after.spec.summaryOf || !replacement || replacement.metadata.deletionTimestamp || replacement.status.retired
            || replacement.metadata.uid === before.metadata.uid || replacement.spec.summaryOf?.uid !== after.spec.summaryOf.uid
            || noteVersion(replacement) !== ref.version || !equalResourceValue({ ...before.status, retired: after.status.retired }, after.status))
          throw new Error("Summary retirement without an execution requires its active replacement");
        return;
      }
    }
    if (!equalResourceValue(before.status.pruned, after.status.pruned)) {
      if (!after.status.pruned || !equalResourceValue(after.status.pruned.writer, after.status.writer) || !after.spec.text.trim() || after.spec.text.length >= before.spec.text.length)
        throw new Error("Pruning requires a shorter nonempty body; use retire_note to discard a Note");
      if (!equalResourceValue({ ...before.spec, text: undefined }, { ...after.spec, text: undefined })) throw new Error("Prune content separately from metadata edits");
    }
    if (!equalResourceValue(before.spec.addresses, after.spec.addresses)) validateAddresses(after, context);
    if (!equalResourceValue(before.spec.addresses, after.spec.addresses)
      && equalResourceValue({ ...before.spec, addresses: undefined }, { ...after.spec, addresses: undefined })
      && equalResourceValue(clearCurationSchedule(before.status), clearCurationSchedule(after.status))
      && (!after.status.curateAt || after.status.curateAt === before.status.curateAt)) {
      const removed = [...before.spec.addresses].filter(a => ![...after.spec.addresses].some(ref => ref.uid === a.uid));
      const targets = [...after.spec.addresses].filter(a => ![...before.spec.addresses].some(ref => ref.uid === a.uid));
      const sourceUids = removed.length ? removed.map(a => a.uid) : before.spec.summaryOf?.kind === "Address" ? [before.spec.summaryOf.uid] : [];
      if (sourceUids.length && targets.length <= 1) {
        const candidates = targets.length ? targets : [...after.spec.addresses];
        if (candidates.some(ref => {
          const target = context.get<unknown, { mergeSources?: import("../address/model.ts").AddressRefs }>(ref, ref.uid);
          return sourceUids.every(uid => [...target?.status.mergeSources ?? []].some(source => source.uid === uid));
        })) return;
      }
    }
    // Address identity repair above also applies to retired evidence; content tools cannot edit it.
    if (before.status.retired && (!equalResourceValue(before.spec, after.spec) || !equalResourceValue(before.status, after.status)))
      throw new Error("Retired Note is immutable");
    if (!equalResourceValue(before.status.move!.parentRef, after.status.move!.parentRef) && (before.spec.sensitivity !== after.spec.sensitivity || before.spec.visibility !== after.spec.visibility)) throw new Error("Move Note separately from classification edits");
    const summaryMove = !!before.spec.summaryOf && !equalResourceValue(before.spec.summaryOf, after.spec.summaryOf);
    if (summaryMove || !equalResourceValue(before.status.move!.parentRef, after.status.move!.parentRef) || before.status.move?.reason !== after.status.move?.reason) {
      const writer = after.status.writer;
      if (!writer) throw new Error("Note move requires an execution writer");
      const actor = context.get(writer.resource, writer.resource.uid);
      if (actor?.kind !== "Topic" || !after.status.organization || after.status.organization.reason.trim() === ""
        || !equalResourceValue(after.status.organization.from, before.status.move!.parentRef) || !equalResourceValue(after.status.organization.to, after.status.move!.parentRef))
        throw new Error("Note move requires an active domain Chief and an organization reason");
      const source = context.get(before.status.move!.parentRef, before.status.move!.parentRef.uid);
      const target = context.get(after.status.move!.parentRef, after.status.move!.parentRef.uid);
      if (!source || !target) throw new Error("Note move subject no longer exists");
      requireContentWriter(source, writer, context);
      const localSubject = (s: typeof source) => s.kind !== "Person" && s.kind !== "Address";
      if (summaryMove && (!localSubject(source) || !localSubject(target))) {
        const scope = domainTopics(context, requireTopic(writer.resource, context));
        for (const subject of [source, target]) if (!localSubject(subject)) requireParticipation(context, scope, subject.metadata.uid);
      }
      if (summaryMove && before.spec.visibility === "topic" && source.metadata.uid !== target.metadata.uid)
        throw new Error("Moving a Topic-visible Summary would change its disclosure audience");
      if (summaryMove && before.spec.visibility === "root" && (!localSubject(source) || !localSubject(target)) && source.metadata.uid !== target.metadata.uid)
        throw new Error("Moving this Summary would change its disclosure audience");
      if (summaryMove) requireContentWriter(target, writer, context);
      requireOrganization({ actorUid: actor.metadata.uid, executionId: writer.executionId,
        at: after.status.organization.at, reason: after.status.organization.reason }, context,
        [source, target].filter(s => !summaryMove || localSubject(s)).map(s => s.kind === "Topic" ? requireTopic({ ...s, ...s.metadata }, context)
          : requireTopic((s.status as { move?: { parentRef: import("@compforge/aide-plugin").ResourceRef } }).move?.parentRef, context)));
      if (before.spec.text !== after.spec.text || !equalResourceValue(before.spec.people, after.spec.people) || before.status.updatedAt !== after.status.updatedAt)
        throw new Error("Move Note separately from content edits");
    }
    if (!after.metadata.deletionTimestamp && !after.status.retired && onlyMoveRequestChanged(before, after)) return;
    validate(after, context);
  }, delete: (note, context) => {
    if (note.spec.summaryOf && !note.status.retired && context.get(note.spec.summaryOf, note.spec.summaryOf.uid))
      throw new Error("Summary subject still exists");
  } },
  indexes: {
    noteIdPrefix: note => {
      const prefix = noteIdPrefix(note.metadata.name);
      return prefix && !note.metadata.deletionTimestamp ? [prefix] : [];
    },
    summaryOf: r => r.spec.summaryOf && !r.status.retired ? [r.spec.summaryOf.uid] : [],
    knownSummary: r => r.spec.summaryOf && !r.metadata.deletionTimestamp && !r.status.retired && r.spec.text.trim() ? [r.spec.summaryOf.uid] : [],
    uid: r => [r.metadata.uid], subject: r => [r.status.move!.parentRef.uid], addresses: r => [...r.spec.addresses].map(a => a.uid), people: r => [...new Set([...r.spec.people].map(p => p.uid))] },
  orderedIndexes: {
    pendingCuration: note => {
      const since = pendingCuration(note);
      return since && note.status.curationDelivery?.material !== noteMaterial(note.spec, note.status.move!.parentRef) ? [{ value: note.status.curationRoot ?? note.status.move!.parentRef.uid, order: note.status.curateAt && note.status.curateAt > since ? note.status.curateAt : since }] : [];
    },
    offeredCuration: note => note.status.curationDelivery?.material === noteMaterial(note.spec, note.status.move!.parentRef) && pendingCuration(note) && note.status.curateAt
      ? [{ value: note.status.move!.parentRef.uid, order: note.status.curateAt }] : [],
    oversizedSummary: r => r.spec.summaryOf && ["Topic","Person","Address"].includes(r.spec.summaryOf.kind)
      && !r.metadata.deletionTimestamp && !r.status.retired && r.spec.text.length > SUMMARY_SPLIT_CHARS ? [{ value: r.spec.summaryOf.kind === "Topic" ? r.spec.summaryOf.uid : r.spec.summaryOf.kind, order: r.status.updatedAt }] : [],
    oversizedSubject: r => !(r.spec.summaryOf && ["Topic", "Person", "Address"].includes(r.spec.summaryOf.kind)) && !r.metadata.deletionTimestamp && !r.status.retired && r.spec.text.length > noteMaxChars(r.spec)
      ? [{ value: r.status.move!.parentRef.uid, order: r.metadata.uid }] : [],
    pressureSubject: r => r.spec.summaryOf || r.metadata.deletionTimestamp || r.status.retired ? [] : [{ value: r.status.move!.parentRef.uid, order: r.metadata.uid }],
    recentSubject: r => r.spec.summaryOf || r.metadata.deletionTimestamp || r.status.retired ? [] : [{ value: r.status.move!.parentRef.uid, order: r.status.updatedAt }],
    recentAddresses: r => r.metadata.deletionTimestamp || r.status.retired ? [] : [...r.spec.addresses].filter(a => a.uid !== r.spec.summaryOf?.uid).map(a => ({ value: a.uid, order: r.status.updatedAt })),
    recentPeople: r => r.spec.summaryOf || r.metadata.deletionTimestamp || r.status.retired ? [] : [...new Set([...r.spec.people].map(p => p.uid))].map(value => ({ value, order: r.status.updatedAt })),
  },
  retention: { releasedAt: r => r.status.updatedAt, canEvict: (r, context) => !r.spec.summaryOf || !!r.status.retired || (!context.get(r.spec.summaryOf, r.spec.summaryOf.uid) && ![...r.spec.addresses].some(ref => context.get(ref, ref.uid))), references: () => [] },
  printer: { describe: r => r.spec.text, summarize: r => r.spec.text.slice(0, 200) },
};
