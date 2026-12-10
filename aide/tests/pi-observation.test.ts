import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import type { ToolCall } from "@compforge/agent-observation";
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { PiObservations, ObservationConfigSchema } from "../agents/pi/observation.ts";
import { observationWriter, readObservation } from "@compforge/agent-pi/observation";

/** @case Concurrent sessions share a hard supplement budget; capture failures cannot fail agent events. */
test("Pi supplement budgets reserve active capacity and retain a readable gap without unbounded files", t => {
  const directory = mkdtempSync(join(tmpdir(), "aide-observation-budget-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const warnings: unknown[] = [];
  const log = { warn: (data: unknown) => { warnings.push(data); } };
  const config = ObservationConfigSchema.parse({ captureRequests: true, maxSessionBytes: 2048, maxBytes: 4096 });
  const observations = new PiObservations(directory, config, log);
  const first = SessionManager.inMemory(directory), second = SessionManager.inMemory(directory), third = SessionManager.inMemory(directory);
  const a = observations.open(first), b = observations.open(second), blocked = observations.open(third);
  assert.equal(blocked.manager, third); assert.equal(warnings.length, 1);
  let emit: ((event: AgentEvent) => void) | undefined;
  const session = { agent: { streamFunction() {}, subscribe(callback: (event: AgentEvent) => void) { emit = callback; return () => { emit = undefined; }; } }, dispose() {} } as unknown as AgentSession;
  a.bind(session);
  const oversized = { type: "tool_execution_start" as const, toolCallId: "t", toolName: "tool", args: { text: randomBytes(8000).toString("hex") } };
  assert.doesNotThrow(() => emit!(oversized));
  const files = readdirSync(directory);
  assert.equal(files.length, 1); assert.ok(statSync(join(directory, files[0]!)).size <= 2048);
  assert.match(readObservation(join(directory, files[0]!), first.getSessionId()).issues.join("\n"), /capacity/);
  const before = statSync(join(directory, files[0]!)).size;
  for (let n = 0; n < 10; n++) emit!(oversized);
  assert.equal(statSync(join(directory, files[0]!)).size, before);
  assert.equal(warnings.length, 2, "One warning for the budget and one for the stopped writer");
  session.dispose(); assert.equal(emit, undefined);
  const resumed = observations.open(third);
  assert.notEqual(resumed.manager, third, "Unused reservation is available after disposal");
  resumed.close(); b.close();
  assert.ok(readdirSync(directory).reduce((sum, file) => sum + statSync(join(directory, file)).size, 0) <= config.maxBytes);
});

test("Default capture creates no supplemental files and invalid disk budgets fail configuration", t => {
  const directory = mkdtempSync(join(tmpdir(), "aide-observation-off-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const observation = new PiObservations(directory, ObservationConfigSchema.parse({}), { warn() { assert.fail("Capture is disabled"); } });
  const native = SessionManager.inMemory(directory);
  assert.equal(observation.open(native).manager, native); assert.deepEqual(readdirSync(directory), []);
  assert.equal(ObservationConfigSchema.safeParse({ maxSessionBytes: 4096, maxBytes: 2048 }).success, false);
});

/** @case Export must not migrate or repair Pi-owned recovery files, even when their suffix is incomplete. */
test("Session observation parses native files without opening a writable manager", async t => {
  const directory = mkdtempSync(join(tmpdir(), "aide-observation-read-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "sessions"));
  const file = join(directory, "sessions", "native.jsonl");
  const at = new Date().toISOString();
  const raw = JSON.stringify({ type: "session", version: 2, id: "native", cwd: directory, timestamp: at }) + "\n" +
    JSON.stringify({ type: "message", id: "entry", parentId: null, timestamp: at, message: { role: "user", content: "original", timestamp: Date.now() } }) + "\n" + '{"incomplete":';
  writeFileSync(file, raw);
  const observation = new PiObservations(join(directory, "observations"), ObservationConfigSchema.parse({}), { warn() {} });
  const view = await observation.read(directory, { agentDir: directory }, "native");
  assert.equal(view.session.id, "native"); assert.ok(view.nodes.some(n => n.id === "entry"));
  assert.match(view.issues!.join("\n"), /incomplete/);
  assert.equal(readFileSync(file, "utf8"), raw);
  assert.deepEqual(readdirSync(join(directory, "sessions")), ["native.jsonl"]);
  await assert.rejects(observation.read(directory, { agentDir: directory }, "missing"), /missing/);
});

/** @case A call ID reused on sibling branches never links a result to the other branch's model. */
test("Job evidence reads the original branch and refreshes after a native append", async t => {
  const directory = mkdtempSync(join(tmpdir(), "aide-call-read-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "sessions"));
  const file = join(directory, "sessions", "native.jsonl");
  const timestamp = "2026-12-08T00:00:00.000Z";
  const header = { type: "session", version: 3, id: "native", cwd: directory, timestamp };
  const scope = { type: "custom", id: "scope", parentId: null, customType: "aide.agent-scope", data: { scope: "chief:test" }, timestamp };
  const user = (id: string, parentId: string, content: string) => ({ type: "message", id, parentId, timestamp, message: { role: "user", content } });
  const model = (id: string) => ({ type: "message", id, parentId: "scope", timestamp, message: {
    role: "assistant", model: "model", provider: "provider", stopReason: "toolUse",
    content: [{ type: "toolCall", id: "ack", name: "ack_input", arguments: { branch: id } }],
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
  } });
  const tool = (id: string, parentId: string) => ({ type: "message", id, parentId, timestamp,
    message: { role: "toolResult", toolCallId: "ack", toolName: "ack_input", content: [{ type: "text", text: "完成" }], isError: false } });
  const records = [header, scope, model("left"), model("right"), user("intervening", "left", "中".repeat(400_000)), tool("first", "intervening")];
  writeFileSync(file, records.map(record => JSON.stringify(record)).join("\n") + "\n");
  const obs = new PiObservations(join(directory, "observations"), ObservationConfigSchema.parse({}), { warn() {} });
  const read = (ids?: string[], role = "chief") => obs.read(directory, { agentDir: directory }, "native", role, ids);
  const full = await read();
  const [scoped, again] = await Promise.all([read(["ack"]), read(["ack"])]);
  assert.deepEqual(scoped.nodes, full.nodes.filter(n => ["first", "left"].includes(n.id)));
  assert.deepEqual(again, scoped);
  assert.ok(!scoped.issues?.some(i => i.includes("right")));
  assert.deepEqual((await read(["absent"])).nodes, []);
  await assert.rejects(read(["ack"], "route"), /role mismatch/);
  const supplementDir = join(directory, "observations");
  mkdirSync(supplementDir);
  const journal = observationWriter(join(supplementDir, createHash("sha256").update("native").digest("hex") + ".jsonl"));
  journal({ version: 1, sessionId: "native", type: "node", node: { id: "runtime-model", kind: "model_call", finished_at: timestamp } });
  journal({ version: 1, sessionId: "native", type: "link", nodeId: "runtime-model", entryId: "left" });
  const pending: ToolCall = { id: "pending", kind: "tool_call", tool_call_id: "pending-call", model_call_id: "runtime-model" };
  journal({ version: 1, sessionId: "native", type: "node", node: pending });
  const captured = await read(["pending-call"]);
  assert.deepEqual(captured.nodes, (await read()).nodes.filter(n => ["runtime-model", "pending"].includes(n.id)));
  assert.deepEqual((await read(["ack"])).nodes, (await read()).nodes.filter(n => ["first", "runtime-model"].includes(n.id)));
  appendFileSync(file, JSON.stringify(tool("second", "right")) + "\n");
  const both = await read(["ack"]);
  assert.deepEqual(both.nodes, (await read()).nodes.filter(n => ["runtime-model", "right", "first", "second"].includes(n.id)));
});
