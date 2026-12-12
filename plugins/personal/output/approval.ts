import { workEvidence } from "../work/evidence.ts";
import { isProcessingRoot } from "../topic/boundary.ts";
import { DeliveryError, deliveryFailure } from "@compforge/aide-connector";
import type { AddressSpec, AddressStatus, AddressRef } from "../address/model.ts";
import { KeyedSet } from "@compforge/ts-stdx/collections";
import { personRef, personRefs } from "../person/model.ts";
import { disclosurePolicy, type PolicyNote } from "./policy.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Address, Resource, ResourceRef } from "@compforge/aide-plugin";
import type { Logger } from "pino";
import { NOTE_TYPE, currentNoteSpec, noteVersion, noteTextVersion, type NoteResource } from "../note/model.ts";
import { isMe, type Me, type PersonResource, type Person, type PersonStatus } from "../person/model.ts";
import { sensitivityRank } from "../disclosure.ts";
import type { TopicSpec, TopicStatus } from "../topic/model.ts";
import { deliveryIdentity, receiverIdentity, type Output } from "./model.ts";
import { refusalMail } from "../stream/notices.ts";
import type { OutputStore } from "./store.ts";

export interface OutputAudience { people: PersonResource[]; private: boolean; unavailable?: string }
export interface ApprovalPorts {
  marks: Me;
  audience(target: AddressRef): Promise<OutputAudience>;
  contactMe(topicId: string): Promise<{ address: AddressRef; target: Address; receivers: ResourceRef[] }>;
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");


/** Shared, read-only disclosure decision for the Web view and Host delivery. */
export class OutputDisclosure {
  constructor(protected readonly store: OutputStore, private readonly marks: Me) {}
  protected addressPolicy(ref: AddressRef) {
    const address = this.store.storage.getByUid<AddressSpec, AddressStatus>(this.store.resources.scope, ref, ref.uid);
    return address && hash([address.metadata.uid, address.metadata.deletionTimestamp, [...address.spec.locators], address.spec.type, [...address.status.people].map(p => p.uid).sort()]);
  }
  permitsContent(output: Output, audience: OutputAudience): boolean {
    return !this.snapshot(output, audience).refusal;
  }
  protected snapshot(output: Output, audience: OutputAudience) {
    const dependencies: unknown[] = [this.addressPolicy(output.spec.target)];
    let refusal = audience.unavailable ?? (audience.people.length ? "" : "No known destination participants");
    const get = <S, T>(ref: ResourceRef & { uid?: string }): Resource<S, T> | undefined => {
      const r = ref.uid && this.store.storage.getByUid<S, T>(this.store.resources.scope, ref, ref.uid);
      const parent = r && (r.status as { move?: { parentRef: ResourceRef } }).move?.parentRef;
      const spec = r && (r.kind === "Person" ? personDisclosure(r.spec as Person) : parent ? { ...r.spec, parentRef: parent } : r.spec);
      dependencies.push([ref, r && [r.metadata.uid, r.metadata.deletionTimestamp, spec]]);
      return r && r.metadata.name === ref.name && r.metadata.namespace === ref.namespace && !r.metadata.deletionTimestamp ? r : undefined;
    };
    const livePeople = audience.people.map(p => get<Person, PersonStatus>({ apiVersion: p.apiVersion, kind: p.kind, namespace: p.metadata.namespace, name: p.metadata.name, uid: p.metadata.uid }));
    if (livePeople.some(p => !p)) refusal ||= "Destination Person changed or was deleted";
    audience = { ...audience, people: livePeople.filter((p): p is PersonResource => !!p) };
    const privateMe = audience.private && audience.people.length === 1 && isMe(audience.people[0]!.spec, this.marks);
    const policyNotes: PolicyNote[] = [];
    const topicFor = (ref: ResourceRef): Resource<TopicSpec, TopicStatus> | undefined => {
      const subject = get<TopicSpec, TopicStatus & { topic?: ResourceRef }>(ref);
      if (!subject) return;
      if (subject.kind === "Topic") return subject;
      return subject.status.move?.parentRef ? get<TopicSpec, TopicStatus>(subject.status.move!.parentRef) : undefined;
    };
    const stream = this.store.streams.get(output.spec.stream).status;
    if (!privateMe && stream.phase === "interrupted" && stream.error?.startsWith("Unknown inline reference ")) refusal ||= stream.error;
    const references = privateMe ? [] : stream.references;
    for (const ref of references) {
      if (["Task", "Routine", "Ongoing"].includes(ref.kind)) {
        const work = workEvidence(this.store.resources, ref.kind, ref.uid);
        dependencies.push([ref, work?.version]);
        if (!work || work.apiVersion !== ref.apiVersion || work.version !== ref.version) refusal ||= "Work changed since generation";
        if (!references.some(n => n.kind === NOTE_TYPE.kind && n.uid === ref.disclosureNoteUid)) refusal ||= "Work fact requires its cited disclosure Note";
        continue;
      }
      if (ref.kind !== NOTE_TYPE.kind || ref.apiVersion !== NOTE_TYPE.apiVersion) { refusal ||= "Unsupported disclosure reference"; continue; }
      const note = this.store.resources.page<NoteResource["spec"], NoteResource["status"]>(NOTE_TYPE, { namespace: "v1", limit: 1, matchIndex: { name: "uid", value: ref.uid } }).items[0];
      dependencies.push([ref, note && [note.metadata.uid, note.metadata.deletionTimestamp, currentNoteSpec(note), note.status.updatedAt]]);
      if (!note || note.metadata.deletionTimestamp || (ref.contentVersion ? noteTextVersion(note) !== ref.contentVersion : noteVersion(note) !== ref.version)) {
        refusal ||= `Note ${ref.uid} is missing or changed since generation`; continue;
      }
      const item: PolicyNote = { sensitivity: note.spec.sensitivity ?? "L3", visibility: note.spec.visibility ?? "people", people: [...note.spec.people].map(p => p.uid) };
      if (item.visibility === "topic" || item.visibility === "root") {
        let topic = topicFor(note.status.move!.parentRef);
        item.topicPeople = topic ? [...topic.spec.people ?? []].map(p => p.uid) : undefined;
        const visited = new Set<string>();
        while (item.visibility === "root" && topic?.status.move?.parentRef && !isProcessingRoot(topic)) {
          if (visited.has(topic.metadata.uid)) { topic = undefined; break; }
          visited.add(topic.metadata.uid);
          topic = get<TopicSpec, TopicStatus>(topic.status.move?.parentRef);
        }
        item.rootPeople = topic ? [...topic.spec.people ?? []].map(p => p.uid) : undefined;
      }
      policyNotes.push(item);
    }
    const policy = disclosurePolicy(policyNotes);
    if (!policy) refusal ||= "No verifiable Note scope; cannot establish disclosure permission";
    if (policy) for (const recipient of audience.people) {
      if (isMe(recipient.spec, this.marks)) continue;
      if (sensitivityRank(policy.sensitivity) > sensitivityRank(recipient.spec.clearance ?? "L1"))
        refusal ||= `Output sensitivity ${policy.sensitivity} exceeds ${recipient.metadata.name}'s clearance ${recipient.spec.clearance ?? "L1"}`;
      if (policy.visibility !== "any" && !policy.people.includes(recipient.metadata.uid))
        refusal ||= `Recipient ${recipient.metadata.name} is outside visibility ${policy.visibility}`;
    }
    return { policy, fingerprint: hash([receiverIdentity(output.spec), policy, dependencies, { ...audience, people: audience.people.map(p => [p.metadata.uid, p.metadata.deletionTimestamp, personDisclosure(p.spec)]) }, this.marks]), privateMe,
      refusal: privateMe && !audience.unavailable ? "" : refusal };
  }
}

/**
 * @spec Disclosure uses Note references, classification and audience metadata; Stream bodies are opaque.
 * @why Agent owns content and complete citations; delivery never invokes a model or applies a content-length gate.
 * @spec Content/intent remain immutable. Only a persisted, checked actual delivery can cross a Channel boundary.
 * @spec Me's exemption depends on verified private destination identity, never intended receivers alone.
 * @why Reconcile owns actual target/stream; Chief's raw intent stays immutable, and retries never rerun Chief.
 * @case tests/address-resource.test.ts
 * @link docs/personal/disclosure.md
 */
export class OutputApproval extends OutputDisclosure {
  private readonly running = new Map<string, { originalOnly: boolean; task: Promise<void> }>();
  constructor(store: OutputStore, private readonly ports: ApprovalPorts, private readonly log: Logger) { super(store, ports.marks); }
  reconcile(id: string, originalOnly = false): Promise<void> {
    const existing = this.running.get(id);
    if (existing) return existing.originalOnly === originalOnly ? existing.task : existing.task.then(() => this.reconcile(id, originalOnly));
    const run = this.run(id, originalOnly).catch(error => {
      this.store.update(id, status => ({ ...status, lastError: deliveryFailure(error)?.message ?? "Output approval preparation failed; original destination has not been authorized" }));
      this.log.warn({ outputId: id, reason: deliveryFailure(error)?.message ?? "Unclassified disclosure preparation error" }, "Output approval preparation failed; retry required");
      throw error;
    }).finally(() => this.running.delete(id));
    this.running.set(id, { originalOnly, task: run });
    return run;
  }
  private async audience(target: AddressRef): Promise<OutputAudience> {
    const audience = await this.ports.audience(target);
    // Canonicalize before collecting dependencies as well as before choosing actual receivers.
    return { private: audience.private, ...(audience.unavailable && { unavailable: audience.unavailable }), people: [...new KeyedSet(person => person.metadata.uid, audience.people)].sort((a, b) => a.metadata.uid < b.metadata.uid ? -1 : a.metadata.uid > b.metadata.uid ? 1 : 0) };
  }
  private async run(id: string, originalOnly: boolean) {
    const output = this.store.get(id);
    if (!output || output.metadata.deletionTimestamp || ["delivered", "failed", "uncertain", "cancelled"].includes(output.status.phase)) return;
    // A refusal keeps its verified Me fallback across retries.
    if (!originalOnly && output.status.approval?.decision === "denied" && output.status.delivery) {
      const audience = await this.audience(output.status.delivery.address);
      if (audience.unavailable || !audience.private || audience.people.length !== 1 || !isMe(audience.people[0]!.spec, this.ports.marks))
        throw new Error("Saved fallback destination is no longer a verified private Me channel");
      return;
    }
    const audience = await this.audience(output.spec.target);
    const snapshot = this.snapshot(output, audience);
    // Recheck an existing authorization before waiting for references to freeze: a formerly private
    // destination must never keep receiving new chunks after its audience changes.
    if ((output.status.phase === "sending" || (output.status.attempts > 0 && this.store.streams.get(output.spec.stream).status.phase === "open"))
      && snapshot.fingerprint !== output.status.approval?.fingerprint) {
      this.store.uncertain(id, "Disclosure changed during delivery; verify external receipts"); return;
    }
    // A private Me destination authorizes ongoing content. External destinations require frozen references.
    if (!snapshot.privateMe && this.store.streams.get(output.spec.stream).status.phase === "open") {
      if (output.status.delivery) this.store.update(id, status => ({ ...status, delivery: undefined, approval: undefined }));
      return;
    }
    const reason = output.status.approval?.decision === "denied" ? output.status.approval.reason : snapshot.refusal;
    const approval = { decision: reason ? "denied" as const : "allowed" as const,
      reason: reason || "Destination is permitted", checkedAt: new Date().toISOString(),
      fingerprint: snapshot.fingerprint, ...(snapshot.policy ? { policy: snapshot.policy } : {}) };

    if (originalOnly) {
      // Persist approval of the intended content so Web can offer a permitted manual handoff.
      this.store.update(id, status => ({ ...status, delivery: status.attempts ? status.delivery : undefined,
        waitingAddress: undefined, approval }));
      return;
    }
    if (!reason && output.status.approval?.decision === "allowed" && output.status.approval.fingerprint === snapshot.fingerprint && output.status.delivery) return;
    if (reason && output.status.attempts > 0) {
      this.store.uncertain(id, "Disclosure changed after a send attempt; inspect provider receipts before any further delivery");
      this.log.warn({ outputId: id }, "Output permission changed after attempted delivery"); return;
    }
    const { decision } = approval;
    let fallbackPeople: PersonResource[] = [];
    let fallbackPolicy: string | undefined;
    let delivery: NonNullable<Output["status"]["delivery"]> = { ...(output.status.delivery?.replay ? { replay: output.status.delivery.replay } : {}), address: output.spec.target, target: this.store.destination(output), stream: output.spec.stream, receivers: personRefs(audience.people.map(personRef)) };
    if (reason) {
      this.store.update(id, status => ({ ...status, delivery: undefined, approval }));
      const me = await this.ports.contactMe(output.spec.topicId);
      this.store.update(id, status => ({ ...status, waitingAddress: me.address }));
      const fallback = await this.audience(me.address);
      if (fallback.unavailable || !fallback.private || fallback.people.length !== 1 || !isMe(fallback.people[0]!.spec, this.ports.marks)) throw new DeliveryError({ kind: "retryable", message: "Default Address is not a verified private Me destination" });
      fallbackPeople = fallback.people;
      fallbackPolicy = this.addressPolicy(me.address);
      delivery = { ...me, receivers: personRefs(fallback.people.map(personRef)), stream: refusalMail(this.store, output, reason) };
    }
    // Awaited audience/fallback lookups cannot authorize a changed resource or audience.
    const currentAudience = await this.audience(output.spec.target);
    this.store.storage.transaction(() => {
      const latest = this.store.get(id);
      if (!latest || latest.status.phase !== "pending") return;
      if (this.snapshot(latest, currentAudience).fingerprint !== snapshot.fingerprint) throw new Error("Disclosure dependencies changed during resolution; retry with current evidence");
      if (decision === "denied" && this.addressPolicy(delivery.address) !== fallbackPolicy) throw new Error("Fallback Address changed before delivery commit");
      if (decision === "denied" && fallbackPeople.some(person => {
        const latestPerson = this.store.resources.find<Person, PersonStatus>(person, person.metadata.name, person.metadata.namespace);
        return !latestPerson || latestPerson.metadata.uid !== person.metadata.uid || latestPerson.metadata.deletionTimestamp || !isMe(latestPerson.spec, this.ports.marks);
      })) throw new Error("Me identity changed before fallback commit");
      if (latest.status.attempts > 0 && !isDeepStrictEqual(deliveryIdentity(latest.status.delivery), deliveryIdentity(delivery))) {
        this.store.uncertain(id, "Actual recipients changed after a send attempt; verify external receipts"); return;
      }
      if (latest.status.delivery && isDeepStrictEqual(deliveryIdentity(latest.status.delivery), deliveryIdentity(delivery)))
        delivery = { ...delivery, confirmedSeq: latest.status.delivery.confirmedSeq, operation: latest.status.delivery.operation };
      this.store.update(id, status => ({ ...status, approval, delivery,
        waitingAddress: undefined, lastError: undefined }));
    });
    this.log.info({ outputId: id, decision, reason: reason || "Destination is permitted", actualTarget: delivery.target }, "Output approval resolved");
  }
}

/** @spec Delivery timing is not disclosure permission; editing it cannot invalidate an attempted Output's authorization. */
function personDisclosure(person: Person) {
  const { delivery: _delivery, ...disclosure } = person;
  return disclosure;
}
