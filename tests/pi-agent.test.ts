import { domainWorld } from "../plugins/personal/topic/domain-world.ts";
import type { PiAgentOptions } from "../agents/pi/agent.ts";
import type { ChiefInputBinding } from "../plugins/personal/chief/agent/input-tools.ts";
import { TOPIC_TYPE } from "../plugins/personal/topic/model.ts";
import { replayClock } from "./fixtures/clock.ts";
import { receiveDomain } from "./address-fixture.ts";
import { isRootTopicRef, isDomainTopic } from "../plugins/personal/topic/boundary.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
import { summaryText, prepareSummary } from "../plugins/personal/note/summary.ts";
import { patchSummary } from "./summary-fixture.ts";
import { notes } from "../plugins/personal/note/query.ts";
import { contentVersion } from "../plugins/personal/context-write.ts";
import { ROUTINE_TYPE, type RoutineSpec, type RoutineStatus } from "../plugins/personal/routine/model.ts";
import { workPhase } from "../plugins/personal/work/status.ts";
import { InputAttention } from "../plugins/personal/input/model.ts";
import { inputJob } from "../plugins/personal/observation/job.ts";
import { PiObservations, ObservationConfigSchema } from "../agents/pi/observation.ts";
import { readObservation } from "@compforge/agent-pi/observation";
import { inspect, type ModelCall, type ToolCall } from "@compforge/agent-observation";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import type { ReadBackground } from "../agents/background.ts";
import { SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { ExecutionService } from "../src/host/runtime/execution.ts";
import { PiAdapter } from "../src/host/harness/pi/adapter.ts";
import { createRouteAgent } from "../plugins/personal/route/agent/agent.ts";
import { readRouteInput } from "../plugins/personal/execution/agent/read-input.ts";
import { InputStore } from "../plugins/personal/input/store.ts";
import personalDefinitions from "../plugins/personal/definitions.ts";
import { fixtureAddress } from "./address-fixture.ts";
import { fixtureIncoming } from "./address-fixture.ts";
import { personalAdmission } from "../plugins/personal/admission.ts";
import { OutputStore } from "../plugins/personal/output/store.ts";
import { openPersonCatalog } from "../plugins/personal/person/catalog.ts";
import { LOCAL_ME } from "../plugins/personal/person/model.ts";
import type { Persons } from "../plugins/personal/person/service.ts";
import { Aide } from "../src/app.ts";
import { createResourceClient } from "../src/host/plugin/resource/client.ts";
import { TopicStore } from "./topic-fixture.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { hostname, platform, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import pino from "pino";
import { resolvePiConfig, type PiModelConfigInput, type PiConfig } from "../src/host/harness/pi/config.ts";
import { createPiAgent } from "../agents/pi/agent.ts";
import { createChiefAgent } from "../plugins/personal/chief/agent/agent.ts";
import { WorkService } from "../plugins/personal/work/service.ts";
import { Store } from "../plugins/personal/work/store.ts";
import { HarnessFixtures } from "./harness-fixture.ts";
import { PluginResourceStore } from "../src/host/plugin/resource/store.ts";
import { createHarnessAdapter } from "../src/host/harness/registry.ts";
import type { HarnessEvent, HarnessSessionReference } from "../src/host/harness/adapter.ts";

type Reply = { text: string; chunks?: readonly string[]; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }; stop?: string; thought?: string; pause?: Promise<void> } | { tool: string; args: unknown; pause?: Promise<void> } | { error: true } | { hold: true };

function openFixtureDomain(options: Parameters<typeof domainWorld>[0] & Pick<PiAgentOptions, "cwd" | "config" | "sessionFile"> & { inputBinding?: ChiefInputBinding }) {
  return createChiefAgent(domainWorld(options), options, options.inputBinding);
}

/** @case The root Chief uses its Topic session, discovers an off-page domain by its summary and delegates a Task whose cited result returns to Gate. */
test("Root Chief reads across domains, delegates analysis and resumes after restart", { timeout: 45_000 }, async t => {
  let aide: Aide, phase = 0, gateStep = 0, taskStep = 0, chiefStep = 0;
  let firstUid = "", secondUid = "";
  let domains: string[] = [], selected = "";
  let evidence: { id: string; uid: string; version: string };
  const currentInput = () => aide.topics.inputStore.query("deliveryExecution", aide.topics.resource("gate")!.status.execution!.id)[0]!.metadata.name;
  function lastToolResult(request: Record<string, unknown>) {
    const messages = request.messages as Array<{ role: string; content: unknown }>;
    const last = messages.at(-1)!;
    assert.equal(last.role, "tool");
    return JSON.parse(messageText(last.content));
  }
  const fixture = await setup(t, request => {
    const names = (request.tools as Array<{ function: { name: string } }>).map(t => t.function.name);
    if (names.includes("report_work")) {
      const work = aide.work("first").list()[0]!;
      const ids = aide.topics.inputStore.query("handlePending", work.uid!).map(i => i.metadata.name);
      switch (taskStep++) {
        case 0: return { tool: "read_topic", args: {} };
        case 1: return { tool: "say", args: { text: "跨领域分析结论", respondToInputId: ids[0], notes: [{ uid: evidence.uid, version: evidence.version }] } };
        case 2: return { tool: "report_work", args: { inputIds: ids, report: "Compared domain evidence", action: "done" } };
        default: return { text: "Analysis reported" };
      }
    }
    if (names.includes("upsert_work")) {
      const input = aide.topics.inputStore.list().find(i => i.spec.handoff)!;
      switch (chiefStep++) {
        case 0: return { tool: "upsert_work", args: { kind: "task", title: "Domain analysis", instruction: "Analyze domain evidence and reply to the handoff", trigger: null, inputId: input.metadata.name } };
        default: return { text: "Domain task assigned" };
      }
    }
    for (const name of ["ls_nodes", "find_nodes", "rg_nodes", "stat_node", "read_node", "read_topic", "list_notes", "read_note", "list_work", "read_work", "read_input", "append_input"]) assert.ok(names.includes(name), name);
    for (const name of ["list_topics", "bash", "write", "edit", "upsert_note", "retire_note"]) assert.ok(!names.includes(name), name);
    if (phase === 0) switch (gateStep++) {
      case 0: return { tool: "ls_nodes", args: { path: "/topics", limit: 20 } };
      case 1: {
        const firstPage = lastToolResult(request);
        assert.equal(firstPage.truncated, true);
        assert.ok(firstPage.items.every((e: { name: string }) => !e.name.startsWith("Release engineering")));
        return { tool: "read_topic", args: { uid: firstUid } };
      }
      case 2: return { tool: "read_topic", args: { uid: secondUid } };
      case 3: return { tool: "read_note", args: { noteId: evidence.id } };
      case 4: return { tool: "cite_output", args: { references: [{ kind: "Note", uid: evidence.uid, version: evidence.version }] } };
      default: return { text: "领域 A 已核实事实[ref_0]。" };
    }
    if (phase === 1) switch (gateStep++) {
      case 0: return { tool: "list_work", args: { kind: "task" } };
      case 1: return { tool: "find_nodes", args: { path: "/topics", entryType: "directory", name: "Release engineering*", depth: 1, limit: 100 } };
      case 2: {
        domains = lastToolResult(request).items.map((entry: { path: string }) => entry.path);
        assert.equal(domains.length, 2);
        return { tool: "rg_nodes", args: { path: "/topics", query: "signature verification", glob: ["*/README.md"], depth: 2, limit: 100 } };
      }
      case 3: {
        const matches = lastToolResult(request).items;
        assert.equal(matches.length, 1);
        selected = matches[0].path.slice(0, -"/README.md".length);
        assert.ok(domains.includes(selected));
        return { tool: "read_node", args: { path: selected + "/README.md" } };
      }
      case 4: {
        assert.match(lastToolResult(request).text, /signature verification/);
        return { tool: "stat_node", args: { path: selected } };
      }
      case 5: return { tool: "append_input", args: { topicUid: lastToolResult(request).uid, text: "Analyze current domain evidence", inputId: currentInput() } };
      default: return { text: "已创建分析事项，结果会回到 Gate。" };
    }
    assert.match(JSON.stringify(request.messages), /领域 A 已核实事实/);
    return { text: "继续上次讨论。" };
  });
  const home = join(fixture.config.cwd, "gate-native-home");
  const { ConfigSchema } = await import("../src/config.ts");
  const open = () => new Aide(home, { cwd: fixture.config.cwd, timezone: "UTC", config: ConfigSchema.parse({ plugins: { personal: { weave: { enabled: false } } } }),
    defaultHarnessConfig: { id: "default", harness: "pi" }, createAdapter: (target, ports) => createHarnessAdapter(target, {
      ...ports, targetConfig: { harness: target.harness },
      ...(target.harness === "chief" ? { chiefSession: aide.chiefSession(ports.scope, fixture.config.config) } : {}),
      ...(target.harness === "task" ? { taskSession: aide.taskSession(ports.scope, fixture.config.config) } : {}),
    }) }, pino({ level: "silent" }));
  aide = open();
  try {
    const first = await aide.topics.ensure("first", undefined, "Release engineering verification");
    const second = await aide.topics.ensure("second", undefined, "Release engineering announcements");
    firstUid = first.metadata.uid; secondUid = second.metadata.uid;
    const { writeSummary, summaryReference } = await import("../plugins/personal/note/summary.ts");
    const resources = aide.runtime.plugins.resourceClient("personal");
    for (let i = 0; i < 24; i++) {
      const id = "000-catalog-" + i;
      await resources.create(TOPIC_TYPE, { name: id, spec: { id, parentRef: first.spec.parentRef }, status: { receipts: [] } });
    }
    await writeSummary(resources, second, { text: "Release notes and announcements" });
    const updated = await writeSummary(resources, first, { text: "Domain A verified facts about signature verification", sensitivity: "L1", visibility: "any" });
    evidence = summaryReference(aide.topics.resources, updated)!;
    await aide.receive(fixtureIncoming({ channelId: "web", topicId: "gate", id: "question", text: "@Gate 比较两个领域的进展" }));
    await aide.settled();
    const gate = aide.topics.resource("gate")!;
    assert.equal(gate.status.agent?.harness, "chief"); assert.ok(gate.status.agent?.sessionId);
    assert.ok(aide.topics.inputs("gate")[0]!.status.assess?.completedAt);
    const cited = aide.outputs().find(o => o.text.endsWith("领域 A 已核实事实[ref_0]。"));
    assert.deepEqual(cited?.references?.map(({ kind, uid, version }) => ({ kind, uid, version })),
      [{ kind: "Note", uid: evidence.uid, version: evidence.version }]);
    assert.equal(aide.work("gate").list().length, 0);
    phase = 1; gateStep = 0;
    await aide.receive(fixtureIncoming({ channelId: "web", topicId: "gate", id: "analysis", text: "@Gate 请委托负责 signature verification 的发布工程领域做深入分析" }));
    await aide.settled();
    const handoffs = aide.topics.inputStore.list().filter(input => input.spec.handoff);
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0]!.status.topic?.uid, firstUid);
    assert.ok(handoffs[0]!.status.assess?.completedAt);
    const task = aide.work("first").list()[0]!;
    assert.equal(task.status, "done", JSON.stringify(task));
    const output = aide.outputs().find(o => o.text === "跨领域分析结论");
    assert.ok(output); assert.deepEqual(output.target, { kind: "channel", channelId: "web", endpoint: "gate" });
    assert.equal(summaryText(aide.topics.resources, aide.topics.resource("first")!), "Domain A verified facts about signature verification");
    assert.equal(aide.topics.resource("first")!.status.agent?.harness, "chief");
    assert.equal(aide.work("gate").list().length, 0);
    const session = aide.topics.resource("gate")!.status.agent;
    await aide.close(); aide = open(); phase = 2; gateStep = 0;
    await aide.receive(fixtureIncoming({ channelId: "web", topicId: "gate", id: "followup", text: "@Gate 接着刚才说" }));
    await aide.settled();
    assert.deepEqual(aide.topics.resource("gate")!.status.agent, session);
    assert.ok(aide.outputs().some(o => o.text.includes("继续上次讨论。")), JSON.stringify(aide.outputs()));
  } finally { await aide.close(); }
});

function messageText(content: unknown): string {
  return typeof content === "string" ? content : (content as Array<{ text?: string }>).map(p => p.text ?? "").join("\n");
}

/** @case A natural-language tree request stays at Gate even when both referenced Topics are domains. */
test("Route keeps a tree instruction in Gate and the root Chief groups two Web IDs", { timeout: 30_000 }, async t => {
  let aide: Aide, step = 0, inputId = "";
  const topics: { uid: string; version: string }[] = [];
  const fixture = await setup(t, request => {
    const tools = (request.tools as Array<{ function: { name: string } }>).map(t => t.function.name);
    const messages = request.messages as Array<{ role: string; content: unknown }>;
    if (tools.includes("route_input")) {
      const pending = aide.topics.inputStore.query("routePending", "pending")[0];
      if (!pending) return { text: "Routed" };
      assert.match(JSON.stringify(messages), /Topic tree/);
      inputId = pending.metadata.name;
      return { tool: "route_input", args: { inputId, destination: "fallback", reason: "Me requested a tree change" } };
    }
    assert.ok(tools.includes("group_topics"));
    assert.ok(!tools.includes("upsert_note"));
    if (step++ === 0) return { tool: "read_topic", args: { topicId: "catalog" } };
    const view = JSON.parse(messageText(messages.at(-1)!.content));
    if (step === 4) {
      assert.equal(view.name, "Library");
      return { text: "Grouped under Library" };
    }
    topics.push({ uid: view.uid, version: view.understandingVersion });
    if (step === 2) return { tool: "read_topic", args: { topicId: "loans" } };
    return { tool: "group_topics", args: { inputId, topics, parent: { newDomain: "Library" }, reason: "Shared library administration" } };
  });
  const { ConfigSchema } = await import("../src/config.ts");
  aide = new Aide(join(fixture.config.cwd, "tree"), { cwd: fixture.config.cwd, timezone: "UTC",
    config: ConfigSchema.parse({ plugins: { personal: { weave: { enabled: false } } } }),
    defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      ...(target.harness === "route" ? { routeSession: aide.routeSession(ports.scope, fixture.config.config) } : {}),
      ...(target.harness === "chief" ? { chiefSession: aide.chiefSession(ports.scope, fixture.config.config) } : {}) }) }, pino({ level: "silent" }));
  t.after(() => aide.close());
  await aide.topics.ensure("catalog");
  await aide.topics.ensure("loans");
  await aide.receive(fixtureIncoming({ channelId: "web", topicId: "gate", id: "group", text: "把 topicId=catalog 和 topicId=loans 挂到根下新建的 Library 里" }));
  await aide.settled();
  const parent = aide.topics.resource("catalog")!.status.move!.parentRef;
  assert.equal(aide.topics.byRef(parent)?.spec.name, "Library");
  assert.equal(aide.topics.resource("loans")!.status.move!.parentRef.uid, parent.uid);
  assert.ok(aide.outputs().some(o => o.text.includes("Grouped under Library")));
});

/** @case Route assigns ordinary Gate messages to a Chief, which receives both original Inputs and replies in place. */
test("Route continues a Chief's clone in Gate and returns the verified commit", { timeout: 30_000 }, async t => {
  let aide: Aide, rootUid = "", phase = 0, routeStep = 0, chiefStep = 0, clones = 0, expected = "";
  const fixture = await setup(t, request => {
    const tools = (request.tools as Array<{ function: { name: string } }>).map(t => t.function.name);
    if (tools.includes("route_input")) {
      const pending = aide.topics.inputStore.query("routePending", "pending")[0];
      if (!pending) return { text: "Routed" };
      if (phase && routeStep++ === 0) return { tool: "read_input", args: { inputId: pending.metadata.name } };
      if (phase) assert.ok(JSON.stringify(request.messages).includes("Repository destination?"), "Route can resolve the Chief's question");
      return { tool: "route_input", args: { inputId: pending.metadata.name, destination: { topicUid: rootUid }, reason: "Repository belongs to AS" } };
    }
    assert.ok(!tools.includes("group_topics"));
    assert.ok(tools.includes("bash"), "Only the responsible Chief executes the request");
    if (!phase) return { text: "Repository destination?" };
    if (phase === 2) return { text: "" };
    if (chiefStep++ === 0) {
      clones++;
      return { tool: "bash", args: { command: "git clone -- repo checkout && git -C checkout rev-parse HEAD" } };
    }
    assert.ok(JSON.stringify(request.messages).includes(expected), "Chief received git's actual HEAD");
    return { text: `checkout at ${expected}` };
  });
  const cwd = fixture.config.cwd, repo = join(cwd, "repo");
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "fixture"]);
  expected = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const { ConfigSchema } = await import("../src/config.ts");
  aide = new Aide(join(cwd, "gate-clone-home"), { cwd, config: ConfigSchema.parse({ plugins: { personal: { weave: { enabled: false } } } }),
    timezone: "UTC", defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      ...(target.harness === "route" ? { routeSession: aide.routeSession(ports.scope, fixture.config.config) } : {}),
      ...(target.harness === "chief" ? { chiefSession: aide.chiefSession(ports.scope, fixture.config.config) } : {}) }) }, pino({ level: "silent" }));
  try {
    rootUid = (await aide.topics.ensure("as")).metadata.uid;
    const first = await aide.receive(fixtureIncoming({ channelId: "web", topicId: "gate", id: "clone", text: "Clone repo" }));
    await aide.settled();
    const input = aide.topics.inputStore.get(first.inputId)!;
    assert.equal(aide.topics.resource("gate")!.status.agent, undefined, "domain routing did not wake the root Chief");
    assert.equal(input.status.initialTopic?.uid, aide.topics.resource("gate")!.metadata.uid);
    assert.equal(input.status.topic?.uid, rootUid);
    assert.ok(aide.outputs().some(o => o.text.includes("Repository destination?")));
    phase++;
    await aide.receive(fixtureIncoming({ channelId: "web", topicId: "gate", id: "location", text: "Put it in checkout" }));
    await aide.settled();
    assert.equal(clones, 1);
    assert.equal(execFileSync("git", ["-C", join(cwd, "checkout"), "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), expected);
    const replies = aide.outputs().filter(o => o.text.includes(expected));
    assert.equal(replies.length, 1);
    for (let i = 0; i < 200 && aide.topics.outputStore.get(replies[0]!.id)!.status.phase === "sending"; i++) await Bun.sleep(25);
    assert.equal(aide.topics.outputStore.get(replies[0]!.id)!.status.phase, "delivered");
    assert.equal(aide.topics.outputStore.get(replies[0]!.id)!.spec.conversation!.uid, aide.topics.resource("gate")!.metadata.uid);
    phase++;
    const silent = await aide.receive(fixtureIncoming({ channelId: "web", topicId: "gate", id: "silent", text: "@as 另一个问题" }));
    await aide.settled();
    const source = aide.topics.inputStore.get(silent.inputId)!;
    const failed = () => aide.topics.outputStore.list().find(o => o.spec.inputUids?.[silent.inputId] === source.metadata.uid && o.status.phase === "failed");
    for (let i = 0; i < 200 && !failed(); i++) await Bun.sleep(25);
    assert.match(failed()!.status.lastError!, /without a complete answer/);
    const { followGateHandoff } = await import("../plugins/personal/input/handoff-notice.ts");
    const monitor = { resources: aide.personal.store.client, instance: { config: {} }, logger: { info() {} } } as unknown as import("@compforge/aide-plugin").PluginContext;
    for (let i = 0; i < 2; i++) await followGateHandoff(monitor, source, Date.now() + 86_400_000);
    assert.equal(aide.outputs().filter(o => o.text.includes("答复未确认送达")).length, 1);
  } finally { await aide.close(); }
});

test("Gate keeps a daily Routine and its corrected summary across fresh sessions", { timeout: 30_000 }, async t => {
  let aide: Aide, phase = 0, step = 0, routineId = "", timerStep = 0, freshSummarySeen = false;
  const lesson = "晨报先列出需要 Me 决定的事项。";
  const trigger = { cron: "0 9 * * *", timezone: "Asia/Shanghai", event: null };
  const fixture = await setup(t, request => {
    const names = (request.tools as Array<{ function: { name: string } }>).map(tool => tool.function.name);
    const messages = JSON.stringify(request.messages);
    if (phase === -1) return { text: "Historical Gate answer" };
    if (names.includes("route_input")) {
      const input = aide.topics.inputStore.query("routePending", "pending")[0];
      return input ? { tool: "route_input", args: { inputId: input.metadata.name, destination: "fallback", reason: "Cross-domain daily briefing" } } : { text: "Routed" };
    }
    if (names.includes("report_work")) {
      const routine = aide.work("gate").list()[0]!;
      const inputs = aide.topics.inputStore.query("handlePending", routine.uid!);
      if (phase === 3) {
        switch (timerStep++) {
          case 0: {
            assert.ok(messages.includes("2000-01-01T00:00:00Z"));
            return { tool: "read_topic", args: { uid: aide.topics.resource("domain")!.metadata.uid } };
          }
          case 1: {
            assert.ok(messages.includes("Release 42 is ready"));
            return { tool: "say", args: { text: "Release 42 is ready", to: { me: true } } };
          }
          case 2: return { tool: "report_work", args: { inputIds: [], report: "Read the domain and sent briefing", action: "done" } };
          default: return { text: "Done" };
        }
      }
      return inputs.length ? { tool: "report_work", args: { inputIds: inputs.map(i => i.metadata.name), report: "Updated briefing", action: "done" } } : { text: "Done" };
    }
    const gate = aide.topics.resource("gate")!;
    const inputId = aide.topics.inputStore.query("deliveryExecution", gate.status.execution!.id)[0]!.metadata.name;
    if (phase === 0 && step++ < 2) return { tool: "schedule_routine", args: { inputId, title: "每日简报", instruction: "Read domain progress.", trigger } };
    if (phase === 1 && step++ === 0) return { tool: "update_summary", args: { version: contentVersion(gate), text: summaryText(aide.topics.resources, gate) + " " + lesson } };
    if (phase === 1 && step === 2) return { tool: "schedule_routine", args: { inputId, routineId, title: "每日简报", instruction: lesson, trigger } };
    if (phase === 2) freshSummarySeen = messages.includes(lesson);
    return { text: "已确认。" };
  });
  const home = join(fixture.config.cwd, "gate-world-home");
  const open = () => new Aide(home, { cwd: fixture.config.cwd, timezone: "Asia/Shanghai", agentSession: "continue",
    defaultHarnessConfig: { id: "default", harness: "pi" }, createAdapter: (target, ports) => createHarnessAdapter(target, {
      ...ports, targetConfig: { harness: target.harness },
      ...(target.harness === "chief" ? { chiefSession: aide.chiefSession(ports.scope, fixture.config.config) } : {}),
      ...(target.harness === "route" ? { routeSession: aide.routeSession(ports.scope, fixture.config.config) } : {}),
      ...(target.harness === "routine" ? { routineSession: aide.routineSession(ports.scope, fixture.config.config) } : {}),
    }) }, pino({ level: "silent" }));
  aide = open();
  t.after(async () => { await aide.close(); });
  const domain = await aide.topics.ensure("domain");
  await patchSummary(aide.personal.store.client, domain, { summary: "Release 42 is ready" });
  const ask = async (id: string, text: string) => {
    await aide.receive(fixtureIncoming({ channelId: "web", topicId: "gate", id, text })); await aide.settled();
  };
  await ask("create", "每天九点给我跨领域简报");
  const routines = aide.work("gate").list();
  assert.equal(routines.length, 1);
  routineId = routines[0]!.id;
  assert.deepEqual(routines[0]!.trigger, trigger);
  phase++; step = 0;
  await ask("change", "晨报先写待我决定的事项，以后都这样");
  assert.equal(aide.work("gate").read(routineId).instruction, lesson);
  const original = aide.topics.resource("gate")!;
  assert.ok(summaryText(aide.topics.resources, original).includes(lesson));
  phase = -1;
  const legacy = await createPiAgent({ ...fixture.config, scope: `gate:${original.metadata.uid}` });
  await legacy.prompt("Historical Gate question");
  const legacyId = legacy.sessionId;
  legacy.dispose();
  await aide.personal.store.client.patchStatus(original, { agent: { harness: "gate", sessionId: legacyId } });
  await aide.close(); aide = open(); phase = 2;
  await ask("check", "@Gate 晨报是什么顺序？");
  const resumed = aide.topics.resource("gate")!;
  assert.ok(resumed.status.agent?.sessionId);
  assert.equal(resumed.status.agent.harness, "chief");
  assert.notEqual(resumed.status.agent.sessionId, legacyId);
  const historical = await fixture.observation.read(fixture.config.cwd, fixture.config.config, legacyId, "gate");
  assert.ok(JSON.stringify(historical).includes("Historical Gate answer"));
  assert.ok(freshSummarySeen);
  assert.deepEqual(aide.work("gate").list().map(w => w.id), [routineId]);
  const routine = aide.topics.resources.get<RoutineSpec, RoutineStatus>(ROUTINE_TYPE, routineId);
  await aide.personal.store.client.patchStatus(routine, { nextTriggerAt: "2000-01-01T00:00:00Z" });
  phase = 3;
  await aide.close(); aide = open(); await aide.settled();
  assert.equal(aide.work("gate").read(routineId).lastReport?.text, "Read the domain and sent briefing");
  const briefing = aide.outputs().filter(o => o.text === "Release 42 is ready");
  assert.equal(briefing.length, 1);
  assert.equal(briefing[0]!.status.phase, "delivered");
  assert.equal(aide.work("gate").read(routineId).status, "scheduled");
});

/** Real Pi SDK and HTTP protocol; only the remote model is scripted. No external credentials or network. */
async function setup(t: TestContext, respond: (request: Record<string, unknown>, index: number) => Reply, harness: "pi" | "chief" | "route" = "pi", model: PiModelConfigInput = { provider: "fixture", id: "test-model" }, sharedPersons?: Persons, background?: ReadBackground, captureRequests = false) {
  const root = mkdtempSync(join(tmpdir(), "aide-pi-sdk-"));
  const personFile = join(root, "PERSON.md");
  const requests: Record<string, unknown>[] = [];
  const requestHeaders: IncomingHttpHeaders[] = [];
  const held = new Set<ServerResponse>();
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    try {
      const request = JSON.parse(body) as Record<string, unknown>;
      requests.push(request); requestHeaders.push(req.headers);
      const reply = respond(request, requests.length - 1);
      if ("hold" in reply) { held.add(res); res.on("close", () => held.delete(res)); return; }
      if ("error" in reply) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "scripted model failure" } })); return; }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: unknown, finish_reason: string | null) => res.write(`data: ${JSON.stringify({
        id: `reply-${requests.length}`, object: "chat.completion.chunk", created: 1, model: "test-model",
        choices: [{ index: 0, delta, finish_reason }],
      })}\n\n`);
      if ("thought" in reply) chunk({ role: "assistant", reasoning_content: reply.thought }, null);
      if ("tool" in reply) {
        chunk({ role: "assistant", content: "我来处理。", tool_calls: [{ index: 0,
          id: `tool-${requests.length}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] }, null);
      } else {
        for (const content of reply.chunks ?? [reply.text]) chunk({ role: "assistant", content }, null);
      }
      if ("pause" in reply) await reply.pause;
      chunk({}, "tool" in reply ? "tool_calls" : reply.stop ?? "stop");
      if ("usage" in reply && reply.usage) res.write(`data: ${JSON.stringify({
        id: `reply-${requests.length}`, object: "chat.completion.chunk", created: 1, model: "test-model",
        choices: [], usage: reply.usage,
      })}\n\n`);
      res.end("data: [DONE]\n\n");
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const agentDir = join(root, "pi"); mkdirSync(agentDir);
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "fixture-only", headers: { "x-provider": "snapshot" },
    models: [{ id: "test-model", headers: { "x-model": "snapshot" }, reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 4096 }],
  } } }));
  const sessions = new HarnessFixtures(root);
  const catalog = openPersonCatalog(root, { identities: [LOCAL_ME] }, pino({ level: "silent" }), () => {});
  const persons = sharedPersons ?? catalog.persons;
  await persons.initialize();
  const session = sessions.create({ cwd: root });
  const resources = new PluginResourceStore({ home: session.home, pluginInstanceId: "personal" });
  resources.storage.register("personal", personalDefinitions);
  const store = new Store(resources, createResourceClient(resources, undefined, undefined, personalAdmission(new InputStore(root), new OutputStore(root))), new TopicStore(session));
  const work = new WorkService(store, "me", pino({ level: "silent" }));
  const owner = { ...TOPIC_TYPE, namespace: "v1", name: "fixture", uid: "fixture" } as const;
  const inputs = { cwd: root, agentDir, model, owner };
  const observation = new PiObservations(join(root, "observations"), ObservationConfigSchema.parse({ captureRequests }), pino({ level: "silent" }));
  const config: typeof inputs & { config: PiConfig } = { ...inputs, config: { ...await resolvePiConfig({ ...inputs, ...(harness === "chief" ? { skillPaths: [] } : {}) }), observation } };
  const events: HarnessEvent[] = [];
  const logs: import("../src/host/logging.ts").LogEntry[] = [];
  let binding: HarnessSessionReference | undefined;
  let finished: (() => void) | undefined;
  let native: AgentSession | undefined;
  const adapter = createHarnessAdapter({ id: "assistant", harness }, {
    targetConfig: { harness }, log: entry => logs.push(entry), openApproval: async () => { throw new Error("Unexpected interaction"); },
    piSession: async (input) => (native = await createPiAgent({ ...config, ...input, background })),
    routeSession: (input) => createRouteAgent({ ...config, ...input, owner: { ...owner, kind: "Route" }, background: () => ({ text: () => "" }), port: { async route(value) { return value; }, input() { return {}; } } }),
    chiefSession: (input) => openFixtureDomain({ ...config, ...input, work, persons, background }),
  });
  const eventsOf: import("../src/host/harness/adapter.ts").HarnessEventSink = (event) => {
    events.push(event);
    session.appendEvent({ ...event, source: { type: "harness", harnessName: "assistant" }, harness, harnessName: "assistant", runtimeId: "main" });
    if (event.kind === "state_update" && event.payload.state === "idle") finished?.();
  };
  const reference: import("../src/host/harness/adapter.ts").SessionReferenceSink = value => { binding = value; };
  const open = () => binding
    ? adapter.resume({ cwd: root, sessionId: binding.identity.id }, eventsOf, reference)
    : adapter.create({ cwd: root }, eventsOf, reference);
  let ref = await open();
  assert.equal(adapter.harness, harness);
  assert.equal(ref.harness, harness);
  const sessionFile = (await SessionManager.listAll(join(agentDir, "sessions"))).find(s => s.id === binding!.identity.id)!.path;
  const nativeRoot = join(agentDir, "sessions");
  assert.ok(relative(nativeRoot, sessionFile).length > 0);
  assert.ok(!relative(nativeRoot, sessionFile).startsWith(".."));
  assert.notEqual(dirname(sessionFile), session.dir);
  assert.equal(existsSync(join(root, "pi-sessions")), false);
  assert.equal(existsSync(join(root, "chief-sessions")), false);
  t.after(async () => {
    await adapter.close(ref);
    for (const response of held) response.destroy();
    server.closeAllConnections(); server.close();
    rmSync(root, { recursive: true, force: true });
  });
  async function run(text: string, turnId: string, message?: import("@compforge/aide-plugin").ApplicationMessage) {
    const terminal = new Promise<void>((resolve) => { finished = resolve; });
    const receipt = await adapter.prompt(ref, { invocationId: turnId, messageId: `user-${turnId}`, blocks: [{ type: "text", text, message }] });
    assert.deepEqual(receipt, { accepted: true, effective: "new_turn" });
    await terminal;
    return session.summarizeInvocation(turnId);
  }
  return { work, store, config, observation, session, adapter, events, logs, requests, requestHeaders, run, personFile, persons, native: () => native!, ref: () => ref, binding: () => binding!,
    reopen: async () => { await adapter.close(ref); ref = await open(); return ref; } };
}

/** @case Native admission, provider projection and read-only recovery identify the same delivery. */
for (const operation of ["steer", "followUp"] as const) test(`Pi preserves native Input identity through ${operation} and resume`, { timeout: 20_000 }, async t => {
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const f = await setup(t, (_request, i) => ({ text: "Processed", ...(i === 0 ? { pause } : {}) }));
  const initial = { customType: "aide.input", details: { deliveryId: "first", batchId: "batch", inputs: [{ id: "a" }, { id: "b" }] } };
  const running = f.run("first materials", "run", initial);
  for (let i = 0; i < 200 && !f.requests.length; i++) await Bun.sleep(10);
  assert.equal(f.requests.length, 1);
  const queued = { customType: "aide.input", details: { deliveryId: "later", inputs: [{ id: "c" }] } };
  const receipt = await f.adapter[operation]!(f.ref(), { invocationId: "run", messageId: "later",
    blocks: [{ type: "text", text: "later materials", message: queued }] });
  assert.equal(receipt.accepted, true);
  const applied = () => f.events.filter(e => e.kind === "input_delivery_update" && e.payload.state === "applied");
  assert.equal(applied().length, 0);
  release();
  await running;
  assert.equal(applied().length, 1);
  assert.match(JSON.stringify(f.requests.at(-1)!.messages), /later materials/);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)!.messages), /aide-input:|deliveryId/);
  await f.reopen();
  const view = await f.observation.read(f.config.cwd, f.config.config, f.binding().identity.id);
  const inputs = view.nodes.filter((n): n is import("@compforge/agent-observation").Input => n.kind === "input");
  assert.deepEqual(inputs.flatMap(n => {
    const m = n.content;
    return m && typeof m === "object" && !Array.isArray(m) && m.customType === "aide.input" ? [m.details] : [];
  }), [initial.details, queued.details]);
});

test("Replay loadout rejects an invented call to a disabled native tool", { timeout: 20_000 }, async t => {
  const { restrictSession } = await import("../scripts/lark-replay/run.ts");
  const fixture = await setup(t, (_request, index) => index === 0
    ? { tool: "write", args: { path: "forbidden.txt", content: "must not be written" } }
    : { text: "Denied tool acknowledged" });
  restrictSession(fixture.native());
  await fixture.run("Attempt the disabled tool", "restricted");
  assert.equal(existsSync(join(fixture.config.cwd, "forbidden.txt")), false);
  assert.match(JSON.stringify(fixture.requests.at(-1)!.messages), /not found|not available|Unknown tool/i);
  assert.ok((fixture.requests[0]!.tools as unknown[] | undefined)?.length === 0 || fixture.requests[0]!.tools === undefined);
  writeFileSync(join(fixture.config.cwd, "AGENTS.md"), "ancestor-context-must-not-leak");
  const isolated = await createPiAgent({ ...fixture.config, config: { ...fixture.config.config, loadContextFiles: false } });
  try { assert.doesNotMatch(isolated.systemPrompt, /ancestor-context-must-not-leak/); }
  finally { isolated.dispose(); }
});

test("Replay SDK groups roots and routes subsequent source input to the new root", { timeout: 45_000 }, async t => {
  const { replay } = await import("../scripts/lark-replay/run.ts");
  let pendingRoots: string[] = [];
  let reviewedRoots: { uid: string; version: string }[] = [];
  const fixture = await setup(t, request => {
    const messages = request.messages as Array<{ role: string; content: unknown }>;
    const last = messages.at(-1)!;
    if (JSON.stringify(messages).includes("You are Weave")) {
      if (last.role !== "tool") return { tool: "ls_nodes", args: { path: "/topics" } };
      const value = JSON.parse(messageText(last.content));
      if (value.items?.length >= 2) {
        assert.ok(value.items.every((item: object) => !("version" in item)));
        pendingRoots = value.items.map((item: { segment: string }) => item.segment);
        reviewedRoots = [];
        return { tool: "read_node", args: { path: "/topics/" + pendingRoots.shift()! } };
      }
      if (value.ref && value.contentVersion) {
        if (!JSON.parse(value.text).default) reviewedRoots.push({ uid: value.ref.uid, version: value.contentVersion });
        if (pendingRoots.length) return { tool: "read_node", args: { path: "/topics/" + pendingRoots.shift()! } };
        return { tool: "group_topics", args: {
          topics: reviewedRoots.map(t => ({ ...t, reason: "Both sources describe startup latency" })), name: "Related fixture evidence", summary: "Both source observations retained",
        } };
      }
      return { text: "Finished organizing" };
    }
    if (last.role === "tool") return { text: "Handled internally" };
    const activation = messageText(last.content).split("Activation: ").at(-1)?.split("\n")[0];
    if (!activation) throw new Error("No replay Input activation");
    return { text: "Received." };
  });
  const { UsageStore } = await import("../plugins/personal/observation/usage-store.ts");
  const { usageReport } = await import("../plugins/personal/observation/usage.ts");
  const usageStore = new UsageStore(join(fixture.config.cwd, "weave-usage.sqlite"));
  t.after(() => usageStore.close());
  const directory = join(fixture.config.cwd, "replay-sdk"); mkdirSync(directory); mkdirSync(join(directory, "workspace"));
  const start = "2026-10-19T00:00:00.000Z", end = "2026-10-19T01:00:00.000Z";
  await replay({ version: 1, collectedAt: end, start, end, identity: { accountId: "cli_test", userId: "ou_me" }, meIds: ["ou_me"],
    messages: ["first", "second", "later"].map((id, n) => ({ id, chatId: n === 1 ? "oc_b" : "oc_a", content: id,
      createdAt: `2026-10-19T00:${String((n + 1) * 10).padStart(2, "0")}:00.000Z`, sender: { id: "ou_peer", type: "user" }, mentions: [], deleted: false })),
    directIds: ["first", "second", "later"], groupIds: [],
    coverage: [
      ...["direct", "group", "sent"].map(operation => ({ operation: operation as "direct" | "group" | "sent", key: "", start, end, complete: true, pages: 1 })),
      ...["oc_a", "oc_b"].map(key => ({ operation: "history" as const, key, start: "2026-10-18T23:55:00.000Z", end, complete: true, pages: 1 })),
    ],
  }, { directory, weave: true, maxDomains: 1, batchSize: 1, timeoutMs: 180_000, revision: "fixture", datasetHash: "fixture",
    model: { ...fixture.config.config, observeEntry: usageStore.record.bind(usageStore) } }, replayClock());
  const result = JSON.parse(readFileSync(join(directory, "result.json"), "utf8"));
  const subjects = result.topics.filter((topic: import("../plugins/personal/topic/model.ts").TopicSpec) => !topic.default);
  assert.equal(subjects.length, 3);
  const root = subjects.find((topic: import("../plugins/personal/topic/model.ts").TopicSpec) => isRootTopicRef(topic.parentRef));
  const later = result.inputs.find((input: any) => input.input.spec.observation?.message?.id === "later").input;
  assert.notEqual(later.status.route.result.topics[0].uid, root.uid);
  assert.equal(later.status.assess.topic.uid, root.uid);
  assert.ok(result.usage.chief.calls > 0); assert.ok(result.usage.weave.calls > 0);
  const changes = usageReport(usageStore, { window: "24h", role: "weave" }).weaveChanges!;
  assert.deepEqual(changes.map(change => change.action), ["group"]);
  const moves = changes[0]!.decisions;
  assert.equal(moves.length, 2);
  assert.ok(moves.every(decision => decision.action === "group" && decision.parent.id === root.id && decision.parent.name === "Related fixture evidence"));
  assert.deepEqual(moves.map(decision => decision.topic.id).sort(), subjects.filter((subject: { id: string }) => subject.id !== root.id)
    .map((subject: { id: string }) => subject.id).sort());
  assert.equal(result.protocolFixture, false);
  assert.equal(result.state, "completed");
});

/** @case Native request wiring keeps all Personal roles separate from Me; scripted replies do not prove semantic compliance. */
test("Personal SDK requests carry assistant policy and refresh human identity independently of agent roles", { timeout: 30_000 }, async t => {
  const { identityBackground } = await import("../plugins/personal/execution/agent/identity.ts");
  const { createTaskAgent } = await import("../plugins/personal/task/agent/agent.ts");
  const { createRoutineAgent } = await import("../plugins/personal/routine/agent/agent.ts");
  const { createWeaveAgent } = await import("../plugins/personal/weave/agent/agent.ts");
  const fixture = await setup(t, () => ({ text: "protocol fixture" }), "chief");
  await fixture.run("Direct request to Aide", "identity-chief");
  const chiefRequest = JSON.stringify(fixture.requests.at(-1)!.messages);
  assert.match(chiefRequest, /Human|human served by Aide/);
  assert.match(chiefRequest, /\\"provider\\":\\"web\\"/);
  const background = identityBackground(fixture.persons, () => ({ text: () => "current-resource-marker" }));
  for (const create of [createTaskAgent, createRoutineAgent,
    (options: Parameters<typeof createTaskAgent>[0]) => createWeaveAgent({ ...options, scope: "identity-weave", tools: [] }),
    (options: Parameters<typeof createTaskAgent>[0]) => createRouteAgent({ ...options, port: { route: async value => value, input: () => [] } }),
  ]) {
    const agent = await create({ ...fixture.config, background });
    try {
      await agent.prompt("Inspect the supplied context only");
      const request = JSON.stringify(fixture.requests.at(-1)!.messages);
      assert.match(request, /independent assistant serving Me/);
      assert.match(request, /Aide's proposal is not Me's preference/);
      assert.match(request, /current-resource-marker/);
      assert.match(request, /Human served by Aide, not the assistant/);
      assert.match(request, /\\"provider\\":\\"web\\"/);
    } finally { agent.dispose(); }
  }
  const me = (await fixture.persons.findIdentity(LOCAL_ME))!;
  const before = await background();
  await fixture.persons.edit(me.metadata.name, me.metadata.uid, me.metadata.resourceVersion, { ...me.spec, name: "Updated human" });
  assert.doesNotMatch(before.text(), /Updated human/);
  assert.match((await background()).text(), /Updated human/);
});

test("Pi streams thought and answer before completion without duplicating the final text", { timeout: 20_000 }, async (t) => {
  let release!: () => void;
  const pause = new Promise<void>((resolve) => { release = resolve; });
  t.after(() => release());
  const fixture = await setup(t, () => ({ text: "逐步出现的回复", thought: "先查看现有资料", pause }));
  const running = fixture.run("检查流式输出", "streaming");
  try {
    for (let i = 0; i < 200 && !fixture.events.some((event) => event.kind === "agent_message_chunk"); i++) await Bun.sleep(10);
    assert.ok(fixture.events.some((event) => event.kind === "agent_message_chunk"));
    assert.ok(fixture.events.some((event) => event.kind === "agent_thought_chunk"));
    assert.ok(!fixture.events.some((event) => event.kind === "state_update" && event.payload.state === "idle"));
  } finally { release(); }
  assert.equal((await running).finalText, "逐步出现的回复");
  const outputs = [...fixture.session.projection.messages.values()].filter((message) => message.kind === "output");
  assert.equal(outputs.filter((message) => message.role === "agent").length, 1);
  assert.equal(outputs.filter((message) => message.role === "thought").length, 1);
});

/** @case Native diagnostics are opt-in and do not duplicate cumulative Pi snapshots or alter delivery. */
test("Pi streams the same long reply with native diagnostics disabled or enabled", { timeout: 20_000 }, async t => {
  const chunks = Array.from({ length: 300 }, (_, i) => `Part ${i} of the model response.\n`);
  const answer = chunks.join("");
  const fixture = await setup(t, () => ({ text: answer, chunks }));
  const target = { id: "fixture", harness: "pi" as const };
  for (const traceNativeEvents of [undefined, true]) {
    const home = join(fixture.config.cwd, traceNativeEvents ? "trace-on" : "trace-default");
    const service = new ExecutionService(home, {
      cwd: fixture.config.cwd, defaultHarness: target.id, harnesses: [target], resolveHarness: () => target, traceNativeEvents,
      createAdapter(configuration, ports) {
        assert.equal(typeof ports.nativeEvent, traceNativeEvents ? "function" : "undefined");
        return createHarnessAdapter(configuration, { ...ports, targetConfig: { harness: "pi" }, piConfig: fixture.config.config });
      },
    });
    const observed: string[] = [];
    let final: unknown;
    service.subscribeEvents(event => {
      if (event.kind === "agent_message_chunk") {
        const content = event.payload.content;
        if (content.type === "text" && typeof content.text === "string") observed.push(content.text);
      }
      if (event.kind === "agent_message" && event.payload.phase === "final") final = event.payload.content;
    });
    try {
      const result = await service.invoke({ pluginInstanceId: "fixture", namespace: "v1", executionId: "long-reply" }, {
        verb: "harness", input: { title: "Long reply", prompt: "Stream an answer", timeoutMs: 5000 },
      });
      assert.equal(result.state, "success");
      assert.ok(result.agent?.sessionId);
    } finally {
      await service.close();
    }
    assert.deepEqual(observed, chunks);
    assert.deepEqual(final, [{ type: "text", text: answer }]);
    const path = join(home, "harness-native.jsonl");
    if (!traceNativeEvents) {
      assert.equal(existsSync(path), false);
      continue;
    }
    const raw = readFileSync(path, "utf8");
    const events = raw.trim().split("\n").map(line => JSON.parse(line));
    const updates = events.filter(e => e.message === "message_update");
    const deltas = updates.map(e => e.attributes.payload).filter(e => e.type === "text_delta");
    assert.deepEqual(deltas.map(e => e.delta), chunks);
    assert.ok(updates.every(e => e.invocationId && e.attributes.runtimeId));
    assert.ok(updates.every(e => {
      const { payload } = e.attributes;
      return !("message" in payload || "partial" in payload || "content" in payload);
    }));
    assert.equal(events.filter(e => e.message === "message_end" && e.attributes.payload.message.role === "assistant").length, 1);
    assert.ok(raw.length < 500 * 1024, "trace grows with deltas, not with the sum of snapshots");
  }
});

test("Pi answers directly without work and resumes its native history", { timeout: 20_000 }, async (t) => {
  const fixture = await setup(t, () => ({ text: "你好，有什么可以帮你？" }));
  assert.equal(existsSync(fixture.personFile), false, "Generic Pi does not create a person profile");
  const emptyId = fixture.binding().identity.id;
  assert.equal((await fixture.reopen()).resumed, true);
  assert.equal(fixture.binding().identity.id, emptyId);
  const summary = await fixture.run("你好", "greeting");

  assert.equal(summary.finalText, "你好，有什么可以帮你？");
  assert.equal(fixture.requestHeaders[0]!["x-provider"], "snapshot");
  assert.equal(fixture.requestHeaders[0]!["x-model"], "snapshot");
  assert.equal(summary.stopReason, "end_turn");
  const definitions = fixture.requests[0]!.tools as { function: { name: string } }[];
  const names = definitions.map((tool) => tool.function.name);
  assert.ok(names.includes("read") && names.includes("bash"));
  assert.ok(!names.some((name) => name.endsWith("_work") || ["ask", "confirm", "list_connectors"].includes(name)));
  assert.doesNotMatch(JSON.stringify(fixture.requests[0]!.messages), /You are Chief|Work tools/);
  assert.ok(!definitions.some((tool) => tool.function.name === "memory_add"));
  assert.deepEqual(fixture.work.list(), []);
  assert.equal((await fixture.run("谢谢", "same-session")).stopReason, "end_turn");
  const identity = fixture.binding().identity.id;
  assert.equal((await fixture.reopen()).resumed, true);
  await fixture.run("刚才说了什么？", "followup");
  assert.equal(fixture.binding().identity.id, identity);
  assert.match(JSON.stringify(fixture.requests[1]!.messages), /你好/);
  const data = { sessionFile: (await SessionManager.listAll(join(fixture.config.agentDir, "sessions"))).find(s => s.id === fixture.binding().identity.id)!.path };
  await assert.rejects(openFixtureDomain({ ...fixture.config, sessionFile: data.sessionFile, work: fixture.work }), /does not belong/);
  await assert.rejects(createPiAgent({ ...fixture.config, sessionFile: join(fixture.config.agentDir, "sessions", "missing.jsonl") }), /missing/);
});

test("Chief loads declared skills and excludes ambient Pi skills and packages", { timeout: 20_000 }, async (t) => {
  const fixture = await setup(t, () => ({ text: "configured skill available" }), "chief");
  const declared = join(fixture.config.cwd, "declared", "env-check");
  const ambient = join(fixture.config.agentDir, "skills", "ambient");
  for (const [path, name] of [[declared, "env-check"], [ambient, "ambient"]] as const) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} capability marker.\n---\nFull skill body stays on disk.\n`);
  }
  // This missing Git package would cause Pi's normal loader to attempt installation.
  writeFileSync(join(fixture.config.agentDir, "settings.json"), JSON.stringify({
    packages: ["git:example.invalid/unwanted/package"], defaultProvider: "unconfigured-default", defaultModel: "wrong-model",
  }));
  const agent = await openFixtureDomain({ ...fixture.config, work: fixture.work, config: await resolvePiConfig({ ...fixture.config, skillPaths: [declared] }) });
  try {
    await agent.bindExtensions({ mode: "rpc" });
    assert.match(agent.systemPrompt, /You are Chief/);
    const runtime = JSON.parse(agent.systemPrompt.match(/Aide runtime host: (.+)/)![1]!);
    assert.equal(runtime.os, platform() === "darwin" ? "macos" : platform());
    if (hostname()) assert.equal(runtime.hostname, hostname());
    assert.equal(agent.model?.provider, "fixture");
    assert.equal(agent.model?.id, "test-model");
    assert.match(agent.systemPrompt, /env-check capability marker/);
    assert.doesNotMatch(agent.systemPrompt, /ambient capability marker|Full skill body stays on disk/);
    await agent.prompt("Verify configured capability.");
    assert.match(JSON.stringify(fixture.requests.at(-1)!.messages), /env-check capability marker/);
  } finally { await agent.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); agent.dispose(); }
  const empty = await openFixtureDomain({ ...fixture.config, work: fixture.work });
  try { assert.doesNotMatch(empty.systemPrompt, /ambient capability marker|env-check capability marker/); }
  finally { await empty.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); empty.dispose(); }
});

/** @case Domain Chief follows the Work preview into a child Topic and attaches evidence to its existing responsibility. */
test("Domain Chief reuses off-page Work across child Topics", { timeout: 30_000 }, async t => {
  const { Background } = await import("../plugins/personal/chief/agent/background.ts");
  const { TASK_TYPE } = await import("../plugins/personal/task/model.ts");
  const log = pino({ level: "silent" });
  let background: ReadBackground, sought = "", inputId = "", selected = "";
  const fixture = await setup(t, (request, round) => {
    const messages = (request.messages as Array<{ content: unknown }>).map(m => messageText(m.content));
    if (round === 0) {
      const initial = messages.find(m => m.includes("<work>"))!;
      const page = JSON.parse(initial.split("<work>")[1]!.split("</work>")[0]!.trim().split("\n").at(-1)!);
      assert.equal(page.items.length, 20);
      assert.ok(page.continue && page.items.every((w: { title: string }) => w.title !== sought));
      return { tool: "list_work", args: { continue: page.continue } };
    }
    const result = JSON.parse(messages.at(-1)!);
    if (round === 1) {
      const matches = result.items.filter((w: { title: string }) => w.title === sought);
      assert.equal(matches.length, 1);
      assert.equal(result.continue, null);
      selected = matches[0].id;
      return { tool: "read_work", args: { id: selected } };
    }
    if (round === 2) {
      assert.equal(result.id, selected);
      return { tool: "append_input", args: { workId: selected, input: { id: inputId } } };
    }
    assert.equal(result.inputId, inputId);
    return { text: "Evidence attached to existing work." };
  }, "chief", undefined, undefined, () => background());
  const { store } = fixture;
  const root = await store.topics.ensure("me");
  background = () => new Background(store, store.topics.resource("me"));
  const services = [];
  for (const id of ["alpha", "beta"]) {
    const child = await store.topics.ensure(id);
    await store.client.replace(child, child.spec, { ...child.status, move: { parentRef: resourceRef(root) } });
    services.push(new WorkService(store, id, log));
  }
  const seeded = [];
  for (let i = 0; i < 25; i++) {
    const title = "Inspect sensor " + i;
    const work = await services[i % 2]!.create(i % 2
      ? { kind: "task", title, instruction: title, trigger: null }
      : { kind: "routine", title, instruction: title, trigger: { cron: null, timezone: "UTC", event: "inspection" } });
    const resource = store.resources.get(work.kind === "task" ? TASK_TYPE : ROUTINE_TYPE, work.id);
    await patchSummary(store.client, resource, { summary: "Responsibility for " + title });
    seeded.push(work);
  }
  await store.client.patchStatus(root, { execution: { id: "fixture", startedAt: new Date().toISOString() } });
  const matter = await fixture.work.create({ kind: "ongoing", title: "Await delivery" }, (await fixture.work.createInput("Track delivery")).inputId);
  const target = seeded.sort((a, b) => a.uid!.localeCompare(b.uid!))[22]!;
  sought = target.title;
  await new WorkService(store, "adjacent", log).create({ kind: "task", title: sought, instruction: "Another domain", trigger: null });

  // Observe storage reads, not just the number of entries rendered in the prompt.
  const pageRead = store.resources.page.bind(store.resources), summaryReads: string[] = [], recentReads: string[] = [];
  store.resources.page = (type, options) => {
    const index = options?.matchIndex;
    if (type.kind === "Note" && index?.name === "summaryOf") summaryReads.push(index.value);
    if (type.kind === "Note" && index?.name === "recentSubject") recentReads.push(index.value);
    return pageRead(type, options) as never;
  };
  const db = store.resources.storage.db, prepare = db.prepare.bind(db);
  let noteDirectories = 0;
  const queries = t.mock.method(db, "prepare", (sql: string) => {
    if (sql.includes("FROM resource_ordered_indexes WHERE scope = 'personal'") && sql.includes("kind = 'Note'")) noteDirectories++;
    return prepare(sql);
  });
  const first = fixture.work.listPage({});
  queries.mock.restore();
  store.resources.page = pageRead;
  assert.equal(noteDirectories, 0);
  const firstDelegated = first.items.filter(w => w.kind !== "ongoing").map(w => w.uid);
  assert.deepEqual(summaryReads, firstDelegated);
  assert.deepEqual(recentReads, []);
  assert.ok(first.continue);
  assert.throws(() => fixture.work.listPage({ kind: "task", continue: first.continue! }), /cursor/i);
  assert.throws(() => new WorkService(store, "adjacent", log).listPage({ continue: first.continue! }), /cursor/i);
  const remaining = fixture.work.listPage({ continue: first.continue });
  assert.deepEqual([...first.items, ...remaining.items].map(w => w.uid).sort(), [...seeded.map(w => w.uid!), matter.uid].sort());
  inputId = (await fixture.work.createInput("New evidence for " + sought)).inputId;
  const run = await fixture.run("File this evidence under the existing responsibility for " + sought, "work-pagination");
  assert.equal(run.finalText, "Evidence attached to existing work.");
  assert.equal(selected, target.id);
  assert.equal(store.topics.inputStore.get(inputId)?.status.handle?.[target.uid!]?.resource.uid, target.uid);
  assert.equal(fixture.work.listItems().length, seeded.length + 1);

  const child = store.topics.resource(target.topicId)!, adjacent = store.topics.resource("adjacent")!;
  await store.client.replace(child, child.spec, { ...child.status, move: { parentRef: resourceRef(adjacent) } });
  const afterMove = fixture.work.listPage({ continue: first.continue });
  assert.ok(afterMove.items.every(w => w.topicId !== child.spec.id));
  await assert.rejects(fixture.work.readItem(target.id), /Unknown work/);
});

test("Chief executes Work and independent Input tools through the SDK and keeps commentary out of finalText", { timeout: 30_000 }, async (t) => {
  let id = "", routineId = "", inputId = "";
  const fixture = await setup(t, (request, index) => {
    if (index === 0) return { tool: "create_input", args: { text: "检查 aide" } };
    const lastInputId = () => JSON.parse(messageText((request.messages as Array<{ content: unknown }>).at(-1)!.content)).inputId;
    if (index === 1) {
      inputId = lastInputId();
      assert.ok(inputId);
    }
    const works = fixture.work.list();
    const work = works.find((item) => item.kind === "task");
    const routine = works.find((item) => item.kind === "routine");
    if (work) id = work.id;
    if (routine) routineId = routine.id;
    switch (index - 1) {
      case 0: return { tool: "upsert_work", args: { kind: "task", title: "检查仓库", instruction: "检查 aide", trigger: null, inputId } };
      case 1: return { tool: "list_work", args: {} };
      case 2: return { tool: "read_work", args: { id } };
      case 3: return { tool: "append_input", args: { workId: id, input: { id: "pause-aide", text: "暂停" }, action: "pause" } };
      case 4: assert.equal(work?.status, "ready"); return { tool: "upsert_work", args: {
        kind: "routine", title: "定期检查仓库", instruction: "检查 aide", trigger: { cron: "0 9 * * *", timezone: "UTC", event: null },
      } };
      case 5: assert.notEqual(id, routineId); return { tool: "create_input", args: { text: "修改名称" } };
      case 6: return { tool: "append_input", args: { workId: routineId, input: { id: lastInputId() },
        action: "update", changes: { title: "每天检查仓库" } } };
      case 7: assert.equal(routine?.title, "定期检查仓库"); return { tool: "delete_work", args: { id, revision: 1 } };
      case 8: return { tool: "delete_work", args: { id: routineId, revision: 1 } };
      default: return { text: "已完成创建、查询、更新和删除。" };
    }
  }, "chief");
  const summary = await fixture.run("验证 Work 的增删改查", "crud");
  assert.equal(summary.stopReason, "end_turn");
  assert.equal(summary.finalText, "已完成创建、查询、更新和删除。");
  assert.match(summary.agentText!, /我来处理/);
  assert.deepEqual(summary.toolCalls.map((tool) => tool.status), Array(10).fill("completed"));
  assert.deepEqual(fixture.work.list(), []);
  assert.equal(fixture.events.filter((event) => event.kind === "state_update").length, 1);
  assert.equal((await fixture.reopen()).resumed, true);
  assert.equal((await fixture.run("继续聊天", "chief-resumed")).stopReason, "end_turn");
  const sessionFile = (await SessionManager.listAll(join(fixture.config.agentDir, "sessions"))).find(s => s.id === fixture.binding().identity.id)!.path;
  await assert.rejects(createPiAgent({ ...fixture.config, sessionFile }), /does not belong/);
  await assert.rejects(openFixtureDomain({ ...fixture.config, sessionFile,
    owner: { ...fixture.config.owner, uid: "another-resource" }, work: { ...fixture.work, topicId: "another" } as WorkService }), /does not belong/);
});

test("Pi model failure and cancellation settle once, without a successful final answer", { timeout: 30_000 }, async (t) => {
  let reached!: () => void;
  const pending = new Promise<void>((resolve) => { reached = resolve; });
  const fixture = await setup(t, (_request, index) => {
    if (index === 0) return { error: true };
    reached(); return { hold: true };
  });
  const failed = await fixture.run("失败测试", "failed");
  assert.equal(failed.stopReason, "error");
  assert.equal(failed.finalText, undefined);
  const running = fixture.run("取消测试", "cancelled");
  await pending;
  const rejected = await fixture.adapter.prompt(fixture.ref(), { invocationId: "other", messageId: "other", blocks: [{ type: "text", text: "busy" }] });
  assert.equal(rejected.effective, "rejected");
  await fixture.adapter.abort(fixture.ref());
  const cancelled = await running;
  assert.equal(cancelled.stopReason, "cancelled");
  assert.equal(cancelled.finalText, undefined);
  assert.equal(fixture.events.filter((event) => event.kind === "state_update").length, 2);
});

test("Pi refuses unsupported input before admission and does not promote truncated text to final", { timeout: 20_000 }, async (t) => {
  const fixture = await setup(t, () => ({ text: "未完成的回答", stop: "length" }));
  await assert.rejects(fixture.adapter.prompt(fixture.ref(), { invocationId: "image", messageId: "image",
    blocks: [{ type: "image", data: "AA==", mimeType: "image/png" }] }), /does not support/);
  assert.equal(fixture.requests.length, 0);
  assert.equal(fixture.events.length, 0);
  const summary = await fixture.run("回答被截断", "truncated");
  assert.equal(summary.stopReason, "error");
  assert.equal(summary.finalText, undefined);
  assert.match(summary.agentText!, /未完成的回答/);
});

test("Pi requires startup configuration and Chief requires its bound factory", async (t) => {
  const fixture = await setup(t, () => ({ text: "ready" }));
  const ports = { openApproval: async () => { throw new Error("Unexpected interaction"); } };
  assert.equal(createHarnessAdapter({ id: "plain", harness: "pi" }, { ...ports, targetConfig: { harness: "pi" }, piConfig: fixture.config.config }).harness, "pi");
  assert.throws(() => createHarnessAdapter({ id: "plain", harness: "pi" }, { ...ports, targetConfig: { harness: "pi" } }), /startup-resolved/);
  assert.throws(() => createHarnessAdapter({ id: "chief", harness: "chief" }, {
    ...ports, targetConfig: { harness: "chief" },
  }), /Chief agent factory/);
});

// @case session_native_resume: isolated sessions survive restart and reuse Pi history; cwd changes reset only native bindings.
test("Aide isolates continuous native contexts across topics, restart and recreation", { timeout: 30_000 }, async (t) => {
  const fixture = await setup(t, (request, index) => {
    const messages = request.messages as Array<{role: string; content: unknown}>;
    const activation = messageText(messages.findLast(m => m.role === "user")!.content).split("Activation: ").at(-1)!.split("\n")[0]!;
    const inputId = JSON.parse(activation).inputId;
    return { text: `native-response-${index}` };
  });
  const home = join(fixture.config.cwd, "aide");
  const log = pino({ level: "silent" });
  let aide: Aide;
  const open = (cwd = fixture.config.cwd) => new Aide(home, { cwd, timezone: "UTC", defaultHarnessConfig: { id: "default", harness: "pi" }, createAdapter: (target, ports) =>
    createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      chiefSession: aide.chiefSession(ports.scope, fixture.config.config) }) }, log);
  const send = async (sessionId: string, topicId: string, id: string) => {
    await receiveDomain(aide, fixtureIncoming({ channelId: "web",  topicId, id, text: `question-${id}` })); await aide.settled();
    assert.equal(aide.personal.topics.inputs().at(-1)!.consumption.phase, "done");
  };
  const binding = (_sessionId: string, topicId: string) => aide.personal.topics.resource(topicId)!.status.agent!.sessionId!;

  aide = open();
  try {
    assert.equal(aide.runtime.plugins.listInstances().length, 1);
    await send("lark:app:group-a", "lark:app:group-a", "a1");
    const original = binding("lark:app:group-a", "lark:app:group-a");
    await send("lark:app:group-a", "lark:app:group-a", "a2");
    assert.equal(binding("lark:app:group-a", "lark:app:group-a"), original);
    assert.match(JSON.stringify(fixture.requests[1]), /native-response-0/);
    await send("lark:app:group-b", "lark:app:group-b", "b1");
    assert.notEqual(binding("lark:app:group-b", "lark:app:group-b"), original);
    assert.doesNotMatch(JSON.stringify(fixture.requests[2]), /question-a1|native-response-0/);
    await aide.close();
    aide = open(); await aide.start();
    assert.equal(aide.runtime.plugins.listInstances().length, 1);
    await send("lark:app:group-a", "lark:app:group-a", "a3");
    assert.equal(binding("lark:app:group-a", "lark:app:group-a"), original);
    assert.match(JSON.stringify(fixture.requests[3]), /native-response-1/);
    assert.doesNotMatch(JSON.stringify(fixture.requests[3]), /question-b1/);
    assert.equal(aide.outputs().filter((message) => message.topicId === "lark:app:group-a").length, 3);
    await aide.close();
    aide = open(); await aide.start();
    await send("lark:app:group-a", "lark:app:group-a", "a4");
    const beforeDelete = binding("lark:app:group-a", "lark:app:group-a");
    const topic = aide.personal.topics.get("lark:app:group-a")!;
    assert.deepEqual(await aide.deleteTopic(topic.id, topic.revision, aide.personal.topics.resource(topic.id)!.metadata.uid), { deleted: true });
    await aide.settled();
    await send("lark:app:group-a", "lark:app:group-a", "a5");
    assert.notEqual(binding("lark:app:group-a", "lark:app:group-a"), beforeDelete);
    assert.doesNotMatch(JSON.stringify(fixture.requests.at(-1)), /question-a[1-4]|native-response-[0-4]/);
    await aide.close();
    aide = open(); await aide.start();
    await send("lark:app:group-a", "lark:app:group-a", "a6");
    assert.match(JSON.stringify(fixture.requests.at(-1)), /question-a5/);
    assert.doesNotMatch(JSON.stringify(fixture.requests.at(-1)), /question-a[1-4]|native-response-[0-4]/);
  } finally { await aide.close(); }
});

// @case startup_config_snapshot: file changes and SDK refresh cannot change subsequent native sessions.
test("Chief accepts an Aide-only model and freezes configuration across SDK refresh and new sessions", { timeout: 20_000 }, async (t) => {
  const fixture = await setup(t, () => ({ text: "snapshot answer" }), "chief", {
    provider: "fixture", id: "aide-only-model", contextWindow: 64000, maxTokens: 2048, reasoning: false,
  });
  const modelFile = join(fixture.config.agentDir, "models.json");
  assert.doesNotMatch(readFileSync(modelFile, "utf8"), /aide-only-model/);
  assert.equal((await fixture.run("first", "first-config")).finalText, "snapshot answer");
  assert.equal(fixture.requests[0]!.model, "aide-only-model");
  const native = JSON.parse(readFileSync(modelFile, "utf8"));
  native.providers.fixture.headers["x-provider"] = "changed";
  native.providers.fixture.models.push({ id: "aide-only-model", reasoning: true, contextWindow: 32000, maxTokens: 1024 });
  writeFileSync(modelFile, JSON.stringify(native));
  writeFileSync(join(fixture.config.agentDir, "settings.json"), JSON.stringify({
    defaultProvider: "fixture", defaultModel: "test-model", packages: ["git:invalid.example/must-not-install"],
  }));
  await fixture.config.config.modelRuntime.refresh({ allowNetwork: false });
  await fixture.reopen();
  await fixture.run("after config change", "second-config");
  assert.equal(fixture.requests.at(-1)!.model, "aide-only-model");
  assert.equal(fixture.requestHeaders.at(-1)!["x-provider"], "snapshot");
  assert.equal(fixture.config.config.modelRuntime.getModel("fixture", "aide-only-model")!.contextWindow, 64000);
  const fresh = await openFixtureDomain({ ...fixture.config, work: fixture.work });
  try { await fresh.prompt("new native session"); assert.equal(fixture.requests.at(-1)!.model, "aide-only-model"); }
  finally { fresh.dispose(); }
  // A new startup can see the changed source. Explicit false/limits still win when supplied.
  const restarted = await resolvePiConfig({ cwd: fixture.config.cwd, agentDir: fixture.config.agentDir, skillPaths: [],
    model: { provider: "fixture", id: "aide-only-model" } });
  assert.equal(restarted.model.contextWindow, 32000);
  assert.equal(restarted.model.reasoning, true);
});

test("restart configuration overrides the restored model without losing topic history or affecting Pi", { timeout: 20_000 }, async (t) => {
  const fixture = await setup(t, () => ({ text: "history retained" }), "chief");
  await fixture.run("remember the original request", "before-restart");
  const previous = fixture.config.config;
  fixture.config.config = await resolvePiConfig({ cwd: fixture.config.cwd, agentDir: fixture.config.agentDir, skillPaths: [],
    model: { provider: "fixture", id: "new-deployment", contextWindow: 1000000, maxTokens: 8192 } });
  await fixture.reopen();
  await fixture.run("continue", "after-restart");
  assert.equal(fixture.requests.at(-1)!.model, "new-deployment");
  assert.match(JSON.stringify(fixture.requests.at(-1)!.messages), /remember the original request/);
  assert.equal(previous.model.id, "test-model");
  assert.equal(previous.modelRuntime.getModel("fixture", "new-deployment"), undefined);
  assert.equal(previous.modelRuntime.getModel("fixture", "test-model")!.maxTokens, 4096);
  // New endpoint capacities are declared independently of the old model.
  assert.equal(fixture.config.config.model.maxTokens, 8192);
  assert.equal(fixture.requests.at(-1)!.max_completion_tokens, 8192);
});

test("an entirely Aide-defined provider performs a real SDK request with explicit credentials", { timeout: 20_000 }, async (t) => {
  const fixture = await setup(t, () => ({ text: "independent provider" }), "chief");
  fixture.config.config = await resolvePiConfig({ cwd: fixture.config.cwd, agentDir: fixture.config.agentDir, skillPaths: [],
    model: { provider: "only-in-aide", id: "deployment", api: "openai-completions",
      baseUrl: fixture.config.config.model.baseUrl, apiKeyEnv: "AIDE_TEST_KEY", contextWindow: 64000, maxTokens: 8192 }, environment: { AIDE_TEST_KEY: "explicit-test-key" } });
  await fixture.reopen();
  assert.equal((await fixture.run("check", "independent-provider")).finalText, "independent provider");
  assert.equal(fixture.requests.at(-1)!.model, "deployment");
  assert.equal(fixture.requestHeaders.at(-1)!.authorization, "Bearer explicit-test-key");
});

test("Chief profiles people through tools and refreshes shared user corrections every turn", { timeout: 30_000 }, async (t) => {
  const writer = await setup(t, (_request, index) => index === 0
    ? { tool: "read_person", args: { id: me.metadata.name } }
    : { text: "已更新" }, "chief");
  const me = (await writer.persons.findIdentity(LOCAL_ME))!;
  await writer.persons.summarize(me.metadata.name, me.metadata.uid, contentVersion(me), "Prefers concise Chinese answers; explicit statement, 2026-10-21.");
  const turn = await writer.run("我有什么偏好？", "person-read");
  assert.equal(turn.stopReason, "end_turn");
  assert.match((await writer.persons.findIdentity(LOCAL_ME))!.summaryText, /concise Chinese/);
  assert.equal(existsSync(writer.personFile), false);
  const context = (request: Record<string, unknown>) => JSON.stringify(request.messages);
  await writer.run("现在呢", "person-refresh");
  assert.match(context(writer.requests[1]!), /concise Chinese/, "The Person update is visible on the next tool turn of the same invocation");
  assert.match(context(writer.requests.at(-1)!), /concise Chinese/);
  const reader = await setup(t, () => ({ text: "明白" }), "chief", undefined, writer.persons);
  await reader.run("新话题", "shared");
  assert.match(context(reader.requests.at(-1)!), /concise Chinese/);
  const latest = (await writer.persons.findIdentity(LOCAL_ME))!;
  await writer.persons.edit(latest.metadata.name, latest.metadata.uid, latest.metadata.resourceVersion,
    latest.spec, "Prefer detailed explanations for architecture.");
  await reader.run("最新偏好", "corrected");
  assert.match(context(reader.requests.at(-1)!), /detailed explanations/);
  assert.match(context(reader.requests.at(-1)!), /Explicit corrections take priority/);
  assert.equal((await writer.persons.findIdentity(LOCAL_ME))!.summaryText, "Prefer detailed explanations for architecture.");
  assert.doesNotMatch(context(reader.requests.at(-1)!), /concise Chinese/);
  await reader.reopen();
  assert.equal(existsSync(reader.personFile), false);
});

test("Domain Chief uses Note tools without loading Hermes policy or tools", async t => {
  const fixture = await setup(t, request => {
    const names = (request.tools as { function: { name: string } }[]).map(tool => tool.function.name);
    assert.ok(names.includes("read_note"));
    assert.ok(!names.includes("memory_search"));
    assert.doesNotMatch(JSON.stringify(request.messages), /memory-policy/);
    return { text: "ok" };
  }, "chief");
  await fixture.run("Read current knowledge.", "notes");
});

test("Pi preserves native Input identity across reopen and projects it to one user message", async t => {
  const token = `Zircon${Date.now()}`;
  const text = `The field receipt for ${token} is violet quartz.`;
  const deliveryId = `private-delivery-${token}`;
  const writer = await setup(t, () => ({ text: "Recorded." }), "chief");
  await writer.run(text, "incoming", { customType: "aide.input", details: { deliveryId, inputs: [{ id: "material" }] } });
  const provider = writer.requests[0]!.messages as { role: string; content: unknown }[];
  assert.equal(provider.filter(m => m.role === "user" && JSON.stringify(m.content).includes(text)).length, 1);
  assert.ok(!JSON.stringify(provider).includes(deliveryId));
  await writer.reopen();
  const file = SessionManager.findById(writer.config.cwd, writer.binding().identity.id, join(writer.config.agentDir, "sessions"))!;
  const entries = SessionManager.open(file).getEntries();
  assert.equal(entries.filter(e => e.type === "custom_message" && e.customType === "aide.input" && e.content === text).length, 1);
  assert.ok(!entries.some(e => e.type === "message" && e.message.role === "user" && JSON.stringify(e.message.content).includes(text)));
});

/** @case Explicit Pi extensions initialize on open and finish shutdown even when startup fails. */
test("Pi adapter completes extension lifecycle and reports startup failures", async (t) => {
  const fixture = await setup(t, () => ({ text: "ok" }));
  for (const fail of [false, true]) {
    const eventsFile = join(fixture.config.cwd, `extension-${fail}.log`);
    const extension = join(fixture.config.cwd, `extension-${fail}.ts`);
    writeFileSync(extension, `import { appendFileSync } from "node:fs";
export default function (pi) {
  pi.on("session_start", () => { appendFileSync(${JSON.stringify(eventsFile)}, "start\\n"); ${fail ? 'throw new Error("controlled extension startup failure");' : ""} });
  pi.on("session_shutdown", async () => { await new Promise(resolve => setTimeout(resolve, 10)); appendFileSync(${JSON.stringify(eventsFile)}, "stop\\n"); });
}`);
    const errors: string[] = [];
    const adapter = createHarnessAdapter({ id: "extensions", harness: "pi" }, {
      targetConfig: { harness: "pi" }, openApproval: async () => { throw new Error("Unexpected interaction"); },
      piSession: (input) => createPiAgent({ ...fixture.config, ...input, extensionPaths: [extension] }),
      log: (entry) => { if (entry.level === "error") errors.push(entry.error?.message ?? entry.message); },
    });
    const open = () => adapter.create({ cwd: fixture.config.cwd }, () => {}, () => {});
    if (fail) {
      await assert.rejects(open(), /Pi extension startup failed.*controlled extension startup failure/);
      assert.ok(errors.some((error) => error.includes("controlled extension startup failure")));
    } else {
      const handle = await open();
      assert.equal(readFileSync(eventsFile, "utf8"), "start\n");
      await adapter.close(handle);
      await adapter.close(handle);
    }
    assert.equal(readFileSync(eventsFile, "utf8"), "start\nstop\n");
  }
});


test("Routine uses its dedicated Pi agent and independently configured package skills", { timeout: 30_000 }, async t => {
  let inputId = "";
  const fixture = await setup(t, (_request, index) => index === 0
    ? { tool: "report_work", args: { inputIds: [inputId], action: "done", report: "checked" } }
    : { text: "Recorded" });
  const home = join(fixture.config.cwd, "work-home");
  const skill = join(fixture.config.cwd, "capabilities", "env-check"); mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: fixture-env-check\ndescription: Inspect environment evidence.\n---\nRead-only environment operations.\n");
  const routineConfig = await resolvePiConfig({ cwd: fixture.config.cwd, agentDir: fixture.config.agentDir,
    model: { provider: "fixture", id: "work-model", contextWindow: 128000, maxTokens: 4096 }, skillPaths: [join(skill, "SKILL.md")] });
  const aide: Aide = new Aide(home, { cwd: fixture.config.cwd, timezone: "UTC", defaultHarnessConfig: { id: "default", harness: "pi" }, createAdapter: (target, ports) =>
    createHarnessAdapter(target, { ...ports, routineSession: aide.routineSession(ports.scope, routineConfig), targetConfig: { harness: target.harness } }) }, pino({ level: "silent" }));
  t.after(() => aide.close());
  const work = await aide.work("me").create({ kind: "routine", title: "inspect on event", instruction: "Check evidence", trigger: { cron: null, timezone: "UTC", event: "sample" } });
  await aide.event({ id: "sample-1",  topicId: "me", name: "sample", text: "sample" });
  inputId = aide.topics.inputStore.query("handlePending", work.uid!)[0]!.metadata.name;
  await aide.start(); await aide.settled();
  assert.equal(aide.work("me").read(work.id).status, "scheduled");
  const requests = fixture.requests.filter(request => request.model === "work-model");
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.match(JSON.stringify(request.messages), /fixture-env-check/);
    assert.match(JSON.stringify(request.tools), /report_work/);
    assert.doesNotMatch(JSON.stringify(request.tools), /memory_add|upsert_work/);
  }
});

/** @case Native Chief context survives separate invocations and restart; business consumption still requires its tool. */
test("Chief retains native context across acknowledged Inputs and restart", { timeout: 30_000 }, async t => {
  const fixture = await setup(t, request => {
    const messages = request.messages as Array<{ role: string; content: unknown }>;
    const last = messages.at(-1)!;
    if (last.role === "tool") return { text: "Handled internally" };
    const raw = messageText(last.content);
    const activation = raw.split("Activation: ").at(-1)?.split("\n")[0];
    if (!activation) throw new Error("No input activation");
    const inputId = JSON.parse(activation).inputId;
    return { text: "Received." };
  });
  const home = join(fixture.config.cwd, "continuous-home");
  let aide: Aide;
  const open = () => new Aide(home, { cwd: fixture.config.cwd, timezone: "UTC", defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      ...(target.harness === "chief" ? { chiefSession: aide.chiefSession(ports.scope, fixture.config.config) } : {}) }) }, pino({ level: "silent" }));
  aide = open();
  try {
    await aide.topics.ensure("me"); await aide.start();
    await aide.topics.submit("first", { topicId: "me", origin: "source", originId: "fixture", text: "remember-unique-evidence" }); await aide.settled();
    assert.deepEqual(aide.topics.get("me")!.pendingInputIds, [], JSON.stringify(fixture.requests.at(-1)));
    await aide.close(); aide = open(); await aide.start();
    const before = fixture.requests.length;
    await aide.topics.submit("second", { topicId: "me", origin: "source", originId: "fixture", text: "followup-evidence" }); await aide.settled();
    assert.deepEqual(aide.topics.get("me")!.pendingInputIds, [], JSON.stringify(fixture.requests.at(-1)));
    assert.match(JSON.stringify(fixture.requests[before]!.messages), /remember-unique-evidence/);
    assert.match(JSON.stringify(fixture.requests[before]!.messages), /followup-evidence/);
    assert.equal(aide.outputs().length, 0);
  } finally { await aide.close(); }
});

/** @case Steer reaches the next native model call without cancelling or opening another invocation. */
test("Pi applies immediate steer at the next safe boundary", { timeout: 20_000 }, async t => {
  let release!: () => void; const pause = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const fixture = await setup(t, (_request, index) => ({ text: index ? "Handled urgent input" : "First response", ...(index ? {} : { pause }) }));
  const running = fixture.run("initial input", "continuous");
  for (let i = 0; i < 200 && !fixture.requests.length; i++) await Bun.sleep(10);
  const receipt = await fixture.adapter.steer!(fixture.ref(), { invocationId: "continuous", messageId: "urgent", blocks: [{ type: "text", text: "urgent-update" }] });
  assert.deepEqual(receipt, { accepted: true, effective: "steer" });
  release(); await running;
  assert.equal(fixture.requests.length, 2);
  assert.match(JSON.stringify(fixture.requests[1]!.messages), /urgent-update/);
  assert.ok(fixture.events.some(e => e.kind === "input_delivery_update" && e.payload.messageId === "urgent" && e.payload.state === "applied"));
  assert.equal(fixture.events.filter(e => e.kind === "state_update" && e.payload.state === "idle").length, 1);
});

/** @case The real SDK sends Route policy and zero execution tools, independently of Chief. */
test("Route exposes only routing, catalog and Input retrieval tools", async t => {
  const answer = JSON.stringify({ decisions: [{ inputId: "one", destination: "fallback", reason: "unmatched" }] });
  const fixture = await setup(t, (request, index) => {
    assert.match(JSON.stringify(request.messages), /You are Route/);
    const names = (request.tools as Array<{ function: { name: string } }>).map(t => t.function.name);
    for (const name of ["route_input", "read_input"]) assert.ok(names.includes(name), name);
    for (const name of ["list_topics", "say", "upsert_work", "bash", "memory_search", "session_search", "memory_add", "memory_replace", "memory_remove"]) assert.equal(names.includes(name), false, name);
    if (index === 0) return { tool: "read_input", args: {} };
    return { text: answer };
  }, "route");
  const result = await fixture.run(JSON.stringify({ inputs: [{ id: "one", text: "event" }], topics: [] }), "route-one");
  assert.equal(result.finalText, answer);
  assert.equal(fixture.adapter.harness, "route");
  assert.equal(fixture.work.list().length, 0);
  const sessionId = fixture.binding().identity.id;
  const opening = fixture.logs.filter(entry => ["Pi session opening", "Pi session factory completed", "Pi extensions started"].includes(entry.message));
  assert.deepEqual(opening.map(entry => entry.message), ["Pi session opening", "Pi session factory completed", "Pi extensions started"]);
  assert.ok(opening.every(entry => entry.attributes?.handleId === fixture.ref().handleId));
  const turn = fixture.logs.filter(entry => entry.invocationId === "route-one");
  assert.deepEqual(turn.map(entry => entry.message), [
    "Pi turn accepted", "Pi agent loop started",
    "Pi request context started", "Pi request context ready", "Pi model round completed",
    "Pi request context started", "Pi request context ready", "Pi model round completed",
    "Pi turn settled",
  ]);
  assert.ok(turn.every(entry => entry.attributes?.sessionId === sessionId));
  const rounds = turn.filter(entry => entry.message === "Pi model round completed");
  assert.deepEqual(rounds.map(entry => entry.attributes?.round), [1, 2]);
  assert.ok(rounds.every(entry => typeof entry.attributes?.timeSinceContextReadyMs === "number"));
  assert.ok(!JSON.stringify(turn).includes('"unmatched"'), "Routing content must stay out of timing logs");
});

/** @case An organize Input files an intact Note in the matching off-page Topic using its live FS reference. */
test("Domain Chief finds an off-page child through FS and moves the whole Note within its domain", { timeout: 30_000 }, async t => {
  const { ConfigSchema } = await import("../src/config.ts");
  const { createMaintenanceInput } = await import("../plugins/personal/secretary/input.ts");
  const { maintenanceAgenda } = await import("../plugins/personal/secretary/maintenance.ts");
  const { seedNotes } = await import("./fixtures/notes.ts");
  const body = "Calibrate the pressure sensor before each reading.";
  let step = 0, selected = "", candidates: string[] = [];
  let source: { id: string; version: string; uid: string; text: string };
  let foreign: ReturnType<typeof resourceRef>, privateUid: string;
  const fixture = await setup(t, request => {
    const tools = (request.tools as Array<{ function: { name: string } }>).map(t => t.function.name);
    if (!tools.includes("move_note") || !JSON.stringify(request.messages).includes("Current Input origin: aide:organize")) return { text: "Done" };
    assert.ok(!tools.includes("list_topics"));
    const last = () => messageText((request.messages as Array<{ content: unknown }>).at(-1)!.content);
    const view = () => JSON.parse(last());
    switch (step++) {
      case 0: return { tool: "ls_nodes", args: { path: "." } };
      case 1:
        assert.equal(view().truncated, false);
        assert.ok(!("next" in view()));
        candidates = view().items.filter((e: { name: string }) => e.name.startsWith("Sensor")).map((e: { path: string }) => e.path);
        assert.equal(candidates.length, 2);
        return { tool: "rg_nodes", args: { path: ".", depth: 2, glob: ["*/README.md"], limit: 100, query: "pressure calibration" } };
      case 2:
        assert.equal(view().items.length, 1);
        selected = view().items[0].path.slice(0, -"/README.md".length);
        assert.ok(candidates.includes(selected));
        return { tool: "read_node", args: { path: selected + "/README.md" } };
      case 3:
        assert.match(view().text, /pressure calibration/);
        return { tool: "read_node", args: { path: "notes/" + body } };
      case 4:
        source = JSON.parse(view().text);
        assert.equal(source.text, body);
        return { tool: "read_node", args: { path: "/topics/Adjacent/notes/Private material" } };
      case 5:
        assert.match(last(), /unavailable/i);
        return { tool: "move_note", args: { noteId: source.id, version: source.version, subject: foreign, reason: "Test domain boundary" } };
      case 6:
        assert.match(last(), /outside/i);
        return { tool: "stat_node", args: { path: selected } };
      case 7:
        return { tool: "move_note", args: { noteId: source.id, version: source.version, subject: view().ref, reason: "The entire procedure concerns pressure calibration" } };
      case 8:
        assert.equal(view().noteId, source.id);
        return { tool: "list_notes", args: { subject: foreign.uid, q: "Private material" } };
      case 9:
        assert.deepEqual(view().items, []);
        return { tool: "read_note", args: { noteId: privateUid } };
      case 10:
        assert.match(last(), /no longer exists/i);
        assert.ok(!last().includes("Private material"));
        return { tool: "read_note", args: { noteId: source.uid } };
      case 11: assert.equal(view().text, body);
    }
    return { text: "Filed" };
  });
  const cwd = fixture.config.cwd;
  const aide: Aide = new Aide(join(cwd, "domain-organize"), { cwd, timezone: "UTC",
    config: ConfigSchema.parse({ plugins: { personal: { weave: { enabled: false }, topic: { maxChildren: 64 } } } }),
    defaultHarnessConfig: { id: "default", harness: "pi" }, createAdapter: (target, ports) => createHarnessAdapter(target, {
      ...ports, targetConfig: { harness: target.harness }, chiefSession: aide.chiefSession(ports.scope, fixture.config.config),
    }) }, pino({ level: "silent" }));
  t.after(() => aide.close());
  const client = aide.runtime.plugins.resourceClient("personal");
  const root = await aide.topics.ensure("lab"), adjacent = await aide.topics.ensure("adjacent", undefined, "Adjacent");
  foreign = resourceRef(adjacent);
  for (let i = 0; i < 22; i++) {
    const id = "catalog-" + i;
    await client.create(TOPIC_TYPE, { name: id, spec: { id, parentRef: resourceRef(root) }, status: { receipts: [] } });
  }
  const sensor = async (id: string, name: string, summary: string) => {
    const child = await client.create(TOPIC_TYPE, { name: id, spec: { id, name, parentRef: resourceRef(root) }, status: { receipts: [] } });
    await patchSummary(client, child, { summary });
    return child;
  };
  await sensor("sensor-a", "Sensor acceptance", "Delivery inspection and inventory");
  const target = await sensor("sensor-b", "Sensor measurements", "Owns pressure calibration procedures");
  await seedNotes(client, root, [{ id: "protocol", text: body }]);
  await seedNotes(client, adjacent, [{ id: "private", text: "Private material" }]);
  privateUid = notes(aide.topics.resources, adjacent.metadata.uid)[0]!.uid;
  const actor = await client.patchStatus(aide.topics.resource("lab")!, { lastInputAt: new Date().toISOString() });
  const agenda = await maintenanceAgenda(client, [actor]);
  const input = await createMaintenanceInput({ resources: client, logger: pino({ level: "silent" }) }, actor, new Date().toISOString(), agenda, "aide:organize");
  await aide.start(); await aide.settled();
  const assessment = aide.topics.inputStore.get(input.metadata.name)?.status.assess;
  assert.ok(assessment?.completedAt, JSON.stringify({ step, assessment }));
  assert.ok(step >= 12);
  const moved = notes(aide.topics.resources, target.metadata.uid, "subject").find(n => n.uid === source.uid);
  assert.equal(moved?.text, body);
  assert.ok(!notes(aide.topics.resources, root.metadata.uid, "subject").some(n => n.uid === source.uid));
  assert.equal(notes(aide.topics.resources, adjacent.metadata.uid, "subject")[0]?.text, "Private material");
});

/** @case Reusing a Route session after a terminal tool receipt needs no closing model call. */
test("Route reads only same-source candidates and chooses a nested Topic or the primary", { timeout: 30_000 }, async t => {
  const { ConfigSchema } = await import("../src/config.ts");
  const { ensureSourceTopic } = await import("../plugins/personal/topic/tree.ts");
  let aide: Aide, step = 0, primaryUid = "", childUid = "";
  const fixture = await setup(t, request => {
    if (!JSON.stringify(request.tools).includes('"route_input"')) return { text: "Filed" };
    const i = step++, inputId = i < 2 ? "specific" : "unclear";
    if (i % 2 === 0) return { tool: "read_input", args: { inputId } };
    const messages = request.messages as Array<{ content: unknown }>;
    const view = JSON.parse(messageText(messages.at(-1)!.content));
    const candidates = view.sourceCandidates.items;
    assert.equal(candidates.length, 2);
    assert.equal(candidates.find((c: { primary: boolean }) => c.primary).uid, primaryUid);
    assert.equal(candidates.find((c: { uid: string }) => c.uid === childUid).summary, "Periodicals have separate renewal rules.");
    return { tool: "route_input", args: { inputId, destination: i === 1 ? { topicUid: childUid } : "fallback", reason: "Source scope" } };
  });
  const cwd = fixture.config.cwd;
  aide = new Aide(join(cwd, "split-route"), { cwd, timezone: "UTC",
    config: ConfigSchema.parse({ plugins: { personal: { weave: { enabled: false } } } }),
    defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      ...(target.harness === "route" ? { routeSession: aide.routeSession(ports.scope, fixture.config.config) } : {}),
      ...(target.harness === "chief" ? { chiefSession: aide.chiefSession(ports.scope, fixture.config.config) } : {}) }),
  }, pino({ level: "silent" }));
  t.after(() => aide.close());
  const client = aide.runtime.plugins.resourceClient("personal"), key = "chat:library";
  const primary = await ensureSourceTopic(client, key, "Library");
  primaryUid = primary.metadata.uid;
  const other = await aide.topics.ensure("other");
  const child = await client.create<typeof primary.spec, typeof primary.status>(TOPIC_TYPE, { name: "periodicals",
    spec: { id: "periodicals", name: "Periodicals", topicKey: key, primary: false, parentRef: resourceRef(primary) }, status: { receipts: [] } });
  childUid = child.metadata.uid;
  const nested = await client.replace(child, child.spec, { ...child.status, move: { parentRef: resourceRef(other) } });
  await patchSummary(client, nested, { summary: "Periodicals have separate renewal rules." });
  await aide.start();
  for (const [id, text] of [["specific", "Renew a magazine"], ["unclear", "Hello"]] as const) {
    await aide.topics.submit(id, { origin: "source", originId: "fixture", text, topicKey: key });
    await aide.settled();
    const receipt = aide.topics.inputStore.get(id)!.status;
    assert.equal(receipt.topic?.uid, id === "specific" ? childUid : primaryUid);
    assert.equal(receipt.assess?.topic?.uid, id === "specific" ? other.metadata.uid : primaryUid);
  }
  assert.equal(step, 4);
  const invocations = aide.invocations().filter(i => i.harnessName === "route");
  assert.deepEqual(invocations.map(i => i.result?.stopReason), ["end_turn", "end_turn"]);
  assert.ok(invocations.every(i => i.result?.finalText === undefined));
});

/** @case Route compares two off-page domains and commits the one with matching child activity. */
test("Route follows FS paths outside its preview and commits the domain supported by child activity", { timeout: 30_000 }, async t => {
  const { ConfigSchema } = await import("../src/config.ts");
  const { NodeDirectory } = await import("../plugins/personal/node/directory.ts");
  const { seedNotes } = await import("./fixtures/notes.ts");
  let aide: Aide, routeStep = 0, targetUid = "";
  let domains: Array<{ path: string }> = [];
  let selected = "";
  const fixture = await setup(t, request => {
    const names = (request.tools as Array<{ function: { name: string } }>).map(t => t.function.name);
    if (!names.includes("route_input")) return { text: "Filed" };
    const messages = request.messages as Array<{ role: string; content: unknown }>;
    const last = messages.at(-1)!;
    const step = routeStep++;
    if (step === 0) {
      assert.ok(!names.includes("list_topics"));
      assert.ok(!JSON.stringify(messages).includes(targetUid), "target is outside the automatic preview");
      return { tool: "find_nodes", args: { path: "/topics", entryType: "directory", name: "Release engineering*", depth: 1, limit: 100 } };
    }
    const view = JSON.parse(messageText(last.content));
    if (step === 1) { domains = view.items; assert.equal(domains.length, 2); }
    if (step === 3 || step === 5) {
      const evidence = JSON.parse(view.text);
      assert.equal(evidence.routable, false);
      if (evidence.recent.some((r: { text: string }) => r.text.includes("signature verification"))) selected = domains[step === 3 ? 0 : 1]!.path;
    }
    if (step === 1 || step === 3) return { tool: "tree_nodes", args: { path: domains[step === 1 ? 0 : 1]!.path, depth: 1 } };
    if (step === 2 || step === 4) {
      const child = view.items.find((e: { depth: number; kind: string }) => e.depth === 1 && e.kind === "Topic");
      return { tool: "read_node", args: { path: child.path } };
    }
    if (step === 5) return { tool: "stat_node", args: { path: selected } };
    if (step === 6) {
      assert.equal(view.uid, targetUid);
      return { tool: "route_input", args: { inputId: "package", destination: { topicUid: view.uid }, reason: "Child activity covers signature verification" } };
    }
    assert.fail("Unexpected model request after route_input");
  });
  const cwd = fixture.config.cwd;
  aide = new Aide(join(cwd, "off-page-route"), { cwd, timezone: "UTC",
    config: ConfigSchema.parse({ plugins: { personal: { weave: { enabled: false } } } }),
    defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      ...(target.harness === "route" ? { routeSession: aide.routeSession(ports.scope, fixture.config.config) } : {}),
      ...(target.harness === "chief" ? { chiefSession: aide.chiefSession(ports.scope, fixture.config.config) } : {}) }),
  }, pino({ level: "silent" }));
  t.after(() => aide.close());
  const client = aide.runtime.plugins.resourceClient("personal");
  const roots = [];
  for (let i = 0; i < 24; i++) roots.push(await aide.topics.ensure("catalog-" + i));
  const dir = new NodeDirectory(aide.personal.store, "route", aide.topics.resource("gate")!);
  const front = new Set(dir.ls("/topics").items.map(e => e.uid));
  const outside = roots.filter(root => !front.has(root.metadata.uid)).slice(0, 2);
  assert.equal(outside.length, 2);
  for (const [i, root] of outside.entries()) {
    await client.replace(root, { ...root.spec, name: i ? "Release engineering verification" : "Release engineering announcements" }, root.status);
    const child = await aide.topics.ensure("child-" + i);
    const nested = await client.replace(child, child.spec, { ...child.status, move: { parentRef: resourceRef(root) } });
    await seedNotes(client, nested, [{ id: "activity", text: i ? "Investigating signature verification" : "Preparing release announcements" }]);
  }
  targetUid = outside[1]!.metadata.uid;
  await aide.start();
  await aide.topics.submit("package", { origin: "source", originId: "fixture", text: "Who checks the package signature?" });
  await aide.settled();
  assert.equal(aide.topics.inputStore.get("package")!.status.topic?.uid, targetUid);
  assert.equal(routeStep, 7);
});

for (const related of [true, false]) {
  test(`Weave explores a reviewed peer outside the batch and ${related ? "groups related" : "keeps independent"} responsibilities`, { timeout: 20_000 }, async t => {
    const { ConfigSchema } = await import("../src/config.ts");
    const { WEAVE_TYPE } = await import("../plugins/personal/weave/model.ts");
    const { candidateVersion } = await import("../plugins/personal/weave/candidates.ts");
    let candidateUid = "", peerUid = "", peerPath = "", reviewVersion = "";
    let candidateRead: { uid: string; version: string };
    const fixture = await setup(t, (request, index) => {
      const messages = request.messages as Array<{ role: string; content: unknown }>;
      const last = messages.at(-1)!;
      if (index === 0) {
        const names = (request.tools as Array<{ function: { name: string } }>).map(t => t.function.name).sort();
        assert.deepEqual(names, ["comment_node", "dissolve_topic", "find_nodes", "group_topics", "keep_domain", "ls_nodes", "read_node", "rg_nodes", "stat_node", "tree_nodes"]);
        const prompt = JSON.stringify(messages);
        assert.match(prompt, /same product, system or business object/);
        assert.match(prompt, /Distinct issues need no common incident/);
        assert.match(prompt, /Default itself can only be a parent/);
        const activation = JSON.parse(messageText(last.content).split("\n").at(-1)!);
        reviewVersion = activation.candidates[0].reviewVersion;
        assert.deepEqual(activation.candidates.map((c: { path: string }) => c.path), ["/topics/Model startup latency"]);
        assert.match(prompt, /ls_nodes on \/topics/);
        return { tool: "ls_nodes", args: { path: "/topics" } };
      }
      const view = JSON.parse(messageText(last.content));
      switch (index) {
        case 1: {
          const peer = view.items.find((item: { name: string }) => item.name === "Startup investigation");
          assert.equal(peer.ref, undefined);
          peerPath = peer.path;
          return { tool: "tree_nodes", args: { path: peerPath, depth: 1 } };
        }
        case 2: {
          const child = view.items.find((item: { kind: string; path: string; depth: number }) => item.kind === "Topic" && item.depth === 1 && item.path.startsWith(peerPath + "/"));
          assert.equal(child.entryType, "directory");
          assert.equal(child.kind, "Topic");
          return { tool: "read_node", args: { path: child.path } };
        }
        case 3: {
          const summary = JSON.parse(view.text).summary;
          if (summary === "Company formation and incorporation filings") return { tool: "keep_domain", args: { uid: candidateUid, reviewVersion, reason: "Legal filings do not inform model startup latency" } };
          assert.equal(summary, "Model loading and first request latency");
          return { tool: "read_node", args: { path: "/topics/Model startup latency" } };
        }
        case 4:
          if (!related) { assert.equal(view.uid, candidateUid); assert.equal(view.version, reviewVersion); assert.equal(view.version, candidateVersion(aide.topics.resource("candidate")!)); return { text: "Reviewed independently" }; }
          assert.equal(view.ref.uid, candidateUid);
          assert.equal(view.comments[0].text, "Compare startup investigations");
          candidateRead = { uid: view.ref.uid, version: view.contentVersion };
          return { tool: "read_node", args: { path: peerPath } };
        case 5:
          assert.equal(view.ref.uid, peerUid);
          return { tool: "group_topics", args: { topics: [{ ...candidateRead, reason: "Both sources describe startup latency" }], parent: { uid: view.ref.uid, version: view.contentVersion } } };
        default:
          assert.equal(view.state, "grouped");
          return { text: "Reviewed the domain boundary" };
      }
    });
    const home = join(fixture.config.cwd, "weave-home");
    const aide: Aide = new Aide(home, { cwd: fixture.config.cwd, timezone: "UTC",
      config: ConfigSchema.parse({ plugins: { personal: { weave: { intervalMs: 1000 } } } }),
      defaultHarnessConfig: { id: "default", harness: "pi" },
      createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
        weaveSession: aide.weaveSession(ports.scope, fixture.config.config) }),
    }, pino({ level: "silent" }));
    t.after(() => aide.close());
    const client = aide.runtime.plugins.resourceClient("personal");
    const candidate = await aide.topics.ensure("candidate", undefined, "Model startup latency");
    candidateUid = candidate.metadata.uid;
    await aide.comment({ kind: "Topic", id: candidate.spec.id, uid: candidate.metadata.uid }, "Compare startup investigations", "move", "move");
    const peer = await aide.topics.ensure("peer", undefined, "Startup investigation");
    peerUid = peer.metadata.uid;
    const child = await aide.topics.ensure("detail", undefined, "Startup evidence");
    const nested = await client.replace(child, child.spec, { ...child.status, move: { parentRef: resourceRef(peer) } });
    await patchSummary(client, nested, { summary: related ? "Model loading and first request latency" : "Company formation and incorporation filings" });
    const current = aide.topics.resource("peer")!;
    const { appendComment } = await import("../plugins/personal/node/comment.ts");
    const version = candidateVersion(current);
    appendComment(aide.topics.resources, resourceRef(current), "keep:" + version, {
      author: { kind: "agent", role: "Weave", uid: "weave", executionId: "prior" },
      purpose: "move", targetVersion: version, text: "Independent domain",
    });
    await aide.start(); await aide.settled();
    assert.equal(aide.topics.resource("candidate")!.status.move!.parentRef.uid, related ? peer.metadata.uid : candidate.status.move!.parentRef.uid);
    assert.equal(fixture.requests.length, related ? 7 : 5, "list domains before exploring the selected branch");
    const weave = (await client.list<Record<string, never>, import("../plugins/personal/weave/model.ts").WeaveStatus>(WEAVE_TYPE))[0]!;
    assert.equal(weave.status.agent?.harness, "weave");
    assert.ok(weave.status.agent?.sessionId);
    assert.equal(weave.status.execution, null);
    assert.equal(aide.outputs().length, 0);
  });
}

/** @case The Secretary seals a Deferred Batch while Chief is busy, then gives the next free turn to Immediate business. */
test("Busy Chief accepts Immediate business directly while Secretary seals a Batch", { timeout: 20_000 }, async t => {
  let release!: () => void; const pause = new Promise<void>(resolve => { release = resolve; });
  const fixture = await setup(t, (_request, index) => index === 0 ? { text: "Inspecting the first input", pause }
    : { text: "Handled internally" });
  const home = join(fixture.config.cwd, "steer-home");
  const aide: Aide = new Aide(home, { cwd: fixture.config.cwd, timezone: "UTC", defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      chiefSession: aide.chiefSession(ports.scope, fixture.config.config) }) }, pino({ level: "silent" }));
  t.after(async () => { release(); await aide.close(); });
  await aide.topics.ensure("me"); await aide.start();
  const submit = (id: string, attention: InputAttention) => aide.topics.submit(id, { topicId: "me", origin: "source", originId: "fixture", attention, text: id });
  await submit("first", InputAttention.Normal);
  for (let i = 0; i < 200 && !fixture.requests.length; i++) await Bun.sleep(10);
  assert.equal(fixture.requests.length, 1);
  for (let i = 0; i < 10; i++) await submit(`deferred-${i}`, InputAttention.Deferred);
  await submit("urgent", InputAttention.Immediate);
  const client = aide.runtime.plugins.resourceClient("personal");
  const { BATCH_TYPE } = await import("../plugins/personal/batch/model.ts");
  const batch = async () => (await client.list<unknown, { phase: string }>(BATCH_TYPE))[0];
  for (let i = 0; i < 300 && (await batch())?.status.phase !== "ready"; i++) await Bun.sleep(10);
  assert.equal((await batch())?.status.phase, "ready");
  assert.equal(fixture.requests.length, 1);
  for (let i = 0; i < 300 && !aide.topics.inputStore.get("urgent")!.status.assess?.executionId; i++) await Bun.sleep(10);
  assert.equal(aide.topics.inputStore.get("urgent")!.status.assess?.executionId, aide.topics.inputStore.get("first")!.status.assess?.executionId);
  release(); await aide.settled();
  assert.deepEqual(aide.topics.get("me")!.pendingInputIds, []);
  const first = aide.topics.inputStore.get("first")!.status.assess!;
  const urgent = aide.topics.inputStore.get("urgent")!.status.assess!;
  assert.ok(first.completedAt); assert.ok(urgent.completedAt); assert.equal(first.executionId, urgent.executionId);
  assert.match(JSON.stringify(fixture.requests[1]!.messages), /urgent/);
  assert.equal((await batch())!.status.phase, "completed");
  assert.equal(aide.invocations().filter(i => i.topicId === "me").length, 2);
  assert.equal(aide.outputs().length, 0);
});

/** @case Cancellation settles queued steer explicitly and never leaks it into a later invocation. */
test("Pi cancellation clears unapplied steering before the next invocation", { timeout: 20_000 }, async t => {
  let release!: () => void; const pause = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const fixture = await setup(t, (_request, index) => ({ text: "response", ...(index === 0 ? { pause } : {}) }));
  const first = fixture.run("initial", "cancelled-steer");
  for (let i = 0; i < 200 && !fixture.requests.length; i++) await Bun.sleep(10);
  await fixture.adapter.steer!(fixture.ref(), { invocationId: "cancelled-steer", messageId: "queued-urgent", blocks: [{ type: "text", text: "never-applied-marker" }] });
  await fixture.adapter.abort(fixture.ref()); await first; release();
  assert.ok(fixture.events.some(e => e.kind === "input_delivery_update" && e.payload.messageId === "queued-urgent" && e.payload.state === "failed"));
  await fixture.run("new request", "next");
  assert.doesNotMatch(JSON.stringify(fixture.requests.at(-1)!.messages), /never-applied-marker/);
});

/** @case A steer during read_input must not leave the interrupted Input without a decision. */
test("Route finishes both visible Inputs when a steer interrupts a read", { timeout: 10_000 }, async t => {
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const fixture = await setup(t, (_request, i) => {
    if (i === 0) return { tool: "read_input", args: { inputId: "original" }, pause };
    if (i > 2) return { text: "Unexpected extra round" };
    return { tool: "route_input", args: { inputId: i === 1 ? "urgent" : "original", destination: "fallback", reason: "Shared" } };
  }, "route");
  const message = (id: string) => ({ customType: "aide.input", details: { deliveryId: id, inputs: [{ id, origin: "source" }] } });
  const running = fixture.run("original", "run", message("original"));
  for (let i = 0; i < 200 && !fixture.requests.length; i++) await Bun.sleep(10);
  assert.equal(fixture.requests.length, 1);
  const admission = await fixture.adapter.steer!(fixture.ref(), { invocationId: "run", messageId: "urgent",
    blocks: [{ type: "text", text: "urgent", message: message("urgent") }] });
  release();
  assert.ok(admission.accepted);
  const summary = await running;
  assert.equal(fixture.requests.length, 3);
  assert.deepEqual(summary.toolCalls.map(call => call.title), ["read_input", "route_input", "route_input"]);
  assert.equal(summary.stopReason, "end_turn");
  assert.equal(summary.finalText, undefined);
  assert.ok(fixture.logs.some(entry => entry.message === "Pi turn settled" && entry.attributes?.terminatedByTools === true));
});

/** @case Route validates ownership and current UIDs, then follows up using its own persistent context. */
test("Aide Route commits tool decisions, rejects invented targets and reuses its context for later input", { timeout: 30_000 }, async t => {
  let release!: () => void; const pause = new Promise<void>(resolve => { release = resolve; });
  let targetUid = ""; let routeCalls = 0;
  const chiefAssessed = new Set<string>();
  const routeRequests: Record<string, unknown>[] = [];
  const fixture = await setup(t, request => {
    const messages = request.messages as Array<{role: string; content: unknown}>;
    const raw = messageText(messages.findLast(m => m.role === "user")!.content);
    const isRoute = JSON.stringify(request.tools).includes('"route_input"');
    if (isRoute) {
      routeRequests.push(request); routeCalls++;
      const inputId = JSON.parse(raw.split("\n").find(line => line.startsWith('{"inputId":'))!).inputId;
      if (routeCalls === 1) return { tool: "route_input", args: { inputId: "not-admitted", destination: { topicUid: targetUid }, reason: "invalid" } };
      if (routeCalls === 2) return { tool: "route_input", args: { inputId, destination: { topicUid: "invented-uid" }, reason: "invalid" } };
      if (routeCalls === 3) return { tool: "route_input", args: { inputId, destination: { topicUid: targetUid }, reason: "same subject" }, pause };
      if (routeCalls === 4) return { tool: "route_input", args: { inputId: "route-first", destination: "fallback", reason: "Retry after commit" } };
      if (routeCalls === 5) assert.equal(JSON.parse(messageText(messages.at(-1)!.content)).destination.uid, targetUid);
      assert.ok(routeCalls <= 6, "Unexpected closing model request");
      return { tool: "route_input", args: { inputId, destination: { topicUid: targetUid }, reason: "continuing subject" } };
    }
    const ids: string[] = raw.includes("New Input:")
      ? [JSON.parse(raw.split("\n").find(line => line.startsWith('{"inputId":'))!).inputId]
      : JSON.parse(raw.split("Activation: ").at(-1)!.split("\n")[0]!).inputs.map((i: { inputId: string }) => i.inputId);
    const inputId = ids.find(id => !chiefAssessed.has(id));
    if (!inputId) return { text: "Handled" };
    chiefAssessed.add(inputId);
    return { text: "Received." };
  });
  const home = join(fixture.config.cwd, "route-home");
  const aide: Aide = new Aide(home, { cwd: fixture.config.cwd, timezone: "UTC", defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      ...(target.harness === "route" ? { routeSession: aide.routeSession(ports.scope, fixture.config.config) } : { chiefSession: aide.chiefSession(ports.scope, fixture.config.config) }) }) }, pino({ level: "silent" }));
  t.after(async () => { release(); await aide.close(); });
  targetUid = (await aide.topics.ensure("topic")).metadata.uid;
  await patchSummary(aide.runtime.plugins.resourceClient("personal"), aide.topics.resource("topic")!, { summary: "topic-state-one" });
  await aide.start();
  await aide.topics.submit("route-first", { origin: "source", originId: "fixture", text: "subject-one" });
  for (let i = 0; i < 300 && routeCalls < 3; i++) await Bun.sleep(10);
  assert.equal(routeCalls, 3);
  assert.equal(aide.topics.inputStore.get("route-first")!.status.route?.result, undefined);
  await patchSummary(aide.runtime.plugins.resourceClient("personal"), aide.topics.resource("topic")!, { summary: "topic-state-two" });
  await aide.topics.submit("rule-match", { origin: "source", originId: "fixture", topicId: "topic", text: "Explicit destination" });
  for (let i = 0; i < 300 && !aide.topics.inputStore.get("rule-match")!.status.route?.completedAt; i++) await Bun.sleep(10);
  assert.equal(aide.topics.inputStore.get("rule-match")!.status.topic?.uid, targetUid);
  await aide.topics.submit("route-second", { origin: "source", originId: "fixture", attention: InputAttention.Immediate, text: "subject-two" });
  for (let i = 0; i < 300 && !aide.topics.inputStore.get("route-second")!.status.route?.executionId; i++) await Bun.sleep(10);
  const executionId = aide.topics.inputStore.get("route-first")!.status.route!.executionId!;
  assert.equal(aide.topics.inputStore.get("route-second")!.status.route?.executionId, executionId);
  const read = (id?: string) => readRouteInput(aide.personal.store, executionId, id, 0);
  assert.deepEqual(read().inputs?.map(item => item.inputId).sort(), ["route-first", "route-second"]);
  const second = read("route-second");
  assert.ok("text" in second);
  assert.match(second.text, /subject-two/);
  assert.throws(() => read("rule-match"), /not been admitted/);
  assert.throws(() => readRouteInput(aide.personal.store, "another-execution", "route-first", 0), /not been admitted/);
  await aide.topics.submit("route-third", { origin: "source", originId: "fixture", text: "subject-three" });
  for (let i = 0; i < 300 && !aide.topics.inputStore.get("route-third")!.status.route?.executionId; i++) await Bun.sleep(10);
  assert.equal(aide.topics.inputStore.get("route-third")!.status.route?.executionId, executionId);
  release(); await aide.settled();
  assert.equal(routeCalls, 6, "Two failures, three decisions, one duplicate, no closing request");
  assert.deepEqual(read().inputs, []);
  for (const id of ["route-first", "route-second", "route-third"]) {
    const input = aide.topics.inputStore.get(id)!;
    assert.ok(input.status.route?.completedAt);
    assert.ok(input.status.route.agent?.sessionId);
    assert.equal(input.status.route.completedBy?.agent.harness, "route");
    assert.ok(input.status.assess?.executionId);
    const assessment = input.status.assess!;
    assert.equal(assessment.agent?.harness, "chief"); assert.equal(assessment.completedBy, undefined);
    const job = await inputJob(input, [], agent => fixture.observation.read(fixture.config.cwd, fixture.config.config, agent.sessionId));
    for (const call of [input.status.route.completedBy!])
      assert.ok(job.nodes.some(n => n.kind === "tool_call" && (n as ToolCall).tool_call_id === call.toolCallId && n.session?.id === call.agent.sessionId));
    assert.doesNotThrow(() => inspect(job));
    assert.ok(input.status.assess!.completedAt);
  }
  const followup = routeRequests.find(r => JSON.stringify(r.messages).includes("subject-two"))!;
  assert.match(JSON.stringify(followup.messages), /subject-one/);
  const context = (request: Record<string, unknown>) => JSON.stringify((request.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === "user" && messageText(m.content).includes("<aide_background")));
  assert.match(context(routeRequests[0]!), /topic-state-one/);
  assert.match(context(followup), /topic-state-two/);
  assert.doesNotMatch(context(followup), /topic-state-one/);
  assert.equal(aide.topics.list().length, 1);
  const routes = aide.invocations().filter(i => i.harnessName === "route");
  assert.equal(routes.length, 1);
  assert.equal(routes[0]!.result?.stopReason, "end_turn");
  assert.equal(routes[0]!.result?.finalText, undefined);
});


/** @case Async native input hooks cannot enqueue into the next invocation after this one settles. */
test("Pi waits for in-flight steer admission before releasing a settled binding", { timeout: 20_000 }, async t => {
  let releaseResponse!: () => void, releaseAdmission!: () => void, admissionStarted!: () => void, settled!: () => void;
  const responseGate = new Promise<void>(r => { releaseResponse = r; });
  const admissionGate = new Promise<void>(r => { releaseAdmission = r; });
  const started = new Promise<void>(r => { admissionStarted = r; });
  const nativeSettled = new Promise<void>(r => { settled = r; });
  const fixture = await setup(t, (_request, index) => ({ text: "Finished", ...(index === 0 ? { pause: responseGate } : {}) }));
  const events: HarnessEvent[] = [];
  const adapter = new PiAdapter({ createSession: async options => {
    const native = await createPiAgent({ ...fixture.config, ...options });
    const steer = native.steer.bind(native);
    native.steer = async (...args) => { admissionStarted(); await admissionGate; return steer(...args); };
    native.subscribe(event => { if (event.type === "agent_settled") settled(); });
    return native;
  } });
  const handle = await adapter.create({ cwd: fixture.config.cwd }, e => events.push(e), () => {});
  t.after(async () => { releaseResponse(); releaseAdmission(); await adapter.close(handle); });
  await adapter.prompt(handle, { invocationId: "first", messageId: "initial", blocks: [{ type: "text", text: "initial" }] });
  for (let i = 0; i < 200 && !fixture.requests.length; i++) await Bun.sleep(10);
  const steering = adapter.steer(handle, { invocationId: "first", messageId: "late", blocks: [{ type: "text", text: "late-admission-marker" }] });
  await started; releaseResponse(); await nativeSettled; await Bun.sleep(10);
  assert.ok(!events.some(e => e.kind === "state_update" && e.payload.state === "idle"));
  releaseAdmission(); await steering;
  for (let i = 0; i < 200 && !events.some(e => e.kind === "state_update"); i++) await Bun.sleep(10);
  assert.ok(events.some(e => e.kind === "input_delivery_update" && e.payload.messageId === "late" && e.payload.state === "failed"));
  await adapter.prompt(handle, { invocationId: "second", messageId: "next", blocks: [{ type: "text", text: "next" }] });
  for (let i = 0; i < 200 && !events.some(e => e.kind === "state_update" && e.invocationId === "second"); i++) await Bun.sleep(10);
  assert.doesNotMatch(JSON.stringify(fixture.requests.at(-1)!.messages), /late-admission-marker/);
});

/** @case Task / Routine use scoped tools, native context and exact handling receipts across Host restart. */
for (const kind of ["task", "routine"] as const)
test(`${kind} native session resumes by ID with scoped reading, say and report tools`, { timeout: 30_000 }, async t => {
  let inputId = "", phase = 0;
  let currentWork: () => import("../plugins/personal/work/resources.ts").WorkResource;
  const fixture = await setup(t, (request, index) => {
    const names = (request.tools as Array<{ function: { name: string } }>).map(t => t.function.name);
    for (const tool of [`read_${kind}`, "read_input", "read_topic", "list_addresses", "read_address", "say", "report_work", "upsert_note", `summarize_${kind}`]) assert.ok(names.includes(tool));
    assert.equal(names.includes("upsert_work"), false);
    assert.equal(names.includes("release_topic"), false);
    switch (index % 8) {
      case 0: return { tool: `read_${kind}`, args: {} };
      case 1: return { tool: "read_input", args: { inputId } };
      case 2: return { tool: "read_topic", args: {} };
      case 3: return { tool: "say", args: { text: `Verified phase ${phase}`, inputIds: [inputId] } };
      case 4: return { tool: "upsert_note", args: { nature: "semantic", version: notes(aide.topics.resources, currentWork().metadata.uid, "subject")[0]?.version,
        ...(notes(aide.topics.resources, currentWork().metadata.uid, "subject")[0] ? { noteId: notes(aide.topics.resources, currentWork().metadata.uid, "subject")[0]!.id } : {}), text: `Evidence verification phase ${phase}` } };
      case 5: return { tool: `summarize_${kind}`, args: { version: contentVersion(currentWork()), summary: "Retain verified evidence and actual authorship." } };
      case 6: return { tool: "report_work", args: { inputIds: [inputId], report: `Verified ${phase}`, action: "done" } };
      default: return { text: "Task progress recorded" };
    }
  });
  const home = join(fixture.config.cwd, "task-native-home");
  let aide: Aide;
  const open = () => new Aide(home, { cwd: fixture.config.cwd, timezone: "UTC", defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      [`${kind}Session`]: kind === "task" ? aide.taskSession(ports.scope, fixture.config.config) : aide.routineSession(ports.scope, fixture.config.config) }) }, pino({ level: "silent" }));
  aide = open();
  try {
    await aide.topics.ensure("me", fixtureAddress("me"));
    const work = await aide.work("me").create({ kind, title: "Inspect evidence", instruction: "unique-work-evidence", trigger: kind === "routine" ? { cron: null, timezone: "UTC", event: "sample" } : null });
    const { workType } = await import("../plugins/personal/work/resources.ts");
    const get = () => aide.personal.store.resources.get(workType(kind), work.id) as import("../plugins/personal/routine/model.ts").RoutineResource;
    currentWork = get;
    if (kind === "routine") await aide.event({ id: "first",  topicId: "me", name: "sample", text: "initial observation" });
    inputId = aide.topics.inputStore.query("handlePending", work.uid!)[0]!.metadata.name;
    await aide.start(); await aide.settled();
    assert.equal(workPhase(get()), kind === "task" ? "done" : "scheduled", JSON.stringify(get()));
    const agent = get().status.agent!;
    assert.deepEqual(Object.keys(agent).sort(), ["harness", "sessionId"]);
    assert.equal(agent.harness, kind);
    assert.ok(agent.sessionId);
    assert.equal(aide.outputs().length, 1);
    const output = aide.outputStore.list()[0]!;
    assert.equal(output.spec.producer?.uid, work.uid);
    assert.deepEqual(output.spec.inputIds, [inputId]);
    const fact = aide.topics.inputStore.get(inputId)!;
    assert.deepEqual(output.spec.inputUids, { [inputId]: fact.metadata.uid });
    assert.deepEqual(output.spec.createdBy?.agent, agent);
    const receipt = fact.status.handle![work.uid!]!;
    assert.deepEqual(receipt.agent, agent); assert.deepEqual(receipt.completedBy?.agent, agent);
    const job = await inputJob(fact, [output], ref => fixture.observation.read(fixture.config.cwd, fixture.config.config, ref.sessionId));
    for (const call of [receipt.completedBy!, output.spec.createdBy!])
      assert.ok(job.nodes.some(n => n.kind === "tool_call" && (n as ToolCall).tool_call_id === call.toolCallId));
    assert.doesNotThrow(() => inspect(job));
    if (kind === "routine") assert.equal(aide.topics.inputStore.get(inputId)!.status.assess, undefined);
    await aide.close(); aide = open(); await aide.start();
    const before = fixture.requests.length;
    phase = 1;
    await aide.work("me").appendInput(work.id, { text: "followup-task-evidence" }, {}, "followup");
    inputId = aide.topics.inputStore.query("handlePending", work.uid!)[0]!.metadata.name;
    await aide.settled();
    assert.equal(workPhase(get()), kind === "task" ? "done" : "scheduled", JSON.stringify(get()));
    assert.deepEqual(get().status.agent, agent);
    assert.match(JSON.stringify(fixture.requests[before]!.messages), /unique-work-evidence/);
    assert.equal(aide.outputs().length, 2);
    assert.equal(notes(aide.topics.resources, get().metadata.uid, "subject").length, 1);
    assert.equal(notes(aide.topics.resources, get().metadata.uid, "subject")[0]!.text, "Evidence verification phase 1");
    assert.equal(summaryText(aide.topics.resources, get()), "Retain verified evidence and actual authorship.");
    assert.equal(get().status.lastReport!.text, "Verified 1");
    const inputs = aide.topics.inputStore.list();
    assert.ok(inputs.filter(i => i.status.handle?.[work.uid!]).every(i => i.status.handle![work.uid!]!.completedAt));
    assert.ok(!inputs.some(i => i.spec.origin === "aide:curate"), "Work Note edits do not create independent Chief review requests");
  } finally { await aide.close(); }
});

/** @case Later Work inputs use native followUp or steer within the admitted invocation, with separate durable receipts. */
for (const kind of ["task", "routine"] as const)
for (const attention of [InputAttention.Normal, InputAttention.Immediate] as const)
test(`${kind} ${attention} Input joins the active native invocation`, { timeout: 20_000 }, async t => {
  let release!: () => void; const pause = new Promise<void>(resolve => { release = resolve; });
  let firstId = "", laterId = "";
  const fixture = await setup(t, (_request, index) => index === 0 ? { text: "Inspecting", pause }
    : index === 1 ? { tool: "report_work", args: { inputIds: [firstId, laterId], action: "done", report: "Both inspected" } }
    : { text: "Recorded" });
  const home = join(fixture.config.cwd, "task-active-home");
  const aide: Aide = new Aide(home, { cwd: fixture.config.cwd, timezone: "UTC", defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      [`${kind}Session`]: kind === "task" ? aide.taskSession(ports.scope, fixture.config.config) : aide.routineSession(ports.scope, fixture.config.config) }) }, pino({ level: "silent" }));
  t.after(async () => { release(); await aide.close(); });
  const work = await aide.work("me").create({ kind, title: "Inspect", instruction: "Initial evidence", trigger: kind === "routine" ? { cron: null, timezone: "UTC", event: "sample" } : null });
  if (kind === "routine") await aide.event({ id: "first",  topicId: "me", name: "sample", text: "initial observation" });
  firstId = aide.topics.inputStore.query("handlePending", work.uid!)[0]!.metadata.name;
  await aide.start();
  for (let i = 0; i < 200 && !fixture.requests.length; i++) await Bun.sleep(10);
  assert.equal(fixture.requests.length, 1);
  const resources = aide.runtime.plugins.resourceClient("personal");
  const { workType } = await import("../plugins/personal/work/resources.ts");
  const { INPUT_TYPE } = await import("../plugins/personal/input/model.ts");
  const { resourceRef } = await import("../plugins/personal/input/state.ts");
  laterId = "later";
  const c = aide.topics.resource("me")!;
  const task = aide.personal.store.resources.get<import("../plugins/personal/work/resources.ts").WorkSpec, import("../plugins/personal/work/agent-status.ts").WorkAgentStatus>(workType(kind), work.id);
  const at = new Date().toISOString();
  // Seed the result of Chief assessment; the real Work controllers own subsequent admission and execution.
  const prepared = await prepareSummary(resources, task, { text: "updated-work-understanding" });
  await resources.commit([
    ...prepared.writes,
    { operation: "patchStatus", resource: task, patch: { idleSince: null, agentStoppedAt: null, ...prepared.status } },
    { operation: "create", type: INPUT_TYPE, name: laterId,
      spec: { origin: "source", originId: "fixture", attention, text: "later unique evidence" }, status: {
        topic: resourceRef(c), route: { completedAt: at, result: { topics: [resourceRef(c)], reason: "same topic" } },
        assess: { completedAt: at, result: { summary: "Delegate" } },
        handle: { [work.uid!]: { resource: resourceRef(task), assignedAt: at, request: { action: "context" } } },
      } },
  ]);
  for (let i = 0; i < 200 && !aide.topics.inputStore.get(laterId)?.status.handle?.[work.uid!]?.executionId; i++) await Bun.sleep(10);
  const later = aide.topics.inputStore.get(laterId)!.status.handle![work.uid!]!;
  assert.ok(later.executionId);
  const first = aide.topics.inputStore.get(firstId)!.status.handle![work.uid!]!;
  assert.equal(later.executionId, first.executionId);
  release(); await aide.settled();
  assert.equal(aide.work("me").read(work.id).status, kind === "task" ? "done" : "scheduled");
  for (const id of [firstId, laterId]) assert.ok(aide.topics.inputStore.get(id)!.status.handle![work.uid!]!.completedAt);
  assert.match(JSON.stringify(fixture.requests[1]!.messages), /later unique evidence/);
  const context = (request: Record<string, unknown>) => JSON.stringify((request.messages as Array<{ role: string; content: unknown }>).filter(m => m.role === "user" && messageText(m.content).includes("<aide_background")));
  assert.match(context(fixture.requests[1]!), /updated-work-understanding/);
  assert.match(context(fixture.requests[2]!), /Both inspected/, "A report refreshes the next model turn in the same invocation");
  const state = aide.runtime.executions.view(aide.invocations().map(i => i.invocationId));
  const admitted = [...state.harnessInputs.values()].find(i => i.delivery === (attention === InputAttention.Immediate ? "steer" : "followUp"));
  assert.equal(admitted?.deliveryOutcome, "applied");
});

/** @case Native compaction never persists a truncated checkpoint and can recover on the same session. */
test("Pi native compaction uses model output budget and resumes a valid checkpoint", { timeout: 20_000 }, async t => {
  let summaries = 0;
  const fixture = await setup(t, request => {
    const messages = request.messages as Array<{ role: string; content: unknown }>;
    const isSummary = messages.some(m => messageText(m.content).includes("context summarization assistant"));
    if (!isSummary) return { text: "Handled" };
    summaries++;
    assert.ok(Number(request.max_tokens ?? request.max_completion_tokens) > 800,
      "Summary output must not be capped to 0.8 * reserveTokens");
    return summaries === 1 ? { text: "Incomplete checkpoint", stop: "length" } : { text: "Valid checkpoint: review next input." };
  });
  const native = fixture.native();
  native.settingsManager.applyOverrides({ compaction: { enabled: false, reserveTokens: 1000, keepRecentTokens: 0 } });
  await fixture.run("Review this input", "first");
  const sessionId = native.sessionId;
  await assert.rejects(native.compact(), /generation hit the token cap/);
  assert.equal(native.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
  const compacted = await native.compact();
  assert.match(compacted.summary, /Valid checkpoint/);
  assert.equal(native.sessionManager.getEntries().filter(e => e.type === "compaction").length, 1);
  assert.equal(native.sessionId, sessionId);
  const completedSummaries = summaries;
  assert.ok(completedSummaries >= 2);
  await fixture.reopen();
  assert.equal(fixture.native().sessionId, sessionId);
  assert.equal((await fixture.run("Review a new independent input", "next")).stopReason, "end_turn");
  assert.ok(JSON.stringify(fixture.requests.at(-1)).includes("Valid checkpoint"));
  assert.equal(summaries, completedSummaries, "Resume must reuse the checkpoint");
});

/** @case Business context remains a current user-role prefix across tools, followUp, steer, compaction and resume. */
for (const operation of ["followUp", "steer"] as const) test(`Pi refreshes custom context during ${operation} and rebuilds it after native recovery`, { timeout: 20_000 }, async t => {
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  let context: Record<string, string> = { topics: "catalog-version-one", obsolete: "deleted-part-marker" };
  const fixture = await setup(t, (request, index) => {
    if (JSON.stringify(request.messages).includes("context summarization assistant")) {
      assert.doesNotMatch(JSON.stringify(request.messages), /catalog-version|deleted-part-marker/, "Current background is not historical summarization material");
      return { text: "Checkpoint: keep handling inputs." };
    }
    return { text: "Processed", ...(index === 0 ? { pause } : {}) };
  }, "pi", undefined, undefined, () => { const snapshot = { ...context }; return { text: () => JSON.stringify(snapshot) }; });
  const background = (request: Record<string, unknown>) => (request.messages as Array<{ role: string; content: unknown }>).filter(m => messageText(m.content).includes("<aide_background"));
  const running = fixture.run("input one", "live-context");
  for (let i = 0; i < 200 && !fixture.requests.length; i++) await Bun.sleep(10);
  assert.equal(fixture.requests.length, 1);
  assert.match(JSON.stringify(background(fixture.requests[0]!)), /catalog-version-one/);
  assert.ok(background(fixture.requests[0]!).every(m => m.role === "user"));
  context = { topics: "catalog-version-two" };
  const accepted = await fixture.adapter[operation]!(fixture.ref(), { invocationId: "live-context", messageId: "next-input", blocks: [{ type: "text", text: "input two" }] });
  assert.equal(accepted.accepted, true);
  release(); await running;
  const request = fixture.requests[1]!;
  assert.equal(background(request).length, 1);
  assert.match(JSON.stringify(background(request)), /catalog-version-two/);
  assert.doesNotMatch(JSON.stringify(request.messages), /catalog-version-one|deleted-part-marker/);
  assert.equal((request.messages as Array<{ role: string }>).find(m => m.role === "user"), background(request)[0], "Business background precedes input history");
  await fixture.run("same state", "unchanged");
  assert.deepEqual(background(fixture.requests.at(-1)!), background(request), "Unchanged background keeps an identical prefix");
  assert.doesNotMatch(JSON.stringify(fixture.native().sessionManager.getEntries()), /catalog-version|deleted-part-marker/, "Derived material does not accumulate in native history");
  fixture.native().settingsManager.applyOverrides({ compaction: { enabled: false, reserveTokens: 1000, keepRecentTokens: 0 } });
  await fixture.native().compact();
  const id = fixture.native().sessionId;
  context = { topics: "catalog-version-three-after-restart" };
  await fixture.reopen();
  assert.equal(fixture.native().sessionId, id);
  await fixture.run("after restart", "resumed-context");
  assert.match(JSON.stringify(background(fixture.requests.at(-1)!)), /catalog-version-three-after-restart/);
  assert.doesNotMatch(JSON.stringify(fixture.requests.at(-1)!.messages), /catalog-version-two/);
});

test("Pi refuses stale context when reading current resources fails", { timeout: 20_000 }, async t => {
  let fail = true;
  const fixture = await setup(t, () => ({ text: "Processed" }), "pi", undefined, undefined, () => {
    if (fail) throw new Error("Current resource unavailable");
    return { text: () => "recovered resource" };
  });
  await fixture.run("first", "unavailable");
  assert.equal(fixture.requests.length, 0);
  fail = false;
  await fixture.run("new input", "recovered");
  assert.equal(fixture.requests.length, 1);
  assert.match(JSON.stringify(fixture.requests[0]!.messages), /recovered resource/);
});

/** @case A failed refresh after a tool stops inference; it must not silently continue with old resource facts. */
test("Pi stops the current loop when context cannot refresh between tool turns", { timeout: 20_000 }, async t => {
  let fail = false;
  const fixture = await setup(t, () => {
    fail = true;
    return { tool: "bash", args: { command: "printf fixture" } };
  }, "pi", undefined, undefined, () => {
    if (fail) throw new Error("Resource refresh failed");
    return { text: () => "initial resource state" };
  });
  const result = await fixture.run("Inspect", "refresh-failed");
  assert.equal(fixture.requests.length, 1);
  assert.notEqual(result.stopReason, "end_turn");
});

/** @case Native Session remains authoritative; provider request evidence survives close/resume without copying response bodies. */
test("Pi Observation preserves request Background and stable native links after resume", async t => {
  let background = "current background v1";
  const f = await setup(t, () => ({ text: "native-only answer" }), "pi", { provider: "fixture", id: "test-model" }, undefined,
    async () => ({ text: () => background }), true);
  await f.run("first input", "first");
  const id = f.binding().identity.id;
  const first = await f.observation.read(f.config.cwd, f.config.config, id);
  const models = first.nodes.filter(n => n.kind === "model_call") as ModelCall[];
  assert.equal(models.length, 1);
  assert.match(JSON.stringify(models[0]!.request), /current background v1/);
  assert.match(JSON.stringify(models[0]!.response), /native-only answer/);
  assert.doesNotThrow(() => inspect(first));
  await f.reopen(); background = "current background v2";
  await f.run("followup input", "second");
  const resumed = await f.observation.read(f.config.cwd, f.config.config, id);
  const resumedModels = resumed.nodes.filter(n => n.kind === "model_call") as ModelCall[];
  assert.equal(resumedModels.length, 2); assert.equal(resumedModels[0]!.id, models[0]!.id);
  assert.match(JSON.stringify(resumedModels[1]!.request), /current background v2/);
  assert.equal(readdirSync(f.observation.directory).length, 1);
  const supplement = readObservation(join(f.observation.directory, readdirSync(f.observation.directory)[0]!), id);
  assert.equal(supplement.nodes.some(n => JSON.stringify((n as ModelCall).response ?? {}).includes("native-only answer")), false);
  const native = SessionManager.open(f.native().sessionFile!);
  assert.equal(JSON.stringify(native.getEntries()).includes("current background v2"), false);
});

/** @case Deferred arrivals never enter native queues, but an active Chief may discover and assess them. */
test("Reading a late Deferred Input does not consume its scheduling obligation", { timeout: 20_000 }, async t => {
  let release!: () => void; const pause = new Promise<void>(resolve => { release = resolve; });
  const fixture = await setup(t, (_request, index) => index === 0 ? { tool: "read_input", args: {}, pause }
    : index === 1 ? { tool: "read_input", args: { inputId: "deferred" } }
    : { text: "Handled internally" });
  const home = join(fixture.config.cwd, "deferred-home");
  const aide: Aide = new Aide(home, { cwd: fixture.config.cwd, timezone: "UTC", defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      chiefSession: aide.chiefSession(ports.scope, fixture.config.config) }) }, pino({ level: "silent" }));
  t.after(async () => { release(); await aide.close(); });
  const c = await aide.topics.ensure("me"); await aide.start();
  await aide.topics.submit("first", { topicId: "me", origin: "source", originId: "fixture", attention: InputAttention.Normal, text: "request" });
  for (let i = 0; i < 200 && !fixture.requests.length; i++) await Bun.sleep(10);
  assert.equal(fixture.requests.length, 1);
  await aide.topics.submit("deferred", { topicId: "me", origin: "source", originId: "fixture", attention: InputAttention.Deferred, text: "late-deferred-evidence" });
  for (let i = 0; i < 200 && !aide.topics.inputStore.get("deferred")?.status.route?.completedAt; i++) await Bun.sleep(10);
  const before = aide.topics.inputStore.get("deferred")!.status.assess!;
  assert.equal(before.executionId, undefined);
  assert.equal(aide.topics.resource("me")!.status.execution!.admissionRevision, 0);
  release(); await aide.settled();
  const first = aide.topics.inputStore.get("first")!.status.assess!;
  const deferred = aide.topics.inputStore.get("deferred")!.status.assess!;
  assert.ok(first.completedAt); assert.equal(deferred.completedAt, undefined); assert.equal(deferred.startedAt, undefined);
  assert.equal(deferred.executionId, undefined, "read-only discovery does not create automatic admission");
  assert.match(JSON.stringify(fixture.requests[2]!.messages), /late-deferred-evidence/);
  assert.equal(aide.invocations().filter(i => i.topicId === "me").length, 1);
  const state = aide.runtime.executions.view(aide.invocations().map(i => i.invocationId));
  assert.ok([...state.harnessInputs.values()].every(i => i.delivery !== "steer" && i.delivery !== "followUp"));
});

/** @case Weave changes resources only; the owning Topic Reconcile schedules a separate review Input after business, sharing the native session. */
test("Weave queues a review Input after busy Chief business without mixing tools", { timeout: 20_000 }, async t => {
  const { ConfigSchema } = await import("../src/config.ts");
  const { WEAVE_TYPE } = await import("../plugins/personal/weave/model.ts");
  const { groupTopics } = await import("../plugins/personal/weave/service.ts");
  const { understandingVersion } = await import("../plugins/personal/topic/tree.ts");
  let release!: () => void; const pause = new Promise<void>(resolve => { release = resolve; });
  let aide: Aide;
  const fixture = await setup(t, (_request, index) => {
    if (index === 0) return { tool: "read_input", args: { inputId: "first" }, pause };
    if (index === 1) return { text: "Business finished" };
    if (index === 2) {
      const parent = aide.topics.resource("parent")!;
      return { tool: "upsert_note", args: { summaryOf: resourceRef(parent), version: contentVersion(parent), text: "Combined understanding" } };
    }
    return { text: "Done" };
  });
  aide = new Aide(join(fixture.config.cwd, "weave-notify-home"), { cwd: fixture.config.cwd, timezone: "UTC",
    config: ConfigSchema.parse({ plugins: { personal: { weave: { enabled: false } } } }), defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness }, chiefSession: aide.chiefSession(ports.scope, fixture.config.config) }),
  }, pino({ level: "silent" }));
  t.after(async () => { release(); await aide.close(); });
  const parent = await aide.topics.ensure("parent"), child = await aide.topics.ensure("child");
  const resources = aide.runtime.plugins.resourceClient("personal");
  const weave = await resources.create(WEAVE_TYPE, { name: "global", spec: {}, status: {} });
  const notices: any[] = [];
  const submit = aide.personal.submitTopic.bind(aide.personal);
  t.mock.method(aide.personal, "submitTopic", async (scope: Parameters<typeof submit>[0], args: unknown) => {
    if ((args as any).weaveRevision) notices.push({ scope, args });
    return submit(scope, args);
  });
  await aide.start();
  await aide.topics.submit("first", { topicId: "parent", origin: "source", originId: "fixture", text: "first" });
  for (let n = 0; n < 200 && !fixture.requests.length; n++) await Bun.sleep(10);
  assert.equal(fixture.requests.length, 1);
  await groupTopics(resources, weave, { topics: [{ reason: "A shared investigation uses both sources", uid: child.metadata.uid, version: understandingVersion(child) }],
    parent: { uid: parent.metadata.uid, version: understandingVersion(aide.topics.resource("parent")!) } });
  await Bun.sleep(100);
  assert.equal(aide.topics.resource("parent")!.status.notifiedWeaveRevision ?? 0, 0);
  assert.equal(notices.length, 0);
  assert.equal(fixture.requests.length, 1, "maintenance must wait for business");
  release(); await aide.settled();
  assert.match(JSON.stringify(fixture.requests.at(-1)!.messages), /domain_change/);
  assert.ok((fixture.requests.at(-1)!.tools as { function: { name: string } }[]).some(tool => tool.function.name === "move_topic"));
  assert.equal(aide.invocations().filter(i => i.topicId === "parent").length, 2, "maintenance gets its own idle turn");
  assert.equal(aide.topics.resource("parent")!.status.notifiedWeaveRevision, 1);
  assert.equal(summaryText(aide.topics.resources, aide.topics.resource("parent")!), "");
  assert.ok(aide.topics.inputStore.list().find(i => i.spec.origin === "aide:organize")!.status.assess?.completedAt);
  const state = aide.runtime.executions.view(aide.invocations().map(i => i.invocationId));
  assert.equal([...state.harnessInputs.values()].filter(i => i.delivery === "followUp").length, 0);
  assert.ok(aide.topics.inputStore.get("first")!.status.assess?.executionId);
});

/** @case A reused native session scopes tools and Usage to each independently dispatched Input. */
test("Direct channel delivery binds its reply to a separate Stream in the same invocation", { timeout: 20_000 }, async t => {
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const fixture = await setup(t, (_request, index) => index === 0 ? { text: "First reply", pause } : { text: "Second reply" });
  const aide: Aide = new Aide(join(fixture.config.cwd, "direct-replies"), { cwd: fixture.config.cwd, timezone: "UTC",
    defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      chiefSession: aide.chiefSession(ports.scope, fixture.config.config) }) }, pino({ level: "silent" }));
  t.after(async () => { release(); await aide.close(); });
  await aide.start();
  const send = (id: string) => receiveDomain(aide, fixtureIncoming({ channelId: "web", topicId: "me", id, text: id }));
  const first = await send("first");
  for (let i = 0; i < 300 && !fixture.requests.length; i++) await Bun.sleep(10);
  const second = await send("second");
  for (let i = 0; i < 300 && !aide.topics.inputStore.get(second.inputId)?.status.assess?.executionId; i++) await Bun.sleep(10);
  assert.equal(aide.topics.inputStore.get(second.inputId)?.status.assess?.executionId, aide.topics.inputStore.get(first.inputId)?.status.assess?.executionId);
  release();
  await aide.settled();
  const replies = aide.outputStore.list().map(o => ({ id: o.spec.replyTo?.input.name, phase: aide.outputStore.streams.get(o.spec.stream).status.phase,
    text: aide.outputs().find(view => view.id === o.metadata.name)?.text }));
  assert.deepEqual(new Set(replies.map(r => r.id)), new Set([first.inputId, second.inputId]));
  assert.ok(replies.every(r => r.phase !== "open"));
  assert.doesNotMatch(replies.find(r => r.id === first.inputId)?.text ?? "", /Second reply/);
  assert.match(replies.find(r => r.id === second.inputId)?.text ?? "", /Second reply/);
});

for (const arrival of ["source", "handoff"] as const) test(`${arrival} joins a running Curate and receives business tools at native delivery`, { timeout: 20_000 }, async t => {
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const fixture = await setup(t, (_request, index) => ({ text: "Handled", ...(index === 0 ? { pause } : {}) }));
  const aide: Aide = new Aide(join(fixture.config.cwd, "curate-followup"), { cwd: fixture.config.cwd, timezone: "UTC",
    defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      chiefSession: aide.chiefSession(ports.scope, fixture.config.config) }) }, pino({ level: "silent" }));
  t.after(async () => { release(); await aide.close(); });
  const topic = await aide.topics.ensure("me");
  await aide.runtime.plugins.resourceClient("personal").patchStatus(topic, { chiefWorkload: { completed: 10, reviewed: 0 }, lastInputAt: new Date().toISOString() });
  await aide.start();
  for (let i = 0; i < 300 && !fixture.requests.length; i++) await Bun.sleep(10);
  assert.equal(fixture.requests.length, 1);
  const review = aide.topics.inputStore.list().find(i => i.spec.origin === "aide:curate")!;
  let inputId = "arrival";
  if (arrival === "source") {
    await aide.topics.submit(inputId, { topicId: "me", origin: "source", originId: "fixture", attention: InputAttention.Normal, text: "Updated delivery date" });
  } else {
    const source = await aide.receive(fixtureIncoming({ channelId: "web", topicId: "gate", id: "gate-request", text: "@me Verify the checkout" }));
    const [handoff] = aide.topics.inputStore.query("gateSource", aide.topics.inputStore.get(source.inputId)!.metadata.uid);
    assert.equal(handoff!.spec.attention, InputAttention.Immediate);
    inputId = handoff!.metadata.name;
  }
  for (let i = 0; i < 300 && !aide.topics.inputStore.get(inputId)?.status.assess?.executionId; i++) await Bun.sleep(10);
  assert.equal(aide.topics.inputStore.get(inputId)?.status.assess?.executionId, review.status.assess?.executionId);
  release();
  await aide.settled();
  const tools = fixture.requests.map(r => (r.tools as { function: { name: string } }[]).map(tool => tool.function.name));
  assert.ok(tools[0]!.includes("confirm_curated_notes"));
  assert.ok(tools[1]!.includes("say"));
  assert.ok(!tools[1]!.includes("confirm_curated_notes"));
  assert.ok(JSON.stringify(fixture.requests[1]!.messages).includes("Current Input origin: " + (arrival === "source" ? "source" : "channel")));
  assert.ok(aide.topics.inputStore.get(inputId)?.status.assess?.completedAt);
});

test("Chief selects tools and records Usage for successive executions on the same Pi session", { timeout: 30_000 }, async t => {
  const { Type } = await import("typebox");
  const { BUSINESS_INPUT_ORIGINS } = await import("../plugins/personal/chief/agent/input-tools.ts");
  type Task = import("../plugins/personal/chief/agent/input-tools.ts").ChiefInputTask;
  let task: Task = { executionId: "review-run", origin: "aide:curate", inputs: [
    { id: "maintenance", origin: "aide:curate", text: "Review changed Notes" },
  ] };
  let reviewed = 0, said = 0;
  const switched: string[] = [];
  const fixture = await setup(t, (request, index) => {
    const names = (request.tools as { function: { name: string } }[]).map(tool => tool.function.name);
    assert.ok(!names.includes("write"), "task switches must retain caller tool restrictions");
    if (index < 3) {
      assert.ok(names.includes("maintenance_action")); assert.ok(!names.includes("memory_add"));
      assert.ok(!names.includes("say")); assert.ok(!names.includes("bash"));
    } else {
      assert.ok(names.includes("say")); assert.ok(names.includes("bash"));
      assert.ok(!names.includes("maintenance_action")); assert.ok(!names.includes("memory_add"));
      assert.match(JSON.stringify(request.messages), /Current Input origin: channel/);
    }
    if (index === 0) return { tool: "say", args: {} };
    if (index === 1) return { tool: "maintenance_action", args: {} };
    if (index === 2) return { text: "Review complete" };
    if (index === 3) return { tool: "maintenance_action", args: {} };
    if (index === 4) return { tool: "say", args: {} };
    return { text: "Answered the immediate input", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };
  }, "chief");
  const result = () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} });
  const { UsageStore } = await import("../plugins/personal/observation/usage-store.ts");
  const usageStore = new UsageStore(join(fixture.config.cwd, "usage.sqlite"));
  t.after(() => usageStore.close());
  const session = await openFixtureDomain({ ...fixture.config, owner: { ...fixture.config.owner, uid: "usage-test" },
    config: { ...fixture.config.config, observeEntry: usageStore.record.bind(usageStore) }, work: fixture.work, inputBinding: {
    read: () => task,
    changed: current => switched.push(current.origin),
  }, tools: [
    { name: "maintenance_action", label: "Review", inputOrigins: ["aide:curate"], description: "Review notes",
      parameters: Type.Object({}), async execute() {
        reviewed++;
        return result();
      } },
    { name: "say", label: "Say", inputOrigins: BUSINESS_INPUT_ORIGINS, description: "Answer business input",
      parameters: Type.Object({}), async execute() { said++; return result(); } },
  ] });
  session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "write"));
  try {
    await session.prompt('Activation: {"inputId":"maintenance"}');
    task = { executionId: "business-run", origin: "channel", inputs: [{ id: "business", origin: "channel", text: "Answer now" }] };
    await session.prompt("Answer now");
    assert.equal(fixture.requests.length, 6);
    assert.equal(reviewed, 1); assert.equal(said, 1);
    const observed = [...usageStore.calls(0, Date.now(), { window: "24h", role: "chief" })];
    assert.deepEqual(observed.map(call => call.origin),
      ["aide:curate", "aide:curate", "aide:curate", "business", "business", "business"]);
    assert.equal(new Set(observed.map(call => call.session)).size, 1);
    assert.deepEqual(observed.filter(call => call.input !== null).map(call => [call.input, call.output]), [[10, 5]]);
    assert.deepEqual(switched, ["aide:curate", "channel"]);
    assert.match(JSON.stringify(fixture.requests[1]!.messages), /not found|unavailable|not available/i);
    assert.match(JSON.stringify(fixture.requests[4]!.messages), /not found|unavailable|not available/i);
  } finally { session.dispose(); }
});

test("followup cannot create Work or revise another Ongoing", async t => {
  const fixture = await setup(t, (_request, index) => {
    if (index === 0) return { tool: "upsert_work", args: { kind: "ongoing", title: "Another responsibility" } };
    if (index === 1) return { tool: "upsert_work", args: { kind: "ongoing", workId: "other", version: "1", progress: "Updated" } };
    return { text: "Continue the assigned check only" };
  }, "chief");
  const session = await openFixtureDomain({ ...fixture.config, work: fixture.work, inputBinding: {
    read: () => ({ executionId: "check", origin: "aide:followup", inputs: [{ id: "assigned", origin: "aide:followup", text: "Verify receipt" }] }),
    ongoingUid: async () => "unrelated-check", changed() {},
  } });
  try {
    await session.prompt("Verify receipt");
    assert.equal(fixture.requests.length, 3);
    const transcript = JSON.stringify(fixture.requests[2]!.messages);
    assert.equal(transcript.match(/Use only the Ongoing referenced by the admitted followup/g)?.length, 2);
    assert.deepEqual(fixture.work.listItems(), []);
  } finally { session.dispose(); }
});

/** @case Restoring native review history does not retain its tool scope for a new business execution. */
test("Chief restores the same session with the new execution's Input tools", { timeout: 20_000 }, async t => {
  const fixture = await setup(t, () => ({ text: "Done" }), "chief");
  let task: import("../plugins/personal/chief/agent/input-tools.ts").ChiefInputTask = {
    executionId: "review", origin: "aide:curate", inputs: [{ id: "review", origin: "aide:curate", text: "Review" }],
  };
  const inputBinding: import("../plugins/personal/chief/agent/input-tools.ts").ChiefInputBinding = {
    read: () => task, changed() {},
  };
  const first = await openFixtureDomain({ ...fixture.config, work: fixture.work, inputBinding });
  const sessionId = first.sessionId;
  try {
    await first.sendCustomMessage({ customType: "aide.input", content: "Review input", display: true,
      details: { deliveryId: "review", inputs: [{ id: "review", origin: "aide:curate" }] } }, { triggerTurn: true });
    assert.equal(first.sessionManager.getEntries().filter(entry => entry.type === "compaction").length, 1);
  } finally { first.dispose(); }
  task = { executionId: "business", origin: "channel", inputs: [{ id: "business", origin: "channel", text: "Respond now" }] };
  const resumed = await openFixtureDomain({ ...fixture.config, sessionId, work: fixture.work, inputBinding });
  try {
    await resumed.prompt("Business input");
    assert.equal(resumed.sessionId, sessionId);
    const names = (index: number) => (fixture.requests[index]!.tools as { function: { name: string } }[]).map(tool => tool.function.name);
    assert.ok(names(0).includes("upsert_work"));
    assert.ok(names(1).includes("upsert_work")); assert.ok(!names(1).includes("memory_add"));
    const transcript = JSON.stringify(fixture.requests[1]!.messages);
    assert.doesNotMatch(transcript, /Review input/); assert.match(transcript, /Business input/);
    assert.match(transcript, /Use list_inputs and list_notes/);
    assert.match(transcript, /Current Input origin: channel/);
    assert.doesNotMatch(transcript, /Current Input origin: aide:curate/);
  } finally { resumed.dispose(); }
});

test("Chief Summary tools edit only the owner of the admitted Input", async t => {
  const args = [
    { noteId: "unrelated", version: "v1", text: "Unrelated" },
    { summaryOf: { apiVersion: "aide.dev/v1alpha3", kind: "Person", namespace: "v1", name: "other", uid: "other-id" }, text: "Misattributed" },
    { noteId: "selected", version: "v1", text: "Verified scope" },
  ];
  const fixture = await setup(t, (_request, index) => index < args.length ? { tool: "upsert_note", args: args[index] } : { text: "Done" }, "chief");
  const written: unknown[] = [];
  const session = await openFixtureDomain({ ...fixture.config, work: fixture.work,
    topicNote: async update => { written.push(update); return {}; },
    inputBinding: {
      read: () => ({ executionId: "review", origin: "aide:summary", inputs: [
        { id: "request", origin: "aide:summary", text: "Review selected Person", summaryOwnerUid: "selected-id" }] }),
      changed() {},
      noteSummaryOwner: async id => id + "-id",
    } });
  try { await session.prompt("Review this person"); }
  finally { session.dispose(); }
  assert.deepEqual(written, [args[2]]);
});

test("Stow compacts an observed large prompt without asking the model for another business answer", { timeout: 30_000 }, async t => {
  const { ConfigSchema } = await import("../src/config.ts");
  let summaries = 0, business = 0, tokens = 1000, rejectSummary = false;
  const fixture = await setup(t, request => {
    if ((request.messages as { content: unknown }[]).some(m => messageText(m.content).includes("context summarization assistant"))) {
      summaries++;
      return { text: "Historical checkpoint for earlier work", stop: rejectSummary ? "length" : "stop" };
    }
    business++;
    return { text: "Choose the blue option or the green option.", usage: { prompt_tokens: tokens, completion_tokens: 10, total_tokens: tokens + 10 } };
  });
  const pi = fixture.config.config;
  const aide: Aide = new Aide(join(fixture.config.cwd, "stow-home"), { cwd: fixture.config.cwd, timezone: "UTC",
    config: ConfigSchema.parse({ plugins: { personal: { topic: { stowPromptTokens: 1000 } } } }), defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness }, chiefSession: aide.chiefSession(ports.scope, {
      ...pi, settings: { ...pi.settings, compaction: { enabled: false, keepRecentTokens: 500, reserveTokens: 1500 } },
    }) }),
  }, pino({ level: "silent" }));
  t.after(() => aide.close());
  await aide.start();
  await aide.topics.ensure("stow");
  const send = async (id: string, text: string) => {
    await aide.topics.submit(id, { topicId: "stow", origin: "source", originId: "fixture", text });
    await aide.settled();
    assert.ok(aide.topics.inputStore.get(id)!.status.assess?.completedAt);
  };
  const topic = () => aide.topics.resource("stow")!;
  const requests = () => aide.topics.inputStore.list().filter(i => i.spec.origin === "aide:stow");
  await send("old", "Old evidence ".repeat(500));
  const sessionId = topic().status.agent!.sessionId;
  assert.equal(topic().status.agent!.promptTokens, 1000);
  assert.equal(requests().length, 0);
  tokens = 4000;
  await send("recent", "Which option, A or B?");
  assert.ok(summaries > 0);
  assert.equal(business, 2);
  assert.equal(requests().length, 1);
  assert.ok(requests()[0]!.status.assess?.completedAt);
  assert.equal(topic().status.agent!.promptTokens, undefined);
  assert.equal(topic().status.chiefWorkload?.completed, 2);
  rejectSummary = true;
  await send("more", "More evidence ".repeat(500));
  assert.equal(requests().length, 2);
  assert.equal(business, 3);
  assert.equal(topic().status.agent!.sessionId, sessionId);
  tokens = 600;
  await send("answer", "Use option B");
  assert.equal(topic().status.agent!.promptTokens, 600);
  assert.equal(requests().length, 2);
});


test("Chief can retrieve an earlier Input after curate compacts its history", { timeout: 30_000 }, async t => {
  let recall = false, lookup = 0;
  const fixture = await setup(t, () => {
    if (recall) {
      lookup++;
      if (lookup === 1) return { tool: "list_inputs", args: {} };
      if (lookup === 2) return { tool: "read_input", args: { inputId: "zone-evidence" } };
    }
    return { text: "Done" };
  });
  const aide: Aide = new Aide(join(fixture.config.cwd, "zone-home"), { cwd: fixture.config.cwd, timezone: "UTC",
    defaultHarnessConfig: { id: "default", harness: "pi" },
    createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, targetConfig: { harness: target.harness },
      chiefSession: aide.chiefSession(ports.scope, fixture.config.config) }),
  }, pino({ level: "silent" }));
  t.after(() => aide.close());
  await aide.start();
  await aide.topics.ensure("zone");
  const send = async (id: string, origin: "source" | "aide:curate", text: string) => {
    await aide.topics.submit(id, { topicId: "zone", origin, originId: "fixture", text });
    await aide.settled();
    assert.ok(aide.topics.inputStore.get(id)!.status.assess?.completedAt);
  };
  await send("zone-open", "source", "Receipt tracking");
  await send("zone-evidence", "source", "The original receipt was ZC746.");
  const sessionId = aide.topics.resource("zone")!.status.agent!.sessionId;
  const beforeReview = fixture.requests.length;
  await send("zone-review", "aide:curate", "Review receipt records");
  assert.equal(fixture.requests.length, beforeReview + 1);
  assert.equal(aide.topics.resource("zone")!.status.agent!.promptTokens, undefined);
  const review = JSON.stringify(fixture.requests.at(-1)!.messages);
  assert.match(review, /ZC746/);
  assert.match(review, /Review receipt records/);
  recall = true;
  const start = fixture.requests.length;
  await send("find-record", "source", "Find the original receipt");
  const transcript = (offset: number) => JSON.stringify(fixture.requests[start + offset]!.messages);
  assert.match(transcript(0), /Use list_inputs and list_notes/);
  assert.match(transcript(0), /<aide_background>/);
  assert.match(transcript(0), /Find the original receipt/);
  assert.doesNotMatch(transcript(0), /ZC746|zone-evidence|Review receipt records/);
  assert.match(transcript(1), /zone-evidence/);
  assert.match(transcript(2), /ZC746/);
  assert.equal(aide.topics.resource("zone")!.status.agent!.sessionId, sessionId);
});

test("A truncated curate answer keeps the Chief transcript", async t => {
  const fixture = await setup(t, () => ({ text: "Partial review", stop: "length" }));
  const config = fixture.config.config;
  const session = await openFixtureDomain({ ...fixture.config, work: fixture.work, config: {
    ...config, settings: { ...config.settings, compaction: { enabled: false }, retry: { enabled: false } },
  } });
  try {
    await session.sendCustomMessage({ customType: "aide.input", content: "Unfinished review", display: true,
      details: { deliveryId: "review", inputs: [{ origin: "aide:curate" }] } }, { triggerTurn: true });
    const entries = session.sessionManager.getBranch();
    assert.ok(entries.some(e => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "length"));
    assert.ok(!entries.some(e => e.type === "compaction"));
    assert.match(JSON.stringify(session.messages), /Unfinished review/);
  } finally { session.dispose(); }
});

/** @case Even a followUp after an assistant stop retains the whole execution. Only the next execution sees references. */
test("Chief projects completed reads across live delivery and native resume", { timeout: 30_000 }, async t => {
  const { Type } = await import("typebox");
  const { noteResult } = await import("../plugins/personal/messages.ts");
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  t.after(() => release());
  const fixture = await setup(t, (_request, index) => {
    if (index === 0 || index === 3) return { tool: "read_note", args: {} };
    if (index === 1) return { text: "First answer", pause };
    return { text: "Done" };
  }, "chief");
  const note = { uid: "uid-one", id: "note-one", version: "v1", name: "Design", text: "note-payload-v1 ".repeat(500) };
  let executionId = "first";
  const projections: number[] = [];
  const open = (sessionId?: string) => openFixtureDomain({ ...fixture.config, sessionId, work: fixture.work,
    inputBinding: {
      read: () => ({ executionId, origin: "channel", inputs: [{ id: executionId, origin: "channel", text: "Check evidence" }] }),
      changed() {}, onProjection: (_, count) => projections.push(count),
    },
    tools: [{ name: "read_note", inputOrigins: ["channel"], label: "Note", description: "Read evidence",
      parameters: Type.Object({}), async execute() { return noteResult(note); } }],
  });
  const input = (deliveryId: string) => ({ customType: "aide.input", content: "Request " + deliveryId, display: true,
    details: { deliveryId, inputs: [{ id: deliveryId, origin: "channel" }] } });
  const results = (i: number) => (fixture.requests[i]!.messages as { role: string; content: string; tool_call_id: string }[])
    .filter(m => m.role === "tool");
  const first = await open();
  const sessionId = first.sessionId;
  try {
    const run = first.sendCustomMessage(input(executionId), { triggerTurn: true });
    for (let n = 0; n < 200 && fixture.requests.length < 2; n++) await Bun.sleep(10);
    assert.equal(fixture.requests.length, 2);
    await first.sendCustomMessage(input("first:more"), { deliverAs: "followUp" });
    release();
    await run;
    assert.match(results(1)[0]!.content, /note-payload-v1/);
    assert.deepEqual(results(2), results(1));
    assert.match(JSON.stringify(fixture.requests[2]!.messages), /Request first:more/);
    executionId = "second";
    note.version = "v2";
    note.text = "note-payload-v2 ".repeat(500);
    await first.sendCustomMessage(input(executionId), { triggerTurn: true });
    const old = results(3)[0]!;
    assert.equal(old.tool_call_id, results(1)[0]!.tool_call_id);
    assert.deepEqual(JSON.parse(old.content), { historical: true, kind: "note", uid: "uid-one", version: "v1", id: "note-one", name: "Design" });
    assert.match(JSON.stringify(fixture.requests[3]!.messages), /Request first.*First answer.*Request first:more/);
    assert.deepEqual(results(4)[0], old);
    assert.match(results(4)[1]!.content, /note-payload-v2/);
    assert.deepEqual(projections, [1]);
  } finally { first.dispose(); }
  executionId = "third";
  const resumed = await open(sessionId);
  try {
    await resumed.sendCustomMessage(input(executionId), { triggerTurn: true });
    assert.deepEqual(results(5)[0], results(3)[0]);
    assert.equal(JSON.parse(results(5)[1]!.content).version, "v2");
    assert.doesNotMatch(JSON.stringify(fixture.requests[5]!.messages), /note-payload-v1|note-payload-v2/);
    assert.deepEqual(projections, [1, 2]);
    const original = resumed.sessionManager.buildSessionContext().messages.filter(m => m.role === "toolResult");
    assert.deepEqual(original.map(m => messageText(m.content)), [results(1)[0]!.content, results(4)[1]!.content]);
  } finally { resumed.dispose(); }
});
