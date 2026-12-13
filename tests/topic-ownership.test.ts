import { commentsFor } from "../plugins/personal/node/comment.ts";
import { upgradeNodeMoves, stageNodeAdvice, importNodeAdvice } from "../plugins/personal/node/upgrade.ts";
import { NodeDirectory } from "../plugins/personal/node/directory.ts";
import { fixtureGateRef } from "./summary-fixture.ts";
import { digest } from "../plugins/personal/identity.ts";
import { createWithSummary, patchSummary } from "./summary-fixture.ts";
import { patchStatus } from "../plugins/personal/status.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { ResourceClient } from "@compforge/aide-plugin";
import { Aide } from "../src/app.ts";
import { fakeOptions } from "./fake-harness.ts";
import { createChildTopic, moveTopic } from "./fixtures/topic-organization.ts";
import { moveMaterial, moveTopicWithinDomain } from "../plugins/personal/topic/organize.ts";
import { maintenanceAgenda } from "../plugins/personal/secretary/maintenance.ts";
import { resourceRef, assignmentWatch } from "../plugins/personal/input/state.ts";
import { deliver } from "../plugins/personal/route/delivery.ts";
import { TOPIC_TYPE, type TopicResource } from "../plugins/personal/topic/model.ts";
import { ensureSourceTopic, readTopicSubtree, understandingVersion } from "../plugins/personal/topic/tree.ts";
import { routePreview } from "../plugins/personal/background.ts";
import { TASK_TYPE, type TaskResource } from "../plugins/personal/task/model.ts";
import { ROUTINE_TYPE, type RoutineResource } from "../plugins/personal/routine/model.ts";
import { WEAVE_TYPE } from "../plugins/personal/weave/model.ts";
import { groupTopics } from "../plugins/personal/weave/service.ts";
const logger = { info() {}, warn() {}, error() {}, debug() {} };
async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "aide-ownership-"));
  const aide = new Aide(home, fakeOptions({ async execute() { throw new Error("No inference expected"); } }, home), pino({ level: "silent" }));
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const resources = aide.runtime.plugins.resourceClient("personal");
  const topic = await aide.topics.ensure("root");
  await resources.patchStatus(topic, { execution: { id: "chief", startedAt: new Date().toISOString() } });
  const root = () => aide.topics.resource("root")!;
  const child = () => createChildTopic(resources, root(), { name: "Aide ownership", reason: "A coherent implementation topic" }, "child");
  const input = async (id: string) => {
    const fact = aide.topics.inputStore.submit("fixture", id, { origin: "source", originId: "fixture", text: `${id}: ${"recent evidence ".repeat(100)}` });
    await deliver({ resources, logger }, fact, [root().metadata], "Initial decision");
    return aide.topics.inputStore.get(id)!;
  };
  return { aide, resources, root, child, input };
}

test("Topic writes claim effective names within the target parent and release them on rename", async t => {
  const { aide, resources, root } = await fixture(t);
  const parent = root(), other = await aide.topics.ensure("other");
  const add = (id: string, owner: TopicResource, name?: string) => resources.create<TopicResource["spec"], TopicResource["status"]>(
    TOPIC_TYPE, { name: id, spec: { id, ...(name && { name }), parentRef: resourceRef(owner) }, status: { receipts: [] } });
  const first = await add("发布", parent);
  const conflict = /Topic name already exists under this parent/;
  await assert.rejects(add("second", parent, "发布"), conflict);
  const peer = await add("peer", other, "发布");
  const local = await add("local", parent, "草稿");
  await assert.rejects(resources.replace(local, { ...local.spec, name: "发布" }, local.status), conflict);
  await assert.rejects(resources.replace(peer, peer.spec, { ...peer.status, move: { parentRef: resourceRef(parent) } }), conflict);
  await resources.replace(first, { ...first.spec, name: "历史发布" }, first.status);
  const moved = await resources.replace(peer, peer.spec, { ...peer.status, move: { parentRef: resourceRef(parent) } });
  assert.equal(moved.status.move?.parentRef.uid, parent.metadata.uid);
  await assert.rejects(resources.commit([local, moved].map(resource => ({
    operation: "replace" as const, resource, spec: { ...resource.spec, name: "联合发布" }, status: resource.status,
  }))), conflict);
  assert.equal((await resources.get<TopicResource["spec"], TopicResource["status"]>(resourceRef(local)))!.spec.name, "草稿");
  const concurrent = await Promise.allSettled([add("one", other, "并发"), add("two", other, "并发")]);
  assert.equal(concurrent.filter(r => r.status === "fulfilled").length, 1);
  const lost = concurrent.find(r => r.status === "rejected");
  assert.match(String(lost?.reason), conflict);
});

test("Independent source Topics keep distinct names and redelivery reuses the original Topic", async t => {
  const { aide, resources } = await fixture(t);
  const first = await ensureSourceTopic(resources, "one", "发布");
  const second = await ensureSourceTopic(resources, "two", "发布");
  assert.equal(first.spec.name, "发布");
  assert.equal(second.spec.name, "发布 (2)");
  assert.equal((await ensureSourceTopic(resources, "two", "later input")).metadata.uid, second.metadata.uid);

  const unnamed = await aide.topics.ensure("previously-unnamed");
  const input = aide.topics.inputStore.submit("fixture", "inferred-title", { origin: "source", originId: "fixture", text: "发布" });
  await deliver({ resources, logger }, input, [unnamed.metadata], "Explicit destination");
  assert.equal(aide.topics.inputStore.get("inferred-title")!.status.topic?.uid, unnamed.metadata.uid);
  assert.equal(aide.topics.resource(unnamed.spec.id)!.spec.name, undefined);
});

test("Current Input ownership moves independently of immutable route and completed assessment", async t => {
  const f = await fixture(t), child = await f.child(), fact = await f.input("fact");
  const done = await patchStatus(f.resources, fact, { assess: { ...fact.status.assess, executionId: "chief", completedAt: new Date().toISOString(), result: { summary: "Reviewed" } } });
  const directory = new NodeDirectory(f.aide.personal.store, "domain", f.root());
  const canonical = "/inputs/fact";
  assert.equal(directory.stat("inputs/fact").entryType, "symlink");
  const moved = await moveMaterial(f.resources, f.root(), { kind: "Input", id: "fact", topicUid: child.metadata.uid, reason: "Implementation evidence" });
  assert.equal((moved.status as import("../plugins/personal/input/model.ts").InputStatus).topic!.uid, child.metadata.uid);
  assert.throws(() => directory.read("inputs/fact"), /unavailable/);
  assert.deepEqual(directory.read("Aide ownership/inputs/fact"), directory.read(canonical));
  const foreign = new NodeDirectory(f.aide.personal.store, "domain", await f.aide.topics.ensure("unrelated"));
  assert.throws(() => foreign.read(canonical), /unavailable/);
  assert.throws(() => foreign.read("/topics/root/Aide ownership/inputs/fact"), /unavailable/);
  assert.deepEqual(moved.status, { ...done.status, topic: resourceRef(child), organization: (moved.status as typeof done.status).organization });
  assert.equal(f.aide.topics.inputStore.query("topic", f.root().metadata.uid).length, 0);
  assert.equal(f.aide.topics.inputStore.query("topic", child.metadata.uid).length, 1);
  assert.equal(f.aide.topics.pending(f.root().metadata.uid).length, 0);
  const watch = assignmentWatch("assess", "Topic");
  assert.deepEqual(await watch.handler.update!({ oldObject: done, newObject: moved } as never), [], "Material moves do not change processing assignment");
  await assert.rejects(f.resources.patchStatus(moved, { route: { ...done.status.route, result: { topics: [resourceRef(child)], reason: "rewrite" } } }), /routing receipt is immutable/);
});

test("Work moves without changing objective, schedule or history, and running consumers block reassignment", async t => {
  const f = await fixture(t), child = await f.child();
  const fact = await f.input("busy");
  await f.resources.patchStatus(fact, { assess: { ...fact.status.assess, executionId: "chief" } });
  await assert.rejects(moveMaterial(f.resources, f.root(), { kind: "Input", id: "busy", topicUid: child.metadata.uid, reason: "Move" }), /Finish Input/);
  const admitted = f.aide.topics.inputStore.get("busy")!;
  const failed = await f.resources.patchStatus(admitted, { assess: { ...admitted.status.assess, lastError: "Execution failed" } });
  const filed = await moveMaterial(f.resources, f.root(), { kind: "Input", id: "busy", topicUid: child.metadata.uid, reason: "File failed history" });
  assert.deepEqual((filed.status as typeof failed.status).assess, failed.status.assess, "filing failed history preserves its terminal receipt");
  const task = await f.aide.work("root").create({ kind: "task", title: "Implement", instruction: "Implement safely", trigger: null });
  const routine = await f.aide.work("root").create({ kind: "routine", title: "Observe", instruction: "Observe progress", trigger: { cron: "0 * * * *", timezone: "UTC", event: null } });
  for (const [kind, type, work] of [["Task", TASK_TYPE, task], ["Routine", ROUTINE_TYPE, routine]] as const) {
    const dir = new NodeDirectory(f.aide.personal.store, "domain", f.root());
    const path = "works/" + (kind === "Task" ? "tasks/" : "routines/") + work.title;
    assert.deepEqual(dir.read(path), dir.read(work.title));
    const before = (await f.resources.get<TaskResource["spec"] | RoutineResource["spec"], TaskResource["status"]>({ ...type, namespace: "v1", name: work.id }))!;
    const moved = await moveMaterial(f.resources, f.root(), { kind, id: work.id, topicUid: child.metadata.uid, reason: "Implementation belongs here" });
    assert.deepEqual(moved.spec, before.spec);
    assert.deepEqual((moved.status as TaskResource["status"]).move?.parentRef, resourceRef(child));
    assert.equal((moved.spec as { topicId?: string }).topicId, undefined);
    assert.equal(f.aide.works().find(w => w.id === work.id)!.topicId, child.spec.id);
    assert.deepEqual((moved.status as import("../plugins/personal/work/model.ts").WorkStatus).waiting, before.status.waiting);
    assert.equal((moved.status as import("../plugins/personal/work/model.ts").WorkStatus).nextTriggerAt, (before.status as import("../plugins/personal/work/model.ts").WorkStatus).nextTriggerAt);
    await f.resources.patchStatus(moved as TaskResource, { execution: { id: "running-work", startedAt: new Date().toISOString() } });
    await assert.rejects(moveMaterial(f.resources, f.root(), { kind, id: work.id, topicUid: f.root().metadata.uid, reason: "Move back" }), /Finish Work/);
  }
  const outsider = await f.aide.topics.ensure("outside");
  await assert.rejects(moveMaterial(f.resources, f.root(), { kind: "Input", id: "busy", topicUid: outsider.metadata.uid, reason: "Cross tree" }), /outside/);
});

test("Chief can move a child Topic within its domain while Weave requires a domain change", async t => {
  const f = await fixture(t), child = await f.child();
  const target = await createChildTopic(f.resources, f.root(), { name: "Release", reason: "Release coordination" }, "release");
  const outside = await f.aide.topics.ensure("outside");
  const weave = await f.resources.create(WEAVE_TYPE, { name: "global", spec: {},
    status: { review: { kind: "placement" as const, topicUid: child.metadata.uid } } });
  const version = understandingVersion(child);
  const reason = "Release planning belongs here";
  const args = { uid: child.metadata.uid, parentUid: target.metadata.uid, version, reason };
  await assert.rejects(groupTopics(f.resources, weave, { topics: [{ uid: child.metadata.uid, version, reason }],
    parent: { uid: target.metadata.uid, version: understandingVersion(target) } }, 4000), /Chief Organize/);
  await assert.rejects(groupTopics(f.resources, weave, { topics: [child, target].map(t => ({
    uid: t.metadata.uid, version: understandingVersion(t), reason,
  })), name: "Combined", summary: "Related work" }, 4000), /one subtree per domain/);
  await assert.rejects(moveTopicWithinDomain(f.resources, f.root(), { ...args, parentUid: outside.metadata.uid }), /within this domain/);
  const { topic: moved } = await moveTopicWithinDomain(f.resources, f.root(), args);
  assert.equal(moved.metadata.uid, child.metadata.uid);
  assert.equal(moved.status.move?.parentRef.uid, target.metadata.uid);
  assert.deepEqual(moved.spec.parentRef, child.spec.parentRef);
  assert.equal(moved.status.move?.reason, reason);
  assert.equal(moved.status.organization?.executionId, "chief");
  assert.equal(f.root().status.weaveRevision, undefined);
  await assert.rejects(moveTopicWithinDomain(f.resources, f.root(), { uid: target.metadata.uid,
    parentUid: child.metadata.uid, version: understandingVersion(target), reason }), /parent cycle/);
});

test("Weave can clarify an edge without resetting its age or changing ownership", async t => {
  const f = await fixture(t), child = await f.child(), parentUid = f.root().metadata.uid;
  const edit = { uid: child.metadata.uid, parentUid, reason: "Release readiness is tracked here" };
  const revised = await moveTopic(f.resources, f.root(), edit);
  const edge = { ...child.status.move, reason: edit.reason };
  assert.equal(revised.status.move?.reviewedContentVersion, understandingVersion(child));
  assert.deepEqual(revised.status.organization, child.status.organization);
  assert.equal((await moveTopic(f.resources, f.root(), edit)).metadata.resourceVersion, revised.metadata.resourceVersion);
  const dir = new NodeDirectory(f.aide.personal.store, "domain", f.root());
  for (const item of [dir.read("Aide ownership"), dir.stat("Aide ownership")])
    assert.deepEqual("move" in item && item.move, edge);
});

test("Detaching preserves a subtree, releases its root responsibility and prevents immediate Weave reversal", async t => {
  const f = await fixture(t), child = await f.child();
  await f.resources.patchStatus(child, { idleReviewCount: 3, reviewCheckedAt: new Date().toISOString() });
  const grandchild = await createChildTopic(f.resources, f.root(), { parentUid: child.metadata.uid, name: "Details", reason: "Group details" }, "grandchild");
  await assert.rejects(moveTopicWithinDomain(f.resources, f.root(), { uid: child.metadata.uid, parentUid: grandchild.metadata.uid, version: understandingVersion(child), reason: "Cycle" }), /cycle/);
  const independent = await moveTopic(f.resources, f.root(), { uid: child.metadata.uid, parentUid: null, reason: "Distinct sustained responsibility" });
  assert.equal(independent.status.move?.parentRef.name, digest("gate"));
  assert.equal(independent.status.idleReviewCount, 0);
  assert.equal(independent.status.reviewCheckedAt, null);
  assert.equal(independent.status.idleSince, independent.status.organization!.at);
  assert.equal((await readTopicSubtree(f.resources, resourceRef(independent))).length, 2);
  assert.equal((await readTopicSubtree(f.resources, resourceRef(f.root()))).length, 1);
  const weave = (await f.resources.get<{}, import("../plugins/personal/weave/model.ts").WeaveStatus>({ ...WEAVE_TYPE, name: "global", namespace: "v1" }))!;
  await assert.rejects(groupTopics(f.resources, weave, { topics: [{ reason: "A shared investigation uses both sources", uid: independent.metadata.uid, version: understandingVersion(independent) }],
    parent: { uid: f.root().metadata.uid, version: understandingVersion(f.root()) } }, 4000), /cooling down/);
});

test("Concurrent grouping fences Chief material moves without partial ownership changes", async t => {
  const f = await fixture(t), child = await f.child(), fact = await f.input("race");
  const other = await f.aide.topics.ensure("other");
  let raced = false;
  const resources: ResourceClient = { ...f.resources, async commit(writes) {
    if (!raced) {
      raced = true;
      const root = f.root();
      await f.resources.replace(root, root.spec, { ...root.status, move: { parentRef: resourceRef(other) } });
    }
    return f.resources.commit(writes);
  } };
  await assert.rejects(moveMaterial(resources, f.root(), { kind: "Input", id: "race", topicUid: child.metadata.uid, reason: "Move" }), /active domain Chief/);
  assert.deepEqual(f.aide.topics.inputStore.get("race")!.status.topic, fact.status.topic);
});

test("Maintenance counts direct ownership and Route includes bounded activity from descendants", async t => {
  const f = await fixture(t), child = await f.child();
  await f.input("one"); await f.input("two");
  const tree = () => readTopicSubtree(f.resources, resourceRef(f.root()));
  let agenda = await maintenanceAgenda(f.resources, await tree(), { maxUnfiledInput: 1 });
  assert.equal(agenda.reason, "organize_capacity"); assert.equal(agenda.topics[0]!.uid, f.root().metadata.uid);
  await moveMaterial(f.resources, f.root(), { kind: "Input", id: "two", topicUid: child.metadata.uid, reason: "Specific subject" });
  agenda = await maintenanceAgenda(f.resources, await tree(), { maxUnfiledInput: 1 });
  assert.equal(agenda.reason, "review", "moving one material resolves direct pressure without changing tree totals");
  const candidates = routePreview(f.aide.personal.store);
  const entry = candidates.find(c => c.uid === f.root().metadata.uid)!;
  assert.ok(entry.recent?.some(r => r.text.startsWith("two:")), "root activity covers descendants even with no summary");
  assert.ok(entry.recent!.length <= 3 && entry.recent!.every(r => r.text.length <= 240));
  assert.equal(entry.summary, undefined);
});

test("Maintenance agenda survives persistence for unnamed Topics and business Inputs precede queued reviews", async t => {
  const { createMaintenanceInput } = await import("../plugins/personal/secretary/input.ts");
  const { preparedInputs: nextInputs } = await import("../plugins/personal/chief/queue.ts");
  const f = await fixture(t);
  await f.input("one"); await f.input("two");
  await f.resources.patchStatus(f.root(), { execution: null, idleSince: "2000-01-01T00:00:00.000Z" });
  const agenda = await maintenanceAgenda(f.resources, [f.root()], { maxUnfiledInput: 1 });
  const review = await createMaintenanceInput({ resources: f.resources, logger }, f.root(), new Date(Date.now() + 60_000).toISOString(), agenda);
  assert.match(review.spec.text, /Review ordinary Notes and Work/);
  assert.deepEqual(review.spec.observation!.facts, agenda);
  const { inputPreview } = await import("../plugins/personal/input/prompt.ts");
  assert.ok(inputPreview(review).includes(`Facts: ${JSON.stringify(agenda)}`), "Chief receives the selected pressure and counts in automatic context");
  const ready = await nextInputs(f.resources, f.root(), 8);
  assert.ok(ready.every(i => i.spec.origin !== "aide:curate"), "Business batch does not include queued review");
  assert.equal((await maintenanceAgenda(f.resources, [f.root()], { maxUnfiledInput: 1 })).topics[0]!.inputs, 2, "review Inputs never amplify maintenance pressure");
});


test("Chief organizes trees larger than the transaction limit without writing unrelated resources", async t => {
  const f = await fixture(t), branch = await f.child();
  for (let i = 0; i < 105; i++) await createWithSummary(f.resources, TOPIC_TYPE, { name: `large-${i}`,
    spec: { id: `large-${i}`, parentRef: resourceRef(branch) }, status: { summary: "", receipts: [] } });
  const input = await f.input("large-fact");
  const task = await f.aide.work("root").create({ kind: "task", title: "Move", instruction: "Move scope", trigger: null });
  const before = await f.resources.list(TOPIC_TYPE);
  const writes: number[] = [];
  const resources: ResourceClient = { ...f.resources, async commit(items) { writes.push(items.length); return f.resources.commit(items); } };
  const target = await createChildTopic(resources, f.root(), { name: "New", reason: "Specific subject" }, "large-target");
  await moveMaterial(resources, f.root(), { kind: "Input", id: input.metadata.name, topicUid: target.metadata.uid, reason: "Relevant" });
  await moveMaterial(resources, f.root(), { kind: "Task", id: task.id, topicUid: target.metadata.uid, reason: "Relevant" });
  await moveTopic(resources, f.root(), { uid: branch.metadata.uid, parentUid: null, reason: "Independent responsibility" });
  assert.ok(writes.length && writes.every(count => count <= 4));
  assert.equal(target.status.summaryRevision ?? "", "", "organizing a child does not initialize its Summary");
  const after = await f.resources.list(TOPIC_TYPE);
  for (const topic of before.filter(topic => ![branch.metadata.uid, f.root().metadata.uid].includes(topic.metadata.uid)))
    assert.equal(after.find(a => a.metadata.uid === topic.metadata.uid)!.metadata.resourceVersion, topic.metadata.resourceVersion, "unrelated observations are not writes");
});

test("Transaction checks detect changed intermediate ancestry and expired Chief executions", async t => {
  for (const race of ["ancestor", "execution"] as const) {
    const f = await fixture(t), branch = await f.child();
    const target = await createChildTopic(f.resources, f.root(), { parentUid: branch.metadata.uid, name: "Target", reason: "Specific" }, "nested");
    const input = await f.input(`race-${race}`);
    const resources: ResourceClient = { ...f.resources, async commit(writes) {
      if (race === "ancestor") {
        await f.resources.replace(branch, branch.spec, { ...branch.status, move: { parentRef: fixtureGateRef(f.aide.topics.resources) } });
      } else await f.resources.patchStatus(f.root(), { execution: { id: "replacement", startedAt: new Date().toISOString() } });
      return f.resources.commit(writes);
    } };
    await assert.rejects(moveMaterial(resources, f.root(), { kind: "Input", id: input.metadata.name, topicUid: target.metadata.uid, reason: "Move" }), /outside the current root|active domain Chief/);
    assert.deepEqual(f.aide.topics.inputStore.get(input.metadata.name)!.status.topic, input.status.topic);
  }
});

test("Unrelated summary updates do not invalidate ownership decisions", async t => {
  const f = await fixture(t), branch = await f.child(), input = await f.input("unrelated");
  const resources: ResourceClient = { ...f.resources, async commit(writes) {
    await patchSummary(f.resources, f.root(), { summary: "New unrelated background" });
    return f.resources.commit(writes);
  } };
  const moved = await moveMaterial(resources, f.root(), { kind: "Input", id: input.metadata.name, topicUid: branch.metadata.uid, reason: "Move" });
  assert.equal((moved.status as import("../plugins/personal/input/model.ts").InputStatus).topic!.uid, branch.metadata.uid);
});

test("Detaching checks newly admitted Inputs in the transaction, including arrivals after discovery", async t => {
  const f = await fixture(t), branch = await f.child();
  const { INPUT_TYPE } = await import("../plugins/personal/input/model.ts");
  const resources: ResourceClient = { ...f.resources, async commit(writes) {
    await f.resources.create(INPUT_TYPE, { name: "late", spec: { origin: "source", originId: "fixture", text: "New work" },
      status: { topic: resourceRef(branch), assess: { executionId: "chief", startedAt: new Date().toISOString() } } });
    return f.resources.commit(writes);
  } };
  await assert.rejects(moveTopic(resources, f.root(), { uid: branch.metadata.uid, parentUid: null, reason: "Detach" }), /active processing/);
  assert.equal((await f.resources.get<TopicResource["spec"], TopicResource["status"]>(resourceRef(branch)))!.status.move!.parentRef.uid, f.root().metadata.uid);
});

test("Transaction ancestry checks reject two competing edge changes that would form a cycle", async t => {
  const f = await fixture(t), a = await f.child();
  const b = await createChildTopic(f.resources, f.root(), { name: "B", reason: "Sibling" }, "sibling");
  const resources: ResourceClient = { ...f.resources, async commit(writes) {
    await f.resources.replace(b, b.spec, { ...b.status, move: { parentRef: resourceRef(a) } });
    return f.resources.commit(writes);
  } };
  await assert.rejects(moveTopicWithinDomain(resources, f.root(), { uid: a.metadata.uid, parentUid: b.metadata.uid, version: understandingVersion(a), reason: "Group" }), /cycle/);
  assert.equal((await f.resources.get<TopicResource["spec"], TopicResource["status"]>(resourceRef(a)))!.status.move!.parentRef.uid, f.root().metadata.uid);
});

/** @case A detach committed before admission invalidates the old root snapshot and rolls back the Input claim. */
test("Detached subtrees reject admissions prepared by the previous root", async t => {
  const f = await fixture(t), branch = await f.child();
  await f.input("detaching");
  await moveMaterial(f.resources, f.root(), { kind: "Input", id: "detaching", topicUid: branch.metadata.uid, reason: "Child material" });
  const owner = f.root(), input = f.aide.topics.inputStore.get("detaching")!;
  await moveTopic(f.resources, owner, { uid: branch.metadata.uid, parentUid: null, reason: "Independent scope" });
  await assert.rejects(f.resources.commit([
    { operation: "patchStatus", resource: owner, options: { resourceVersion: owner.metadata.resourceVersion }, patch: { execution: { ...owner.status.execution!, admissionRevision: 1 } } },
    { operation: "patchStatus", resource: input, patch: { assess: { ...input.status.assess, executionId: "chief", startedAt: new Date().toISOString() } } },
  ]), /version conflict/);
  assert.equal(f.aide.topics.inputStore.get("detaching")!.status.assess?.executionId, undefined);
  assert.equal(f.root().status.weaveRevision, (owner.status.weaveRevision ?? 0) + 1);
});


test("Maintenance reads only threshold witnesses through indexed pages", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 30; i++) await f.input(`bounded-${i}`);
  let decoded = 0;
  const reader = { ...f.resources, async list() { throw new Error("Maintenance must not load full collections"); },
    async page(...args: Parameters<ResourceClient["page"]>) {
      const page = await f.resources.page(...args); decoded += page.items.length; return page;
    } } as ResourceClient;
  const agenda = await maintenanceAgenda(reader, [f.root()], { maxUnfiledInput: 2 });
  assert.equal(agenda.reason, "organize_capacity");
  assert.equal(agenda.topics[0]!.inputs, 3);
  assert.equal(agenda.topics[0]!.truncated, true);
  assert.equal(decoded, 3);
});

/** @case Material migration leaves a recoverable missing cache even if its notification is lost. */
test("Moving unclaimed material invalidates its processing cache atomically", async t => {
  const f = await fixture(t), child = await f.child(); await f.input("pending-move");
  const moved = await moveMaterial(f.resources, f.root(), { kind: "Input", id: "pending-move", topicUid: child.metadata.uid, reason: "File" });
  assert.equal((moved.status as import("../plugins/personal/input/model.ts").InputStatus).assess!.topic, undefined);
  assert.equal(f.aide.topics.inputStore.query("unassigned", child.metadata.uid).length, 1);
});

test("Curate files a placement finding once and the destination Chief resumes the same source subtree", async t => {
  const f = await fixture(t);
  const { listInternalCandidates } = await import("../plugins/personal/secretary/reconcile.ts");
  const { topicPolicy } = await import("../plugins/personal/topic/config.ts");
  const { routeByRules } = await import("../plugins/personal/route/rules.ts");
  const { ORGANIZATION_COOLDOWN_MS } = await import("../plugins/personal/weave/config.ts");
  const context = { resources: f.resources, logger, instance: { config: {} } } as unknown as import("@compforge/aide-plugin").PluginContext;
  const source = await ensureSourceTopic(f.resources, "project-chat", "Project chat");
  const misplaced = await f.resources.replace(source, source.spec, { ...source.status, move: { parentRef: resourceRef(f.root()) } });
  const read = () => f.aide.topics.resource(source.spec.id)!;
  const january = await f.aide.topics.submit("january-business", { origin: "source", originId: "fixture", topicKey: "project-chat", text: "January: the group reviews book suggestions" });
  await routeByRules(context, january);
  const historical = f.aide.topics.inputStore.get(january.metadata.name)!;
  assert.equal(historical.status.topic?.uid, source.metadata.uid);
  const evidence = await f.aide.topics.submit("catalog-release", { origin: "source", originId: "fixture", topicKey: "project-chat", text: "From February the group manages catalog releases" });
  await routeByRules(context, evidence);
  const finding = { kind: "Topic" as const, id: source.metadata.uid, evidenceId: evidence.metadata.name,
    reason: "The group now coordinates releases of the library catalog", target: "Library catalog" };
  const submit = () => f.aide.comment({ kind: "Topic", id: source.spec.id, uid: source.metadata.uid }, finding.reason, "placement", "move");
  const request = await submit();
  assert.ok(request);
  assert.deepEqual(await submit(), request);
  const agenda = await listInternalCandidates(context, f.root(), topicPolicy(), false);
  assert.deepEqual(read().status.move, misplaced.status.move);
  assert.equal(agenda.candidates.length, 0);
  const destination = await f.aide.topics.ensure("Library");
  const weave = await f.resources.create(WEAVE_TYPE, { name: "global", spec: {}, status: {} });
  const { NOTE_TYPE, noteVersion, SubjectSchema } = await import("../plugins/personal/note/model.ts");
  const { moveNote } = await import("../plugins/personal/note/operations.ts");
  const { readNotes } = await import("../plugins/personal/note/query.ts");
  const { personRefs } = await import("../plugins/personal/person/model.ts");
  const { addressRefs } = await import("../plugins/personal/address/model.ts");
  const draft = await f.resources.create<import("../plugins/personal/note/model.ts").NoteSpec, import("../plugins/personal/note/model.ts").NoteStatus>(NOTE_TYPE,
    { name: "release-note", spec: { parentRef: SubjectSchema.parse(resourceRef(f.root())),
      nature: "semantic", text: "Release readiness criteria", people: personRefs([]), addresses: addressRefs([]), sensitivity: "L3", visibility: "people" },
      status: { updatedAt: new Date().toISOString() } });
  await moveNote(f.resources, f.root(), { noteId: draft.metadata.name, version: noteVersion(draft), subject: resourceRef(source), reason: "Tracks releases in this group" }, "aide:organize");
  const work = await f.aide.work("root").create({ kind: "task", title: "Verify rollout", instruction: "Check rollout evidence", trigger: null });
  const filed = await moveMaterial(f.resources, f.root(), { kind: "Task", id: work.id, topicUid: source.metadata.uid, reason: "The group owns rollout verification" });
  const note = await f.resources.get(resourceRef(draft));
  const before = read();
  await groupTopics(f.resources, weave, { topics: [{ uid: source.metadata.uid, version: understandingVersion(before, await readNotes(f.resources, source.metadata.uid)), reason: finding.reason }],
    parent: { uid: destination.metadata.uid, version: understandingVersion(destination) } }, 4000);
  assert.equal(read().status.move?.parentRef.uid, destination.metadata.uid);
  assert.equal(read().status.move?.reason, finding.reason);
  assert.ok(read().status.move?.since);
  assert.equal(commentsFor(f.aide.topics.resources, source.metadata.uid)[0]?.id, request.commentId);
  assert.deepEqual(await f.resources.get(resourceRef(draft)), note);
  assert.deepEqual(await f.resources.get(resourceRef(filed)), filed);
  const input = await f.aide.topics.submit("next-release", { origin: "source", originId: "fixture", topicKey: "project-chat", text: "The new catalog shipped" });
  await routeByRules(context, input);
  const routed = f.aide.topics.inputStore.get("next-release")!;
  assert.equal(routed.status.topic?.uid, source.metadata.uid);
  assert.equal(routed.status.assess?.topic?.uid, destination.metadata.uid);
  const prior = f.aide.topics.inputStore.get(january.metadata.name)!;
  assert.equal(prior.status.topic?.uid, source.metadata.uid);
  assert.deepEqual(prior.status.route, historical.status.route);
});

test("legacy current edges and pending placement requests migrate once without inventing history", async t => {
  const f = await fixture(t);
  const store = f.aide.topics.resources;
  const topic = await f.child();
  const key = store.key(TOPIC_TYPE, topic.metadata.name);
  const db = store.storage.db;
  const read = () => db.prepare("SELECT data,bytes FROM resources WHERE key=?").get(key)!;
  const original = JSON.parse(String(read().data));
  const { spec, status, metadata } = original.object;
  const at = new Date().toISOString();
  const owner = spec.parentRef;
  metadata.generation = 4;
  delete status.move;
  status.parent = { since: at, reason: "Historical edge" };
  status.weaveReview = { at, version: "snapshot", reason: "Current placement remains useful" };
  status.placements = { [metadata.uid]: { kind: "Topic", id: spec.id, uid: metadata.uid, ownerUid: owner.uid,
    fingerprint: "evidence", reason: "Investigate a different domain", evidenceId: "input", dueAt: at } };
  const data = JSON.stringify(original);
  db.prepare("UPDATE resources SET data=?,bytes=? WHERE key=?").run(data, Buffer.byteLength(data), key);
  assert.equal(upgradeNodeMoves(store.storage), 1);
  assert.equal(upgradeNodeMoves(store.storage), 0);
  assert.equal(stageNodeAdvice(store.storage), 1);
  assert.equal(stageNodeAdvice(store.storage), 0);
  assert.equal(importNodeAdvice(store), 2);
  assert.equal(importNodeAdvice(store), 0);
  assert.deepEqual(commentsFor(store, metadata.uid).map(c => c.text), ["Current placement remains useful", "Investigate a different domain"]);
  const row = read(), migrated = JSON.parse(String(row.data)).object;
  assert.equal(row.bytes, Buffer.byteLength(String(row.data)));
  assert.equal(migrated.spec.parentRef, undefined);
  assert.equal(migrated.status.parent, undefined);
  assert.equal(migrated.status.weaveReview, undefined);
  assert.deepEqual(migrated.status.move, { parentRef: owner, since: at, reason: "Historical edge" });
  assert.equal(migrated.metadata.generation, 4);
  const refreshed = await f.resources.get<TopicResource["spec"], TopicResource["status"]>(resourceRef(topic));
  assert.equal(refreshed!.status.move!.parentRef.uid, f.root().metadata.uid);
});
