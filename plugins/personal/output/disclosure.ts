import { workEvidence } from "../work/evidence.ts";
import { isProcessingRoot } from "../topic/boundary.ts";
import { DeliveryError, deliveryFailure } from "@compforge/aide-connector";
import { deliveryEndpoint } from "../address/locator.ts";
import type { AddressSpec, AddressStatus, AddressRef } from "../address/model.ts";
import { KeyedSet } from "@compforge/ts-stdx/collections";
import { personRef, personRefs } from "../person/model.ts";
import { disclosurePolicy, type PolicyNote } from "./policy.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Address, Resource, ResourceRef } from "@compforge/aide-plugin";
import type { Logger } from "pino";
import { NOTE_TYPE, noteVersion, noteTextVersion, type NoteResource } from "../note/model.ts";
import { isMe, type Me, type PersonResource, type Person, type PersonStatus } from "../person/model.ts";
import { sensitivityRank } from "../disclosure.ts";
import type { TopicSpec, TopicStatus } from "../topic/model.ts";
import { deliveryIdentity, receiverIdentity, type Output } from "./model.ts";
import { refusalMail } from "../stream/notices.ts";
import type { OutputStore } from "./store.ts";

export interface OutputAudience { people: PersonResource[]; private: boolean; muted?: boolean; deliveryUnavailable?: string; unavailable?: string }
export interface DisclosurePorts {
  marks: Me;
  audience(target: AddressRef): Promise<OutputAudience>;
  contactMe(topicId: string): Promise<{ address: AddressRef; target: Address; receivers: ResourceRef[] }>;
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");


/**
 * @spec Disclosure uses Note references, classification and audience metadata; Stream bodies are opaque.
 * @why Agent owns content and complete citations; delivery never invokes a model or applies a content-length gate.
 * @spec Content/intent remain immutable. Only a persisted, checked actual delivery can cross a Channel boundary.
 * @spec Me's exemption depends on verified private destination identity, never intended receivers alone.
 * @spec A muted or unconfigured destination retains the original Output without dispatching a notice.
 * @why Reconcile owns actual target/stream; Chief's raw intent stays immutable, and retries never rerun Chief.
 * @case tests/address-resource.test.ts
 * @link docs/personal/disclosure.md
 */
export class OutputDisclosure {
  private readonly running = new Map<string, Promise<void>>();
  constructor(private readonly store: OutputStore, private readonly ports: DisclosurePorts, private readonly log: Logger) {}
  reconcile(id: string): Promise<void> {
    const existing = this.running.get(id);
    if (existing) return existing;
    const run = this.run(id).catch(error => {
      this.store.update(id, status => ({ ...status, lastError: deliveryFailure(error)?.message ?? "Output disclosure preparation failed; original destination has not been authorized" }));
      this.log.warn({ outputId: id, reason: deliveryFailure(error)?.message ?? "Unclassified disclosure preparation error" }, "Output disclosure preparation failed; retry required");
      throw error;
    }).finally(() => this.running.delete(id));
    this.running.set(id, run);
    return run;
  }
  private async audience(target: AddressRef): Promise<OutputAudience> {
    const audience = await this.ports.audience(target);
    // Canonicalize before collecting dependencies as well as before choosing actual receivers.
    return { ...audience, people: [...new KeyedSet(person => person.metadata.uid, audience.people)].sort((a, b) => a.metadata.uid < b.metadata.uid ? -1 : a.metadata.uid > b.metadata.uid ? 1 : 0) };
  }
  private addressPolicy(ref: AddressRef) {
    const address = this.store.storage.getByUid<AddressSpec, AddressStatus>(this.store.resources.scope, ref, ref.uid);
    return address && hash([address.metadata.uid, address.metadata.deletionTimestamp, deliveryEndpoint(address), address.spec.type, address.spec.muted, [...address.status.people].map(p => p.uid).sort()]);
  }
  permitsContent(output: Output, audience: OutputAudience): boolean {
    return !this.snapshot(output, audience).refusal;
  }
  private snapshot(output: Output, audience: OutputAudience) {
    // Preserve the fingerprint layout of existing non-muted authorizations across restart.
    const dependencies: unknown[] = [this.addressPolicy(output.spec.target), false];
    let refusal = audience.unavailable ?? (audience.people.length ? "" : "No known destination participants");
    const get = <S, T>(ref: ResourceRef & { uid?: string }): Resource<S, T> | undefined => {
      const r = ref.uid && this.store.storage.getByUid<S, T>(this.store.resources.scope, ref, ref.uid);
      dependencies.push([ref, r && [r.metadata.uid, r.metadata.deletionTimestamp, r.kind === "Person" ? personDisclosure(r.spec as Person) : r.spec]]);
      return r && r.metadata.name === ref.name && r.metadata.namespace === ref.namespace && !r.metadata.deletionTimestamp ? r : undefined;
    };
    const livePeople = audience.people.map(p => get<Person, PersonStatus>({ apiVersion: p.apiVersion, kind: p.kind, namespace: p.metadata.namespace, name: p.metadata.name, uid: p.metadata.uid }));
    if (livePeople.some(p => !p)) refusal ||= "Destination Person changed or was deleted";
    audience = { ...audience, people: livePeople.filter((p): p is PersonResource => !!p) };
    const privateMe = audience.private && audience.people.length === 1 && isMe(audience.people[0]!.spec, this.ports.marks);
    const policyNotes: PolicyNote[] = [];
    const topicFor = (ref: ResourceRef): Resource<TopicSpec, TopicStatus> | undefined => {
      const subject = get<TopicSpec, TopicStatus & { topic?: ResourceRef }>(ref);
      if (!subject) return;
      if (subject.kind === "Topic") return subject;
      return subject.status.topic ? get<TopicSpec, TopicStatus>(subject.status.topic) : undefined;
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
      dependencies.push([ref, note && [note.metadata.uid, note.metadata.deletionTimestamp, note.spec, note.status.updatedAt]]);
      if (!note || note.metadata.deletionTimestamp || (ref.contentVersion ? noteTextVersion(note) !== ref.contentVersion : noteVersion(note) !== ref.version)) {
        refusal ||= `Note ${ref.uid} is missing or changed since generation`; continue;
      }
      const item: PolicyNote = { sensitivity: note.spec.sensitivity ?? "L3", visibility: note.spec.visibility ?? "people", people: [...note.spec.people].map(p => p.uid) };
      if (item.visibility === "topic" || item.visibility === "root") {
        let topic = topicFor(note.spec.subject);
        item.topicPeople = topic ? [...topic.spec.people ?? []].map(p => p.uid) : undefined;
        const visited = new Set<string>();
        while (item.visibility === "root" && topic?.spec.parentRef && !isProcessingRoot(topic)) {
          if (visited.has(topic.metadata.uid)) { topic = undefined; break; }
          visited.add(topic.metadata.uid);
          topic = get<TopicSpec, TopicStatus>(topic.spec.parentRef);
        }
        item.rootPeople = topic ? [...topic.spec.people ?? []].map(p => p.uid) : undefined;
      }
      policyNotes.push(item);
    }
    const policy = disclosurePolicy(policyNotes);
    if (!policy) refusal ||= "No verifiable Note scope; cannot establish disclosure permission";
    if (policy) for (const recipient of audience.people) {
      if (isMe(recipient.spec, this.ports.marks)) continue;
      if (sensitivityRank(policy.sensitivity) > sensitivityRank(recipient.spec.clearance ?? "L1"))
        refusal ||= `Output sensitivity ${policy.sensitivity} exceeds ${recipient.metadata.name}'s clearance ${recipient.spec.clearance ?? "L1"}`;
      if (policy.visibility !== "any" && !policy.people.includes(recipient.metadata.uid))
        refusal ||= `Recipient ${recipient.metadata.name} is outside visibility ${policy.visibility}`;
    }
    return { policy, fingerprint: hash([receiverIdentity(output.spec), policy, dependencies, { ...audience, people: audience.people.map(p => [p.metadata.uid, p.metadata.deletionTimestamp, personDisclosure(p.spec)]) }, this.ports.marks]), privateMe,
      refusal: privateMe && !audience.unavailable ? "" : refusal };
  }
  private async run(id: string) {
    const output = this.store.get(id);
    if (!output || output.metadata.deletionTimestamp || ["delivered", "failed", "uncertain", "cancelled"].includes(output.status.phase)) return;
    // A refused Output keeps its saved notice or Me fallback. Permission changes never resurrect its original intent.
    if (output.status.disclosure?.decision === "denied" && output.status.delivery) {
      if (output.status.delivery.notice === "muted" || output.status.disclosure.reason === "Aide is muted at this Address") {
        const reason = "Automatic delivery stopped for a previously muted Address";
        if (output.status.attempts) this.store.uncertain(id, reason); else this.store.failed(id, reason);
        return;
      }
      const audience = await this.audience(output.status.delivery.address);
      if (audience.unavailable || audience.deliveryUnavailable || audience.muted || !audience.private || audience.people.length !== 1 || !isMe(audience.people[0]!.spec, this.ports.marks))
        throw new Error("Saved fallback destination is no longer a verified private Me channel");
      return;
    }
    const audience = await this.audience(output.spec.target);
    const snapshot = this.snapshot(output, audience);
    // Recheck an existing authorization before waiting for references to freeze: a formerly private
    // destination must never keep receiving new chunks after its audience changes.
    if ((output.status.phase === "sending" || (output.status.attempts > 0 && this.store.streams.get(output.spec.stream).status.phase === "open"))
      && snapshot.fingerprint !== output.status.disclosure?.fingerprint) {
      this.store.uncertain(id, "Disclosure changed during delivery; verify external receipts"); return;
    }
    // A private Me destination authorizes ongoing content. External destinations require frozen references.
    if ((!snapshot.privateMe || audience.muted || audience.deliveryUnavailable) && this.store.streams.get(output.spec.stream).status.phase === "open") {
      if (output.status.delivery) this.store.update(id, status => ({ ...status, delivery: undefined, disclosure: undefined }));
      return;
    }
    const reason = output.status.disclosure?.decision === "denied" ? output.status.disclosure.reason : snapshot.refusal;

    const blocked = audience.muted ? "Aide is muted at this Address" : audience.deliveryUnavailable;
    if (blocked) {
      this.store.update(id, status => !["pending", "sending"].includes(status.phase) ? status : ({ ...status, phase: status.attempts ? "uncertain" : "failed",
        delivery: status.attempts ? status.delivery : undefined, waitingAddress: undefined, deliveryWait: undefined, lastError: blocked,
        disclosure: { decision: reason ? "denied" : "allowed", reason: reason || "Destination is permitted",
          checkedAt: new Date().toISOString(), fingerprint: snapshot.fingerprint, ...(snapshot.policy ? { policy: snapshot.policy } : {}) } }));
      this.log.info({ outputId: id, addressUid: output.spec.target.uid, reason: blocked }, "Automatic Output delivery stopped");
      return;
    }
    if (!reason && output.status.disclosure?.decision === "allowed" && output.status.disclosure.fingerprint === snapshot.fingerprint && output.status.delivery) return;
    if (reason && output.status.attempts > 0) {
      this.store.uncertain(id, "Disclosure changed after a send attempt; inspect provider receipts before any further delivery");
      this.log.warn({ outputId: id }, "Output permission changed after attempted delivery"); return;
    }
    const decision = reason ? "denied" : "allowed";
    let fallbackPeople: PersonResource[] = [];
    let fallbackPolicy: string | undefined;
    let delivery: NonNullable<Output["status"]["delivery"]> = { ...(output.status.delivery?.replay ? { replay: output.status.delivery.replay } : {}), address: output.spec.target, target: this.store.destination(output), stream: output.spec.stream, receivers: personRefs(audience.people.map(personRef)) };
    if (reason) {
      this.store.update(id, status => ({ ...status, delivery: undefined, disclosure: { decision: "denied", reason, checkedAt: new Date().toISOString(), fingerprint: snapshot.fingerprint, ...(snapshot.policy ? { policy: snapshot.policy } : {}) } }));
      const me = await this.ports.contactMe(output.spec.topicId);
      this.store.update(id, status => ({ ...status, waitingAddress: me.address }));
      const fallback = await this.audience(me.address);
      if (fallback.unavailable || fallback.deliveryUnavailable || fallback.muted || !fallback.private || fallback.people.length !== 1 || !isMe(fallback.people[0]!.spec, this.ports.marks)) throw new DeliveryError({ kind: "retryable", message: "Default Address is not a verified private Me destination" });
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
      this.store.update(id, status => ({ ...status, disclosure: { decision, reason: reason || "Destination is permitted", checkedAt: new Date().toISOString(), fingerprint: snapshot.fingerprint, ...(snapshot.policy ? { policy: snapshot.policy } : {}) }, delivery,
        waitingAddress: undefined, lastError: undefined }));
    });
    this.log.info({ outputId: id, decision, reason: reason || "Destination is permitted", notice: delivery.notice, actualTarget: delivery.target }, "Output disclosure resolved");
  }
}

/** @spec Delivery timing is not disclosure permission; editing it cannot invalidate an attempted Output's authorization. */
function personDisclosure(person: Person) {
  const { delivery: _delivery, ...disclosure } = person;
  return disclosure;
}
