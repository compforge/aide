import { TASK_TYPE, type TaskSpec, type TaskStatus } from "../plugins/personal/task/model.ts";
import { delegatedCitation } from "../plugins/personal/work/citation.ts";
import type { Citation } from "../plugins/personal/output/citation.ts";
import { plainCitationText, validateMarkers, webCitationText } from "../src/stream/citations.ts";
import { fixtureGateRef } from "./summary-fixture.ts";
import { deliveryIdentity } from "../plugins/personal/output/model.ts";
import { MailWriter, composeMail, mailView } from "../plugins/personal/stream/writer.ts";
import { Addresses } from "../plugins/personal/address/service.ts";
import { addressFor } from "./address-fixture.ts";
import { transportFixture } from "./output-fixture.ts";
import { allowAddress } from "./address-fixture.ts";
import { KeyedSet } from "@compforge/ts-stdx/collections";
import { personRefs } from "../plugins/personal/person/model.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { TopicStore } from "./topic-fixture.ts";
import { createResourceClient } from "../src/host/plugin/resource/client.ts";
import { PersonDefinition } from "../plugins/personal/person/definition.ts";
import { PERSON_TYPE, LOCAL_ME, personRef, type PersonResource, type PersonRef } from "../plugins/personal/person/model.ts";
import { NOTE_TYPE, noteVersion, type NoteResource } from "../plugins/personal/note/model.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
import { OutputApproval, type ApprovalPorts, type OutputAudience } from "../plugins/personal/output/approval.ts";
import { OutputDefinition } from "../plugins/personal/output/definition.ts";
import { OutputDelivery } from "../plugins/personal/output/delivery.ts";
import { mailDraft } from "../plugins/personal/output.ts";
import { webAddress, larkAddress, larkPersonAddress, isChannelAddress } from "../src/channel/address.ts";
import { outputView } from "../plugins/personal/output/view.ts";
import { channelOutputs } from "../src/channel/output.ts";
import type { Sensitivity, Visibility } from "../plugins/personal/disclosure.ts";

async function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "aide-disclosure-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const topics = new TopicStore({ dir: home, home, id: "owner" }), store = topics.outputStore;
  topics.resources.storage.register("personal", [PersonDefinition]);
  const client = createResourceClient(topics.resources);
  const topic = await topics.ensure("topic");
  const status = { updatedAt: new Date().toISOString(), updatedBy: "user" as const };
  const me = await client.create(PERSON_TYPE, { name: "me", spec: { name: "Me", identities: [LOCAL_ME] }, status }) as PersonResource;
  let other = await client.create(PERSON_TYPE, { name: "c", spec: { name: "C", identities: [], clearance: "L1" }, status }) as PersonResource;
  let audience: OutputAudience = { people: [other], private: true };
  const ports: ApprovalPorts = { marks: { identities: [LOCAL_ME] },
    audience: async ref => { const target = new Addresses(home).endpoint(ref); return isChannelAddress(target) && target.channelId === "web" ? { people: [me], private: true } : audience; },
    contactMe: async () => ({ address: addressFor(home, webAddress("topic")), target: webAddress("topic"), receivers: [personRef(me)] }) };
  const checker = new OutputApproval(store, ports, pino({ level: "silent" }));
  store.check = (id, originalOnly) => checker.reconcile(id, originalOnly);
  async function note(sensitivity: Sensitivity = "L1", visibility: Visibility = "any", people: PersonRef[] = [], text = "A verified fact") {
    return await client.create(NOTE_TYPE, { name: `n-${store.resources.list(NOTE_TYPE).length}`, spec: { nature: "semantic", parentRef: resourceRef(topic), text, sensitivity, visibility, people: personRefs(people) }, status: { updatedAt: new Date().toISOString() } }) as NoteResource;
  }
  function output(id: string, n?: NoteResource, target = larkPersonAddress("app", "ou_c")) {
    allowAddress(home, target);
    return composeMail(store, "topic", id, mailDraft(topic, { topicId: "topic", text: "A verified fact", target },
      n ? { notes: [{ uid: n.metadata.uid, version: noteVersion(n) }] } : {}));
  }
  return { store, client, topic, me, other, note, output, checker, ports,
    audience: (next: OutputAudience) => { audience = next; },
    clearance: async (clearance: Sensitivity) => { other = await client.replace(other, { ...other.spec, clearance }, other.status); audience = { ...audience, people: [other] }; } };
}

test("unchecked Output is pending and cannot reach a Channel, even Web", async t => {
  const f = await setup(t); const output = f.output("x", undefined, webAddress("topic"));
  assert.equal(output.status.phase, "pending");
  assert.deepEqual(channelOutputs({ outputs: () => [outputView(output, f.store.streams)] }), []);
  assert.throws(() => f.store.begin("x"), /not been checked/);
  await f.checker.reconcile("x");
  assert.equal(f.store.get("x")!.status.phase, "pending");
});

test("permitted output retains intended content and checked delivery survives retries", async t => {
  const f = await setup(t); const original = f.output("x", await f.note());
  await Promise.all([f.checker.reconcile("x"), f.checker.reconcile("x")]);
  assert.deepEqual(f.store.get("x")!.spec, original.spec);
  assert.equal(f.store.get("x")!.status.approval!.decision, "allowed");
  f.store.begin("x"); f.store.retry("x", "transport refused");
  await f.store.prepare("x");
  assert.equal(mailView(f.store, f.store.get("x")!, true).text, mailView(f.store, original).text);
  f.store.begin("x"); f.store.delivered("x");
  await f.checker.reconcile("x");
  assert.equal(f.store.get("x")!.status.phase, "delivered");
});

test("denied output redirects to Me on the same resource, preserving original intent", async t => {
  const f = await setup(t); const original = f.output("x", await f.note("L3"));
  await f.checker.reconcile("x");
  const result = f.store.get("x")!;
  assert.deepEqual(result.spec, original.spec);
  assert.equal(result.status.approval!.decision, "denied");
  assert.deepEqual(result.status.delivery!.target, webAddress("topic"));
  assert.match(mailView(f.store, result, true).text, /clearance L1/);
  assert.match(mailView(f.store, result, true).text, /A verified fact/);
  assert.equal(result.status.phase, "pending");
  await f.checker.reconcile("x");
  assert.equal(f.store.list().length, 1);
});

test("sufficient clearance does not grant people visibility; claimed receivers do not override actual audience", async t => {
  const f = await setup(t); await f.clearance("L3");
  const n = await f.note("L1", "people", [personRef(f.me) as PersonRef]);
  const draft = composeMail(f.store, "topic", "x", { ...mailDraft(f.topic, { topicId: "topic", text: n.spec.text, target: larkPersonAddress("app", "ou_c"), receivers: [personRef(f.me)] }, { notes: [{ uid: n.metadata.uid, version: noteVersion(n) }] }) });
  f.audience({ people: [f.me, f.other], private: false });
  await f.checker.reconcile("x");
  assert.equal(f.store.get(draft.metadata.name)!.status.approval!.decision, "denied");
  assert.match(f.store.get("x")!.status.approval!.reason, /outside visibility/);
});

test("Input provenance does not add a second classification system", async t => {
  const f = await setup(t); const note = await f.note();
  composeMail(f.store, "topic", "x", { ...mailDraft(f.topic, { topicId: "topic", text: note.spec.text, target: larkPersonAddress("app", "ou_c") }, { notes: [{ uid: note.metadata.uid, version: noteVersion(note) }] }), inputIds: ["reclaimed-input"] });
  await f.checker.reconcile("x");
  assert.equal(f.store.get("x")!.status.approval!.decision, "allowed");
});

test("missing or stale Note references fail closed", async t => {
  const f = await setup(t); const n = await f.note();
  f.output("stale", n); await f.client.replace(n, { ...n.spec, text: "Changed" }, n.status);
  await f.checker.reconcile("stale");
  assert.match(f.store.get("stale")!.status.approval!.reason, /changed/);
  f.output("missing"); await f.checker.reconcile("missing");
  assert.match(f.store.get("missing")!.status.approval!.reason, /No verifiable/);
});

test("permission change during audience resolution never publishes a stale authorization", async t => {
  const f = await setup(t); await f.clearance("L3"); f.output("x", await f.note("L3"));
  const audience = f.ports.audience; let reads = 0;
  f.ports.audience = async ref => { if (++reads === 2) await f.clearance("L1"); return audience(ref); };
  await assert.rejects(f.checker.reconcile("x"), /changed during resolution/);
  assert.equal(f.store.get("x")!.status.delivery, undefined);
  await f.checker.reconcile("x");
  assert.equal(f.store.get("x")!.status.approval!.decision, "denied");
});

test("unknown group audience and unsafe fallback never authorize the original target", async t => {
  const f = await setup(t); f.audience({ people: [], private: false });
  f.output("x", await f.note());
  f.ports.contactMe = async () => ({ address: addressFor(f.store.storage.home, larkPersonAddress("app", "ou_c")), target: larkPersonAddress("app", "ou_c"), receivers: [personRef(f.me)] });
  await assert.rejects(f.checker.reconcile("x"), /not a verified private/);
  assert.equal(f.store.get("x")!.status.delivery, undefined);
  assert.equal(f.store.get("x")!.status.phase, "pending");
  assert.equal(f.store.get("x")!.status.lastError, "Default Address is not a verified private Me destination");
});

test("revoked permission after attempted delivery stops further effects as uncertain", async t => {
  const f = await setup(t); await f.clearance("L3"); f.output("x", await f.note("L3"));
  await f.checker.reconcile("x"); f.store.begin("x"); f.store.retry("x", "unknown network failure");
  const target = f.store.get("x")!.status.delivery!.target;
  await f.clearance("L1"); await f.checker.reconcile("x");
  assert.equal(f.store.get("x")!.status.phase, "uncertain");
  assert.deepEqual(f.store.get("x")!.status.delivery!.target, target);
});

test("topic visibility follows the current Note subject and explicit Topic participants", async t => {
  const f = await setup(t); const n = await f.note("L1", "topic");
  const topic = await f.client.replace(f.topic, { ...f.topic.spec, people: personRefs([personRef(f.other) as PersonRef]) }, f.topic.status);
  f.output("x", n); await f.checker.reconcile("x");
  assert.equal(f.store.get("x")!.status.approval!.decision, "allowed");
  await f.client.replace(topic, { ...topic.spec, people: personRefs([]) }, topic.status);
  await f.checker.reconcile("x");
  assert.equal(f.store.get("x")!.status.approval!.decision, "denied");
});


test("failed fallback retries only the saved Me delivery without another Output", async t => {
  const f = await setup(t); const target = larkPersonAddress("app", "ou_me");
  const audience = f.ports.audience;
  f.ports.audience = async address => JSON.stringify(new Addresses(f.store.storage.home).endpoint(address)) === JSON.stringify(target)
    ? { people: [f.me], private: true } : audience(address);
  f.ports.contactMe = async () => ({ address: addressFor(f.store.storage.home, target), target, receivers: [personRef(f.me)] });
  f.output("x", await f.note("L3")); await f.checker.reconcile("x");
  const actual = f.store.get("x")!.status.delivery;
  f.store.begin("x"); f.store.retry("x", "transport temporarily unavailable");
  await f.checker.reconcile("x"); f.store.begin("x"); f.store.delivered("x");
  assert.deepEqual(deliveryIdentity(f.store.get("x")!.status.delivery), deliveryIdentity(actual));
  assert.equal(f.store.get("x")!.status.approval!.decision, "denied");
  assert.equal(f.store.list().length, 1);
});

test("revocation clears a previously approved target even when fallback is unavailable", async t => {
  const f = await setup(t); await f.clearance("L3"); f.output("x", await f.note("L3"));
  await f.checker.reconcile("x"); await f.clearance("L1");
  const contact = f.ports.contactMe;
  f.ports.contactMe = async () => { throw new Error("Default unavailable"); };
  await assert.rejects(f.checker.reconcile("x"), /Default unavailable/);
  assert.equal(f.store.get("x")!.status.delivery, undefined);
  assert.equal(f.store.get("x")!.status.approval!.decision, "denied");
  // Raising clearance later cannot silently revive the denied sending intent.
  await f.clearance("L3"); f.ports.contactMe = contact;
  await f.checker.reconcile("x");
  assert.equal(f.store.get("x")!.status.delivery!.target.kind, "channel");
  assert.deepEqual(f.store.get("x")!.status.delivery!.target, webAddress("topic"));
});

test("real Runner automatically reconciles a newly submitted Output before Web publication", async t => {
  const { Aide } = await import("../src/app.ts");
  const { fakeOptions } = await import("./fake-harness.ts");
  const home = mkdtempSync(join(tmpdir(), "aide-output-runner-"));
  const aide = new Aide(home, fakeOptions({ async execute() { throw new Error("No business execution expected"); } }, home), pino({ level: "silent" }));
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  await aide.start(); await aide.topics.ensure("automatic");
  const accepted = await aide.topics.say("automatic", undefined, "Private status for Me");
  for (let i = 0; i < 100 && aide.outputStore.get(accepted.outputId)!.status.phase !== "delivered"; i++) await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(aide.outputStore.get(accepted.outputId)!.status.approval?.decision, "allowed");
  assert.equal(aide.outputStore.get(accepted.outputId)!.status.phase, "delivered");
});

/** @case Classification can change without invalidating cited content; people visibility uses a union. */
test("Output policy combines current classifications and people across the cited Notes", async t => {
  const f = await setup(t); const a = await f.note("L1", "people", [personRef(f.me) as PersonRef]);
  const b = await f.note("L1", "people", [personRef(f.other) as PersonRef]);
  composeMail(f.store, "topic", "x", { ...mailDraft(f.topic, { topicId: "topic", text: a.spec.text, target: larkPersonAddress("app", "ou_c") }, { notes: [a, b].map(n => ({ uid: n.metadata.uid, version: noteVersion(n) })) }) });
  await f.checker.reconcile("x");
  assert.equal(f.store.get("x")!.status.approval!.decision, "allowed");
  assert.deepEqual(f.store.get("x")!.status.approval!.policy?.people, [f.me.metadata.uid, f.other.metadata.uid].sort());
  await f.client.replace(a, { ...a.spec, sensitivity: "L3" }, a.status);
  await f.checker.reconcile("x");
  assert.match(f.store.get("x")!.status.approval!.reason, /sensitivity L3/);
  assert.doesNotMatch(f.store.get("x")!.status.approval!.reason, /changed since generation/);
});

/** @case A typed classification can be stored even when its current subject cannot yield a disclosure audience. */
test("Person-subject topic visibility falls back to Me during disclosure", async t => {
  const f = await setup(t);
  const note = await f.client.create(NOTE_TYPE, { name: "person-note", spec: { nature: "semantic", parentRef: personRef(f.other), text: "Profile fact", people: personRefs([]), sensitivity: "L1", visibility: "topic" }, status: { updatedAt: new Date().toISOString() } }) as NoteResource;
  f.output("person-scope", note); await f.checker.reconcile("person-scope");
  assert.equal(f.store.get("person-scope")!.status.approval!.decision, "denied");
  assert.deepEqual(f.store.get("person-scope")!.status.delivery!.target, webAddress("topic"));
});

/** @case A failed transport must not monopolize the real controller queue or require a Channel polling loop. */
test("real Runner isolates one Output's transport failure and automatically retries it", async t => {
  const { Aide } = await import("../src/app.ts");
  const { fakeOptions } = await import("./fake-harness.ts");
  const home = mkdtempSync(join(tmpdir(), "aide-output-retry-"));
  const aide = new Aide(home, { ...fakeOptions({ async execute() { throw new Error("No inference expected"); } }, home, [], home, "cli_test") }, pino({ level: "silent" }));
  transportFixture(aide);
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  let attempts = 0;
  aide.registerOutputTransport(() => ({ replay: "idempotent", async send() { if (++attempts === 1) throw new Error("temporary send failure"); return undefined; } }));
  await aide.start(); await aide.topics.ensure("retry");
  allowAddress(home, larkAddress("cli_test", "oc_me"));
  const slow = await aide.topics.say("retry", undefined, "Retry this", undefined, { target: addressFor(home, larkAddress("cli_test", "oc_me")) });
  const ready = await aide.topics.say("retry", undefined, "Ready for Me");
  for (let i = 0; i < 200 && [slow, ready].some(x => aide.outputStore.get(x.outputId)!.status.phase !== "delivered"); i++) await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(aide.outputStore.get(ready.outputId)!.status.phase, "delivered");
  assert.equal(aide.outputStore.get(slow.outputId)!.status.phase, "delivered");
  assert.equal(attempts, 2); assert.equal(aide.outputStore.get(slow.outputId)!.status.lastError, undefined);
});

/** @case Moving the subject under another root invalidates the cached scope without a separate authorization anchor. */
test("root visibility follows current parent relationships before delivery", async t => {
  const f = await setup(t);
  const { TOPIC_TYPE } = await import("../plugins/personal/topic/model.ts");
  const root = await f.client.create(TOPIC_TYPE, { name: "root", spec: { id: "root", parentRef: fixtureGateRef(f.store.resources), people: [personRef(f.other)] }, status: {} });
  const attached = await f.client.replace(f.topic, { ...f.topic.spec, parentRef: resourceRef(root) }, f.topic.status);
  f.output("root-scope", await f.note("L1", "root"));
  await f.checker.reconcile("root-scope");
  assert.equal(f.store.get("root-scope")!.status.approval!.decision, "allowed");
  const { parentRef: _parent, ...detached } = attached.spec;
  await f.client.replace(attached, { ...detached, parentRef: fixtureGateRef(f.store.resources) }, attached.status);
  await f.checker.reconcile("root-scope");
  assert.equal(f.store.get("root-scope")!.status.approval!.decision, "denied");
});

test("policy aggregates mixed scopes in one place and does not turn an empty audience into public", async () => {
  const { disclosurePolicy } = await import("../plugins/personal/output/policy.ts");
  assert.deepEqual(disclosurePolicy([
    { sensitivity: "L1", visibility: "people", people: ["a"] },
    { sensitivity: "L3", visibility: "any", people: ["b"] },
  ]), { sensitivity: "L3", visibility: "people", people: ["a", "b"] });
  assert.deepEqual(disclosurePolicy([
    { sensitivity: "L1", visibility: "topic", people: [], topicPeople: ["a"] },
    { sensitivity: "L1", visibility: "topic", people: [], topicPeople: ["b"] },
  ])?.people, ["a", "b"]);
  assert.equal(disclosurePolicy([{ sensitivity: "L1", visibility: "root", people: [] }]), undefined);
  assert.deepEqual(disclosurePolicy([{ sensitivity: "L1", visibility: "people", people: [] }]), { sensitivity: "L1", visibility: "people", people: [] });
});

// @case Audience order and duplicates are not permission changes; membership still is.
test("audience permutations survive failed and interrupted idempotent delivery", async t => {
  for (const interrupted of [false, true]) {
    const f = await setup(t);
    f.audience({ people: [f.me, f.other], private: false });
    f.output("x", await f.note());
    let sends = 0;
    const delivery = new OutputDelivery(f.store, () => ({ replay: "idempotent", send: async () => {
      if (++sends === 1) throw new Error("temporary failure");
      return { id: "receipt", scope: "test" };
    } }), pino({ level: "silent" }));
    await assert.rejects(delivery.reconcile("x"), /transport failed/);
    const fingerprint = f.store.get("x")!.status.approval!.fingerprint;
    if (interrupted) f.store.update("x", s => ({ ...s, phase: "sending" }));
    f.audience({ people: [f.other, f.me, f.other], private: false });
    await delivery.reconcile("x");
    const result = f.store.get("x")!;
    assert.equal(result.status.phase, "delivered");
    assert.equal(result.status.attempts, 2);
    assert.equal(sends, 2);
    assert.equal(result.status.approval!.fingerprint, fingerprint);
    assert.deepEqual(result.status.delivery!.receivers.toJSON().map(p => p.uid), [f.me.metadata.uid, f.other.metadata.uid].sort());
  }
});

test("audience reorder during asynchronous resolution does not invalidate the check", async t => {
  const f = await setup(t);
  f.audience({ people: [f.me, f.other], private: false });
  f.output("x", await f.note());
  const audience = f.ports.audience; let reads = 0;
  f.ports.audience = async ref => {
    if (++reads === 2) f.audience({ people: [f.other, f.me, f.me], private: false });
    return audience(ref);
  };
  await f.checker.reconcile("x");
  assert.equal(f.store.get("x")!.status.approval!.decision, "allowed");
});

test("actual audience membership change stops a pending retry even when all recipients are allowed", async t => {
  const f = await setup(t);
  f.audience({ people: [f.me, f.other], private: false });
  f.output("x", await f.note());
  let sends = 0;
  const delivery = new OutputDelivery(f.store, () => ({ replay: "idempotent", send: async () => { sends++; throw new Error("temporary failure"); } }), pino({ level: "silent" }));
  await assert.rejects(delivery.reconcile("x"), /transport failed/);
  f.audience({ people: [f.other], private: false });
  await delivery.reconcile("x");
  assert.equal(f.store.get("x")!.status.phase, "uncertain");
  assert.equal(sends, 1);
});


test("rechecking changed evidence preserves the same recipient set after an attempt", async t => {
  const f = await setup(t), note = await f.note();
  f.audience({ people: [f.me, f.other], private: false });
  f.output("x", note);
  await f.checker.reconcile("x");
  f.store.begin("x"); f.store.retry("x", "temporary failure");
  // Both policies permit this audience, but the classification change must produce a new check.
  await f.client.replace(note, { ...note.spec, visibility: "people", people: personRefs([personRef(f.other) as PersonRef]) }, note.status);
  f.audience({ people: [f.other, f.me, f.me], private: false });
  await f.checker.reconcile("x");
  assert.equal(f.store.get("x")!.status.phase, "pending");
  assert.equal(f.store.get("x")!.status.approval!.policy!.visibility, "people");
});

test("Output admission and immutable delivery compare Person UID sets on both sides", async t => {
  const f = await setup(t), a = personRef(f.me), b = personRef(f.other);
  const spec = { ...mailDraft(f.topic, { topicId: "topic", text: "fact", target: webAddress("topic") }), receivers: personRefs([b, a, b]) };
  let received: import("../plugins/personal/output/model.ts").Output | undefined;
  f.store.subscribe(value => { received = value; });
  const original = composeMail(f.store, "topic", "sets", spec);
  assert(received?.spec.receivers instanceof KeyedSet);
  assert.equal(received.spec.receivers.size, 2);
  received.spec.receivers.clear();
  const listed = f.store.list({ topicUid: f.topic.metadata.uid })[0]!;
  assert(listed.spec.receivers instanceof KeyedSet);
  assert.equal(listed.spec.receivers.size, 2);
  assert.deepEqual(composeMail(f.store, "topic", "sets", { ...spec, receivers: personRefs([a, b]) }), original);
  assert.throws(() => composeMail(f.store, "topic", "sets", { ...spec, receivers: personRefs([a]) }), /different content/);
  const previous = { ...original, spec: { ...original.spec, target: original.spec.target }, status: { phase: "pending" as const, attempts: 1,
    delivery: { address: original.spec.target, target: spec.target, stream: original.spec.stream, receivers: personRefs([b, a, b]) } } };
  const current = { ...previous, spec: { ...previous.spec, receivers: personRefs([a, b]) }, status: { ...previous.status,
    delivery: { ...previous.status.delivery, receivers: personRefs([a, b]) } } };
  const context = { get() { throw new Error("Unexpected lookup"); }, page() { throw new Error("Unexpected lookup"); }, list() { throw new Error("Unexpected lookup"); } };
  OutputDefinition.validator!.update!(previous, current, context);
  assert.throws(() => OutputDefinition.validator!.update!(previous, { ...current, status: { ...current.status,
    delivery: { ...current.status.delivery, receivers: personRefs([a]) } } }, context), /delivery is immutable/);
  assert.throws(() => OutputDefinition.validator!.update!(previous, { ...current, status: { ...current.status,
    delivery: { ...current.status.delivery, stream: { ...current.status.delivery.stream, uid: "different" } } } }, context), /delivery is immutable/);
});


test("Person frequency changes do not invalidate disclosure or interrupt an Output retry", async t => {
  const f = await setup(t);
  f.output("frequency-change", await f.note());
  let sends = 0;
  const delivery = new OutputDelivery(f.store, () => ({ replay: "idempotent", send: async () => {
    if (++sends === 1) throw new Error("temporary failure");
    return undefined;
  } }), pino({ level: "silent" }));
  await assert.rejects(delivery.reconcile("frequency-change"));
  const fingerprint = f.store.get("frequency-change")!.status.approval!.fingerprint;
  await f.client.patch(f.other, { type: "merge", value: { spec: { delivery: { window: { duration: "1h", maxMessages: 10 }, minInterval: "1m" } } } });
  await delivery.reconcile("frequency-change");
  assert.equal(f.store.get("frequency-change")!.status.phase, "delivered");
  assert.equal(f.store.get("frequency-change")!.status.approval!.fingerprint, fingerprint);
  assert.equal(sends, 2);
});


test("External streams wait for frozen references; large bodies route without content inspection", async t => {
  const f = await setup(t), note = await f.note();
  const target = larkAddress("app", "oc_group");
  f.audience({ people: [f.me, f.other], private: false });
  allowAddress(f.store.storage.home, target);
  const external = composeMail(f.store, "topic", "external", { ...mailDraft(f.topic, { topicId: "topic", text: "", target }), content: { kind: "agent" } });
  f.store.streams.append(external.spec.stream, [{ kind: "agent_thought_chunk", payload: { messageId: "reply", content: { type: "text", text: "private reasoning" } } }, { kind: "agent_message_chunk", payload: { messageId: "reply", content: { type: "text", text: "public answer" } } }]);
  await f.checker.reconcile("external");
  assert.equal(f.store.get("external")!.status.delivery, undefined);
  new MailWriter(f.store.streams, external.spec.stream).cite([{ uid: note.metadata.uid, version: noteVersion(note) }]);
  f.store.streams.append(external.spec.stream, [{ kind: "tool_call_update", payload: { toolCallId: "read", title: "Referenced tool", status: "completed", rawOutput: "tool evidence".repeat(20_000) } }]);
  await f.checker.reconcile("external");
  assert.equal(f.store.get("external")!.status.delivery, undefined, "citations may still change while open");
  f.store.streams.complete(external.spec.stream);
  const reader = f.store.streams.reader;
  f.store.streams.reader = () => { throw new Error("Policy must not read Stream content"); };
  try { await f.checker.reconcile("external"); } finally { f.store.streams.reader = reader; }
  assert.equal(f.store.get("external")!.status.approval!.decision, "allowed");
  assert.deepEqual(f.store.get("external")!.status.delivery!.stream, external.spec.stream);
  let delivered = false;
  const delivery = new OutputDelivery(f.store, () => ({ replay: "idempotent", send: async ({ target, stream }) => {
    assert.deepEqual(target, larkAddress("app", "oc_group"));
    assert.deepEqual(stream.ref, external.spec.stream);
    delivered = true; return { id: "large-mail", scope: "test" };
  } }), pino({ level: "silent" }));
  await delivery.reconcile("external");
  assert(delivered); assert.equal(f.store.get("external")!.status.phase, "delivered");
  const direct = composeMail(f.store, "topic", "private", { ...mailDraft(f.topic, { topicId: "topic", text: "", target: webAddress("topic") }), content: { kind: "agent" } });
  await f.checker.reconcile("private");
  assert.deepEqual(f.store.get("private")!.status.delivery!.stream, direct.spec.stream);
});


test("An open Stream loses its private authorization before any later chunk when the audience changes", async t => {
  const f = await setup(t), target = larkPersonAddress("app", "ou_c");
  allowAddress(f.store.storage.home, target);
  for (const attempted of [false, true]) {
    const id = `private-${attempted}`;
    f.audience({ people: [f.me], private: true });
    const output = composeMail(f.store, "topic", id, { ...mailDraft(f.topic, { topicId: "topic", text: "", target }), content: { kind: "agent" } });
    f.store.streams.append(output.spec.stream, [{ kind: "agent_message_chunk", payload: { messageId: "reply", content: { type: "text", text: "first" } } }]);
    await f.checker.reconcile(id);
    assert(f.store.get(id)!.status.delivery);
    if (attempted) f.store.begin(id);
    f.audience({ people: [f.me, f.other], private: false });
    f.store.streams.append(output.spec.stream, [{ kind: "agent_message_chunk", payload: { messageId: "reply", content: { type: "text", text: "private continuation" } } }]);
    await f.checker.reconcile(id);
    if (attempted) assert.equal(f.store.get(id)!.status.phase, "uncertain");
    else assert.equal(f.store.get(id)!.status.delivery, undefined);
  }
});


test("Live citations belong to Stream, freeze on close, and do not interrupt private Me delivery", async t => {
  const f = await setup(t), note = await f.note();
  const output = composeMail(f.store, "topic", "citations", { ...mailDraft(f.topic, { topicId: "topic", text: "", target: webAddress("topic") }), content: { kind: "agent" } });
  await f.checker.reconcile("citations"); f.store.begin("citations");
  const fingerprint = f.store.get("citations")!.status.approval!.fingerprint;
  const writer = new MailWriter(f.store.streams, output.spec.stream);
  writer.cite([{ uid: note.metadata.uid, version: noteVersion(note) }]);
  writer.cite([{ uid: note.metadata.uid, version: noteVersion(note) }]);
  await f.checker.reconcile("citations");
  assert.equal(f.store.get("citations")!.status.phase, "sending");
  assert.equal(f.store.get("citations")!.status.approval!.fingerprint, fingerprint);
  assert.equal("notes" in output.spec, false);
  const references = f.store.streams.get(output.spec.stream).status.references;
  assert.equal(references.length, 1); assert.equal(references[0]!.uid, note.metadata.uid);
  assert.ok(references[0]!.contentVersion);
  writer.close();
  assert.throws(() => writer.cite([{ uid: note.metadata.uid, version: noteVersion(note) }]), /closed/);
  const changes = f.store.resources.requestDeletion(output, output.metadata.name);
  assert.equal(changes.some(c => c.resource.kind === "Note"), false);
  assert.equal((await f.client.get(resourceRef(note)))!.metadata.uid, note.metadata.uid);
});


test("say rejects missing, deleted and stale citations without committing Output, Stream or receipt", async t => {
  const f = await setup(t), note = await f.note(), deleted = await f.note();
  await f.client.delete(NOTE_TYPE, deleted.metadata.name);
  const good = { uid: note.metadata.uid, version: noteVersion(note) };
  for (const bad of [{ uid: "invented-uid", version: good.version }, { uid: deleted.metadata.uid, version: noteVersion(deleted) }, { ...good, version: "stale" }]) {
    const draft = mailDraft(f.topic, { topicId: "topic", text: "Verified fact", target: webAddress("topic") }, { notes: [good, bad] });
    const before = f.store.resources.list({ apiVersion: "aide.dev/v1alpha1", kind: "Stream" }).length;
    assert.throws(() => composeMail(f.store, "topic", "repairable", draft), /Note .*unavailable|citation version conflict/);
    assert.equal(f.store.get("repairable"), undefined);
    assert.equal(f.store.storage.hasReceipt("output:repairable"), false);
    assert.equal(f.store.resources.list({ apiVersion: "aide.dev/v1alpha1", kind: "Stream" }).length, before);
  }
  const draft = mailDraft(f.topic, { topicId: "topic", text: "Verified fact", target: webAddress("topic") }, { notes: [good] });
  const accepted = composeMail(f.store, "topic", "repairable", draft);
  await f.client.replace(note, { ...note.spec, text: "Changed after acceptance" }, note.status);
  assert.deepEqual(composeMail(f.store, "topic", "repairable", draft), accepted, "idempotent replay does not re-admit an accepted mail");
  await f.checker.reconcile("repairable");
  // Private Me is exempt; external post-admission revocation remains covered above.
  assert.equal(f.store.get("repairable")!.status.approval!.decision, "allowed");
});

test("cite_output rejects an invalid batch atomically and permits a corrected retry", async t => {
  const f = await setup(t), note = await f.note();
  const output = composeMail(f.store, "topic", "live-citation", mailDraft(f.topic, { topicId: "topic", text: "", target: webAddress("topic") }, { contentKind: "agent" }));
  const writer = new MailWriter(f.store.streams, output.spec.stream), good = { uid: note.metadata.uid, version: noteVersion(note) };
  assert.throws(() => writer.cite([good, { uid: "invented-uid", version: good.version }]), /unavailable/);
  assert.deepEqual(f.store.streams.get(output.spec.stream).status.references, []);
  assert.throws(() => writer.cite([{ ...good, version: "stale" }]), /citation version conflict/);
  writer.cite([good]);
  assert.equal(f.store.streams.get(output.spec.stream).status.references[0]!.uid, good.uid);
  assert.equal(f.store.streams.get(output.spec.stream).status.phase, "open");
});

// @case Mentioning another Person in a private Me conversation cannot block refusal delivery back to Me.
test("a mention in Me's DM leaves fallback private and delivers the refusal", async t => {
  const f = await setup(t);
  const { InputStore } = await import("../plugins/personal/input/store.ts");
  const inputs = new InputStore(f.store.storage.home);
  const raw = inputs.submit("test", "mention", { origin: "channel", originId: "web", source: webAddress("topic"),
    sender: personRef(f.me), text: "Say hello to @C", observation: { mentions: [f.other.metadata.uid] } });
  const addresses = new Addresses(f.store.storage.home);
  assert.deepEqual(addresses.audience(raw.spec.source!).people.map(p => p.metadata.uid), [f.me.metadata.uid]);
  const originalAudience = f.ports.audience;
  f.ports.audience = async ref => ref.uid === raw.spec.source!.uid ? addresses.audience(ref) : originalAudience(ref);
  f.output("mention-refusal", await f.note("L3"));
  await f.checker.reconcile("mention-refusal");
  const pending = f.store.get("mention-refusal")!;
  assert.equal(pending.status.approval!.decision, "denied");
  assert.deepEqual(pending.status.delivery!.receivers.toJSON(), [personRef(f.me)]);
  assert.deepEqual(pending.status.delivery!.target, webAddress("topic"));
  let sent = 0;
  const delivery = new OutputDelivery(f.store, () => ({ replay: "idempotent", async send(message) {
    assert.deepEqual(message.target, webAddress("topic")); sent++; return { id: "refusal-receipt", scope: "test" };
  } }), pino({ level: "silent" }));
  t.after(() => delivery.close());
  await delivery.reconcile("mention-refusal");
  for (let i = 0; i < 50 && f.store.get("mention-refusal")!.status.phase !== "delivered"; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(sent, 1);
  assert.equal(f.store.get("mention-refusal")!.status.phase, "delivered");
});

/** @case Open work facts and private details about the same Topic remain independent disclosure units. */
test("L1 any work Note reaches an unrelated L1 recipient while a separate private Note stays restricted", async t => {
  const f = await setup(t);
  const { InputStore } = await import("../plugins/personal/input/store.ts");
  const { workInputClassification } = await import("../plugins/personal/disclosure.ts");
  const input = new InputStore(f.store.storage.home).submit("test", "merged-mr", {
    origin: "source", originId: "personal.pullRequests", text: "MR merged", ...workInputClassification({}),
  });
  const work = await f.note(input.spec.sensitivity, input.spec.visibility);
  const privateDetail = await f.note("L3", "people", [personRef(f.me)]);
  f.output("public-progress", work); await f.checker.reconcile("public-progress");
  assert.equal(f.store.get("public-progress")!.status.approval!.decision, "allowed");
  assert.deepEqual(f.store.get("public-progress")!.status.delivery!.receivers.toJSON(), [personRef(f.other)]);
  f.output("private-detail", privateDetail); await f.checker.reconcile("private-detail");
  assert.equal(f.store.get("private-detail")!.status.approval!.decision, "denied");
  assert.deepEqual(f.store.get("private-detail")!.status.delivery!.receivers.toJSON(), [personRef(f.me)]);
});

test("retirement preserves queued Output disclosure and retained Streams pin their Note evidence", async t => {
  const f = await setup(t);
  const { retireNote } = await import("../plugins/personal/note/service.ts");
  const { StreamDefinition } = await import("../src/host/stream/definition.ts");
  const { TOPIC_TYPE } = await import("../plugins/personal/topic/model.ts");
  const note = await f.note(), output = f.output("retired-evidence", note);
  const actor = await f.client.patchStatus(await f.client.get<import("../plugins/personal/topic/model.ts").TopicSpec, import("../plugins/personal/topic/model.ts").TopicStatus>({ ...TOPIC_TYPE, ...f.topic.metadata }).then(r => r!), { execution: { id: "curate", startedAt: new Date().toISOString() } });
  await retireNote(f.client, actor, { noteId: note.metadata.name, version: noteVersion(note), reason: "Retained in a durable summary" });
  const stream = f.store.streams.get(output.spec.stream)!;
  assert.ok(StreamDefinition.retention!.references(stream).includes(note.metadata.uid));
  const { ResourceStorageConfigSchema } = await import("../src/host/resource/storage.ts");
  const { collectResources } = await import("./fixtures/resource-gc.ts");
  f.store.storage.configure(ResourceStorageConfigSchema.parse({ lowWatermark: 0.95, highWatermark: 0.99, kinds: { "aide.dev/Note": { maxCount: 1 } } }));
  await collectResources(f.store.storage);
  assert.ok(await f.client.get({ ...NOTE_TYPE, namespace: "v1", name: note.metadata.name }), "queued Output pins retired Note under capacity pressure");
  await f.checker.reconcile(output.metadata.name);
  assert.equal(f.store.get(output.metadata.name)!.status.approval?.decision, "allowed");
});

test("mixed Note and Work evidence pins the read report and stable zero-based slots", async t => {
  const f = await setup(t), n = await f.note("L1", "any", [], "Zhang chose Cantonese"), client = createResourceClient(f.store.resources);
  const task = await client.create<TaskSpec, TaskStatus>(TASK_TYPE, { name: "dinner", spec: { parentRef: resourceRef(f.topic),
    title: "Dinner", instruction: "Reserve a table", initialInputId: "request",
  }, status: { conditions: [], lastReport: { at: new Date().toISOString(), text: "Zhang chose Cantonese" } } });
  const note = { kind: "Note" as const, uid: n.metadata.uid, version: noteVersion(n) };
  const work = { ...delegatedCitation(task), disclosureNoteUid: note.uid };
  const target = larkPersonAddress("app", "ou_c");
  allowAddress(f.store.storage.home, target);
  const send = (id: string, text: string, references: Citation[]) => composeMail(f.store, "topic", id,
    mailDraft(f.topic, { topicId: "topic", text, target }, { references }));
  const reply = send("mixed", "He chose Cantonese[ref_1].", [note, work]);
  assert.equal(reply.spec.work, undefined);
  const refs = mailView(f.store, reply).references;
  assert.deepEqual(refs.map(r => r.uid), [note.uid, work.uid]);
  assert.match(webCitationText("He chose Cantonese[ref_1].", refs), /².*evidence=Task/);
  assert.equal(plainCitationText("He chose Cantonese[ref_1].", refs), "He chose Cantonese[2].\n\n[2] Task");
  await f.checker.reconcile("mixed");
  assert.equal(f.store.get("mixed")!.status.approval?.decision, "allowed");
  const live = composeMail(f.store, "topic", "live-indices", mailDraft(f.topic, { topicId: "topic", target, text: "" }, { contentKind: "agent" }));
  const writer = new MailWriter(f.store.streams, live.spec.stream);
  assert.deepEqual(writer.cite([work, note]).map(i => i.index), [0, 1]);
  assert.deepEqual(writer.cite([note, work]).map(i => i.marker), ["[ref_1]", "[ref_0]"]);
  assert.throws(() => send("bad-index", "[ref_2]", [note, work]), /Unknown inline reference/);
  assert.throws(() => send("duplicates", "[ref_1]", [note, note]), /Duplicate reference/);
  assert.ok(!f.store.get("bad-index") && !f.store.get("duplicates"));

  send("unsupported", "Dinner[ref_0]", [delegatedCitation(task), note]);
  await f.checker.reconcile("unsupported");
  assert.equal(f.store.get("unsupported")!.status.approval?.decision, "denied");
  send("before-change", "Dinner[ref_1]", [note, work]);
  const latest = await client.patchStatus(task, { lastReport: { at: new Date().toISOString(), text: "Booking cancelled" } });
  assert.equal(latest.metadata.generation, task.metadata.generation);
  assert.notEqual(delegatedCitation(latest).version, work.version);
  assert.throws(() => send("stale-work", "Booked[ref_0]", [work]), /stale/);
  await f.checker.reconcile("before-change");
  assert.equal(f.store.get("before-change")!.status.approval?.decision, "denied");
});

test("ordinary answers and literal Markdown examples require no citations", () => {
  const text = "Ask him what he wants. Example: `[ref_8]`\n\n~~~md\n[ref_9]\n~~~\n";
  validateMarkers(text, 0);
  assert.equal(plainCitationText(text, []), text);
  assert.equal(webCitationText(text, []), text);
  for (const marker of ["[ref_0]", "[ref_-1]", "[ref_01]"]) {
    assert.throws(() => validateMarkers(marker, 0), /Unknown inline reference/);
  }
});
