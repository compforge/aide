import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { observeEntries } from "../agents/pi/usage.ts";
import type { TopicDecision } from "../plugins/personal/topic/organization-receipt.ts";
import { UsageStore } from "../plugins/personal/observation/usage-store.ts";

test("Usage HTTP serves the role dashboard, scoped SessionView and per-call detail", async t => {
  const { mkdirSync } = await import("node:fs");
  const { default: pino } = await import("pino");
  const { Aide } = await import("../src/app.ts");
  const { fakeOptions } = await import("./fake-harness.ts");
  const { httpChannel } = await import("../src/api/index.ts");
  const { PiObservations, ObservationConfigSchema } = await import("../agents/pi/observation.ts");
  const dir = mkdtempSync(join(tmpdir(),"aide-usage-web-")), sessions = join(dir,"sessions");
  mkdirSync(sessions);
  const timestamp = new Date().toISOString();
  const records = [
    {type:"session",version:3,id:"session-1",cwd:dir,timestamp},
    {type:"custom",id:"scope",parentId:null,customType:"aide.agent-scope",data:{scope:"route:uid"},timestamp},
    {type:"message",id:"call",parentId:"scope",timestamp,message:{role:"assistant",provider:"test",model:"route-model",
      content:[{type:"text",text:"route fixture"}],usage:{input:6,output:2,cacheRead:2,cacheWrite:0,totalTokens:10},
      stopReason:"stop",timestamp:Date.now()}},
    {type:"usage",id:"warm",parentId:"call",timestamp,kind:"cache_warm",provider:"test",model:"route-model",
      usage:{input:1,output:0,cacheRead:4,cacheWrite:0}},
  ];
  writeFileSync(join(sessions,"route.jsonl"),records.map(r => JSON.stringify(r)).join("\n")+"\n");
  const dbPath = join(dir,"usage.sqlite");
  const writer = new UsageStore(dbPath);
  const native = observeEntries(SessionManager.open(join(sessions,"route.jsonl")), "route:uid", writer.record.bind(writer));
  const usage = { input:6,output:2,cacheRead:2,cacheWrite:0,totalTokens:10,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0} };
  const id = native.appendMessage({ role:"assistant", provider:"test", api:"openai-completions", model:"route-model",
    content:[{type:"text",text:"route fixture"}], usage, stopReason:"stop", timestamp:Date.now() });
  writer.record("route:uid", native.getSessionId(), native.getEntry(id)!);
  native.appendUsage("cache_warm","test","route-model",{...usage,input:1,output:0,cacheRead:4,totalTokens:5});
  native.appendMessage({role:"toolResult",toolName:"route_input",toolCallId:"route",isError:false,
    content:[{type:"text",text:'{"routed":"input-1"}'}],timestamp:Date.now()});
  const weave = observeEntries(SessionManager.inMemory(dir), "weave:uid", writer.record.bind(writer));
  weave.appendMessage({ role: "assistant", provider: "test", api: "openai-completions", model: "weave-model",
    content: [{ type: "text", text: "weave fixture" }], usage, stopReason: "stop", timestamp: Date.now() });
  const move = { action: "move", topic: { id: "loans", name: "Reader loans" }, parent: { id: "library", name: "Library" } };
  const keep = { action: "keep", topic: { id: "events", name: "Events" } };
  const receipt = (toolName: string, decision: typeof move | typeof keep, isError = false) => weave.appendMessage({
    role: "toolResult", toolName, toolCallId: toolName, isError, content: [],
    details: { weaveDecisions: [decision] }, timestamp: Date.now(),
  });
  const moveId = receipt("group_topics", move);
  writer.record("weave:uid", weave.getSessionId(), weave.getEntry(moveId)!);
  receipt("keep_domain", keep);
  receipt("group_topics", { ...move, topic: { id: "failed", name: "Failed move" } }, true);
  const chief = observeEntries(SessionManager.inMemory(dir), "chief:uid", writer.record.bind(writer));
  chief.appendMessage({ role: "assistant", provider: "test", api: "openai-completions", model: "chief-model",
    content: [], usage, stopReason: "stop", timestamp: Date.now() });
  const split = { ...move, action: "split" };
  chief.appendMessage({ role: "toolResult", toolName: "split_topic", toolCallId: "split", isError: false,
    content: [], details: { topicDecisions: [split] }, timestamp: Date.now() });
  chief.appendMessage({ role: "toolResult", toolName: "move_topic", toolCallId: "move", isError: true,
    content: [], details: { topicDecisions: [move] }, timestamp: Date.now() });
  const usageStore = new UsageStore(dbPath, true);
  const log = pino({level:"silent"});
  const obs = new PiObservations(dir,ObservationConfigSchema.parse({}),log);
  const aide = new Aide(dir,{...fakeOptions({ execute: async () => "done" },dir),usageStore,
    readSession: (agent,role) => obs.read(dir,{ agentDir:dir },agent.sessionId,role) },log);
  const server = httpChannel(aide,log);
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    await aide.close();
    usageStore.close();
    writer.close();
    rmSync(dir,{ recursive:true,force:true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const get = (path: string) => fetch("http://127.0.0.1:"+address.port+path);
  for (const asset of ["/usage","/usage.css","/usage.js"]) assert.equal((await get(asset)).status,200);
  const response = await get("/usage/report?window=7d&role=route");
  assert.equal(response.status, 200, await response.clone().text());
  const report = await response.json();
  assert.deepEqual(report.roles.map((entry: { role: string }) => entry.role).sort(), ["chief", "route", "routine", "task", "weave"]);
  assert.equal(report.routeInputs, 1);
  assert.equal(report.minutes.reduce((sum: number, m: {tokens: number}) => sum + m.tokens, 0), 15);
  assert.ok(report.minutes.every((m: {at: number}) => m.at % 60_000 === 0));
  const filtered = await (await get("/usage/report?role=chief")).json();
  assert.ok(filtered.minutes.length > 0);
  const route = report.roles.find((r: {role: string}) => r.role==="route");
  assert.deepEqual([route.calls,route.total,route.auxiliaryTokens,route.p95],[1,15,5,8]);
  const query = "?role=route&id=session-1";
  assert.equal((await (await get("/usage/calls"+query)).json()).total,2);
  assert.match(await (await get("/usage/session"+query)).text(),/route fixture/);
  assert.equal((await get("/usage/session?id=session-1&role=gate")).status,404);
  renameSync(sessions, join(dir,"archived-sessions"));
  const weaveReport = await (await get("/usage/report?role=weave")).json();
  assert.equal(weaveReport.sessions.length, 1);
  assert.equal(weaveReport.sessions[0].id, weave.getSessionId());
  assert.equal(weaveReport.sessions[0].calls, 1);
  assert.equal("weaveDecisions" in weaveReport.sessions[0], false);
  assert.equal(weaveReport.weaveChanges.length, 1);
  assert.equal(weaveReport.weaveChanges[0].session, weave.getSessionId());
  assert.deepEqual(weaveReport.weaveChanges[0].decisions, [move]);
  assert.equal(report.weaveChanges, undefined);
  assert.equal(weaveReport.chiefChanges, undefined);
  assert.equal(filtered.weaveChanges, undefined);
  assert.equal(filtered.chiefChanges.length, 1);
  assert.equal(filtered.chiefChanges[0].session, chief.getSessionId());
  assert.deepEqual(filtered.chiefChanges[0].decisions, [split]);
  assert.deepEqual((await (await get("/usage/report?window=7d&role=route")).json()).roles, report.roles);
  assert.equal((await (await get("/usage/calls"+query)).json()).total,2);
  assert.equal((await get("/usage/report?window=30d")).status,400);
});

test("Weave changes count edits outside the top sessions and respect receipt time and model selection", async t => {
  const { usageReport } = await import("../plugins/personal/observation/usage.ts");
  const dir = mkdtempSync(join(tmpdir(), "aide-changes-"));
  const store = new UsageStore(join(dir, "usage.sqlite"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const now = Date.now(), scope = "weave:uid";
  const record = (session: string, id: string, at: number, message: Parameters<SessionManager["appendMessage"]>[0]) =>
    store.record(scope, session, { type: "message", id, parentId: null, timestamp: new Date(at).toISOString(), message });
  for (let i = 0; i <= 20; i++) {
    record(String(i), "call", now - 100, { role: "assistant", api: "openai-completions", provider: "test", model: i ? "large" : "small",
      content: [], stopReason: "stop", timestamp: now - 100, usage: { input: i + 1, output: 0, cacheRead: 0, cacheWrite: 0,
        totalTokens: i + 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  }
  const topic = { id: "history", name: "History" }, parent = { id: "library", name: "Library" };
  const receipt = (id: string, at: number, decisions: TopicDecision[]) => record("0", id, at, { role: "toolResult",
    toolName: id, toolCallId: id, isError: false, content: [], details: { weaveDecisions: decisions }, timestamp: at });
  receipt("group_topics", now - 2, [{ action: "group", topic, parent }, { action: "group", topic: { id: "arts", name: "Arts" }, parent }]);
  receipt("dissolve_topic", now - 1, [{ action: "dissolve", topic: parent }, { action: "move", topic, parent: { id: "gate", name: "Gate" } }]);
  receipt("earlier", now - 86_400_001, [{ action: "promote", topic, parent: { id: "gate", name: "Gate" } }]);
  const filter = { window: "24h", role: "weave" } as const;
  const report = usageReport(store, filter, now);
  assert.equal(report.sessions.length, 20);
  assert.ok(!report.sessions.some(s => s.id === "0"));
  assert.deepEqual(report.weaveChanges?.map(c => [c.action, c.session, c.decisions.length]), [["dissolve", "0", 2], ["group", "0", 2]]);
  assert.deepEqual(usageReport(store, { ...filter, model: "large" }, now).weaveChanges, []);
  assert.deepEqual(usageReport(store, { ...filter, model: "small" }, now).weaveChanges, report.weaveChanges);
  assert.deepEqual(usageReport(store, { ...filter, window: "7d" }, now).weaveChanges?.map(c => c.action), ["dissolve", "group", "promote"]);

  for (let i = 0; i < 25; i++) receipt("move-" + i, now - 200 - i, [{ action: "move", topic, parent }]);
  const recent = usageReport(store, filter, now).weaveChanges!;
  assert.equal(recent.length, 20);
  assert.deepEqual(recent.map(change => now - change.at), [1, 2, ...Array.from({ length: 18 }, (_, i) => 200 + i)]);
});
