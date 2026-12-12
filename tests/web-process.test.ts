import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import pino from "pino";
import { Aide } from "../src/app.ts";
import { startWeb } from "../src/host/web/supervisor.ts";
import { UsageStore } from "../plugins/personal/observation/usage-store.ts";
import { fakeOptions } from "./fake-harness.ts";

/** @case The HTTP process can serve committed state while the Host holds a write transaction
 * and cannot service IPC. Replacing Web preserves the original Host and comment identity.
 * @link docs/channel/web.md#进程边界
 */
test("Web reads independently, commits through Host and recovers on the same port", { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), "aide-web-child-"));
  const log = pino({ level: "silent" });
  const usagePath = join(home, "usage.sqlite");
  const usageStore = new UsageStore(usagePath);
  const aide = new Aide(home, { ...fakeOptions({ async execute() { return "done"; } }, home), usageStore }, log);
  let web: Awaited<ReturnType<typeof startWeb>> | undefined;
  t.after(async () => {
    await web?.close();
    await aide.close();
    usageStore.close();
    rmSync(home, { recursive: true, force: true });
  });
  await aide.start();
  const gate = aide.topics.resource("gate")!;
  const target = { kind: "Topic", id: "gate", uid: gate.metadata.uid };
  // A writer opening the file again would reset its permissions to 0600.
  chmodSync(usagePath, 0o400);
  web = await startWeb(aide, { home, host: "127.0.0.1", port: 0, larkApps: [],
    marks: aide.persons.marks, usage: true, fsToken: "fixture" }, log);
  assert.notEqual(web.pid, process.pid);
  const base = "http://127.0.0.1:" + web.port;
  assert.equal(statSync(usagePath).mode & 0o777, 0o400);
  // Commit after Web opened its reader so a stale or empty snapshot cannot pass.
  const entry = { type: "usage" as const, id: "warm", parentId: null, timestamp: new Date().toISOString(),
    kind: "cache_warm", provider: "test", model: "route-model",
    usage: { input: 1, output: 0, cacheRead: 4, cacheWrite: 0, totalTokens: 5,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  usageStore.record("route:test", "session-1", entry);
  const report = await (await fetch(base + "/usage/report?role=route")).json();
  assert.equal(report.roles.find((r: { role: string }) => r.role === "route").total, 5);
  const calls = await (await fetch(base + "/usage/calls?role=route&id=session-1")).json();
  assert.equal(calls.total, 1);
  const post = (text: string) => fetch(base + "/comments", { method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "stable" },
    body: JSON.stringify({ target, text }) });
  const first = await post("hello");
  assert.equal(first.status, 200);
  const result = await first.json();
  assert.equal((await post("conflict")).status, 409);
  const db = aide.topics.resources.storage;
  const accessed = () => db.db.prepare("SELECT accessed FROM resources WHERE uid=?").get(gate.metadata.uid);
  const before = accessed();
  db.transaction(() => {
    // Synchronous wait also prevents this test process from handling any Web RPC.
    const probe = Bun.spawnSync([process.execPath, "-e", `
      const base = ${JSON.stringify(base)};
      const paths = ["/live", "/gate", "/gate/state", "/gate/participants", "/gate/notes", "/gate/work",
        "/inputs/list", "/inputs/filters", "/outputs/list", "/outputs/filters", "/topics", "/topics/summary?topicId=gate",
        "/persons", "/addresses/list", "/usage/report", "/work?topicId=gate", "/approvals", "/stream?topicId=gate",
        "/comments?${new URLSearchParams(target)}"];
      for (const path of paths) {
        const res = await fetch(base + path, { signal: AbortSignal.timeout(2000) });
        if (!res.ok) throw Error(path + ": " + res.status + " " + await res.text());
        if (path.startsWith("/stream")) {
          const reader = res.body.getReader();
          const start = new TextDecoder().decode((await reader.read()).value);
          if (!start.includes("${gate.metadata.uid}")) throw Error(start);
          await reader.cancel();
        } else {
          const data = await res.text();
          if (path.startsWith("/comments") && !data.includes("hello")) throw Error(data);
        }
      }
      await Bun.sleep(5200);
      if ((await fetch(base + "/health")).status !== 503) throw Error("stale Host reported healthy");
      if (!(await fetch(base + "/gate/state")).ok) throw Error("historical reads became unavailable");
    `], { timeout: 10000 });
    assert.equal(probe.exitCode, 0, probe.stderr.toString());
  });
  assert.deepEqual(accessed(), before);
  for (let i = 0; i < 50 && !(await fetch(base + "/health")).ok; i++) await Bun.sleep(50);
  assert.equal((await fetch(base + "/health")).status, 200);
  const fs = (token: string) => fetch(base + "/fs/query", { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: JSON.stringify({ op: "ls" }) });
  assert.equal((await fs("invalid")).status, 403);
  assert.equal((await fs("fixture")).status, 200);
  const pid = web.pid!;
  process.kill(pid, "SIGKILL");
  for (let i = 0; i < 200; i++) {
    if (web.pid && web.pid !== pid && await fetch(base + "/live").then(r => r.ok, () => false)) break;
    await Bun.sleep(50);
  }
  assert.ok(web.pid && web.pid !== pid);
  assert.deepEqual(await (await post("hello")).json(), result);
  const thread = await (await fetch(base + "/comments?" + new URLSearchParams(target))).json();
  assert.equal(thread.length, 1);
  assert.equal(thread[0].id, result.commentId);
  assert.equal(thread[0].text, "hello");
  assert.equal(aide.topics.inputStore.list().length, 0);
});
