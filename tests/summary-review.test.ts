import assert from "node:assert/strict";
import test from "node:test";
import { checkSummary } from "./maintenance-fixture.ts";
import { reconcileChief } from "../plugins/personal/chief/reconcile.ts";
import { SummaryOwnerSchema } from "../plugins/personal/input/review.ts";
import { INPUT_TYPE, InputAttention } from "../plugins/personal/input/model.ts";
import { patchSummary } from "./summary-fixture.ts";
import { secretaryFixture } from "./secretary-fixture.ts";
import { prepareInputs } from "../plugins/personal/secretary/batching.ts";
import { addressRef } from "../plugins/personal/address/model.ts";
import { fixtureMe } from "./address-fixture.ts";
import { writeSummary } from "../plugins/personal/note/summary.ts";
import { readProcessingScope } from "../plugins/personal/topic/scope.ts";
import { summaryCandidate } from "../plugins/personal/secretary/summary.ts";
import { summaryDemands } from "../plugins/personal/secretary/summary-demand.ts";
import { selectChiefIntake } from "../plugins/personal/secretary/intake.ts";
import { deliverInput, routeTo } from "./input-state-fixture.ts";
import { ensureDefaultTopic } from "../plugins/personal/topic/default.ts";
import { webAddress } from "../src/channel/address.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
import { upsertTopicNote } from "../plugins/personal/topic/state.ts";

const interval = 15 * 60_000;
function schedule(f: Awaited<ReturnType<typeof secretaryFixture>>) {
  const gate = () => f.aide.topics.resource("gate")!;
  const start = Math.floor(Date.parse(gate().metadata.creationTimestamp) / interval) * interval;
  return {
    atMinute: (minutes: number) => new Date(start + minutes * 60_000).toISOString(),
    tick: async (minutes: number) => {
      const now = start + minutes * 60_000;
      await checkSummary(f.context, gate(), now);
      for (const root of [f.root(), await ensureDefaultTopic(f.resources)]) await checkSummary(f.context, gate(), now, root);
      return (await checkSummary(f.context, gate(), now)).requeueAfterMs;
    },
    requests: () => f.aide.topics.inputStore.list().filter(i => i.spec.origin === "aide:summary"),
  };
}

test("Secretary retains a busy quarter-hour until the Chief is available and completes a no-op with the owner's receipt", async t => {
  const f = await secretaryFixture(t), s = schedule(f);
  await patchSummary(f.resources, f.root(), { summary: "Supported scope" });
  const version = f.root().status.summaryRevision;
  await f.resources.patchStatus(f.root(), { execution: { id: "busy", startedAt: new Date().toISOString() } });
  await s.tick(15);
  await f.resources.patchStatus(f.root(), { execution: null });
  assert.equal(await s.tick(18), 12 * 60_000);
  assert.equal(s.requests().length, 1);
  await s.tick(30);
  await s.tick(31);
  assert.equal(s.requests().length, 1);
  const [request] = s.requests();
  assert.equal(SummaryOwnerSchema.parse(request!.spec.observation?.summaryOwner).uid, f.root().metadata.uid);
  assert.match(request!.spec.text, /scope, constraints, decisions and reusable conclusions/);
  await reconcileChief(f.context, f.execution("review", async () => {
    await deliverInput(f.resources, f.root(), "review", request!.metadata.name);
  }), f.root(), f.policy);
  const receipt = s.requests()[0]!.status.assess!;
  assert.ok(receipt.completedAt);
  assert.equal(f.root().status.summaryReviewedAt, receipt.completedAt);
  assert.equal(f.root().status.summaryRevision, version);
  await f.resources.patchStatus(f.root(), { lastInputAt: s.atMinute(80) });
  await s.tick(90);
  assert.equal(s.requests().length, 2, "only the current slot is checked after missed ticks");
});

test("An overdue Summary competes at High while a Normal Batch remains ready", async t => {
  const f = await secretaryFixture(t), s = schedule(f);
  await patchSummary(f.resources, f.root(), { summary: "Current understanding" });
  await f.input("first", InputAttention.Deferred);
  await f.input("second", InputAttention.Deferred);
  await prepareInputs(f.context, f.root(), f.policy);
  await f.resources.patchStatus(f.root(), { execution: { id: "busy", startedAt: s.atMinute(15) } });
  await s.tick(15);
  assert.equal(s.requests().length, 0);
  await f.resources.patchStatus(f.root(), { execution: null, lastInputAt: s.atMinute(40) });
  await s.tick(45);
  assert.equal(s.requests().length, 1);
  assert.equal(s.requests()[0]?.spec.attention, InputAttention.High);
});

test("Shared Person and Address rotate on the clock of a participating domain without Default privileges", async t => {
  const f = await secretaryFixture(t), s = schedule(f);
  const person = await f.aide.persons.observe({ provider: "test", scope: "summary", id: "reviewer" });
  const address = f.aide.addresses.observe(webAddress("review-place"));
  await f.input("speaker", InputAttention.Deferred, "source", "fixture", { sender: resourceRef(person), source: addressRef(address) });
  await f.resources.patchStatus(f.root(), { execution: { id: "draft", startedAt: new Date().toISOString() } });
  await upsertTopicNote(f.resources, f.root(), "draft", { text: "Verified collaboration method", nature: "procedural",
    people: [resourceRef(person)], addresses: [resourceRef(address)] }, "draft");
  await f.resources.patchStatus(f.root(), { execution: null, summaryReviewedAt: new Date().toISOString() });
  const seen = new Set<string>();
  await f.resources.patchStatus(f.root(), { lastInputAt: s.atMinute(10) });
  for (const minutes of [15, 30]) {
    await s.tick(minutes);
    const request = s.requests().find(i => !i.status.assess?.completedAt)!;
    assert.equal(request.status.assess?.topic?.uid, f.root().metadata.uid);
    const owner = SummaryOwnerSchema.parse(request.spec.observation?.summaryOwner);
    assert.match(request.spec.text, owner.kind === "Person" ? /one-off assignments from continuing roles/ : /audience and communication conventions/);
    seen.add(owner.uid);
    const current = f.root;
    await reconcileChief(f.context, f.execution("shared-" + minutes, async () => {
      await deliverInput(f.resources, current(), "shared-" + minutes, request.metadata.name);
    }), current(), f.policy);
    const updated = await f.resources.get<unknown, { summaryReviewedAt?: string; summaryRevision?: string }>(owner);
    assert.ok(updated?.status.summaryReviewedAt);
    assert.equal(updated.status.summaryRevision, "");
  }
  assert.deepEqual(seen, new Set([person.metadata.uid, address.metadata.uid]));
});

test("Me and Address pressure follows the sender and source in descendant Topics, with one dispatch across domains", async t => {
  const f = await secretaryFixture(t);
  const me = await fixtureMe(f.aide);
  const address = f.aide.addresses.observe(webAddress("room"));
  const peer = await f.aide.topics.ensure("peer");
  const fallback = await ensureDefaultTopic(f.resources);
  const child = await f.aide.topics.ensure("child");
  const nested = await f.resources.replace(child, child.spec, { ...child.status, move: { parentRef: resourceRef(f.root()) } });
  const person = await f.aide.persons.read(me.name);
  const original = await writeSummary(f.resources, person, { text: "知".repeat(1500) });
  const submit = async (target: typeof peer, sender: boolean) => {
    const item = await f.aide.topics.submit(target.spec.id + "-evidence", { origin: "source", originId: "fixture",
      text: "observed", attention: InputAttention.Deferred, ...(sender ? { sender: me, source: addressRef(address) } : { receiver: me }) });
    await routeTo(f.resources, target.metadata, item);
  };
  await submit(nested, true);
  await submit(peer, true);
  await submit(fallback, false);
  const candidates = async (root: typeof peer) => summaryDemands(f.context, root, await readProcessingScope(f.resources, resourceRef(root)));
  assert.equal((await candidates(f.root())).length, 0);
  await writeSummary(f.resources, original, { text: "知".repeat(1501) });
  assert.equal((await candidates(fallback)).length, 0, "Default and a receiver reference confer no special access");
  const [first] = await candidates(f.root()), [second] = await candidates(peer);
  assert.ok(first && second);
  const results = await Promise.all([first.dispatch(), second.dispatch()]);
  assert.equal(results.filter(Boolean).length, 1);
  const review = results.find(Boolean)!;
  assert.equal(review.spec.observation?.trigger, "oversized_summary");
  assert.deepEqual(review.spec.observation?.summaryOwner, me);
  assert.equal((await candidates(peer)).length, 0);
  await writeSummary(f.resources, address, { text: "场".repeat(1501) });
  assert.equal((await candidates(fallback)).length, 0);
  const other = review.status.topic!.uid === peer.metadata.uid ? f.root() : peer;
  await f.resources.patchStatus(other, { lastInputAt: new Date().toISOString() });
  const selected = await selectChiefIntake(f.context, other, f.policy);
  assert.deepEqual(selected.intake?.inputs[0]?.spec.observation?.summaryOwner, resourceRef(address));
  assert.equal(selected.intake?.inputs[0]?.spec.observation?.trigger, "oversized_summary");
});

test("Each participating Chief can review Me, with a single global quarter-hour receipt", async t => {
  const f = await secretaryFixture(t);
  const me = await fixtureMe(f.aide);
  await writeSummary(f.resources, await f.aide.persons.read(me.name), { text: "Review shared preferences" });
  const fallback = await ensureDefaultTopic(f.resources);
  const roots = [f.root(), fallback];
  for (const root of roots) {
    const input = await f.aide.topics.submit("me-" + root.spec.id, { origin: "source", originId: "fixture",
      text: "decision", attention: InputAttention.Deferred, sender: me });
    await routeTo(f.resources, root.metadata, input);
  }
  const gate = f.aide.topics.resource("gate")!;
  const due = (Math.floor(Date.parse(gate.metadata.creationTimestamp) / interval) + 1) * interval;
  const candidates = await Promise.all(roots.map(root => summaryCandidate(f.context, gate, due, root)));
  assert.ok(candidates.every(c => c.candidate));
  const results = await Promise.all(candidates.map(c => c.candidate!.dispatch()));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(f.aide.topics.resource("gate")!.status.summaryCheckAt, new Date(due).toISOString());
});

test("Curated excerpts for the same person stay with each Note's domain", async t => {
  const f = await secretaryFixture(t);
  const me = await fixtureMe(f.aide);
  const roots = [f.root(), await f.aide.topics.ensure("peer")];
  const since = new Date().toISOString();
  const notes = [];
  for (const root of roots) {
    const id = root.spec.id;
    const actor = await f.resources.patchStatus(root, { execution: { id, startedAt: since } });
    const entry = await upsertTopicNote(f.resources, actor, id, { text: id, nature: "semantic", visibility: "root", people: [me] }, id);
    notes.push({ noteId: entry.noteId, version: entry.version, start: 0, length: id.length });
    await f.resources.patchStatus(actor, { execution: null, lastInputAt: "2001-01-01T00:00:00.000Z" });
  }
  await f.resources.patchStatus(await f.aide.persons.read(me.name), { pendingSummary: { since, notes } });
  for (const root of roots) {
    const request = (await selectChiefIntake(f.context, root, f.policy)).intake?.inputs[0];
    assert.equal(request?.spec.observation?.trigger, "curated_person");
    const evidence = request!.spec.observation?.evidence as { quote: string }[];
    assert.deepEqual(evidence.map(e => e.quote), [root.spec.id]);
  }
  assert.equal((await f.aide.persons.read(me.name)).status.pendingSummary, undefined);
});

test("An unrelated Chief cannot claim another domain's Topic or a shared Summary without participation", async t => {
  const f = await secretaryFixture(t);
  const me = await fixtureMe(f.aide);
  const fallback = await ensureDefaultTopic(f.resources);
  const target = resourceRef(fallback);
  for (const owner of [resourceRef(f.root()), me]) {
    await assert.rejects(f.resources.create(INPUT_TYPE, {
      name: "unrelated-" + owner.kind, spec: { origin: "aide:summary", originId: "personal.topic", originRef: target,
        topicId: fallback.spec.id, text: "review", observation: { summaryOwner: owner } },
      status: { topic: target, assess: { topic: target } },
    }), /Topic moved|domain participation/);
  }
});

test("A business arrival during Summary selection wins the scheduling transaction", async t => {
  const f = await secretaryFixture(t), s = schedule(f);
  await patchSummary(f.resources, f.root(), { summary: "Existing scope" });
  const gate = f.aide.topics.resource("gate")!;
  const due = (Math.floor(Date.parse(gate.metadata.creationTimestamp) / interval) + 1) * interval;
  const resources = { ...f.resources, async commit(writes: Parameters<typeof f.resources.commit>[0]) {
    if (writes.some(w => w.operation === "create" && w.type.kind === "Input"))
      await f.input("arrived", InputAttention.Immediate);
    return f.resources.commit(writes);
  } };
  await checkSummary({ resources, logger: f.context.logger }, gate, due, f.root());
  assert.equal(s.requests().length, 0);
  assert.equal(f.aide.topics.resource("gate")!.status.summaryCheckAt, gate.status.summaryCheckAt);
});
