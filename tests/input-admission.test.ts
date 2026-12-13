import { BATCH_TYPE, type BatchSpec, type BatchStatus } from "../plugins/personal/batch/model.ts";
import { reconcileBatchMember } from "../plugins/personal/input/assignment.ts";
import { prepareInputs } from "../plugins/personal/secretary/batching.ts";
import { topicPolicy } from "../plugins/personal/topic/config.ts";
import { newHarnessError } from "@compforge/aide-plugin";
import { committedStatus } from "./fixtures/resource-write.ts";
import { ROUTE_TYPE, ROUTE_NAME } from "../plugins/personal/route/model.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { PluginContext, ReconcileContext, ResourceClient } from "@compforge/aide-plugin";
import { Controllers } from "../src/runner/controllers.ts";
import type { HostRequest } from "../src/protocol/ipc.ts";
import { registerSecretary } from "../plugins/personal/secretary/reconcile.ts";
import { Aide } from "../src/app.ts";
import { fakeOptions } from "./fake-harness.ts";
import { deliver } from "../plugins/personal/route/delivery.ts";
import { runInput, finalizeExecution } from "../plugins/personal/execution/loop.ts";
import { nextInputs as nextRoleInputs } from "../plugins/personal/execution/input.ts";
import { preparedInputs as nextInputs } from "../plugins/personal/secretary/queue.ts";
import { resourceRef, changeDelivery } from "../plugins/personal/input/state.ts";
import { continueTopicSession, deliverInput } from "./input-state-fixture.ts";
import { reconcileChief } from "../plugins/personal/chief/reconcile.ts";
import type { TopicResource } from "../plugins/personal/topic/model.ts";
import { InputAttention } from "../plugins/personal/input/model.ts";

const logger = { info() {}, warn() {}, error() {}, debug() {} };
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "aide-admission-"));
  const aide = new Aide(home, fakeOptions({ async execute() { throw new Error("Unexpected Work"); } }, home), pino({ level: "silent" }));
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const resources = aide.runtime.plugins.resourceClient("personal");
  const context = { resources, logger, instance: { config: {} } } as unknown as PluginContext;
  const current = (c: TopicResource) => aide.topics.resource(c.spec.id)!;
  const input = async (id: string, topics: TopicResource[], attention = InputAttention.Normal) => {
    const fact = aide.topics.inputStore.submit("fixture", id, { origin: "source", originId: "fixture", text: id, attention });
    await deliver(context, fact, topics.map(c => c.metadata), "Shared material");
    return aide.topics.inputStore.get(id)!;
  };
  const prompts: { id: string; prompt: string }[] = [];
  const execution = (id: string, onPrompt?: () => Promise<void>) => ({ executionId: id, withContext() { return this; }, verbs: { async action() { return { state: "success", value: { streaming: false } }; }, async harness(args: { operation?: string; prompt?: string }) {
    if (args.operation === "create") return { state: "success", value: { outcome: "accepted" }, agent: { harness: "chief", sessionId: `session-${id}` } };
    prompts.push({ id, prompt: args.prompt! }); await onPrompt?.();
    return { state: "success", value: { result: { stopReason: "end_turn" } } };
  } } } as unknown as ReconcileContext);
  return { aide, resources, context, current, input, prompts, execution };
}

/** @case One current Topic rejects fanout without partially routing the Input. */
test("Routing requires one current Topic", async t => {
  const f = fixture(t), a = await f.aide.topics.ensure("a"), b = await f.aide.topics.ensure("b");
  await assert.rejects(f.input("shared", [a, b]), /exactly one/);
  assert.equal(f.aide.topics.inputStore.get("shared")!.status.topic, undefined);
  await f.input("only-a", [a]); await f.input("only-b", [b]);
  await Promise.all([a, b].map(c => reconcileChief(f.context, f.execution(c.spec.id), f.current(c))));
  assert.equal(f.prompts.length, 2);
  assert.equal(f.aide.topics.inputStore.get("only-a")!.status.assess!.retryable, true);
  assert.equal(f.aide.topics.inputStore.get("only-b")!.status.assess!.retryable, true);
});

function mockRunning(f: ReturnType<typeof fixture>, dispatch: (args: unknown) => Promise<unknown>) {
  f.aide.runtime.plugins.listHarnessInvocations = () => ["a", "b", "gate"].map(id => ({ executionId: id, invocationId: `invocation-${id}`, phase: "running" })) as any;
  f.aide.runtime.plugins.executionVerbs = (() => ({ harness: dispatch })) as any;
}
const intake = (c: TopicResource) => ({ controllerName: "secretary", pluginInstanceId: "personal", namespace: c.metadata.namespace, executionId: `intake-${c.spec.id}`, resourceRef: resourceRef(c) });
async function running(f: ReturnType<typeof fixture>, c: TopicResource) {
  return f.resources.patchStatus(f.current(c), { execution: { id: c.spec.id, startedAt: new Date().toISOString() }, agent: { harness: "chief", sessionId: `native-${c.spec.id}` } });
}

/** @case A live Chief takes an Immediate arrival in the first free Secretary slot, even near the end of startup discovery. */
test("Secretary promotes a pending Topic ahead of 500 background checks and steers the current invocation once", async t => {
  const f = fixture(t), root = await f.aide.topics.ensure("a");
  await running(f, root);
  const calls: string[] = [], started: string[] = [];
  mockRunning(f, async args => {
    calls.push((args as { operation: string }).operation);
    return { state: "success", value: { outcome: "accepted" } };
  });
  const blocked = Promise.withResolvers<void>(), full = Promise.withResolvers<void>();
  const scope = intake(root);
  const callHost = async (request: HostRequest) => {
    if (request.method === "controller.scan") return { metadata: {}, items: [
      ...Array.from({ length: 500 }, (_, i) => ({ name: "cold-" + i, namespace: "v1" })),
      resourceRef(root),
    ] };
    if (request.method === "controller.begin") {
      started.push(request.key.resourceId);
      if (request.key.resourceId === root.metadata.name) return { scope, resource: f.current(root), snapshot: {} };
      if (started.length === 4) full.resolve();
      await blocked.promise;
      return;
    }
    if (request.method === "verb.invoke" && request.request.verb === "action" && request.request.name === "submit_topic")
      return { state: "success", value: await f.aide.personal.submitTopic(request.context, request.request.input) };
    if (request.method === "controller.finish") return { deleted: false };
    throw new Error("Unexpected request: " + request.method);
  };
  const runner = new Controllers("personal", f.resources, callHost as <T>(request: HostRequest) => Promise<T>, f.context.logger);
  t.after(() => { blocked.resolve(); runner.close(); });
  const id = "secretary";
  registerSecretary({ ...f.context, controllers: { register: definition => runner.register(id, definition) } });
  await runner.start(id, 4, { initialDelayMs: 1000, maxDelayMs: 1000 });
  await full.promise;
  const input = await f.input("urgent", [root], InputAttention.Immediate);
  await assert.rejects(f.aide.personal.submitTopic({ ...scope, controllerName: "agent" },
    { inputId: "urgent", operation: "steer" }), /Secretary Reconcile/);
  const change = { kind: "status-updated", oldResource: { ...input, status: {} }, resource: input };
  await runner.changed(id, change);
  await runner.changed(id, change);
  blocked.resolve();
  await runner.settled();
  assert.equal(started[4], root.metadata.name);
  assert.equal(started.length, 501);
  assert.deepEqual(calls, ["steer"]);
  assert.equal(f.aide.topics.inputStore.get("urgent")!.status.assess?.executionId, "a");
  assert.equal(f.current(root).status.assignmentRefresh, undefined);
});

/** @case Native steer and followUp must use the Chief execution ID, not the intake Reconcile execution ID. */
test("Steer and followUp racing within Gate dispatch once and retain uncertain delivery evidence on recovery", async t => {
  const f = fixture(t), a = await f.aide.topics.ensure("gate"), b = await f.aide.topics.ensure("b");
  await running(f, a); await f.input("shared", [a], InputAttention.Immediate);
  let count = 0;
  mockRunning(f, async () => { count++; return { state: "success", value: { outcome: "accepted" } }; });
  const results = await Promise.all([f.aide.personal.submitTopic(intake(a), { inputId: "shared", operation: "steer" }),
    f.aide.personal.submitTopic(intake(a), { inputId: "shared", operation: "followUp" })]);
  assert.equal(count, 1); assert.equal(results.filter(r => r.accepted).length, 1);
  const receipt = f.aide.topics.inputStore.get("shared")!.status.assess!;
  assert.ok(receipt.executionId === "gate");
  await f.aide.personal.recoverInterrupted();
  assert.equal(f.aide.topics.inputStore.get("shared")!.status.assess!.executionId, receipt.executionId);
  assert.equal(f.aide.topics.inputStore.get("shared")!.status.assess!.retryable, false);
  for (const c of [a, b]) assert.deepEqual(await nextInputs(f.resources, f.current(c), 8), []);
  assert.equal(count, 1);
});

test("An in-flight initial prompt loses safely to a competing prompt admission", async t => {
  const f = fixture(t), a = await f.aide.topics.ensure("a");
  await f.input("shared", [a]);
  let raced = false;
  const resources: ResourceClient = { ...f.resources, async commit(writes) {
    if (!raced) { raced = true; await runInput(f.context, f.execution("winner"), f.current(a), "chief", "shared", "shared"); }
    return f.resources.commit(writes);
  } };
  await runInput({ ...f.context, resources }, f.execution("loser"), f.current(a), "chief", "shared", "shared");
  assert.equal(f.prompts.length, 1);
  assert.equal(f.aide.topics.inputStore.get("shared")!.status.assess!.executionId, undefined);
  assert.equal(f.aide.topics.inputStore.get("shared")!.status.assess!.retryable, true);
});

for (const outcome of ["rejected", "unknown", "completed"] as const) test(`Chief notification ${outcome} preserves the appropriate admission evidence`, async t => {
  const f = fixture(t), a = await f.aide.topics.ensure("gate"); await running(f, a);
  const fact = await f.input("fact", [a]);
  mockRunning(f, async () => {
    if (outcome === "unknown") throw new Error("transport timed out");
    if (outcome === "completed") await deliverInput(f.resources, f.current(a), "gate", "fact");
    return { state: "success", value: { outcome: "rejected", reason: "not_running" } };
  });
  const submit = f.aide.personal.submitTopic(intake(a), { inputId: "fact", operation: "followUp" });
  if (outcome === "unknown") await assert.rejects(submit, /timed out/); else await submit;
  const receipt = f.aide.topics.inputStore.get("fact")!.status.assess!;
  assert.equal(receipt.executionId, outcome === "rejected" ? undefined : "gate");
  assert.equal((await nextInputs(f.resources, f.current(a), 8)).length, outcome === "rejected" ? 1 : 0);
  if (outcome === "completed") assert.ok(receipt.completedAt);
  if (outcome === "unknown") assert.match(receipt.lastError!, /timed out/);
  await changeDelivery(f.resources, fact, "someone-else", { executionId: undefined });
  assert.deepEqual(f.aide.topics.inputStore.get("fact")!.status.assess, receipt);
});

/** @case Reparented in-flight Input is readable in the new tree but never activates another Chief. */
test("Grouping keeps admission global until interruption releases it; Deferred waits for selection", async t => {
  const f = fixture(t), a = await f.aide.topics.ensure("a"), b = await f.aide.topics.ensure("b");
  await f.input("fact", [a]); const deferred = await f.input("deferred", [b], InputAttention.Deferred);
  assert.equal(deferred.status.assess!.executionId, undefined);
  await runInput(f.context, f.execution("a", async () => {
    const latest = f.current(a);
    await f.resources.replace(latest, latest.spec, { ...latest.status, move: { parentRef: resourceRef(b) } });
    assert.deepEqual((await nextInputs(f.resources, f.current(b), 8)).map(i => i.metadata.name), [], "Unprepared Deferred remains assigned, but not ready");
    assert.ok(f.aide.topics.inputs("b").some(i => i.metadata.name === "fact"));
    throw new Error("connection lost after dispatch");
  }), f.current(a), "chief", "fact", "fact");
  await finalizeExecution(f.context, f.current(a), "a");
  const receipt = f.aide.topics.inputStore.get("fact")!.status.assess!;
  assert.equal(receipt.executionId, undefined); assert.equal(receipt.retryable, true); assert.match(receipt.lastError!, /connection lost/);
  assert.deepEqual(f.aide.topics.inputStore.get("deferred")!.status.assess, { topic: resourceRef(b) });
  const originalList = f.aide.topics.inputStore.list;
  f.aide.topics.inputStore.list = () => { throw new Error("Material lookup must use Topic indexes"); };
  assert.equal(f.aide.topics.inputs("b").length, 2);
  f.aide.topics.inputStore.list = originalList;
});

/** @case Rejection bookkeeping cannot repeatedly wake intake while the same Chief is running. */
test("Only routing and completion wake assessment watchers, not claim or rejection bookkeeping", async t => {
  const { assignmentWatch } = await import("../plugins/personal/input/state.ts");
  const f = fixture(t), a = await f.aide.topics.ensure("a");
  const fact = await f.input("fact", [a]);
  const watch = assignmentWatch("assess", "Topic");
  await running(f, a);
  const claimed = await f.resources.patchStatus(fact, { assess: { executionId: "a", startedAt: new Date().toISOString() } });
  const rejected = await f.resources.patch(claimed, { type: "json", value: [{ op: "replace", path: "/status/assess", value: { topic: resourceRef(a) } }] });
  const completed = await f.resources.patchStatus(rejected, { assess: { completedAt: new Date().toISOString() } });
  assert.deepEqual(await watch.handler.update!({ oldObject: fact, newObject: claimed } as any), []);
  assert.deepEqual(await watch.handler.update!({ oldObject: claimed, newObject: rejected } as any), []);
  assert.deepEqual(await watch.handler.update!({ oldObject: rejected, newObject: completed } as any), [{ name: a.metadata.name, namespace: a.metadata.namespace }]);
  await assert.rejects(f.resources.patch(completed, { type: "json", value: [{ op: "replace", path: "/status/assess", value: {} }] }), /already completed/);
});

/** @case Compaction failure releases the binding and unfinished claim; later admission creates a fresh session. */
for (const closeFails of [false, true]) test(`Compaction failure unbinds Chief and preserves its receipt (close fails: ${closeFails})`, async t => {
  const f = fixture(t), topic = await f.aide.topics.ensure("compaction");
  await f.input("failed", [topic]);
  const calls: { operation: string; sessionId?: string }[] = [];
  const agent = { harness: "chief", sessionId: "old-session" };
  await f.resources.patchStatus(f.current(topic), { agent });
  const execution = { executionId: "failed-run", verbs: { action: continueTopicSession, async harness(args: { operation?: string; sessionId?: string }) {
    calls.push({ operation: args.operation ?? "prompt", sessionId: args.sessionId });
    if (args.operation === "close") {
      assert.equal(f.current(topic).status.agent, undefined);
      assert.equal(f.current(topic).status.execution, null);
      assert.equal(f.aide.topics.inputStore.get("failed")!.status.assess!.lastError, "summary token cap");
      if (closeFails) throw new Error("runtime cleanup unavailable");
      return { state: "success", value: { outcome: "accepted" } };
    }
    // A transport may omit agent; the admitted identity remains known to the caller.
    throw newHarnessError("harness_compaction_failed", "summary token cap");
  } } } as unknown as ReconcileContext;
  assert.equal(await runInput(f.context, execution, f.current(topic), "chief", "failed", "failed"), false);
  assert.deepEqual(calls, [{ operation: "prompt", sessionId: "old-session" }, { operation: "close", sessionId: "old-session" }]);
  const receipt = f.aide.topics.inputStore.get("failed")!.status.assess!;
  assert.deepEqual(receipt.agent, agent);
  assert.equal(receipt.executionId, undefined);
  assert.equal(receipt.retryable, true);
  assert.equal(receipt.lastError, "summary token cap");
  assert.equal(receipt.completedAt, undefined);
  assert.deepEqual(await nextInputs(f.resources, f.current(topic), 8), []);
  assert.equal(f.current(topic).status.lastError, "summary token cap");

  await f.input("fresh", [topic]);
  assert.deepEqual((await nextInputs(f.resources, f.current(topic), 8)).map(i => i.metadata.name), ["fresh"]);
  await runInput(f.context, f.execution("fresh-run", async () => {
    assert.equal(f.current(topic).status.agent?.sessionId, "session-fresh-run");
    await deliverInput(f.resources, f.current(topic), "fresh-run", "fresh");
  }), f.current(topic), "chief", "fresh", "fresh");
  assert.deepEqual(f.aide.topics.inputStore.get("failed")!.status.assess, receipt);
  assert.ok(f.aide.topics.inputStore.get("fresh")!.status.assess?.completedAt);
});

for (const outcome of ["error", "cancelled", "timeout"] as const) test(`${outcome} retains the existing Agent binding`, async t => {
  const f = fixture(t), topic = await f.aide.topics.ensure("retained");
  await f.input("fact", [topic]);
  const agent = { harness: "chief", sessionId: "retained-session" };
  await f.resources.patchStatus(f.current(topic), { agent });
  const execution = { executionId: "run", verbs: { action: continueTopicSession, async harness(args: { operation?: string }) {
    assert.equal(args.operation, undefined);
    if (outcome === "error") throw newHarnessError("harness_execution_failed", "summary token cap", agent);
    return { state: outcome === "cancelled" ? "dismissed" : "timeout", agent };
  } } } as unknown as ReconcileContext;
  await runInput(f.context, execution, f.current(topic), "chief", "fact", "fact");
  assert.deepEqual(f.current(topic).status.agent, agent);
});

for (const race of ["status", "session", "execution"] as const) test(`Compaction cleanup rechecks ${race} after a finalization conflict`, async t => {
  const f = fixture(t), topic = await f.aide.topics.ensure("race");
  const agent = { harness: "chief", sessionId: "old-session" };
  await f.resources.patchStatus(f.current(topic), { agent, execution: { id: "old-run", startedAt: new Date().toISOString() } });
  const owner = f.current(topic);
  let raced = false;
  const resources: ResourceClient = { ...f.resources, async commit(writes) {
    if (!raced && writes.some(write => committedStatus(write)?.execution === null)) {
      raced = true;
      await f.resources.patchStatus(f.current(topic), race === "status" ? { idleReviewCount: 7 }
        : race === "session" ? { agent: { harness: "chief", sessionId: "new-session" } }
        : { execution: { id: "new-run", startedAt: new Date().toISOString() } });
    }
    return f.resources.commit(writes);
  } };
  const released = await finalizeExecution({ ...f.context, resources }, owner, "old-run", "summary token cap",
    newHarnessError("harness_compaction_failed", "summary token cap", agent));
  assert.ok(raced);
  if (race === "status") {
    assert.deepEqual(released, agent);
    assert.equal(f.current(topic).status.agent, undefined);
    assert.equal(f.current(topic).status.idleReviewCount, 7);
  } else {
    assert.equal(released, undefined);
    assert.equal(f.current(topic).status.agent?.sessionId, race === "session" ? "new-session" : "old-session");
    if (race === "execution") assert.equal(f.current(topic).status.execution?.id, "new-run");
  }
});

test("Route compaction failure does not schedule replay of its failed Input", async t => {
  const f = fixture(t);
  const route = await f.resources.create<Record<string, never>, import("../plugins/personal/execution/loop.ts").LoopStatus>(ROUTE_TYPE, { name: ROUTE_NAME, spec: {} });
  f.aide.topics.inputStore.submit("fixture", "route-failed", { origin: "source", originId: "fixture", text: "route-failed" });
  const agent = { harness: "route", sessionId: "route-session" };
  const calls: string[] = [];
  const execution = { executionId: "route-run", verbs: { async harness(args: { operation?: string }) {
    calls.push(args.operation ?? "prompt");
    if (args.operation) return { state: "success", value: { outcome: "accepted" }, agent };
    throw newHarnessError("harness_compaction_failed", "summary token cap", agent);
  } } } as unknown as ReconcileContext;
  await runInput(f.context, execution, route, "route", "route-failed", "route-failed");
  const latest = (await f.resources.get<unknown, import("../plugins/personal/execution/loop.ts").LoopStatus>(resourceRef(route)))!;
  assert.equal(latest.status.agent, undefined);
  assert.deepEqual(calls, ["create", "prompt", "close"]);
  const receipt = f.aide.topics.inputStore.get("route-failed")!.status.route!;
  assert.equal(receipt.lastError, "summary token cap");
  assert.equal(receipt.nextAttemptAt, undefined);
  assert.deepEqual(await nextRoleInputs(f.resources, latest, 8), []);
});

for (const [attention, operation] of [[InputAttention.Normal, "followUp"], [InputAttention.High, "followUp"], [InputAttention.Immediate, "steer"]] as const)
  test(`Running domain Chief admits ${attention} business directly through ${operation}`, async t => {
    const f = fixture(t), root = await f.aide.topics.ensure("a");
    await running(f, root);
    const session = { harness: "chief", sessionId: "native-a" };
    const topicAgent = { ...session, promptTokens: 8192, stowSince: "2026-12-02T09:30:00Z", stowInputId: "pending-stow" };
    await f.resources.patchStatus(f.current(root), {
      execution: { ...f.current(root).status.execution!, inputOrigin: "source" },
      agent: topicAgent,
    });
    await f.input("direct", [root], attention);
    const calls: string[] = [];
    mockRunning(f, async args => {
      calls.push((args as { operation: string }).operation);
      return { state: "success", value: { outcome: "accepted" } };
    });
    const { reconcileSecretary } = await import("../plugins/personal/secretary/reconcile.ts");
    const execution = { verbs: { action: async (_name: string, args: unknown) => ({
      state: "success", value: await f.aide.personal.submitTopic(intake(root), args),
    }) } } as unknown as ReconcileContext;
    await reconcileSecretary(f.context, execution, f.current(root));
    assert.deepEqual(calls, [operation]);
    const receipt = f.aide.topics.inputStore.get("direct")!.status.assess!;
    assert.equal(receipt.executionId, "a");
    assert.deepEqual(receipt.agent, session);
    assert.deepEqual(f.current(root).status.agent, topicAgent);
  });

/** @case Deferred batches drain at a full Input quota without allocating a maintenance or synthetic Input. */
test("Ten deferred Inputs activate one bounded business batch before full-quota maintenance", async t => {
  const f = fixture(t), root = await f.aide.topics.ensure("a");
  for (let i = 0; i < 10; i++) await f.input(`batch-${i}`, [root], InputAttention.Deferred);
  f.aide.topics.inputStore.storage.configure({ kinds: { "aide.dev/Input": { maxCount: 10 } } });
  await prepareInputs(f.context, f.current(root), topicPolicy());
  await reconcileChief(f.context, f.execution("batch"), f.current(root), (await import("../plugins/personal/topic/config.ts")).topicPolicy({ maxUnfiledInput: 1 }));
  assert.equal(f.prompts.length, 1); assert.equal(f.aide.topics.inputStore.list().length, 10);
  assert.doesNotMatch(f.prompts[0]!.prompt, /aide:organize|batchId/);
  const activation = JSON.parse(f.prompts[0]!.prompt.split("Activation: ")[1]!.split("\n")[0]!);
  const [group] = await f.resources.list(BATCH_TYPE);
  assert.deepEqual(activation.inputIds, [group!.metadata.uid]);
  assert.deepEqual(activation.inputs.map((i: { inputId: string }) => i.inputId), activation.inputIds);
  for (const input of f.aide.topics.inputStore.list()) await reconcileBatchMember(f.context, input);
  for (let i = 0; i < 10; i++) {
    const receipt = f.aide.topics.inputStore.get(`batch-${i}`)!.status.assess!;
    assert.equal(receipt.executionId, undefined); assert.equal(receipt.errorAt, undefined, "retryable Batch has no terminal projection");
  }
});

test("Deferred deadline uses oldest creation, independently of review, and queries are bounded", async t => {
  const { preparedIntake } = await import("../plugins/personal/secretary/intake.ts");
  const { topicPolicy } = await import("../plugins/personal/topic/config.ts");
  const f = fixture(t), root = await f.aide.topics.ensure("a");
  const first = await f.input("oldest", [root], InputAttention.Deferred);
  await f.input("later", [root], InputAttention.Deferred);
  const now = Date.parse(first.metadata.creationTimestamp);
  const resources = { ...f.resources, list: async () => { throw new Error("Selection must not list a whole tree"); },
    page: <S, T>(type: import("@compforge/aide-plugin").ResourceType, options: import("@compforge/aide-plugin").ResourcePageOptions) => { assert.ok(options.limit <= 11); return f.resources.page<S, T>(type, options); } };
  assert.equal((await preparedIntake(resources, f.current(root), true)).inputs.length, 0);
  await prepareInputs(f.context, f.current(root), topicPolicy(), now + 600000);
  const ready = await preparedIntake(resources, f.current(root), true);
  assert.equal(ready.inputs.map(i => i.metadata.name).find(id => id === "oldest"), "oldest");
});

test("Deferred batches remain ready until the running Chief finishes", async t => {
  const f = fixture(t), root = await f.aide.topics.ensure("a");
  await running(f, root);
  for (let i = 0; i < 10; i++) await f.input(`batch-${i}`, [root], InputAttention.Deferred);
  await prepareInputs(f.context, f.current(root), topicPolicy());
  const { selectChiefIntake } = await import("../plugins/personal/secretary/intake.ts");
  assert.equal((await selectChiefIntake(f.context, f.current(root))).intake, undefined);
  const [batch] = await f.resources.list<BatchSpec, BatchStatus>(BATCH_TYPE);
  assert.equal(batch!.status.phase, "ready");
  await finalizeExecution(f.context, f.current(root), "a");
  const selected = await selectChiefIntake(f.context, f.current(root));
  assert.equal(selected.intake?.batch?.metadata.uid, batch!.metadata.uid);
  assert.equal(selected.intake?.inputs.length, 10);
});
