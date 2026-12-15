import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { UsageStore } from "../plugins/personal/observation/usage-store.ts";
import { analyze } from "../eval/scripts/trajectory.ts";

const since = Date.parse("2026-01-01T00:00:00Z");
const until = since + 3600000;
const timestamp = new Date(since).toISOString();
const tokens = { input: 20, output: 5, cacheRead: 6, cacheWrite: 1 };
function model(id: string, parentId: string, tools: string[] = []) {
  return { type: "message", id, parentId, timestamp, message: { role: "assistant", provider: "test", model: "small",
    stopReason: tools.length ? "toolUse" : "stop", durationMs: 42, usage: tokens,
    content: tools.map(name => ({ type: "toolCall", id: "call-" + name, name, arguments: { body: "private" } })) } };
}
function result(id: string, parentId: string, name: string, isError: boolean, details = {}) {
  return { type: "message", id, parentId, timestamp, message: { role: "toolResult", isError, toolName: name,
    toolCallId: "call-" + name, content: [{ type: "text", text: "private" }], details } };
}
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "aide-eval-"));
  const usage = new UsageStore(join(home, "usage.sqlite"));
  t.after(() => { usage.close(); rmSync(home, { recursive: true, force: true }); });
  function record(role: string, session: string, entries: unknown[], scope = role) {
    for (const entry of entries) usage.record(role + ":owner", session, entry as SessionEntry, "business");
    const lines = [{ type: "session", id: session }, { type: "custom", customType: "aide.agent-scope",
      data: { scope: scope + ":owner" } }, ...entries].map(e => JSON.stringify(e));
    writeFileSync(join(home, "date_" + session + ".jsonl"), lines.join("\n") + "\n{");
  }
  return { options: { home, sessions: home, since, until }, record, usage };
}

test("eval scopes model costs and result links to their native session, branch and window", async t => {
  const { options, record } = fixture(t);
  record("route", "s1", [model("m", "root", ["read_input", "route_input", "other"]),
    result("read", "m", "read_input", true), result("r", "read", "route_input", false), model("end", "r"),
    { ...model("later", "r"), timestamp: new Date(until).toISOString() },
    result("wrong", "branch", "other", false)]);
  const details = { topicDecisions: [{ action: "keep", topic: { id: "t", name: "private" } }] };
  record("weave", "s2", [model("m", "root", ["keep_domain", "group_topics"]),
    result("ok", "m", "keep_domain", false, details), result("failed", "ok", "group_topics", true, details)]);
  const report = await analyze(options);
  const route = report.roles.find(r => r.role === "route")!;
  assert.equal(route.usage.calls, 2);
  assert.equal(route.usage.total, 64);
  assert.equal(route.durationMs.p95, 42);
  assert.equal(route.stopAfterRoute?.total, 32);
  assert.equal(route.rounds, 1);
  assert.equal(route.tools.find(t => t.name === "other")!.unknown, 1);
  assert.equal(route.examples["failed:read_input:other"]?.resultEntry, "read");
  assert.equal(route.malformed, 1);
  const weave = report.roles.find(r => r.role === "weave")!;
  assert.deepEqual(weave.decisions, { keep: 1 });
  assert.equal(weave.tools[0]?.failed, 1);
  assert.equal(report.stages, null);
  assert.ok(!JSON.stringify(report).includes("private"));
});

test("eval retains unmatched usage, separates auxiliary spend and counts shared Chief receipts independently", async t => {
  const { options, record, usage } = fixture(t);
  record("chief", "s1", [model("m", "root"), { type: "usage", id: "aux", kind: "warm", provider: "test",
    model: "small", timestamp, usage: tokens }], "route");
  usage.record("chief:x", "missing", { ...model("m", "root"), message: { ...model("m", "root").message, usage: undefined } } as unknown as SessionEntry);
  const db = new DatabaseSync(join(options.home, "resources.sqlite"));
  db.exec("CREATE TABLE resources(uid TEXT, scope TEXT, kind TEXT, data TEXT)");
  for (const [uid, completedAt] of [["a", timestamp], ["b", new Date(until).toISOString()]]) {
    const assess = { agent: { harness: "chief", sessionId: "s1" }, startedAt: timestamp, completedAt };
    db.prepare("INSERT INTO resources VALUES (?, 'personal', 'aide.dev/Input', ?)").run(uid!, JSON.stringify({
      object: { status: { assess, route: { completedAt } } },
    }));
  }
  db.close();
  const { roles, stages } = await analyze({ ...options, role: "chief" });
  assert.equal(roles.length, 1);
  const chief = roles[0]!;
  assert.equal(chief.usage.calls, 2);
  assert.equal(chief.usage.covered, 1);
  assert.equal(chief.usage.auxiliaryTokens, 32);
  assert.equal(chief.usage.total, 64);
  assert.equal(chief.matched, 0);
  assert.equal(chief.durationMs.p95, null);
  assert.deepEqual(chief.gaps.map(g => g.reason).sort(), ["missing file", "scope mismatch"]);
  assert.equal(stages?.["chief.assess"]?.started, 2);
  assert.equal(stages?.["chief.assess"]?.completed, 1);
  assert.equal(stages?.["chief.assess"]?.unconfirmed, 1);
});

test("eval distinguishes cursor depth changes from expired cursors and groups repeated split failures privately", async t => {
  const { options, record } = fixture(t);
  function pair(id: string, parent: string, name: string, args: object, text: string, failed = true) {
    const request = model(id, parent, [name]);
    Object.assign(request.message.content[0]!.arguments, args);
    const response = result(id + "-result", id, name, failed);
    response.message.content[0]!.text = text;
    return [request, response];
  }
  const cursorError = "Invalid or expired cursor; restart the query";
  record("weave", "w", [
    ...pair("a", "root", "tree_nodes", {}, '{"next":"private"}', false),
    ...pair("b", "a-result", "tree_nodes", { depth: 2, after: "private" }, cursorError),
    ...pair("c", "b-result", "tree_nodes", { depth: 1, after: "private" }, cursorError),
  ]);
  const split = { noteId: "private", version: "v1" };
  const error = "spec must contain only lossless JSON values";
  record("chief", "c", [
    ...pair("a", "root", "split_note", split, error),
    ...pair("b", "a-result", "split_note", split, error),
    ...pair("c", "b-result", "split_note", { ...split, version: "v2" }, error),
  ]);
  const report = await analyze(options);
  const weave = report.roles.find(r => r.role === "weave")!;
  assert.deepEqual(weave.tools[0]?.failures, { invalidCursor: 1, cursorDepthChanged: 1 });
  assert.deepEqual(report.roles.find(r => r.role === "chief")!.splitSpecFailures,
    { sourceVersions: 2, repeatedVersions: 1, maxAttempts: 2 });
  assert.ok(!JSON.stringify(report).includes("private"));
});
