import { dissolveTopicTool } from "../plugins/personal/topic/dissolve.ts";
import { appendComment, commentsFor } from "../plugins/personal/node/comment.ts";
import { NodeDirectory } from "../plugins/personal/node/directory.ts";
import { topicTools } from "../plugins/personal/chief/agent/topic-tools.ts";
import { reclamationVersion } from "../plugins/personal/topic/retention.ts";
import { selectChiefIntake } from "../plugins/personal/secretary/intake.ts";
import { isDomainTopic, isRootTopicRef } from "../plugins/personal/topic/boundary.ts";
import { newHarnessError } from "@compforge/aide-plugin";
import { ownerSummary, summaryText } from "../plugins/personal/note/summary.ts";
import { patchSummary } from "./summary-fixture.ts";
import { assignInput } from "../plugins/personal/input/assignment.ts";
import { seedNotes } from "./fixtures/notes.ts";
import { deadlineClock } from "./fixtures/clock.ts";
import { createChildTopic } from "./fixtures/topic-organization.ts";
import { notes } from "../plugins/personal/note/query.ts";
import { contentVersion } from "../plugins/personal/context-write.ts";
import { continueTopicSession, deliverInput } from "./input-state-fixture.ts";
import { runInput } from "../plugins/personal/execution/loop.ts";
import { preparedInputs as nextInputs } from "../plugins/personal/secretary/queue.ts";
import { INPUT_TYPE, InputAttention } from "../plugins/personal/input/model.ts";
import { registerWeave } from "../plugins/personal/weave/reconcile.ts";
import { candidatePage, candidateVersion, lastPlacementReview, placementCandidate, placementReviewDueAt, selectPlacement } from "../plugins/personal/weave/candidates.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { PluginContext } from "@compforge/aide-plugin";
import { Aide } from "../src/app.ts";
import { fakeOptions } from "./fake-harness.ts";
import { WEAVE_TYPE, type WeaveStatus } from "../plugins/personal/weave/model.ts";
import { groupTopics, keepDomain } from "../plugins/personal/weave/service.ts";
import { TOPIC_TYPE, type TopicResource } from "../plugins/personal/topic/model.ts";
import { ensureSourceTopic, summaryVersion, topicPath, understandingVersion } from "../plugins/personal/topic/tree.ts";
import { reconcileChief } from "../plugins/personal/chief/reconcile.ts";
import { collectTopic } from "../plugins/personal/chief/session.ts";
import { upsertTopicNote } from "../plugins/personal/topic/state.ts";
import { routeByRules } from "../plugins/personal/route/rules.ts";
import { routePreview } from "../plugins/personal/background.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
const logger = { debug() {}, info() {}, warn() {}, error() {} };
function fixture(t: { after(fn: () => Promise<void>): void }) {
  const home = mkdtempSync(join(tmpdir(), "aide-weave-"));
  const aide = new Aide(home, fakeOptions({ async execute() { throw new Error("No inference"); } }, home), pino({ level: "silent" }));
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const resources = aide.runtime.plugins.resourceClient("personal");
  const context = { resources, logger, instance: { config: { topic: { idleMs: 1000 } } } } as unknown as PluginContext;
  const weave = async () => (await resources.get<Record<string, never>, WeaveStatus>({ ...WEAVE_TYPE, namespace: "v1", name: "global" }))!;
  const initialize = () => resources.create(WEAVE_TYPE, { name: "global", spec: {}, status: {} });
  const refresh = (t: TopicResource) => aide.topics.resource(t.spec.id)!;
  const group = async (...topics: TopicResource[]) => groupTopics(resources, await weave(), {
    topics: topics.map(t => ({ reason: "A shared investigation uses both sources", uid: t.metadata.uid, version: understandingVersion(refresh(t)) })), name: "Shared subject", summary: "Preserved child findings",
  });
  const input = async (id: string, key: string) => {
    const fact = await aide.topics.submit(id, { origin: "source", originId: "fixture", topicKey: key, text: id });
    await routeByRules(context, fact);
    return aide.topics.inputStore.get(id)!;
  };
  const reviewed = () => Object.fromEntries(aide.topics.resources.list<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE)
    .filter(isDomainTopic).flatMap(t => {
      const last = lastPlacementReview(t, commentsFor(aide.topics.resources, t.metadata.uid), Date.now());
      return last ? [[t.metadata.uid, { version: last.targetVersion }]] : [];
    }));
  const mark = async (entries: Record<string, { version: string; at: string }>) => {
    for (const topic of aide.topics.resources.list<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE))
      if (entries[topic.metadata.uid]) {
        const { at, version } = entries[topic.metadata.uid]!;
        appendComment(aide.topics.resources, resourceRef(topic), "keep:" + version, {
          author: { kind: "agent", role: "Weave", uid: (await weave()).metadata.uid, executionId: "prior" },
          purpose: "move", targetVersion: version, text: "Keep the existing parent",
        }, at);
      }
  };
  const keep = async (batch: { candidates: { uid: string; reviewVersion: string }[] }) => {
    const owner = await weave();
    for (const candidate of batch.candidates) keepDomain(aide.topics.resources, () => owner, candidate.uid, candidate.reviewVersion);
  };
  return { keep, aide, resources, context, weave, initialize, refresh, group, input, reviewed, mark };
}

test("Grouping preserves each child's own rationale and fences a previously read placement", async t => {
  const f = fixture(t); await f.initialize();
  const a = await f.aide.topics.ensure("chat"), b = await f.aide.topics.ensure("repo"), domain = await f.aide.topics.ensure("delivery");
  const parent = await f.resources.replace(domain, domain.spec, { ...domain.status, move: { ...domain.status.move!, reason: "Owns delivery across product teams" } });
  const current = await f.resources.replace(a, a.spec, { ...a.status, move: { ...a.status.move!, reason: "Previously coordinated a different launch" } });
  const group = { parent: { uid: parent.metadata.uid, version: understandingVersion(parent) },
    topics: [{ uid: a.metadata.uid, version: understandingVersion(a), reason: "The chat coordinates this launch" },
      { uid: b.metadata.uid, version: understandingVersion(b), reason: "The repo implements the release checks" }] };
  const weave = await f.weave();
  assert.throws(() => keepDomain(f.aide.topics.resources, () => weave, a.metadata.uid, candidateVersion(a), "Independent"), /candidate changed/);
  await assert.rejects(groupTopics(f.resources, weave, group), /understanding changed/);
  group.topics[0]!.version = understandingVersion(current);
  await groupTopics(f.resources, weave, group);
  for (const [index, topic] of [a, b].entries()) {
    const updated = f.refresh(topic);
    assert.equal(updated.status.move?.parentRef.uid, parent.metadata.uid);
    assert.equal(updated.status.move?.reason, group.topics[index]!.reason);
    assert.equal(updated.status.organization?.reason, group.topics[index]!.reason);
  }
  assert.equal(f.refresh(parent).status.move?.reason, parent.status.move?.reason);
  assert.equal(f.refresh(parent).status.organization?.reason, group.topics.map(t => t.reason).join("\n"));
});

test("Weave reparents a running Chief immediately; materials and old Work stay while new Work belongs to the new root", async t => {
  const f = fixture(t); await f.initialize();
  const first = await f.input("first", "source:a");
  const a = f.aide.topics.byKey("source:a")!, b = await ensureSourceTopic(f.resources, "source:b", "B");
  await f.resources.replace(b, { ...b.spec, review: { enabled: false } }, b.status);
  const definition = { kind: "task" as const, title: "Check", instruction: "Check evidence", trigger: null };
  let task1 = "", task2 = "", rootPrompts = 0;
  const execution: any = { executionId: "old-chief", withContext() { return this; }, verbs: { action: continueTopicSession, async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "chief", sessionId: "native-a" } };
    task1 = (await f.aide.work(a.spec.id).create(definition, "first")).id;
    await groupTopics(f.resources, await f.weave(), { topics: [{ reason: "A shared investigation uses both sources", uid: a.metadata.uid, version: understandingVersion(f.refresh(a)) }],
      parent: { uid: b.metadata.uid, version: understandingVersion(f.refresh(b)) } });
    assert.equal(f.refresh(a).status.execution?.id, "old-chief");
    assert.equal(f.refresh(a).status.move?.parentRef.uid, b.metadata.uid);
    assert.equal(f.aide.topics.inputStore.get("first")!.status.assess?.executionId, "old-chief", "Weave preserves the original admission");
    await f.input("second", "source:a");
    const rootExecution: any = { executionId: "root-chief", withContext() { return this; }, verbs: { action: continueTopicSession, async harness(message: any) {
      if (message.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "chief", sessionId: "native-b" } };
      rootPrompts++;
      task2 = (await f.aide.work(b.spec.id).create(definition, "second")).id;
      assert.ok(f.aide.work(b.spec.id).list().some(w => w.id === task1));
      await deliverInput(f.resources, f.refresh(b), "root-chief", "second");
      return { state: "success", value: { result: { stopReason: "end_turn" } } };
    } } };
    await selectChiefIntake(f.context, f.refresh(b));
    await reconcileChief(f.context, rootExecution, f.refresh(b));
    await deliverInput(f.resources, f.refresh(a), "old-chief", "first");
    const current = f.refresh(a);
    await upsertTopicNote(f.resources, current, "old-chief", { summaryOf: resourceRef(current), version: contentVersion(current), text: "Late finding" }, "summary", "aide:summary");
    const afterSummary = f.refresh(a);
    await upsertTopicNote(f.resources, afterSummary, "old-chief", { nature: "semantic", version: afterSummary.metadata.resourceVersion, text: "Late progress from the draining Chief" }, "late-note");
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } };
  await runInput(f.context, execution, f.refresh(a), "chief", "Review first", "first");
  assert.equal(rootPrompts, 1);
  assert.equal(f.aide.works().find(w => w.id === task1)!.topicId, a.spec.id);
  assert.equal(f.aide.works().find(w => w.id === task2)!.topicId, b.spec.id);
  assert.equal(f.refresh(b).spec.review?.enabled, false, "existing parent keeps its review policy");
  assert.equal(summaryText(f.aide.topics.resources, f.refresh(a)), "Late finding");
  assert.equal(notes(f.aide.topics.resources, a.metadata.uid, "subject")[0]?.text, "Late progress from the draining Chief");
  assert.equal(f.refresh(a).status.execution, null);
  for (const id of ["first", "second"]) {
    const input = f.aide.topics.inputStore.get(id)!;
    assert.deepEqual(input.status.route!.result!.topics, [resourceRef(a)]);
    assert.ok(input.status.assess);
    assert.equal(input.status.assess!.executionId, id === "first" ? "old-chief" : "root-chief");
  }
  assert.deepEqual(await nextInputs(f.resources, f.refresh(a), 8), [], "child cannot start a new Chief");
  assert.deepEqual(routePreview(f.aide.personal.store).map(c => c.uid), [b.metadata.uid]);
});

test("Weave rejects stale understanding and cycles but does not wait for uncertain Chief effects", async t => {
  const f = fixture(t); await f.initialize();
  const a = await ensureSourceTopic(f.resources, "a", "A"), b = await ensureSourceTopic(f.resources, "b", "B");
  const stale = { topics: [a, b].map(t => ({ reason: "A shared investigation uses both sources", uid: t.metadata.uid, version: understandingVersion(t) })), name: "Shared", summary: "Old facts" };
  await patchSummary(f.resources, f.refresh(a), { summary: "A late finding", lastError: "Inspect prior effects" });
  await assert.rejects(groupTopics(f.resources, await f.weave(), stale), /understanding changed/);
  await f.group(a, b);
  const parent = f.aide.topics.resource(f.aide.topics.list().find(t => isRootTopicRef(t.parentRef))!.id)!;
  await assert.rejects(f.resources.replace(parent, parent.spec, { ...parent.status, move: { parentRef: resourceRef(a) } }), /cycle/);
  assert.equal(f.refresh(a).status.lastError, "Inspect prior effects");
});

test("Explicit Topic deletion checks explicit child release, releases source key, and never revives an old routed Input", async t => {
  const f = fixture(t); await f.initialize();
  const fact = await f.input("old", "a"), a = f.aide.topics.byKey("a")!, b = await ensureSourceTopic(f.resources, "b", "B");
  await f.resources.patchStatus(fact, { assess: { ...fact.status.assess, completedAt: new Date().toISOString() } });
  await f.group(a, b);
  const parent = f.aide.topics.list().find(t => isRootTopicRef(t.parentRef))!;
  await patchSummary(f.resources, f.refresh(a), { summary: "Changed child finding", lastInputAt: "2000-01-01T00:00:00.000Z" });
  await collectTopic(f.context, f.refresh(a));
  assert.ok(f.aide.topics.resource(a.spec.id), "knowledge survives");
  await f.resources.patchStatus(f.aide.topics.resource(parent.id)!, { execution: { id: "synthesis", startedAt: new Date().toISOString() } });
  const p = f.aide.topics.resource(parent.id)!;
  await assert.rejects(f.resources.delete(TOPIC_TYPE, a.metadata.name), /Release this Topic/);
  const release = topicTools(f.aide.personal.store, () => p).find(tool => tool.name === "release_topic")!;
  await release.execute("release", { uid: a.metadata.uid, version: reclamationVersion(f.refresh(a), f.aide.topics.resources), reason: "Knowledge saved elsewhere" }, undefined, undefined, {} as never);
  await collectTopic(f.context, f.refresh(a));
  assert.ok(f.aide.topics.resource(a.spec.id), "silence retains the Topic until capacity or explicit deletion");
  await f.resources.delete(TOPIC_TYPE, a.metadata.name, "v1", { uid: a.metadata.uid, resourceVersion: f.refresh(a).metadata.resourceVersion });
  assert.equal(f.aide.topics.resource(a.spec.id), undefined);
  assert.equal(f.aide.topics.byKey("a"), undefined);
  await routeByRules(f.context, fact);
  assert.equal(f.aide.topics.byKey("a"), undefined);
  await f.input("new", "a");
  assert.notEqual(f.aide.topics.byKey("a")!.metadata.uid, a.metadata.uid);
  assert.ok(isDomainTopic(f.aide.topics.byKey("a")!));
  const fallback = await f.aide.topics.ensure("default");
  await assert.rejects(f.group(f.aide.topics.resource("default")!, b), /non-Default Topics/);
  await assert.rejects(f.resources.delete(TOPIC_TYPE, fallback.metadata.name), /cannot be deleted/);
});

test("Nested Weave preserves the full path and propagates Input activity through the responsible domain", async t => {
  const f = fixture(t); await f.initialize();
  const a = await ensureSourceTopic(f.resources, "a", "A"), b = await ensureSourceTopic(f.resources, "b", "B");
  await f.group(a, b);
  const parent = f.aide.topics.list().find(t => isRootTopicRef(t.parentRef))!;
  const c = await ensureSourceTopic(f.resources, "c", "C");
  const grouped = f.aide.topics.resource(parent.id)!;
  await assert.rejects(f.group(grouped, c), /Topic name already exists under this parent/);
  await groupTopics(f.resources, await f.weave(), { name: "Combined subject", summary: "Combined evidence",
    topics: [grouped, c].map(t => ({ reason: "A shared investigation uses both sources", uid: t.metadata.uid, version: understandingVersion(t) })) });
  const input = await f.input("fresh", "a");
  const all = await f.resources.list<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE);
  const path = topicPath(all, f.refresh(a));
  assert.equal(path.length, 4);
  assert.equal(path.at(-1)!.spec.id, "gate");
  assert.equal(new Set(path.slice(0, -1).map(t => t.status.lastInputAt)).size, 1);
  assert.ok(input.status.assess);
  const cyclic = f.refresh(path[2]!);
  await assert.rejects(f.resources.replace(cyclic, cyclic.spec, { ...cyclic.status, move: { parentRef: resourceRef(a) } }), /cycle/);
});

test("Weave groups a large backlog without moving any Input or batching migrations", { timeout: 15000 }, async t => {
  const f = fixture(t); await f.initialize();
  for (let n = 0; n < 120; n++) await f.input(`burst-${n}`, "burst");
  const a = f.aide.topics.byKey("burst")!, b = await ensureSourceTopic(f.resources, "peer", "Peer");
  const before = f.aide.topics.inputStore.list();
  await f.group(a, b);
  assert.deepEqual(f.aide.topics.inputStore.list(), before);
  const root = f.aide.topics.resource(f.aide.topics.list().find(t => isRootTopicRef(t.parentRef))!.id)!;
  assert.equal(f.aide.topics.pending(root.metadata.uid).length, 120);
  assert.equal(f.aide.topics.pending(a.metadata.uid).length, 120);
  // The Input controller converges assignment after the structural transaction, without moving material.
  for (const input of before) await assignInput({ resources: f.resources, logger: { info() {} } } as any, input);
  assert.equal(f.aide.topics.inputStore.query("assignedPending", root.metadata.uid).length, 120);
  assert.equal((await nextInputs(f.resources, root, 8)).length, 1, "The Chief admits independent requests one at a time");
  await f.input("later", "burst");
  assert.equal(f.aide.topics.inputStore.get("later")!.status.assess!.topic!.uid, root.metadata.uid);
});

test("Weave advances only the bounded snapshot and retries interrupted analysis", async t => {
  const f = fixture(t); await f.initialize();
  for (let i = 0; i < 24; i++) {
    const topic = await ensureSourceTopic(f.resources, `page:${i}`, "name");
    const renamed = await f.resources.replace(topic, { ...topic.spec, name: String(i).padStart(200, "n") }, topic.status);
    await patchSummary(f.resources, renamed, { summary: "s".repeat(1200) });
  }
  const roots = (await f.resources.page<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE, { limit: 40, matchIndex: { name: "weaveRoot", value: "root" } })).items;
  assert.ok(candidatePage(roots, 12, t => ownerSummary(f.aide.topics.resources, t)).items.length < 12);
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  const context = { ...f.context, instance: { config: { weave: { intervalMs: 1000 } } }, controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext;
  registerWeave(context);
  const seen = new Set<string>();
  let fail = true;
  const execution = { executionId: "scan", verbs: { async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: "native" } };
    if (args.operation === "close") return { state: "success", value: { outcome: "accepted" } };
    if (fail) throw newHarnessError("harness_execution_failed", "interrupted");
    const batch = JSON.parse(args.prompt.split("\n").at(-1));
    await f.keep(batch);
    batch.candidates.forEach((item: any) => seen.add(item.uid));
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } };
  await reconcile(execution, await f.weave());
  assert.deepEqual(f.reviewed(), {});
  fail = false;
  for (let i = 0; i < roots.length && seen.size < roots.length; i++) {
    await f.resources.patchStatus(await f.weave(), { nextAt: "2000-01-01T00:00:00.000Z" });
    await reconcile(execution, await f.weave());
    assert.equal(Object.keys(f.reviewed() ?? {}).length, seen.size);
    await patchSummary(f.resources, f.refresh(roots[0]!), { summary: `Changed material ${i}`, lastInputAt: new Date().toISOString() });
  }
  assert.equal(seen.size, 24);
  await patchSummary(f.resources, f.refresh(roots[0]!), { summary: "changed during scan" });
  await f.resources.patchStatus(await f.weave(), { nextAt: "2000-01-01T00:00:00.000Z" });
  await reconcile(execution, await f.weave());
  assert.equal(Object.keys(f.reviewed() ?? {}).length, 24, "a changed Topic does not reset other progress");
});



test("Domain Chief admits urgent and observed business as separate bounded tasks with independent receipts", async t => {
  const f = fixture(t);
  for (let i = 0; i < 10; i++) await f.input(`batch-${i}`, "batch");
  const root = f.aide.topics.byKey("batch")!;
  const urgent = await f.aide.topics.submit("urgent", { origin: "channel", originId: "lark", topicKey: "batch", attention: InputAttention.Immediate, text: "urgent question" });
  await routeByRules(f.context, urgent);
  let prompts = 0;
  const execution: any = { executionId: "batch", withContext() { return this; }, verbs: { async action() { return { state: "success", value: { streaming: false } }; }, async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "chief", sessionId: "native" } };
    prompts++;
    const activation = JSON.parse(args.prompt.split("Activation: ")[1].split("\n")[0]);
    assert.equal(activation.inputs.length, 1);
    if (prompts === 1) assert.equal(activation.inputs[0].inputId, "urgent");
    for (const item of activation.inputs) {
      const fact = f.aide.topics.inputStore.get(item.inputId)!;
      assert.equal(fact.status.assess?.executionId, execution.executionId);
      await f.resources.patchStatus(fact, { assess: { ...fact.status.assess, completedAt: new Date().toISOString() } });
    }
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } };
  await reconcileChief(f.context, execution, f.refresh(root));
  assert.equal(prompts, 1);
  assert.equal(f.aide.topics.pending(root.metadata.uid).length, 10);
  assert.ok(f.aide.topics.pending(root.metadata.uid).every(i => !i.status.assess!.executionId));
  for (let i = 0; i < 10; i++) await reconcileChief(f.context, execution, f.refresh(root));
  assert.equal(prompts, 11);
  assert.equal(f.aide.topics.pending(root.metadata.uid).length, 0);
});


test("Unfinished domain organization retries one Organize Input without refreshing business activity", async t => {
  const f = fixture(t); await f.initialize();
  const a = await ensureSourceTopic(f.resources, "retry:a", "A"), b = await ensureSourceTopic(f.resources, "retry:b", "B");
  const lastInputAt = new Date().toISOString();
  await f.group(await f.resources.patchStatus(a, { lastInputAt }), b);
  const root = f.aide.topics.list().find(t => isRootTopicRef(t.parentRef))!;
  await patchSummary(f.resources, f.refresh(a), { summary: "Changed after grouping" });
  let prompts = 0;
  const execution: any = { executionId: "retry", withContext() { return this; }, verbs: { action: continueTopicSession, async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "chief", sessionId: "native" } };
    prompts++;
    throw newHarnessError("harness_execution_failed", "unavailable");
  } } };
  await selectChiefIntake(f.context, f.aide.topics.resource(root.id)!);
  await reconcileChief(f.context, execution, f.aide.topics.resource(root.id)!);
  await selectChiefIntake(f.context, f.aide.topics.resource(root.id)!);
  await reconcileChief(f.context, execution, f.aide.topics.resource(root.id)!);
  assert.equal(prompts, 1);
  assert.equal(f.aide.topics.resource(root.id)!.status.maintenanceChecks?.["aide:organize"]?.attempts, 1);
  const pending = f.aide.topics.inputStore.list().find(i => i.spec.origin === "aide:organize")!;
  await f.resources.patchStatus(pending, { assess: { ...pending.status.assess, errorAt: "2000-01-01T00:00:00.000Z" } });
  await selectChiefIntake(f.context, f.aide.topics.resource(root.id)!);
  await reconcileChief(f.context, execution, f.aide.topics.resource(root.id)!);
  assert.equal(prompts, 2);
  assert.equal(f.aide.topics.resource(root.id)!.status.lastInputAt, lastInputAt);
  assert.equal(f.aide.topics.resource(root.id)!.status.maintenanceChecks?.["aide:organize"]?.attempts, 1);
  assert.equal(f.aide.topics.inputStore.list().length, 1);
  assert.equal(f.aide.topics.inputStore.list()[0]!.metadata.uid, pending.metadata.uid);
  assert.ok(f.aide.topics.inputStore.list().every(i => i.spec.origin === "aide:organize"));
});

/** @case Grouping retains recent matters with their stable identities instead of moving progress into parent summary. */
test("Weave retains independent child Notes without copying them into the parent", async t => {
  const f = fixture(t); await f.initialize();
  const a = await f.aide.topics.ensure("noted-a"), b = await f.aide.topics.ensure("noted-b");
  await seedNotes(f.resources, a, [{ id: "evidence", text: "Child evidence" }]);
  const currentA = f.aide.topics.resource("noted-a")!;
  for (const page of [candidatePage([currentA], 12, () => undefined), new NodeDirectory(f.aide.personal.store, "weave", currentA).find("/topics", { name: "noted-a", depth: 1 })]) {
    assert.equal(page.items[0]!.uid, currentA.metadata.uid);
    assert.equal("version" in page.items[0]!, false, "Discovery cannot supply a version that omits unread Notes");
  }
  const currentB = f.aide.topics.resource("noted-b")!;
  const grouped = await groupTopics(f.resources, await f.weave(), { name: "Shared", summary: "Durable", topics: [currentA, currentB].map(t => ({ reason: "A shared investigation uses both sources", uid: t.metadata.uid, version: understandingVersion(t, notes(f.aide.topics.resources, t.metadata.uid, "subject")) })) });
  const parent = f.aide.topics.resources.list<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE).find(t => t.metadata.uid === grouped.parentUid)!;
  assert.equal(summaryText(f.aide.topics.resources, parent), "Durable");
  assert.equal(notes(f.aide.topics.resources, parent.metadata.uid, "subject").length, 0);
  assert.equal(notes(f.aide.topics.resources, a.metadata.uid, "subject")[0]!.text, "Child evidence");
});

/** @case Old view receipts are rechecked once, with a fresh session for each bounded batch. */
test("Weave replaces legacy checks and sessions without repeatedly resetting coverage", async t => {
  const f = fixture(t); await f.initialize();
  const roots = await Promise.all(["one", "two", "three"].map(key => ensureSourceTopic(f.resources, key, key)));
  const at = "2000-01-01T00:00:00.000Z";
  const legacy = Object.fromEntries(roots.map(topic => [topic.metadata.uid, { at: new Date().toISOString(),
    version: createHash("sha256").update(JSON.stringify(["topic-fs-v1", topic.spec.name, summaryVersion(topic), topic.status.organization])).digest("hex") }]));
  await f.mark(legacy);
  await f.resources.patchStatus(await f.weave(), { agent: { harness: "weave", sessionId: "obsolete-rules" } });
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, instance: { config: { weave: { intervalMs: 1000, batchSize: 2, maxDomains: 2 } } },
    controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext);
  const closed: string[] = [], prompts: any[] = [];
  let created = 0;
  const execution = { executionId: "fresh-scan", verbs: { async harness(args: any) {
    if (args.operation === "close") {
      closed.push(args.sessionId);
      return { state: "success", value: { outcome: "accepted" } };
    }
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: `fresh-${++created}` } };
    assert.equal(args.sessionId, `fresh-${created}`);
    prompts.push(JSON.parse(args.prompt.split("\n").at(-1)));
    await f.keep(prompts.at(-1));
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } };
  for (let i = 0; i < 3; i++) {
    await f.resources.patchStatus(await f.weave(), { nextAt: at });
    await reconcile(execution, await f.weave());
  }
  assert.equal(created, 2, "a completed scan does not create more sessions without changed evidence");
  assert.deepEqual(closed, ["obsolete-rules", "fresh-1"]);
  assert.deepEqual(prompts.map(p => [p.domainCount, p.pendingCount, p.candidates.length]), [[3, 3, 2], [3, 1, 1]]);
  assert.ok(prompts.every(p => p.total === undefined), "pending count cannot masquerade as the catalog total");
  assert.equal(new Set(prompts.flatMap(p => p.candidates.map((c: any) => c.uid))).size, 3);
  const reviewed = f.reviewed()!;
  for (const root of roots) assert.equal(reviewed[root.metadata.uid]!.version, candidateVersion(root));
});

/** @case One pending root can find and join an already reviewed parent outside its batch. */
test("Weave distinguishes a single candidate from its catalog and extends an existing tree", async t => {
  const f = fixture(t); await f.initialize();
  const a = await ensureSourceTopic(f.resources, "existing-a", "A"), b = await ensureSourceTopic(f.resources, "existing-b", "B");
  await f.group(a, b);
  const parent = f.aide.topics.resource(f.aide.topics.list().find(topic => isRootTopicRef(topic.parentRef))!.id)!;
  const candidate = await ensureSourceTopic(f.resources, "new-child", "Related evidence");
  const other = await ensureSourceTopic(f.resources, "other", "Independent topic");
  const at = new Date().toISOString();
  await f.mark(Object.fromEntries([parent, other].map(topic =>
    [topic.metadata.uid, { at, version: candidateVersion(topic) }])));
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, instance: { config: { weave: { maxDomains: 2, reviewIntervalMs: Number.MAX_SAFE_INTEGER } } }, controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext);
  const execution = { executionId: "single-candidate", verbs: { async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: "fresh" } };
    const batch = JSON.parse(args.prompt.split("\n").at(-1));
    assert.equal(batch.review, "domains");
    assert.equal(batch.domainCount, 3);
    assert.equal(batch.pendingCount, 1);
    assert.deepEqual(batch.candidates.map((c: any) => c.uid), [candidate.metadata.uid]);
    assert.equal(batch.candidates[0].path, "/topics/Related evidence");
    const found = new NodeDirectory(f.aide.personal.store, "weave", candidate).find("/topics", { name: "Shared subject", depth: 1 });
    assert.equal(found.next, null);
    assert.deepEqual(found.items.map(c => c.uid), [parent.metadata.uid]);
    await groupTopics(f.resources, await f.weave(), { topics: [{ reason: "A shared investigation uses both sources", uid: candidate.metadata.uid, version: understandingVersion(f.refresh(candidate)) }],
      parent: { uid: parent.metadata.uid, version: understandingVersion(f.refresh(parent), notes(f.aide.topics.resources, parent.metadata.uid, "subject")) } });
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } };
  await reconcile(execution, await f.weave());
  assert.equal(f.refresh(candidate).status.move?.parentRef.uid, parent.metadata.uid);
  assert.equal(f.refresh(a).status.move?.parentRef.uid, parent.metadata.uid);
  assert.equal(f.refresh(b).status.move?.parentRef.uid, parent.metadata.uid);
  assert.equal((await f.resources.page(TOPIC_TYPE, { limit: 3, matchIndex: { name: "weaveRoot", value: "root" } })).items.length, 2);
  assert.equal(f.reviewed()?.[candidate.metadata.uid], undefined, "grouped children leave the root scan");
});

test("Weave still reviews existing domains when Topic capacity prevents creating Default", async t => {
  const f = fixture(t); await f.initialize();
  const a = await ensureSourceTopic(f.resources, "a", "A"), b = await ensureSourceTopic(f.resources, "b", "B");
  f.aide.topics.resources.storage.configure({ kinds: { "aide.dev/Topic": { maxCount: 3 } } });
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, instance: { config: { weave: { maxDomains: 1 } } },
    controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext);
  await reconcile({ executionId: "at-capacity", verbs: { async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: "full" } };
    await f.keep(JSON.parse(args.prompt.split("\n").at(-1)));
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } }, await f.weave());
  assert.equal(f.aide.topics.resource("default"), undefined);
  assert.deepEqual(Object.keys(f.reviewed()).sort(), [a.metadata.uid, b.metadata.uid].sort());
});

test("Weave retains the old binding and coverage when session release fails", async t => {
  const f = fixture(t); await f.initialize();
  await ensureSourceTopic(f.resources, "a", "A"); await ensureSourceTopic(f.resources, "b", "B");
  const agent = { harness: "weave", sessionId: "previous-session" };
  await f.resources.patchStatus(await f.weave(), { agent });
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, instance: { config: { weave: { maxDomains: 1, reviewIntervalMs: Number.MAX_SAFE_INTEGER } } }, controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext);
  const execution = { executionId: "release-failed", verbs: { async harness(args: any) {
    assert.equal(args.operation, "close", "do not start inference before the prior session is released");
    throw newHarnessError("harness_execution_failed", "close unavailable");
  } } };
  await assert.rejects(reconcile(execution, await f.weave()), { name: "HarnessError", message: "close unavailable" });
  assert.deepEqual((await f.weave()).status.agent, agent);
  assert.deepEqual(f.reviewed(), {});
});

/** @case Checked roots above a soft target are reconsidered after a bounded interval, without forcing unrelated grouping. */
test("Weave revisits unchanged roots above its soft target without spinning between checks", async t => {
  const f = fixture(t); await f.initialize();
  const roots = await Promise.all(["one", "two"].map(key => ensureSourceTopic(f.resources, key, key)));
  const old = "2000-01-01T00:00:00.000Z";
  await f.mark(Object.fromEntries(roots.map(topic => [topic.metadata.uid, { version: candidateVersion(topic), at: old }])));
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, instance: { config: { weave: { maxDomains: 1, intervalMs: 1000, reviewIntervalMs: 60_000 } } },
    controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext);
  const prompts: any[] = [];
  const execution = { executionId: "pressure", verbs: { async harness(args: any) {
    if (args.operation === "close") return { state: "success", value: { outcome: "accepted" } };
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: "pressure" } };
    prompts.push(JSON.parse(args.prompt.split("\n").at(-1)));
    await f.keep(prompts.at(-1));
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } };
  await reconcile(execution, await f.weave());
  assert.equal(prompts.length, 1); assert.equal(prompts[0].maxDomains, 1); assert.equal(prompts[0].domainCount, 2);
  await f.resources.patchStatus(await f.weave(), { nextAt: old, lastRunAt: old });
  await reconcile(execution, await f.weave());
  assert.equal(prompts.length, 1, "unchanged pressure does not immediately repeat inference");
  const current = await f.weave();
  await f.resources.patchStatus(current, { nextAt: old, lastRunAt: old });
  deadlineClock(t)(60_000);
  await reconcile(execution, await f.weave());
  assert.equal(prompts.length, 2);
  assert.ok(roots.every(root => isDomainTopic(f.refresh(root))), "soft pressure does not force a grouping");
  assert.equal(f.aide.topics.resource("default")?.spec.default, true);
  assert.equal(prompts[1].domainCount, 2, "Default consumes no dedicated domain slot");
});

/** @case An unchanged nested placement gets one age-based review, even below the domain pressure threshold. */
test("Weave reviews a nested Topic after two hours under the same parent", async t => {
  const f = fixture(t); await f.initialize();
  const domain = await ensureSourceTopic(f.resources, "Domain", "age-domain", "Projects/API " + "research ".repeat(6));
  const peer = await ensureSourceTopic(f.resources, "Peer", "age-peer");
  const child = await createChildTopic(f.resources, domain, { name: "notes", reason: "Works on the release" }, "age-child");
  const advance = deadlineClock(t);
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext);
  const offered: string[][] = [];
  const execution = { executionId: "placement-age", verbs: { async harness(args: any) {
    if (args.operation === "close") return { state: "success", value: { outcome: "accepted" } };
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: "placement-age" } };
    const prompt = JSON.parse(args.prompt.split("\n").at(-1));
    assert.equal(prompt.review, "placement");
    offered.push(prompt.candidates.map((t: { uid: string }) => t.uid));
    const directory = new NodeDirectory(f.aide.personal.store, "weave", domain);
    const path: string = prompt.candidates[0].path;
    assert.match(path, /^\/topics\/Projects%2FAPI.*…@[0-9a-f]{8}\/notes@[0-9a-f]{8}$/);
    assert.equal(path, directory.primaryPath(child.metadata.uid));
    assert.equal(directory.read(path).ref.uid, child.metadata.uid);
    const primary = f.refresh(domain);
    const owner = await f.weave();
    assert.throws(() => keepDomain(f.aide.topics.resources, () => owner, primary.metadata.uid, candidateVersion(primary), "Outside selection"), /only the Topic selected/);
    await f.keep({ candidates: prompt.candidates.filter((item: { uid: string }) => item.uid === child.metadata.uid) });
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } };
  advance(2 * 60 * 60_000 - 10_000);
  await reconcile(execution, await f.weave());
  assert.equal(offered.length, 0);
  advance(10_000);
  await f.mark(Object.fromEntries([domain, peer].map(topic => [topic.metadata.uid,
    { version: candidateVersion(topic), at: new Date(Date.now()).toISOString() }])));
  await f.resources.patchStatus(await f.weave(), { nextAt: new Date(Date.now()).toISOString() });
  await reconcile(execution, await f.weave());
  assert.deepEqual(offered, [[child.metadata.uid]]);
  assert.deepEqual(f.refresh(child), child);
  const [confirmation] = commentsFor(f.aide.topics.resources, child.metadata.uid);
  assert.equal(confirmation?.purpose, "move");
  assert.equal(confirmation?.targetVersion, candidateVersion(child));
  advance(5 * 60_000);
  await reconcile(execution, await f.weave());
  assert.equal(offered.length, 1);
  await patchSummary(f.resources, f.refresh(child), { summary: "This group now coordinates infrastructure releases" });
  advance(5 * 60_000);
  await reconcile(execution, await f.weave());
  assert.deepEqual(offered, [[child.metadata.uid], [child.metadata.uid]], "changed knowledge reopens a reviewed placement");
});

test("A placement review below maxDomains can group two Gate children under a new domain", async t => {
  const f = fixture(t); await f.initialize();
  const domains = await Promise.all(["runtime", "operations"].map(id => f.aide.topics.ensure(id)));
  const fallback = await f.aide.topics.ensure("default");
  const advance = deadlineClock(t);
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext);
  const batches: any[] = [];
  const execution = { executionId: "common", verbs: { async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: "common" } };
    const batch = JSON.parse(args.prompt.split("\n").at(-1));
    batches.push(batch);
    const selected = domains.find(d => d.metadata.uid === batch.candidates[0].uid)!;
    const peer = domains.find(d => d !== selected)!;
    const group = { name: "Infrastructure", summary: "Shared runtime reliability decisions",
      topics: [peer, selected].map(d => ({ uid: d.metadata.uid, version: understandingVersion(d), reason: "Owns runtime reliability" })) };
    const owner = await f.weave();
    await groupTopics(f.resources, owner, group);
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } };
  advance(2 * 3600_000);
  await reconcile(execution, await f.weave());
  assert.equal(batches.length, 1);
  assert.equal(batches[0].review, "placement");
  assert.equal(batches[0].candidates.length, 1);
  assert.equal(batches[0].domainCount, 2);
  assert.equal(batches[0].maxDomains, 20);
  const updated = domains.map(f.refresh);
  const parent = (await f.resources.get<TopicResource["spec"], TopicResource["status"]>(updated[0]!.status.move!.parentRef))!;
  assert.equal(parent.spec.name, "Infrastructure");
  assert.ok(isDomainTopic(parent));
  assert.ok(updated.every(child => child.status.move!.parentRef.uid === parent.metadata.uid));
  assert.deepEqual(f.refresh(fallback), fallback);
  assert.equal(f.refresh(fallback).status.move?.parentRef.uid, parent.status.move!.parentRef.uid);
});

test("Weave can host a source under Default and promote it again without changing routing identity", async t => {
  const f = fixture(t); await f.initialize();
  const source = await ensureSourceTopic(f.resources, "device", "Devices");
  const fallback = await f.aide.topics.ensure("default");
  const dir = new NodeDirectory(f.aide.personal.store, "weave", source);
  const read = (path: string) => {
    const node = dir.read(path);
    return { uid: node.ref.uid, version: node.contentVersion! };
  };
  assert.equal(JSON.parse(dir.read("/topics/Default").text).default, true);
  const domains = await f.resources.patchStatus(await f.weave(), { review: { kind: "domains" } });
  const parent = read("/topics/Default");
  const topics = [{ ...read("/topics/Devices"), reason: "Occasional device support needs no dedicated Chief" }];
  await patchSummary(f.resources, fallback, { summary: "Independent support requests" });
  await assert.rejects(groupTopics(f.resources, domains, { topics, parent }), /understanding changed/);
  await groupTopics(f.resources, domains, { topics, parent: read("/topics/Default") });
  const hosted = read("/topics/Default/Devices");
  assert.equal(hosted.uid, source.metadata.uid);
  assert.throws(() => dir.ls("/topics/Default/inputs"));
  const input = await f.input("device-support", "device");
  assert.equal(input.status.topic?.uid, hosted.uid);
  assert.equal(input.status.assess?.topic?.uid, parent.uid);
  await f.resources.patchStatus(input, { assess: { ...input.status.assess!, completedAt: new Date().toISOString() } });
  const placement = await f.resources.patchStatus(await f.weave(), { review: { kind: "placement", topicUid: hosted.uid,
    candidateVersion: candidateVersion(f.refresh(source)) } });
  const promoted = await groupTopics(f.resources, placement, { parent: null, topics: [
    { ...read("/topics/Default/Devices"), reason: "Fleet management needs dedicated attention" },
  ] });
  assert.deepEqual(promoted.decisions.map(d => d.action), ["promote"]);
  assert.ok(isDomainTopic(f.refresh(source)));
  assert.ok(isDomainTopic(f.refresh(fallback)));
  assert.equal((await f.input("fleet", "device")).status.assess?.topic?.uid, hosted.uid);
});

test("Creating a common domain requires the selected placement and fresh evidence", async t => {
  const f = fixture(t); await f.initialize();
  const a = await f.aide.topics.ensure("a"), b = await f.aide.topics.ensure("b"), c = await f.aide.topics.ensure("c");
  const owner = await f.resources.patchStatus(await f.weave(), { review: { kind: "placement", topicUid: a.metadata.uid, candidateVersion: candidateVersion(a) } });
  const ref = (topic: TopicResource) => ({ uid: topic.metadata.uid, version: understandingVersion(topic), reason: "Shared planning" });
  const group = (topics: TopicResource[]) => groupTopics(f.resources, owner, {
    name: "Shared", summary: "Shared plans", topics: topics.map(ref),
  });
  await assert.rejects(group([b, c]), /selected Topic/);
  await assert.rejects(groupTopics(f.resources, owner, { topics: [ref(a), ref(b)],
    parent: { uid: c.metadata.uid, version: understandingVersion(c) } }), /selected Topic/);
  await patchSummary(f.resources, a, { summary: "New responsibility" });
  await assert.rejects(group([b, f.refresh(a)]), /candidate changed/);
  assert.equal(f.aide.topics.list().length, 3);
});

/** @case Weave resolves a candidate whose same-name sibling lies beyond the bounded root page. */
test("Weave does not list the full Topic catalog before or after a review", async t => {
  const f = fixture(t); await f.initialize();
  for (let i = 0; i < 65; i++) await ensureSourceTopic(f.resources, `bounded:${i}`, String(i));
  const firstPending = await f.resources.page<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE, {
    matchIndex: { name: "weaveRoot", value: "root" }, limit: 1 });
  const lastRoot = await f.resources.page<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE, {
    matchIndex: { name: "weaveRoot", value: "root" }, direction: "desc", limit: 1 });
  const candidate = firstPending.items[0]!, sibling = lastRoot.items[0]!;
  assert.notEqual(candidate.metadata.uid, sibling.metadata.uid);
  // Seed the persisted name as written before sibling uniqueness, then refresh through the normal update path.
  const store = f.aide.personal.store.resources;
  store.storage.db.prepare("UPDATE resources SET data=json_set(data, '$.object.spec.name', ?) WHERE key=?")
    .run(candidate.spec.name!, store.key(TOPIC_TYPE, sibling.metadata.name));
  await f.resources.replace(f.refresh(sibling), { ...sibling.spec, name: candidate.spec.name }, sibling.status);
  const directory = new NodeDirectory(f.aide.personal.store, "weave", candidate);
  const pages: Array<{ index?: string; count: number }> = [];
  const resources: typeof f.resources = { ...f.resources,
    async list(type, options) { assert.notEqual(type.kind, "Topic", "no full catalog lookup"); return f.resources.list(type, options); },
    async page(type, options) {
      const result = await f.resources.page(type, options);
      if (type.kind === "Topic") pages.push({ index: options.matchIndex?.name, count: result.items.length });
      if (options.matchIndex?.name === "weaveRoot") {
        assert.ok(result.items.some(t => t.metadata.uid === candidate.metadata.uid));
        assert.ok(result.items.every(t => t.metadata.uid !== sibling.metadata.uid));
      }
      return result as any;
    },
  };
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, resources, controllers: { register(def: any) { reconcile = def.reconcile; } } } as PluginContext);
  const execution = { executionId: "bounded", verbs: { async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: "bounded" } };
    const batch = JSON.parse(args.prompt.split("\n").at(-1));
    assert.equal(batch.domainCount, 21); assert.equal(batch.domainCountExact, false);
    assert.ok(batch.candidates.length <= 12);
    const offered = batch.candidates.find((t: { uid: string }) => t.uid === candidate.metadata.uid);
    assert.ok(offered, "the colliding candidate must reach the agent");
    const listed = directory.ls("/topics").items.find(t => t.uid === candidate.metadata.uid)!;
    assert.match(listed.segment, /@[0-9a-f]{8}$/);
    assert.equal(offered.path, "/topics/" + listed.segment);
    assert.equal(directory.stat(offered.path).uid, candidate.metadata.uid);
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } };
  await reconcile(execution, await f.weave());
  assert.deepEqual(pages, [{ index: "weaveRoot", count: 21 }, { index: "weavePlacementDue", count: 12 },
    { index: "weaveRoot", count: 40 }]);
  assert.equal(Object.keys(f.reviewed()).length, 0, "finishing the batch alone does not acknowledge candidates");
});

test("Domain pressure rotates past confirmed Topics and reopens a changed summary from its comment version", async t => {
  const f = fixture(t); await f.initialize();
  for (let i = 0; i < 41; i++) await f.aide.topics.ensure("domain-" + i);
  const { items } = await f.resources.page<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE, {
    limit: 41, matchIndex: { name: "weaveRoot", value: "root" } });
  const at = new Date().toISOString();
  await f.mark(Object.fromEntries(items.map(topic => [topic.metadata.uid, { at, version: candidateVersion(topic) }])));
  const last = items[40]!;
  await patchSummary(f.resources, last, { summary: "New release planning responsibility" });
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext);
  await reconcile({}, await f.weave());
  assert.equal((await f.weave()).status.lastRunAt, undefined);
  deadlineClock(t)(300_000);
  const batches: any[] = [];
  await reconcile({ executionId: "next-domain-page", verbs: { async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: "next-domain-page" } };
    const batch = JSON.parse(args.prompt.split("\n").at(-1));
    batches.push(batch);
    await f.keep(batch);
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } }, await f.weave());
  assert.equal(batches[0].review, "domains");
  assert.deepEqual(batches[0].candidates.map((c: { uid: string }) => c.uid), [last.metadata.uid]);
  assert.equal(f.reviewed()[last.metadata.uid]!.version, candidateVersion(f.refresh(last)));
});

test("Weave keyword search advances across empty index pages and matches summary text", async t => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++) await ensureSourceTopic(f.resources, "search-" + i, "Domain " + i);
  const store = f.aide.topics.resources;
  const roots = store.page<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE, {
    limit: 5, matchIndex: { name: "weaveRoot", value: "root" },
  }).items;
  const last = roots.at(-1)!;
  await patchSummary(f.resources, last, { summary: "Model weights load on startup" });
  const dir = new NodeDirectory(f.aide.personal.store, "weave", last);
  assert.throws(() => dir.rg("/topics", "  "), /nonempty/);
  let page = dir.rg("/topics", "weights", { limit: 2, depth: 1 });
  assert.deepEqual(page.items, []);
  const paths: string[] = [];
  while (page.next) {
    page = dir.rg("/topics", "weights", { limit: 2, depth: 1, after: page.next });
    assert.ok(page.scanned <= 2);
    paths.push(...page.items.map(item => item.path));
  }
  assert.deepEqual(paths, ["/topics/" + last.spec.name]);
});

test("Weave FS evidence fences changed Notes at read continuation and grouping", async t => {
  const f = fixture(t); await f.initialize();
  const a = await ensureSourceTopic(f.resources, "evidence-a", "A");
  const b = await ensureSourceTopic(f.resources, "evidence-b", "B");
  const dir = new NodeDirectory(f.aide.personal.store, "weave", a);
  const first = dir.read("/topics/A"), parent = dir.read("/topics/B");
  await seedNotes(f.resources, a, [{ id: "new", text: "Changed since inspection" }]);
  assert.throws(() => dir.read("/topics/A", 0, first.contentVersion), /version changed/);
  assert.ok(!dir.read("/topics/A").text.includes("Changed since inspection"));
  const entries = dir.ls("/topics/A/notes").items;
  const entry = entries.find(item => item.kind === "Note")!;
  assert.match(dir.read("/topics/A/notes/" + entry.segment).text, /Changed since inspection/);
  assert.throws(() => dir.ls("/topics/A/inputs"));
  await assert.rejects(groupTopics(f.resources, await f.weave(), {
    topics: [{ reason: "A shared investigation uses both sources", uid: a.metadata.uid, version: first.contentVersion }],
    parent: { uid: b.metadata.uid, version: parent.contentVersion },
  }), /understanding changed/);
  assert.equal(f.refresh(a).status.move?.parentRef.uid, a.status.move?.parentRef.uid);
});

test("placement candidates age into priority tiers and ties preserve the oldest signal", async t => {
  const f = fixture(t);
  const topic = await f.aide.topics.ensure("candidate");
  const hour = 3600000, now = Date.now();
  const at = (hours: number) => new Date(now - hours * hour).toISOString();
  function candidate(uid: string, attached: number): TopicResource {
    return { ...topic, metadata: { ...topic.metadata, uid }, status: { ...topic.status, move: {
      ...topic.status.move!, since: at(attached) } } };
  }
  const due = candidate("due", 2), old = candidate("old", 4), young = candidate("young", 0);
  const pressure = (age: number) => ({ count: 1, matching: 1, since: at(age), latest: at(age) });
  assert.equal(placementCandidate(candidate("early", 1), now, hour), undefined);
  assert.equal(placementCandidate(young, now, hour, { ...pressure(0), matching: 0 })?.priority, "low");
  assert.equal(placementCandidate(due, now, hour)?.priority, "normal");
  assert.equal(placementCandidate(candidate("waiting", 3), now, hour)?.priority, "high");
  assert.equal(placementCandidate(old, now, hour)?.priority, "high");
  assert.equal(placementCandidate(young, now, hour, pressure(0))?.priority, "normal");
  assert.equal(placementCandidate(candidate("requested", 1), now, hour, pressure(1))?.priority, "high");
  assert.equal(placementCandidate(candidate("both", 3), now, hour, pressure(0))?.since, at(1));
  assert.equal(selectPlacement([due, young, old], now, hour)?.topic.metadata.uid, "old");
  assert.equal(selectPlacement([candidate("b", 3), candidate("a", 3)], now, hour)?.topic.metadata.uid, "a");
  assert.equal(selectPlacement([young], now, hour, new Map([["young", { ...pressure(0), count: 3 }]]))?.priority, "high");
});

test("a placement decision leaves the shared discussion and current edge age intact", async t => {
  const f = fixture(t);
  await f.initialize();
  const topic = await f.aide.topics.ensure("candidate");
  const at = new Date().toISOString();
  const owner = await f.resources.patchStatus(await f.weave(), { execution: { id: "review", startedAt: at },
    review: { kind: "placement", topicUid: topic.metadata.uid, candidateVersion: candidateVersion(topic) } });
  appendComment(f.aide.topics.resources, resourceRef(topic), "one", { author: { kind: "person" }, text: "First finding", purpose: "move" }, at);
  assert.equal(candidateVersion(f.refresh(topic)), candidateVersion(topic));
  const keep = () => keepDomain(f.aide.topics.resources, () => owner, topic.metadata.uid, candidateVersion(topic), "The present domain owns this work");
  assert.deepEqual(keep().decisions, [{ action: "keep", topic: { id: "candidate", name: topic.spec.name ?? "candidate" } }]);
  keep();
  const fresh = f.refresh(topic);
  const comments = commentsFor(f.aide.topics.resources, topic.metadata.uid);
  assert.deepEqual(comments.map(c => c.text), ["First finding", "The present domain owns this work"]);
  assert.deepEqual(comments[1]!.author, { kind: "agent", role: "Weave", uid: owner.metadata.uid, executionId: "review" });
  assert.equal(comments[1]!.purpose, "move");
  assert.equal(comments[1]!.targetVersion, candidateVersion(topic));
  assert.equal(fresh.status.move!.since, topic.status.move!.since);
  assert.equal(fresh.status.move!.reason, topic.status.move!.reason);
  assert.ok(!("reviewedAt" in fresh.status.move!));
  assert.equal(lastPlacementReview(fresh, comments, Date.now()), comments[1]);
  assert.deepEqual(fresh, topic, "a confirmation only writes the comment thread");
  assert.equal(understandingVersion(fresh), understandingVersion(topic));
  const other = await f.aide.topics.ensure("other");
  const moved = await f.resources.replace(fresh, fresh.spec, { ...fresh.status, move: { ...fresh.status.move!, parentRef: resourceRef(other) } });
  assert.equal(lastPlacementReview(moved, comments, Date.now()), undefined);
});

test("A keep comment restarts the two-hour clock without changing the attachment", async t => {
  const f = fixture(t); await f.initialize();
  const topic = await f.aide.topics.ensure("placement-clock");
  const store = f.aide.topics.resources;
  const advance = deadlineClock(t);
  const hour = 3600_000;
  advance(hour);
  const owner = await f.resources.patchStatus(await f.weave(), { execution: { id: "decision", startedAt: new Date().toISOString() } });
  const { at } = keepDomain(store, () => owner, topic.metadata.uid, candidateVersion(topic));
  advance(hour);
  const fresh = f.refresh(topic);
  appendComment(store, resourceRef(fresh), "ordinary-advice", {
    author: { kind: "agent", role: "Weave", uid: owner.metadata.uid, executionId: "advice" },
    text: "Consider other domains", purpose: "move", targetVersion: candidateVersion(fresh),
  }, new Date(Date.now()).toISOString());
  const last = lastPlacementReview(fresh, commentsFor(store, topic.metadata.uid), Date.now());
  assert.equal(last?.at, at);
  assert.equal(last?.targetVersion, candidateVersion(topic));
  assert.equal(fresh.status.move!.since, topic.status.move!.since);
  const due = Date.parse(at) + 2 * hour;
  assert.equal(placementReviewDueAt(fresh, last), new Date(due).toISOString());
  assert.equal(placementCandidate(fresh, due - 1, hour, undefined, last), undefined);
  assert.equal(placementCandidate(fresh, due, hour, undefined, last)?.priority, "normal");
});

test("A page of confirmed placements cannot hide later due Topics", async t => {
  const f = fixture(t); await f.initialize();
  for (const id of ["one", "two", "three"]) await f.aide.topics.ensure(id);
  const { items } = await f.resources.page<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE, {
    limit: 3, matchIndex: { name: "weavePlacementDue", value: "topic" } });
  const advance = deadlineClock(t);
  advance(2 * 3600_000);
  await f.mark(Object.fromEntries(items.slice(0, 2).map(topic => [topic.metadata.uid,
    { version: candidateVersion(topic), at: new Date(Date.now()).toISOString() }])));
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, instance: { config: { weave: { batchSize: 2 } } },
    controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext);
  await reconcile({}, await f.weave());
  assert.equal((await f.weave()).status.lastRunAt, undefined);
  advance(300_000);
  const batches: any[] = [];
  await reconcile({ executionId: "page", verbs: { async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: "page" } };
    batches.push(JSON.parse(args.prompt.split("\n").at(-1)));
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } }, await f.weave());
  assert.equal(batches[0].candidates[0].uid, items[2]!.metadata.uid);
});

test("Stored review timestamps become comments once, preserving existing explanations", async t => {
  const { stageNodeAdvice, importNodeAdvice } = await import("../plugins/personal/node/upgrade.ts");
  const f = fixture(t); await f.initialize();
  const store = f.aide.topics.resources;
  const topics = await Promise.all(["with-reason", "without-reason"].map(id => f.aide.topics.ensure(id)));
  const at = new Date().toISOString();
  const first = topics[0]!;
  appendComment(store, resourceRef(first), "keep:" + candidateVersion(first), {
    author: { kind: "agent", role: "Weave", uid: (await f.weave()).metadata.uid, executionId: "earlier" },
    text: "Preserve this reason", purpose: "move", targetVersion: candidateVersion(first),
  }, at);
  for (const topic of topics) store.storage.db.prepare("UPDATE resources SET data=json_set(data, '$.object.status.move.reviewedAt', ?, '$.object.status.move.reviewedVersion', ?) WHERE key=?")
    .run(at, candidateVersion(topic), store.key(TOPIC_TYPE, topic.metadata.name));
  const versionOnly = await f.aide.topics.ensure("version-only");
  store.storage.db.prepare("UPDATE resources SET data=json_set(data, '$.object.status.move.reviewedVersion', ?) WHERE key=?")
    .run(candidateVersion(versionOnly), store.key(TOPIC_TYPE, versionOnly.metadata.name));
  assert.equal(stageNodeAdvice(store.storage), 3);
  assert.equal(stageNodeAdvice(store.storage), 0);
  assert.equal(importNodeAdvice(store), 1);
  assert.equal(importNodeAdvice(store), 0);
  for (const topic of topics) {
    const comments = commentsFor(store, topic.metadata.uid);
    assert.equal(comments.length, 1);
    const review = lastPlacementReview(f.refresh(topic), comments, Date.now());
    assert.equal(review?.at, at);
    assert.equal(review?.targetVersion, candidateVersion(topic));
    assert.ok(!("reviewedVersion" in f.refresh(topic).status.move!));
    assert.equal(f.refresh(topic).status.move!.since, topic.status.move!.since);
    assert.ok(!("reviewedAt" in f.refresh(topic).status.move!));
  }
  assert.equal(commentsFor(store, first.metadata.uid)[0]?.text, "Preserve this reason");
  assert.deepEqual(f.refresh(versionOnly).status.move, versionOnly.status.move);
  assert.deepEqual(commentsFor(store, versionOnly.metadata.uid), [], "a version alone cannot establish when a decision was made");
});

test("Weave ignores its own comments without hiding earlier feedback from other authors", async t => {
  const f = fixture(t); await f.initialize();
  const topic = await f.aide.topics.ensure("discussion");
  const store = f.aide.topics.resources;
  const owner = await f.weave();
  const author = { kind: "agent" as const, role: "Weave", uid: owner.metadata.uid, executionId: "previous" };
  const add = (key: string) => appendComment(store, resourceRef(topic), key, { author, text: key, purpose: "move" });
  add("earlier opinion");
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext);
  await reconcile({}, owner);
  assert.equal((await f.weave()).status.lastRunAt, undefined);
  appendComment(store, resourceRef(topic), "question", { author: { kind: "person" }, purpose: "move", text: "Check the new owner" });
  add("latest opinion");
  await f.resources.patchStatus(await f.weave(), { nextAt: "2000-01-01T00:00:00.000Z" });
  const batches: any[] = [];
  await reconcile({ executionId: "feedback", verbs: { async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: "feedback" } };
    batches.push(JSON.parse(args.prompt.split("\n").at(-1)));
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } }, await f.weave());
  assert.equal(batches[0].comments.count, 1);
  assert.equal(batches[0].priority, "normal");
  assert.equal(commentsFor(store, topic.metadata.uid).length, 3);
});

test("recent move comments raise urgency during the normal scan and domain pressure still gets the next turn", async t => {
  const f = fixture(t); await f.initialize();
  const branch = await f.aide.topics.ensure("branch");
  await f.aide.topics.ensure("peer");
  const now = Date.now();
  for (let i = 0; i < 3; i++) appendComment(f.aide.topics.resources, resourceRef(branch), String(i),
    { text: "Compare responsibilities " + i, author: { kind: "person" }, purpose: "move" }, new Date(now + i).toISOString());
  await new Promise(resolve => setTimeout(resolve, 5));
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, instance: { config: { weave: { maxDomains: 1 } } },
    controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext);
  const batches: any[] = [];
  const execution = { executionId: "subtree", verbs: { async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: "subtree" } };
    if (args.operation === "close") return { state: "success", value: { outcome: "accepted" } };
    const batch = JSON.parse(args.prompt.split("\n").at(-1));
    batches.push(batch);
    if (batch.review === "placement") await f.keep(batch);
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } };
  await reconcile(execution, await f.weave());
  const first = batches[0];
  assert.equal(first.review, "placement");
  assert.equal(first.priority, "high");
  assert.deepEqual(first.candidates.map((c: {uid: string}) => c.uid), [branch.metadata.uid]);
  assert.equal(first.comments.count, 3);
  const regularScan = new Date(Date.now() + 60_000).toISOString();
  await f.resources.patchStatus(await f.weave(), { nextAt: regularScan, lastRunAt: "2000-01-01T00:00:00.000Z" });
  await reconcile(execution, await f.weave());
  assert.equal(batches[1].review, "domains");
  assert.equal((await f.weave()).status.nextAt, regularScan, "an extra domain scan must not postpone placement checks");
});

const inspected = (topic: TopicResource) => ({ uid: topic.metadata.uid, version: understandingVersion(topic) });
const reason = "The only remaining branch covers the entire responsibility";
const execution = (id: string) => ({ id, startedAt: new Date().toISOString() });

test("Weave hands a deep branch to a domain and both Chiefs organize their own trees", async t => {
  const f = fixture(t); await f.initialize();
  const a = await f.aide.topics.ensure("a"), b = await f.aide.topics.ensure("b");
  const oldParent = await createChildTopic(f.resources, a, { name: "Events", reason }, "events");
  const branch = await createChildTopic(f.resources, oldParent, { name: "Book loans", reason }, "loans");
  const match = await createChildTopic(f.resources, b, { name: "Library services", reason }, "library");
  await f.resources.patchStatus(a, { lastInputAt: new Date().toISOString() });
  const owner = await f.resources.patchStatus(await f.weave(), { review: { kind: "placement",
    topicUid: branch.metadata.uid, candidateVersion: candidateVersion(branch) } });
  const transfer = (parent: TopicResource) => groupTopics(f.resources, owner, {
    topics: [{ ...inspected(branch), reason: "Borrowing rules belong with library services" }], parent: inspected(f.refresh(parent)),
  });
  await assert.rejects(transfer(match), /domain directly under Gate/);
  await assert.rejects(transfer(a), /Chief Organize/);
  const result = await transfer(b);
  assert.deepEqual(result.decisions, [{ action: "move", topic: { id: "loans", name: "Book loans" },
    parent: { id: "b", name: b.spec.name ?? "b" } }]);
  assert.equal(f.refresh(branch).status.move?.parentRef.uid, b.metadata.uid);
  assert.equal(f.refresh(branch).status.move?.reason, "Borrowing rules belong with library services");
  const next = async (domain: TopicResource) => (await selectChiefIntake(f.context, f.refresh(domain))).intake?.inputs[0];
  assert.equal(await next(b), undefined, "a transfer alone does not open a work window");
  await f.resources.patchStatus(f.refresh(b), { lastInputAt: new Date().toISOString() });
  for (const domain of [a, b]) {
    const input = await next(domain);
    assert.equal(input?.spec.origin, "aide:organize");
    assert.equal(input?.spec.observation?.trigger, "domain_change");
    assert.deepEqual(input?.spec.observation?.facts, { reason: "domain_change", weaveRevision: 1,
      since: f.refresh(domain).status.weaveSince, incomingTopicUids: domain === b ? [branch.metadata.uid] : [] });
  }
  const chief = await f.resources.patchStatus(f.refresh(b), { execution: execution("organize") });
  const move = topicTools(f.aide.personal.store, () => chief).find(t => t.name === "move_topic")!;
  const place = () => move.execute("move", { ...inspected(f.refresh(branch)),
    parentUid: match.metadata.uid, reason: "Library services covers borrowing rules" }, undefined, undefined, {} as never);
  const { details } = await place();
  assert.deepEqual(details, { topicDecisions: [{ action: "move",
    topic: { id: branch.spec.id, name: branch.spec.name }, parent: { id: match.spec.id, name: match.spec.name } }] });
  assert.equal(f.refresh(branch).status.move?.parentRef.uid, match.metadata.uid);
  assert.deepEqual((await place()).details, {});
  assert.equal(f.refresh(b).status.weaveRevision, 1, "local filing must not request another handoff");
});

test("Organize dissolves only its own redundant descendants and preserves a source child", async t => {
  const f = fixture(t), store = f.aide.personal.store;
  const root = await f.aide.topics.ensure("root"), outside = await f.aide.topics.ensure("outside");
  const group = await createChildTopic(f.resources, root, { name: "Container", reason }, "container");
  const peer = await createChildTopic(f.resources, outside, { name: "Other", reason }, "other");
  const source = await ensureSourceTopic(f.resources, "chat:stable", "Chat");
  const child = await f.resources.replace(source, source.spec, { ...source.status, move: { parentRef: resourceRef(group) } });
  await f.resources.patchStatus(root, { execution: execution("organize") });
  const tools = topicTools(store, () => f.refresh(root));
  const split = tools.find(t => t.name === "split_topic")!;
  const created = await split.execute("split", { ...inspected(f.refresh(root)), reason, name: "New subject" },
    undefined, undefined, {} as never);
  const newTopic = JSON.parse((created.content[0] as { text: string }).text) as TopicResource;
  assert.deepEqual(created.details, { topicDecisions: [{ action: "split",
    topic: { id: newTopic.spec.id, name: "New subject" }, parent: { id: root.spec.id, name: "root" } }] });
  const tool = tools.find(t => t.name === "dissolve_topic")!;
  assert.deepEqual(tool.inputOrigins, ["aide:organize"]);
  const dissolve = (topic: TopicResource, sole?: TopicResource) =>
    tool.execute("exit", { ...inspected(topic), reason, child: sole && inspected(sole) }, undefined, undefined, {} as never);
  await assert.rejects(dissolve(root), /descendant/);
  await assert.rejects(dissolve(peer), /descendant/);
  const occupied = await createChildTopic(f.resources, root, { name: "Occupied", reason }, "occupied");
  await f.aide.work(occupied.spec.id).createInput("Keep the source event");
  await assert.rejects(dissolve(occupied), /business Inputs/);
  await assert.rejects(dissolve(child), /sources/);
  await assert.rejects(dissolve(group), /sole child/);
  const second = await createChildTopic(f.resources, group, { name: "Second", reason }, "second");
  await assert.rejects(dissolve(group, child), /regroup/);
  await dissolve(second);
  assert.equal(store.topics.resource(second.spec.id), undefined);
  const empty = await createChildTopic(f.resources, root, { name: "Empty", reason }, "empty");
  const current = f.refresh(child);
  const moved = await f.resources.replace(current, current.spec, { ...current.status, move: { parentRef: resourceRef(empty) } });
  await assert.rejects(dissolve(empty, child), /sole child/);
  const resolved = await dissolve(empty, moved);
  assert.deepEqual(resolved.details, { topicDecisions: [
    { action: "dissolve", topic: { id: empty.spec.id, name: empty.spec.name } },
    { action: "move", topic: { id: moved.spec.id, name: moved.spec.name }, parent: { id: root.spec.id, name: "root" } },
  ] });
  assert.equal(store.topics.resource(empty.spec.id), undefined);
  assert.equal(f.refresh(root).status.weaveRevision, root.status.weaveRevision);
  const promoted = store.topics.byKey("chat:stable")!;
  assert.equal(promoted.metadata.uid, child.metadata.uid);
  assert.equal(promoted.status.move!.parentRef.uid, root.metadata.uid);
  assert.equal(promoted.status.move!.reason, reason);
  assert.equal(promoted.spec.parentRef!.uid, source.spec.parentRef!.uid);
});

test("Weave dissolves a reviewed domain only after current Chief release, retaining the sole subtree", async t => {
  const f = fixture(t); await f.initialize();
  const a = await ensureSourceTopic(f.resources, "source:a", "A"), b = await ensureSourceTopic(f.resources, "source:b", "B");
  await f.group(a, b);
  const store = f.aide.personal.store;
  const group = store.topics.byRef(f.refresh(a).status.move!.parentRef)!;
  const owner = await f.weave();
  await groupTopics(f.resources, owner, { parent: null, topics: [{ ...inspected(f.refresh(b)), reason }] });
  const actor = await f.resources.patchStatus(owner, { review: { kind: "domains" }, execution: execution("weave") });
  const tool = dissolveTopicTool(store, () => actor);
  const nested = await createChildTopic(f.resources, f.refresh(a), { name: "Nested", reason }, "nested");
  const dissolve = () => tool.execute("exit", { ...inspected(f.refresh(group)), reason, child: inspected(f.refresh(a)) });
  await assert.rejects(tool.execute("exit", { ...inspected(nested), reason }), /reviewed domain/);
  await assert.rejects(tool.execute("exit", { ...inspected(await f.aide.topics.ensure("default")), reason }), /Default/);
  await assert.rejects(dissolve(), /release current/);
  const release = async () => {
    await f.resources.patchStatus(f.refresh(group), { execution: execution("curate") });
    const chief = topicTools(store, () => f.refresh(group)).find(t => t.name === "release_topic")!;
    await chief.execute("release", { uid: group.metadata.uid, version: reclamationVersion(f.refresh(group), store.resources),
      reason: "All findings retained in the child" }, undefined, undefined, {} as never);
    await f.resources.patchStatus(f.refresh(group), { execution: null });
  };
  await release();
  await patchSummary(f.resources, f.refresh(group), { summary: "A changed finding" });
  await assert.rejects(dissolve(), /release current/);
  await release();
  const dissolved = await dissolve();
  assert.deepEqual(dissolved.details.topicDecisions.map(decision => decision.action), ["dissolve", "move"]);
  assert.equal(store.topics.resource(group.spec.id), undefined);
  assert.ok(isDomainTopic(f.refresh(a)));
  assert.equal(f.refresh(nested).status.move!.parentRef.uid, a.metadata.uid);
  assert.equal(f.refresh(a).status.organization!.fromUid, group.metadata.uid);
});

test("A Work veto after promotion rolls the entire dissolution back", async t => {
  const f = fixture(t); await f.initialize();
  const group = await f.aide.topics.ensure("group");
  const sole = await createChildTopic(f.resources, group, { name: "Sole", reason }, "sole");
  await f.aide.work(group.spec.id).create({ kind: "routine", title: "Pending", instruction: "Check", trigger: { event: "changed", timezone: "UTC", cron: null } });
  const actor = await f.resources.patchStatus(await f.weave(), { review: { kind: "placement", topicUid: group.metadata.uid,
    candidateVersion: candidateVersion(f.refresh(group)) }, execution: execution("weave") });
  const tool = dissolveTopicTool(f.aide.personal.store, () => actor);
  const dissolve = () => tool.execute("exit", { ...inspected(f.refresh(group)), child: inspected(sole), reason });
  await assert.rejects(dissolve(), /still owns Work/);
  assert.deepEqual(f.refresh(sole), sole);
  await f.resources.patchStatus(actor, { execution: null });
  await assert.rejects(dissolve(), /current execution/);
});

test("Weave reviews a burst before two hours once, excluding maintenance from the 24h activity counts", async t => {
  const f = fixture(t); await f.initialize();
  const domain = await ensureSourceTopic(f.resources, "domain", "Domain");
  const source = await ensureSourceTopic(f.resources, "source", "Source");
  const child = await f.resources.replace(source, source.spec, { ...source.status, move: { parentRef: resourceRef(domain) } });
  const advance = deadlineClock(t);
  let reconcile!: (execution: any, owner: any) => Promise<unknown>;
  registerWeave({ ...f.context, controllers: { register(def: any) { reconcile = def.reconcile; } } } as unknown as PluginContext);
  const batches: any[] = [];
  const run = { executionId: "busy", verbs: { async harness(args: any) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "weave", sessionId: "busy" } };
    const batch = JSON.parse(args.prompt.split("\n").at(-1));
    batches.push(batch);
    await f.keep(batch);
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } };
  for (let i = 0; i < 7; i++) await f.input("burst-" + i, "source");
  await f.resources.create(INPUT_TYPE, { name: "internal", spec: {
    origin: "aide:organize", originId: "personal.topic", originRef: resourceRef(child), text: "Review" }, status: { topic: resourceRef(child), assess: {} } });
  await reconcile(run, await f.weave());
  assert.equal(batches.length, 0);
  await f.input("burst-7", "source");
  advance(300_001);
  await reconcile(run, await f.weave());
  assert.equal(batches[0].trigger, "workload");
  assert.equal(batches[0].candidates[0].uid, child.metadata.uid);
  const dir = new NodeDirectory(f.aide.personal.store, "weave", domain);
  const read = (path: string) => JSON.parse(dir.read(path).text);
  assert.equal(read("/topics/Domain").recentSubtreeInputCount, 8);
  assert.equal(read("/topics/Domain/Source").recentInputCount, 8);
  assert.equal(read("/topics/Domain/Source").hasTopicKey, true);
  advance(300_001);
  await reconcile(run, await f.weave());
  assert.equal(batches.length, 1);
  advance(24 * 3600_000);
  assert.equal(read("/topics/Domain").recentSubtreeInputCount, 0);
});
