import jsonPatch from "fast-json-patch";
import { OutputStore } from "../plugins/personal/output/store.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { Requirement, RequirementComment, RequirementPage, RequirementSummary, RequirementListQuery, RequirementCommentQuery } from "@compforge/aide-plugin";
import personalDefinitions from "../plugins/personal/definitions.ts";
import { openPersonCatalog } from "../plugins/personal/person/catalog.ts";
import { LOCAL_ME } from "../plugins/personal/person/model.ts";
import { HarnessFixtures } from "./harness-fixture.ts";
import { InputStore } from "../plugins/personal/input/store.ts";
import { PluginResourceStore } from "../src/host/plugin/resource/store.ts";
import { createResourceClient } from "../src/host/plugin/resource/client.ts";
import { personalAdmission } from "../plugins/personal/admission.ts";
import { emptyConnectors } from "../src/connector/client.ts";
import { observeRequirements, SOURCE_TYPE, type RequirementSourceStatus } from "../plugins/personal/source/requirement/observe.ts";
import type { Watch } from "../plugins/personal/source/requirement/config.ts";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const at = (seconds = 0) => new Date(Date.parse("2026-10-22T00:00:00Z") + seconds * 1000).toISOString();
const item = (id = "1"): Requirement => ({ source: "work", category: "story", id, title: "调查", state: "open", assignees: [{ key: "me", name: "本人" }] });
function fixture(t: TestContext, me = true) {
  const root = mkdtempSync(join(tmpdir(), "aide-requirement-"));
  const sessions = new HarnessFixtures(root), session = sessions.create({ id: "source:work", cwd: root });
  const inputs = new InputStore(root);
  let store = new PluginResourceStore({ home: session.home, pluginInstanceId: "personal" });
  store.storage.register("personal", personalDefinitions);
  const marks = { identities: [LOCAL_ME, ...(me ? [{ provider: "tracker", scope: "https://tracker.test/p", id: "me" }] : [])] };
  const catalog = openPersonCatalog(root, marks, pino({ level: "silent" }), () => {});
  const client = () => createResourceClient(store, undefined, undefined, personalAdmission(inputs, new OutputStore(session.home)));
  let resources = client();
  const watch: Watch = { id: "work", source: "work", topicKey: session.id, intervalMs: 300000, repositories: [], userKeys: ["me"], ...(me ? { me: { userKey: "me" } } : {}) };
  store.create({ type: SOURCE_TYPE, name: "watch", spec: watch, status: {} });
  t.after(async () => { await session.closeLogs(); rmSync(root, { recursive: true, force: true }); });
  let current = item(), list: (q: RequirementListQuery | undefined) => Promise<RequirementPage<RequirementSummary>> = async () => ({ items: [current] });
  let comments: (q: RequirementCommentQuery | undefined) => Promise<RequirementPage<RequirementComment>> = async () => ({ items: [] });
  const calls = { list: [] as RequirementListQuery[], details: [] as string[], comments: [] as { id: string; query: RequirementCommentQuery }[] };
  let get = async (identity: { id: string }): Promise<Requirement> => ({ ...current, id: identity.id });
  const connectors = { ...emptyConnectors, requirements: {
    async identity() { return { provider: "tracker", scope: "https://tracker.test/p" }; },
    async list(_source: string, q?: RequirementListQuery) { calls.list.push(q ?? {}); return list(q); },
    async get(identity: { id: string }) { calls.details.push(identity.id); return get(identity); },
    async comments(identity: { id: string }, q?: RequirementCommentQuery) { calls.comments.push({ id: identity.id, query: q ?? {} }); return comments(q); },
  } };
  const resource = () => store.get<Watch, RequirementSourceStatus>(SOURCE_TYPE, "watch");
  return { root, catalog, inputs, connectors, resource, calls, get resources() { return resources; },
    setItem(value: Requirement) { current = value; }, setGet(fn: typeof get) { get = fn; }, setList(fn: typeof list) { list = fn; }, setComments(fn: typeof comments) { comments = fn; },
    async observe(seconds = 0, clock = () => Date.parse(at(seconds))) {
      await catalog.persons.initialize();
      await observeRequirements({ logger, resources }, resource(), connectors, clock);
    },
    async restart() { const reopened = sessions.open(session.id); t.after(() => reopened.closeLogs()); store = new PluginResourceStore({ home: reopened.home, pluginInstanceId: "personal" }); resources = client(); },
  };
}

test("Input plans survive interruption and repeated A-B-A-B changes remain distinct", async (t) => {
  const f = fixture(t); await f.catalog.persons.initialize();
  const failing: typeof f.resources = { ...f.resources, async patch(current, value, options) {
    const patch = (value.type === "json" ? jsonPatch.applyPatch(structuredClone(current), value.value as jsonPatch.Operation[]).newDocument.status : value.value.status) as Record<string, any>;
    if ("pending" in patch && patch.pending === null) throw new Error("Interrupted after Input");
    return f.resources.patch(current, value, options);
  } };
  await assert.rejects(observeRequirements({ logger, resources: failing }, f.resource(), f.connectors, () => Date.parse(at())), /Interrupted/);
  assert.equal(f.inputs.list().length, 1); assert.ok(f.resource().status.pending);
  assert.equal(f.inputs.list()[0]!.spec.sensitivity, "L1"); assert.equal(f.inputs.list()[0]!.spec.visibility, "any");
  await f.restart(); await f.observe();
  assert.equal(f.inputs.list().length, 1); assert.equal(f.resource().status.pending, null);
  for (const [index, state] of ["in_progress", "open", "in_progress"].entries()) {
    f.setItem({ ...item(), state: state as "open" | "in_progress" }); await f.observe(300 * (index + 1));
  }
  assert.equal(f.inputs.list().length, 4);
  assert.equal(new Set(f.inputs.list().map((i) => i.metadata.name)).size, 4);
  assert.ok(f.inputs.list().every((i) => !i.spec.sender && i.spec.relation === "observed"));
});

test("Discovery resumes pages and advances its window only after all pages", async (t) => {
  const f = fixture(t); const calls: RequirementListQuery[] = [];
  f.setList(async (q) => { calls.push(q!); return q?.cursor ? { items: [item("2")] } : { items: [item()], nextCursor: "page2" }; });
  await f.observe();
  assert.equal(f.resource().status.scan?.cursor, "page2"); assert.equal(f.resource().status.scannedThrough, null);
  await f.restart(); await f.observe(30);
  assert.equal(calls[1]!.updatedBefore, at()); assert.equal(calls[1]!.cursor, "page2");
  assert.equal(f.resource().status.scannedThrough, at()); assert.equal(f.inputs.list().length, 2);
});

test("Comments are independent of work item timestamps; authors, Me and own Output remain distinct", async (t) => {
  const f = fixture(t); await f.observe();
  const comments: RequirementComment[] = [
    { id: "old", text: "历史", createdAt: at(-10), author: { key: "zhang" } },
    { id: "self", text: "我的话", createdAt: at(2), author: { key: "me" } },
    { id: "at", text: "请看", createdAt: at(3), author: { key: "zhang", name: "张三" }, mentions: [{ key: "me" }] },
    { id: "seen", text: "补充材料", createdAt: at(4), author: { key: "li", name: "李四" } },
    { id: "bot", text: "Aide 已答复", createdAt: at(5), author: { key: "me" }, ownOutput: true },
  ];
  f.setComments(async () => ({ items: comments })); await f.observe(300);
  const inputs = f.inputs.list().filter((i) => i.spec.observation?.kind === "requirement.comment");
  assert.equal(inputs.length, 3); assert.deepEqual(inputs.map((i) => i.spec.relation).sort(), ["observed", "received", "sent"]);
  assert.ok(inputs.every((i) => i.spec.sender && i.spec.source?.kind === "Address"));
  const people = await f.catalog.persons.list(); assert.ok(people.some((p) => p.spec.name === "张三"));
  await f.restart(); await f.observe(301); assert.equal(f.inputs.list().length, 4);
  f.setComments(async () => { throw new Error("comments unavailable"); });
  const watermark = Object.values(f.resource().status.tracked!)[0]!.commentsThrough;
  await assert.rejects(f.observe(600), /comments unavailable/);
  assert.equal(Object.values(f.resource().status.tracked!)[0]!.commentsThrough, watermark);
});

test("Comments from a delegated account stay unknown without a Me mark", async (t) => {
  const f = fixture(t, false); await f.observe();
  f.setComments(async () => ({ items: [{ id: "c", text: "hello", createdAt: at(5), author: { key: "me" } }] }));
  await f.observe(300); assert.ok(f.inputs.list().every((i) => i.spec.relation === undefined));
});

for (const state of ["completed", "in_progress"] as const) test("Audit detects " + state + " when a tracked item leaves the discovery scope", async t => {
  const f = fixture(t); await f.observe(); f.setList(async () => ({ items: [] }));
  f.setItem({ ...item(), state, assignees: [{ key: state === "completed" ? "me" : "other" }] });
  const tracked = Object.values(f.resource().status.tracked!)[0]!;
  const due = (Date.parse(tracked.nextDetailCheckAt!) - Date.parse(at())) / 1000;
  f.setComments(async () => ({ items: [{ id: "done", text: "处理完成", createdAt: at(500), author: { key: "other" } }] }));
  await f.observe(300);
  assert.equal(f.inputs.list().length, 1);
  assert.equal(f.calls.details.length, 1);
  await f.observe(due);
  assert.equal(f.inputs.list().length, 3); assert.deepEqual(f.resource().status.tracked, {});
  assert.ok(f.inputs.list().some((i) => i.spec.text.includes(state)));
});


test("Comment pagination survives restart without advancing the independent watermark", async (t) => {
  const f = fixture(t); await f.observe(); const queries: RequirementCommentQuery[] = [];
  f.setComments(async (q) => {
    queries.push(q!);
    return { items: [{ id: q?.cursor ? "second" : "first", text: "x".repeat(33_000), createdAt: at(2) }], ...(q?.cursor ? {} : { nextCursor: "next" }) };
  });
  await f.observe(300); await f.restart();
  assert.equal(Object.values(f.resource().status.tracked!)[0]!.commentsThrough, at());
  await f.observe(301);
  assert.equal(queries[1]!.end, at(300)); assert.equal(queries[1]!.cursor, "next");
  assert.equal(Object.values(f.resource().status.tracked!)[0]!.commentsThrough, at(300));
  assert.equal(f.inputs.list().length, 3);
  assert.ok(f.inputs.list().every((input) => input.spec.text.length <= 32_000));
});


test("An expired query session replays its frozen discovery window without duplicating Inputs", async (t) => {
  const f = fixture(t); let expired = true;
  f.setList(async (q) => {
    if (q?.cursor && expired) { expired = false; throw new Error("query session expired"); }
    return q?.cursor ? { items: [item("2")] } : { items: [item()], nextCursor: "next" };
  });
  await f.observe(); await f.restart();
  await assert.rejects(f.observe(10), /expired/);
  assert.equal(f.resource().status.scan?.cursor, undefined);
  assert.equal(f.resource().status.scan?.end, at());
  assert.equal(f.resource().status.scannedThrough, null);
  await f.observe(20); await f.observe(30);
  assert.equal(f.inputs.list().length, 2); assert.equal(f.resource().status.scannedThrough, at());
});

test("Requirement classification overrides apply to snapshot and comment Inputs", async t => {
  const f = fixture(t), source = f.resource();
  await f.resources.replace(source, { ...source.spec, sensitivity: "L3", visibility: "people" }, source.status);
  await f.observe();
  f.setComments(async () => ({ items: [{ id: "comment", text: "details", createdAt: at(2), author: { key: "zhang" } }] }));
  await f.observe(300);
  assert.equal(f.inputs.list().length, 2);
  assert.ok(f.inputs.list().every(input => input.spec.sensitivity === "L3" && input.spec.visibility === "people"));
});

test("Requirement titles name the same Address across changes and comments without changing speaking policy", async t => {
  const f = fixture(t);
  await f.observe();
  const { Addresses } = await import("../plugins/personal/address/service.ts");
  const addresses = new Addresses(f.root);
  const ref = f.inputs.list()[0]!.spec.source!;
  const first = addresses.read(ref);
  assert.equal(first.spec.name, "调查");
  addresses.setMuted(ref, false, true);
  f.setItem({ ...item(), title: "核对发布窗口" });
  await f.observe(300);
  const changed = addresses.read(ref);
  assert.equal(changed.spec.name, "核对发布窗口");
  assert.equal(changed.metadata.uid, first.metadata.uid);
  assert.deepEqual(changed.spec.locators, first.spec.locators);
  assert.equal(changed.spec.muted, false);
  f.setComments(async () => ({ items: [{ id: "comment", text: "补充", createdAt: at(310) }] }));
  await f.observe(600);
  assert.equal(addresses.read(ref).spec.name, "核对发布窗口");
  assert.equal(addresses.read(ref).spec.muted, false);
});

test("Unchanged list entries skip detail reads and description changes use the list timestamp", async t => {
  const f = fixture(t);
  f.setItem({ ...item(), description: "original", updatedAt: at() });
  await f.observe();
  await f.observe(300);
  assert.deepEqual(f.calls.details, ["1"]);
  assert.equal(f.calls.comments.length, 1);
  f.setItem({ ...item(), description: "revised", updatedAt: at(450) });
  await f.observe(600);
  await f.restart();
  await f.observe(601);
  assert.deepEqual(f.calls.details, ["1", "1"]);
  assert.equal(f.calls.list.length, 3);
  assert.equal(f.calls.comments.length, 2);
  assert.equal(f.inputs.list().filter(input => input.spec.observation?.kind === "requirement.changed").length, 1);
});

test("A frozen discovery page retries a failed detail read while due comments continue", async t => {
  const f = fixture(t);
  await f.observe();
  const revised = { ...item(), title: "Revised", updatedAt: at(270) };
  f.setItem(revised);
  f.setGet(async () => { throw new Error("details unavailable"); });
  f.setComments(async () => ({ items: [{ id: "comment", text: "An independent comment", createdAt: at(60) }] }));
  await assert.rejects(f.observe(300), /details unavailable/);
  assert.equal(f.resource().status.scannedThrough, at());
  assert.ok(f.resource().status.scan?.page);
  assert.equal(f.inputs.list().some(input => input.spec.observation?.kind === "requirement.comment"), true);
  await f.restart();
  f.setGet(async () => revised);
  await f.observe(301);
  assert.equal(f.resource().status.scannedThrough, at(300));
  assert.equal(f.calls.list.length, 2);
  assert.equal(f.calls.comments.length, 1);
  assert.equal(f.inputs.list().filter(input => input.spec.observation?.kind === "requirement.changed").length, 1);
});

test("An upgraded watch spreads audits across items and resumes unfinished pages without fresh polling", async t => {
  const f = fixture(t);
  f.setList(async () => ({ items: [item("1"), item("2")] }));
  await f.observe();
  const source = f.resource();
  const tracked = Object.fromEntries(Object.entries(source.status.tracked!).map(([key, entry]) => {
    const { listFingerprint: _list, nextDetailCheckAt: _next, ...legacy } = entry;
    return [key, legacy];
  }));
  await f.resources.replace(source, source.spec, { ...source.status, tracked });

  f.setList(async q => q?.cursor ? { items: [] } : { items: [], nextCursor: "next" });
  await f.restart();
  await f.observe(300);
  await f.observe(301);
  assert.equal(f.calls.list.length, 3);
  assert.deepEqual(f.calls.details, ["1", "2"]);
  assert.equal(f.calls.comments.length, 2);
  const deadlines = Object.values(f.resource().status.tracked!).map(entry => Date.parse(entry.nextDetailCheckAt!));
  assert.equal(new Set(deadlines).size, deadlines.length);
  assert.ok(deadlines.every(due => due > Date.parse(at(300)) && due <= Date.parse(at(2100))));
});

test("Retirement completes a previously frozen comment window and then reads through the retirement cutoff", async t => {
  const f = fixture(t);
  await f.observe();
  f.setComments(async q => q?.end === at(300)
    ? q.cursor ? { items: [] } : { items: [], nextCursor: "next" }
    : { items: [{ id: "final", text: "Final comment", createdAt: at(602) }] });
  await f.observe(300);
  f.setItem({ ...item(), state: "closed", updatedAt: at(602) });
  let clock = Date.parse(at(600));
  f.setGet(async () => {
    clock = Date.parse(at(603));
    return { ...item(), state: "closed", updatedAt: at(602) };
  });
  await f.observe(600, () => clock);
  const entry = Object.values(f.resource().status.tracked!)[0]!;
  assert.equal(entry.retiring, true);
  assert.equal(entry.commentsThrough, at(300));
  assert.equal(entry.retireAfter, at(603));
  await f.restart();
  await f.observe(604);
  assert.deepEqual(f.calls.comments.map(call => call.query.end), [at(300), at(300), at(603)]);
  assert.deepEqual(f.resource().status.tracked, {});
  assert.equal(f.inputs.list().filter(input => input.spec.observation?.kind === "requirement.comment").length, 1);
});
