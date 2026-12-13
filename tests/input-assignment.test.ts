import { deadlineClock } from "./fixtures/clock.ts";
import { distributionCandidates } from "../plugins/personal/secretary/distribution.ts";
import { readTopicMaterialCounts } from "../plugins/personal/topic/material-counts.ts";
import { ensureSourceTopic, readTopicSubtree } from "../plugins/personal/topic/tree.ts";
import { NOTE_TYPE } from "../plugins/personal/note/model.ts";
import { fixtureGateRef } from "./summary-fixture.ts";
import { createWithSummary } from "./summary-fixture.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { PluginContext, ReconcileContext, ResourceClient } from "@compforge/aide-plugin";
import { Aide } from "../src/app.ts";
import { fakeOptions } from "./fake-harness.ts";
import { reconcileAssignments } from "../plugins/personal/topic/assignment.ts";
import { invalidateAssignment } from "../plugins/personal/input/assignment.ts";
import { assignInput, registerInputs } from "../plugins/personal/input/assignment.ts";
import { INPUT_TYPE, InputAttention, type InputSpec, type InputStatus } from "../plugins/personal/input/model.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
import { TOPIC_TYPE, type TopicResource } from "../plugins/personal/topic/model.ts";
import { selectChiefIntake } from "../plugins/personal/secretary/intake.ts";
import { ensureOrganizationInput } from "./maintenance-fixture.ts";
import { type maintenanceAgenda } from "../plugins/personal/secretary/maintenance.ts";
import { topicPolicy } from "../plugins/personal/topic/config.ts";
import { deliverInput } from "./input-state-fixture.ts";
import { runInput } from "../plugins/personal/execution/loop.ts";
import { preparedInputs as nextInputs } from "../plugins/personal/secretary/queue.ts";
import { deliver } from "../plugins/personal/route/delivery.ts";

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "aide-assignment-"));
  const aide = new Aide(home, fakeOptions({ async execute() { throw new Error("Unexpected Work"); } }, home), pino({ level: "silent" }));
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const resources = aide.runtime.plugins.resourceClient("personal");
  const root = await aide.topics.ensure("root"), other = await aide.topics.ensure("other");
  const initialChild = await aide.topics.ensure("child");
  const child = await resources.replace(initialChild, initialChild.spec, { ...initialChild.status, move: { parentRef: resourceRef(root) } });
  const context = { resources, logger: { info() {}, warn() {}, error() {} }, instance: { config: { topic: topicPolicy({ maxUnfiledInput: 1, maxChildren: 1 }) } } } as unknown as PluginContext;
  const read = (topic: TopicResource) => aide.topics.resource(topic.spec.id)!;
  const input = async (id: string, topic = child, topicKey?: string) => {
    const fact = aide.topics.inputStore.submit("fixture", id, { origin: "source", originId: "fixture", text: id, topicKey });
    await deliver(context, fact, [topic.metadata], "Fixture routing");
    return aide.topics.inputStore.get(id)!;
  };
  const prompts: string[] = [];
  const execution = (id: string, action?: () => Promise<void>) => ({ executionId: id, withContext() { return this; }, verbs: { async action() { return { state: "success", value: { streaming: false } }; }, async harness(args: { operation?: string; prompt: string }) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "chief", sessionId: id } };
    prompts.push(args.prompt); await action?.();
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } } as unknown as ReconcileContext);
  return { aide, resources, root, other, child, context, read, input, execution, prompts };
}

test("Mounted Input recovers assignment independently; root pending lookup never scans Topics", async t => {
  const f = await fixture(t);
  const fact = await f.resources.create<InputSpec, InputStatus>(INPUT_TYPE, { name: "mounted", spec: { origin: "source", originId: "fixture", text: "persisted mount" },
    status: { topic: resourceRef(f.child), route: { completedAt: new Date().toISOString() }, assess: {} } });
  await assignInput(f.context, fact);
  const assigned = f.aide.topics.inputStore.get("mounted")!;
  assert.equal(assigned.status.topic!.uid, f.child.metadata.uid);
  assert.equal(assigned.status.assess!.topic!.uid, f.root.metadata.uid);
  let queries = 0;
  const resources: ResourceClient = { ...f.resources,
    list: async () => { throw new Error("No unbounded lists"); },
    get: async () => { throw new Error("No Topic discovery"); },
    async page(type, options) { assert.ok(["Input", "Batch"].includes(type.kind)); queries++; return f.resources.page(type, options); },
  };
  assert.deepEqual((await nextInputs(resources, f.read(f.root), 8)).map(i => i.metadata.name), ["mounted"]);
  assert.ok(queries <= 8, "Only bounded Input queues, including promotion and active batches");
});

test("An ancestor move redistributes pending Inputs while preserving an old execution and its completion", async t => {
  const f = await fixture(t);
  const fact = await f.input("in-flight");
  await runInput(f.context, f.execution("old-chief", async () => {
    const oldRoot = f.read(f.root);
    await f.resources.replace(oldRoot, oldRoot.spec, { ...oldRoot.status, move: { parentRef: resourceRef(f.other) } });
    await assignInput(f.context, f.aide.topics.inputStore.get("in-flight")!);
    const moved = f.aide.topics.inputStore.get("in-flight")!;
    assert.equal(moved.status.topic!.uid, f.child.metadata.uid);
    assert.equal(moved.status.assess!.topic!.uid, f.root.metadata.uid);
    assert.equal(moved.status.assess!.executionId, "old-chief");
    assert.deepEqual(await nextInputs(f.resources, f.read(f.other), 8), []);
    await deliverInput(f.resources, f.read(f.root), "old-chief", fact.metadata.name);
  }), f.read(f.root), "chief", "original", fact.metadata.name);
  assert.equal(f.prompts.length, 1);
  assert.ok(f.aide.topics.inputStore.get("in-flight")!.status.assess!.completedAt);
  assert.deepEqual(await nextInputs(f.resources, f.read(f.other), 8), []);
});

test("A move during session creation releases the undelivered Input to the new Chief without the old cooldown", async t => {
  const f = await fixture(t);
  const fact = await f.input("race");
  const registrations: Parameters<PluginContext["controllers"]["register"]>[0][] = [];
  registerInputs({ ...f.context, controllers: { register: c => { registrations.push(c); } } } as PluginContext);
  let claimed = fact;
  const execution = { executionId: "old", verbs: { ...f.execution("old").verbs, async harness() {
    claimed = f.aide.topics.inputStore.get("race")!;
    const root = f.read(f.root);
    await f.resources.replace(root, root.spec, { ...root.status, move: { parentRef: resourceRef(f.other) } });
    await reconcileAssignments(f.context, f.read(f.child));
    throw new Error("Chief unavailable before session creation");
  } } } as unknown as ReconcileContext;
  await runInput(f.context, execution, f.read(f.root), "chief", "original", fact.metadata.name);
  const released = f.aide.topics.inputStore.get("race")!;
  assert.equal(claimed.status.assess?.executionId, "old");
  assert.equal(released.status.assess?.retryable, true);
  assert.equal(released.status.assess?.agent, undefined);
  assert.deepEqual(await registrations[0]!.watches![0]!.handler.update({ oldObject: claimed, newObject: released } as never),
    [{ name: "race", namespace: "v1" }]);
  await assignInput(f.context, released);
  assert.deepEqual((await nextInputs(f.resources, f.read(f.other))).map(i => i.metadata.name), ["race"]);
  assert.deepEqual(await nextInputs(f.resources, f.read(f.root)), []);
});

test("Only reassignment clears a released retryable attempt after session binding", async t => {
  const f = await fixture(t);
  const fact = await f.input("bound");
  await runInput(f.context, f.execution("old"), f.read(f.root), "chief", "original", fact.metadata.name);
  const retry = f.aide.topics.inputStore.get("bound")!;
  assert.ok(retry.status.assess?.agent?.sessionId);
  assert.ok(retry.status.assess?.retryable);
  await assignInput(f.context, retry);
  assert.deepEqual(await nextInputs(f.resources, f.read(f.root)), []);
  const root = f.read(f.root);
  await f.resources.replace(root, root.spec, { ...root.status, move: { parentRef: resourceRef(f.other) } });
  await reconcileAssignments(f.context, f.read(f.child));
  const next = await nextInputs(f.resources, f.read(f.other));
  assert.deepEqual(next.map(i => i.metadata.name), ["bound"]);
  assert.deepEqual(next[0]!.status.assess, { topic: resourceRef(f.other) });
});

test("Transaction rejects a stale assignee even before the topology watcher updates the Input", async t => {
  const f = await fixture(t);
  const fact = await f.input("pending");
  const child = f.read(f.child);
  await f.resources.replace(child, child.spec, { ...child.status, move: { parentRef: resourceRef(f.other) } });
  await runInput(f.context, f.execution("stale"), f.read(f.root), "chief", "stale", fact.metadata.name);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.read(f.root).status.execution, undefined);
  await assignInput(f.context, f.aide.topics.inputStore.get("pending")!);
  await runInput(f.context, f.execution("current"), f.read(f.other), "chief", "current", fact.metadata.name);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.aide.topics.inputStore.get("pending")!.status.assess!.executionId, undefined);
  assert.equal(f.aide.topics.inputStore.get("pending")!.status.assess!.retryable, true);
});

test("Missing assignment triggers only the Input watch and is repaired even when that notification is lost", async t => {
  const f = await fixture(t); const before = await f.input("deep");
  await reconcileAssignments(f.context, f.read(f.child));
  const registrations: Parameters<PluginContext["controllers"]["register"]>[0][] = [];
  registerInputs({ ...f.context, controllers: { register: c => { registrations.push(c); } } } as PluginContext);
  assert.deepEqual(registrations[0]!.watches!.map(w => w.resourceType.kind), ["Input", "Batch", "Output"]);
  await invalidateAssignment(f.context, f.aide.topics.inputStore.get("deep")!);
  const after = f.aide.topics.inputStore.get("deep")!;
  assert.equal(after.status.assess!.topic, undefined);
  assert.deepEqual(await registrations[0]!.watches![0]!.handler.update({ oldObject: before, newObject: after } as never), [{ name: "deep", namespace: "v1" }]);
  await reconcileAssignments(f.context, f.read(f.child));
  assert.equal(f.aide.topics.inputStore.get("deep")!.status.assess!.topic!.uid, f.root.metadata.uid);
});

test("Revising a parent rationale retains pending Input assignments through periodic reconciliation", async t => {
  const f = await fixture(t);
  await f.input("pending");
  await reconcileAssignments(f.context, f.read(f.child));
  const before = f.aide.topics.inputStore.get("pending")!;
  const child = f.read(f.child);
  await f.resources.replace(child, child.spec, { ...child.status, move: { ...child.status.move!, reason: "Handles delivery questions for this domain" } });
  await reconcileAssignments(f.context, f.read(f.child));
  assert.equal(f.aide.topics.inputStore.get("pending")!.metadata.resourceVersion, before.metadata.resourceVersion);
});

test("Secretary slows idle descendant checks and resumes repair as soon as unclaimed material appears", async t => {
  const { reconcileSecretary } = await import("../plugins/personal/secretary/reconcile.ts");
  const f = await fixture(t);
  const check = () => reconcileSecretary(f.context, f.execution("secretary"), f.read(f.child));
  assert.equal((await check())?.requeueAfterMs, 600_000);
  assert.equal(f.read(f.child).status.assignmentRefresh, undefined);
  await f.input("pending");
  assert.equal((await check())?.requeueAfterMs, 60_000);
  assert.ok(f.read(f.child).status.assignmentRefresh?.complete);
  const root = f.read(f.root);
  await f.resources.replace(root, root.spec, { ...root.status, move: { parentRef: resourceRef(f.other) } });
  await check();
  assert.equal(f.aide.topics.inputStore.get("pending")!.status.assess?.topic?.uid, f.other.metadata.uid);
});

test("Periodic direct reconciliation notices ancestor moves, including an A-B-A move between checks", async t => {
  const f = await fixture(t); await f.input("deep");
  await reconcileAssignments(f.context, f.read(f.child));
  const version = f.read(f.child).status.assignmentRefresh!.version;
  let root = f.read(f.root);
  await f.resources.replace(root, root.spec, { ...root.status, move: { parentRef: resourceRef(f.other) } });
  await assignInput(f.context, f.aide.topics.inputStore.get("deep")!);
  root = f.read(f.root); const { parentRef, ...spec } = root.spec;
  await f.resources.replace(root, root.spec, { ...root.status, move: { parentRef: fixtureGateRef(f.aide.topics.resources) } });
  await reconcileAssignments(f.context, f.read(f.child));
  assert.notEqual(f.read(f.child).status.assignmentRefresh!.version, version);
  assert.equal(f.aide.topics.inputStore.get("deep")!.status.assess!.topic!.uid, f.root.metadata.uid);
});

test("Refresh resumes bounded pages after interruption and a second root change", { timeout: 15000 }, async t => {
  const f = await fixture(t);
  await f.resources.replace(f.child, { ...f.child.spec, name: "Paginated inputs" }, f.child.status);
  for (let i = 0; i < 45; i++) await f.input(`item-${String(i).padStart(3, "0")}`);
  const root = f.read(f.root);
  await f.resources.replace(root, root.spec, { ...root.status, move: { parentRef: resourceRef(f.other) } });
  let reads = 0;
  const failing = { ...f.context, resources: { ...f.resources, page: async (...args: Parameters<ResourceClient["page"]>) => {
    if (++reads === 2) throw new Error("interrupted after checkpoint");
    return f.resources.page(...args);
  } } } as PluginContext;
  await assert.rejects(reconcileAssignments(failing, f.read(f.child)), /interrupted/);
  assert.ok(f.read(f.child).status.assignmentRefresh!.cursor);
  assert.equal(f.aide.topics.inputStore.get("item-000")!.status.assess!.topic, undefined);
  const third = await f.aide.topics.ensure("third");
  const other = f.read(f.other);
  await f.resources.replace(other, other.spec, { ...other.status, move: { parentRef: resourceRef(third) } });
  await reconcileAssignments(f.context, f.read(f.child));
  await reconcileAssignments(f.context, f.read(f.child));
  assert.ok(f.read(f.child).status.assignmentRefresh!.complete);
  assert.ok(f.aide.topics.inputStore.list().every(i => i.status.assess!.topic!.uid === third.metadata.uid));
  const child = f.read(f.child);
  await f.resources.replace(child, child.spec, { ...child.status, move: { parentRef: resourceRef(f.other) } });
  let more = true, rounds = 0;
  while (more && rounds++ < 4) more = await reconcileAssignments(f.context, f.read(f.child));
  assert.equal(more, false);
  assert.ok(f.aide.topics.inputStore.list().every(i => i.status.assess!.topic!.uid === third.metadata.uid));
});

test("Concurrent material and child pressure share one root assignment until all limits clear", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 4; i++) await f.input(`keyed-${i}`, f.child, "source:key");
  await f.input("unfiled-one");
  await ensureOrganizationInput(f.context, f.read(f.child));
  assert.equal(f.aide.topics.inputStore.list().filter(i => i.spec.origin === "aide:organize").length, 0);
  await f.input("unfiled-two");
  for (const name of ["grand-a", "grand-b"]) await createWithSummary(f.resources, TOPIC_TYPE, { name,
    spec: { id: name, parentRef: resourceRef(f.child) }, status: { summary: "", receipts: [] } });
  await Promise.all([ensureOrganizationInput(f.context, f.read(f.child)), ensureOrganizationInput(f.context, f.read(f.child))]);
  const requests = () => f.aide.topics.inputStore.list().filter(i => i.spec.origin === "aide:organize");
  assert.equal(requests().length, 1);
  const request = requests()[0]!;
  assert.equal(request.status.topic!.uid, f.child.metadata.uid);
  assert.equal(request.status.assess!.topic!.uid, f.root.metadata.uid);
  assert.equal(request.spec.observation!.trigger, "capacity");
  const agenda = request.spec.observation!.facts as Awaited<ReturnType<typeof maintenanceAgenda>>;
  assert.equal(agenda.affectedTopics, 1);
  const facts = agenda.topics[0]!;
  assert.equal(facts.children, 2);
  assert.equal(facts.childUids.length, 2);
  assert.equal(facts.inputs, 2);
  assert.deepEqual(facts.inputIds.sort(), ["unfiled-one", "unfiled-two"]);
  assert.equal((await nextInputs(f.resources, f.read(f.root), 8))[0]!.spec.origin, "source");
  assert.equal(f.aide.topics.inputStore.query("unfiled", f.child.metadata.uid).length, 2);

  const selected = await selectChiefIntake(f.context, f.read(f.root));
  assert.equal(selected.intake?.inputs[0]?.spec.origin, "source");
});

test("Capacity pressure ages independently of Chief availability and clears with the excess", async t => {
  const { organizationCandidate } = await import("../plugins/personal/secretary/maintenance.ts");
  const f = await fixture(t);
  await f.input("one");
  await f.input("two");
  const candidate = () => organizationCandidate(f.context, f.read(f.child));
  assert.equal((await candidate())?.attention, InputAttention.Normal);
  const since = new Date(Date.now() - 30 * 60000).toISOString();
  await f.resources.patchStatus(f.read(f.child), { organizeSince: since });
  const due = await candidate();
  assert.equal(due?.attention, InputAttention.High);
  assert.equal(due?.createdAt, since);
  assert.ok(!f.aide.topics.inputStore.list().some(i => i.spec.origin === "aide:organize"));
  assert.equal(await organizationCandidate(f.context, f.read(f.child), topicPolicy({ maxUnfiledInput: 2 })), undefined);
  assert.equal(f.read(f.child).status.organizeSince, undefined);
});

test("maxInput is inert and exactly-at-threshold material does not trigger organization", async t => {
  const f = await fixture(t);
  (f.context.instance.config as { topic: unknown }).topic = topicPolicy({ maxInput: 1, maxUnfiledInput: 2 });
  await f.input("one"); await f.input("two");
  await ensureOrganizationInput(f.context, f.read(f.child));
  assert.equal(f.aide.topics.inputStore.list().filter(i => i.spec.origin === "aide:organize").length, 0);
});


test("A direct Work event has no assessment phase and does not acquire a Chief assignment", async t => {
  const f = await fixture(t);
  const event = await f.resources.create<InputSpec, InputStatus>(INPUT_TYPE, { name: "event", spec: { origin: "source", originId: "personal.events", text: "subscription" },
    status: { topic: resourceRef(f.child), route: { completedAt: new Date().toISOString() }, handle: {} } });
  await assignInput(f.context, event);
  assert.equal(f.aide.topics.inputStore.get("event")!.status.assess, undefined);
  assert.deepEqual(await nextInputs(f.resources, f.read(f.root), 8), []);
});

test("Organize reviews subtree distribution once and leaves low-information Inputs and existing ownership intact", async t => {
  const f = await fixture(t);
  const root = f.read(f.root), child = f.read(f.child), leaf = await f.aide.topics.ensure("leaf");
  const nested = await f.resources.replace(leaf, leaf.spec, { ...leaf.status, move: { parentRef: resourceRef(child) } });
  const policy = topicPolicy({});
  const candidates = async () => distributionCandidates(f.context, await readTopicSubtree(f.resources, resourceRef(root)), policy);
  for (let i = 0; i < 10; i++) await f.input(`ack-${i}`, nested, "source:repeat");
  assert.deepEqual(await candidates(), []);
  const addNote = (name: string, topic: TopicResource) => f.resources.create(NOTE_TYPE, { name,
    spec: { nature: "semantic", parentRef: resourceRef(topic), text: "Shared decision" }, status: { updatedAt: new Date().toISOString() } });
  await addNote("parent-note-a", root);
  await addNote("parent-note-b", root);
  await addNote("unrelated-note", f.other);
  await f.aide.work(nested.spec.id).create({ kind: "task", title: "Review", instruction: "Read once", trigger: null }, "ack-0");
  const [candidate] = await candidates();
  const request = await candidate!.dispatch();
  assert.equal(request?.spec.observation?.trigger, "material_distribution");
  assert.equal(request?.status.topic?.uid, root.metadata.uid);
  assert.equal(request?.spec.attention, InputAttention.Normal);
  assert.deepEqual(await candidates(), []);
  const counts = (topic: TopicResource) => readTopicMaterialCounts(f.resources, topic);
  assert.deepEqual(await counts(root), { uid: root.metadata.uid, directInputCount: 0, directNoteCount: 2,
    directWorkCount: 0, subtreeInputCount: 10, subtreeNoteCount: 2, subtreeWorkCount: 1 });
  assert.equal((await counts(child))!.directInputCount, 0);
  assert.equal((await counts(child))!.subtreeInputCount, 10);
  assert.equal((await counts(nested))!.directInputCount, 10);
  const current = f.read(nested);
  await f.resources.replace(current, current.spec, { ...current.status, move: { parentRef: resourceRef(f.other) } });
  assert.equal((await counts(root))!.subtreeWorkCount, 0);
  assert.equal((await counts(f.other))!.subtreeInputCount, 10);
});

test("Organize checks a redundant layer once from its parent, without a material quota breach", async t => {
  const f = await fixture(t);
  const domain = resourceRef(f.root);
  const candidates = async () => distributionCandidates(f.context, await readTopicSubtree(f.resources, domain), topicPolicy({}));
  const leaf = await ensureSourceTopic(f.resources, "chat:sole", "Sole");
  await f.resources.replace(leaf, leaf.spec, { ...leaf.status, move: { parentRef: resourceRef(f.child) } });
  const source = await ensureSourceTopic(f.resources, "chat:group", "Group");
  await f.resources.replace(source, source.spec, { ...source.status, move: { parentRef: domain } });
  const advance = deadlineClock(t);
  assert.deepEqual(await candidates(), []);
  advance(2 * 3600_000);
  const review = (await candidates())[0]!;
  const request = await review.dispatch();
  assert.equal(request?.spec.origin, "aide:organize");
  assert.equal(request?.status.topic?.uid, f.root.metadata.uid);
  const facts = request?.spec.observation?.facts as import("../plugins/personal/secretary/distribution.ts").DistributionFacts;
  assert.deepEqual(facts.groupings, [{ uid: f.child.metadata.uid, childCount: 1, soleChildUid: leaf.metadata.uid, quiet: false, summaryRevision: "" }]);
  assert.deepEqual(await candidates(), [], "same structure is acknowledged once, including the keyed leaves");
  const current = f.read(leaf);
  await f.resources.replace(current, current.spec, { ...current.status, move: { parentRef: domain } });
  assert.equal((await candidates()).length, 1, "losing the last child reopens structural review");
});
