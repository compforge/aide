import { summaryText, summaryReference } from "../plugins/personal/note/summary.ts";
import { patchSummary, createWithSummary } from "./summary-fixture.ts";
import { notes as storedNotes } from "../plugins/personal/note/query.ts";
import { seedNotes } from "./fixtures/notes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { Aide } from "../src/app.ts";
import { fakeOptions } from "./fake-harness.ts";
import { NodeDirectory } from "../plugins/personal/node/directory.ts";
import { relatedWork } from "../plugins/personal/background.ts";
import { Background as RouteBackground } from "../plugins/personal/route/background.ts";
import { Background as TopicBackground } from "../plugins/personal/chief/agent/background.ts";
import { Background as RoutineBackground } from "../plugins/personal/routine/background.ts";
import { Background as TaskBackground } from "../plugins/personal/task/background.ts";
import { TASK_TYPE, type TaskResource } from "../plugins/personal/task/model.ts";
import type { RoutineResource } from "../plugins/personal/routine/model.ts";
import { ROUTINE_TYPE } from "../plugins/personal/routine/model.ts";
import { topicTools } from "../plugins/personal/chief/agent/topic-tools.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
import { TOPIC_TYPE, type TopicSpec, type TopicStatus } from "../plugins/personal/topic/model.ts";

/** @case Context is scoped and bounded, survives catalog changes, and ignores irrelevant execution bookkeeping. */
test("resource context pages all live candidates and isolate related Work", async t => {
  const root = mkdtempSync(join(tmpdir(), "aide-context-"));
  const aide = new Aide(root, fakeOptions({ async execute() { throw new Error("No inference expected"); } }, root), pino({ level: "silent" }));
  t.after(async () => { await aide.close(); rmSync(root, { recursive: true, force: true }); });
  const resources = aide.runtime.plugins.resourceClient("personal");
  const store = aide.personal.store;
  const candidates = [];
  for (let i = 0; i < 25; i++) {
    const c = await aide.topics.ensure(`topic-${i}`);
    await patchSummary(resources, c, { summary: "topic detail ".repeat(1000) });
    candidates.push(aide.topics.resource(c.spec.id)!);
  }
  const directory = new NodeDirectory(store, "route", aide.topics.resource("gate")!);
  const ids: string[] = [];
  let page = directory.ls("/topics");
  while (true) {
    assert.ok(page.items.length > 0 && page.items.length <= 20);
    ids.push(...page.items.map(c => c.uid!));
    if (!page.next) break;
    page = directory.ls("/topics", page.next);
  }
  assert.deepEqual(ids.sort(), candidates.map(c => c.metadata.uid).sort());
  assert.ok(new RouteBackground(store).text().length < 16500);
  const list = store.resources.list;
  const byRef = store.topics.byRef.bind(store.topics);
  let enumerations = 0, materialized = 0;
  store.resources.list = function(type, options) {
    if (type.kind === "Topic") enumerations++;
    return list.call(this, type, options) as never;
  };
  store.topics.byRef = ref => { materialized++; return byRef(ref); };
  let firstPage: string;
  try { firstPage = new RouteBackground(store).text(); }
  finally { store.resources.list = list; store.topics.byRef = byRef; }
  assert.equal(enumerations, 0);
  assert.ok(materialized > 0 && materialized < 20, "only candidates inside the preview budget plus one lookahead are enriched");
  const c = candidates.find(c => !firstPage.includes(c.metadata.uid))!;
  const captured = new RouteBackground(store);
  const before = captured.text();
  await resources.patchStatus(c, { receipts: [{ key: "execution-bookkeeping", responseId: "response" }] });
  assert.deepEqual(new RouteBackground(store).text(), before);
  await patchSummary(resources, aide.topics.resource(c.spec.id)!, { summary: "changed-beyond-first-page" });
  assert.equal(new RouteBackground(store).text(), before, "Route only snapshots its visible first page");
  const visible = candidates.find(t => firstPage.includes(t.metadata.uid))!;
  await patchSummary(resources, visible, { summary: "updated-visible-topic-summary" });
  assert.match(new RouteBackground(store).text(), /updated-visible-topic-summary/);
  assert.equal(captured.text(), before, "a previously captured request keeps its snapshot");
  await patchSummary(resources, aide.topics.resource("topic-0")!, { summary: "current-topic-understanding" });
  const deleted = aide.topics.resource("topic-1")!;
  await resources.delete(deleted, deleted.metadata.name);
  assert.throws(() => directory.stat("/topics/topic-1"), /unavailable/);

  const definition = { kind: "routine" as const, title: "Related responsibility", instruction: "Inspect assigned evidence", trigger: { cron: null, timezone: "UTC", event: "sample" } };
  const own = await aide.work("topic-0").create(definition);
  const foreign = await aide.work("topic-2").create({ ...definition, title: "foreign-work-marker" });
  assert.deepEqual(relatedWork(store, "topic-0").map(w => w.uid), [own.uid]);
  const work = store.resources.get(ROUTINE_TYPE, own.id) as RoutineResource;
  const routineBackground = new RoutineBackground(store, work);
  assert.deepEqual(routineBackground.messages.map(m => [m.customType, m.details.uid]),
    [["aide.topic", work.status.topic.uid], ["aide.routine", work.metadata.uid]]);
  const context = routineBackground.text();
  assert.match(context, /Inspect assigned evidence/);
  assert.match(context, /current-topic-understanding/);
  assert.match(context, /Related responsibility/);
  assert.doesNotMatch(context, /foreign-work-marker/);
  const chief = new TopicBackground(store, aide.topics.resource("topic-0"), "topic-0");
  assert.match(chief.text(), /Related responsibility/);
  assert.equal(captured.text(), before, "A captured Background remains stable after resource changes");
  const task = await aide.work("topic-0").create({ kind: "task", title: "Finite goal", instruction: "task-objective-marker", trigger: null });
  const taskBackground = new TaskBackground(store, store.resources.get(TASK_TYPE, task.id) as TaskResource);
  assert.deepEqual(taskBackground.messages.map(m => m.customType), ["aide.topic", "aide.task"]);
  assert.match(taskBackground.text(), /task-objective-marker/);
  assert.doesNotMatch(taskBackground.text(), /foreign-work-marker/);
  await resources.delete(TASK_TYPE, task.id);
  await resources.delete(work, work.metadata.name);
  assert.deepEqual(relatedWork(store, "topic-0"), []);
  assert.equal(relatedWork(store, "topic-2")[0]!.uid, foreign.uid);
});

test("child directories expose Note identities without bodies; paged reads recover the complete context", async t => {
  const home = mkdtempSync(join(tmpdir(), "aide-topic-preview-"));
  const aide = new Aide(home, fakeOptions({ async execute() { throw new Error("No inference expected"); } }, home), pino({ level: "silent" }));
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const resources = aide.runtime.plugins.resourceClient("personal");
  const root = await aide.topics.ensure("preview-root");
  const at = new Date().toISOString();
  const notes = ["Older unresolved matter", "A".repeat(500), "B".repeat(501), "C".repeat(9000) + " Not independently verified"].map((text, i) =>
    ({ id: `note-${i}`, createdAt: at, updatedAt: at, text }));
  const child = await createWithSummary<TopicSpec, TopicStatus>(resources, TOPIC_TYPE, { name: "preview-child",
    spec: { id: "preview-child", parentRef: resourceRef(root) }, status: { summary: "S".repeat(1201), receipts: [] } });
  const short = await createWithSummary<TopicSpec, TopicStatus>(resources, TOPIC_TYPE, { name: "short-child",
    spec: { id: "short-child", parentRef: resourceRef(root) }, status: { summary: "Complete summary", receipts: [] } });
  await seedNotes(resources, child, notes);
  await seedNotes(resources, short, [notes[0]!]);
  const tools = topicTools(aide.personal.store, () => root);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await tools.find(tool => tool.name === name)!.execute("preview-test", args, undefined, undefined, {} as never);
    const content = result.content[0]!;
    assert.equal(content.type, "text");
    if (content.type !== "text") throw new Error("Expected text tool output");
    return JSON.parse(content.text);
  };
  const page = await call("list_topics", {});
  const preview = page.items.find((item: { uid: string }) => item.uid === child.metadata.uid);
  assert.equal(preview.notes.total, 4);
  assert.equal(preview.notes.items.length, 4);
  assert.equal(preview.summary, "S".repeat(1200) + "… [truncated]");
  assert.ok(preview.notes.items.every((n: { text?: string; name: string }) => n.text === undefined && n.name.length <= 200));
  assert.deepEqual(preview.notes.listNotes, { subject: child.metadata.uid });
  const complete = page.items.find((item: { uid: string }) => item.uid === short.metadata.uid);
  assert.equal(complete.summary, "Complete summary");
  assert.equal(complete.notes.total, 1);
  assert.deepEqual(complete.notes.items.map((n: { name: string }) => n.name), [notes[0]!.text]);
  let offset = 0, text = "", pages = 0;
  while (true) {
    const read = await call("read_topic", { uid: child.metadata.uid, offset });
    assert.equal(read.understandingVersion, preview.version);
    text += read.text;
    pages++;
    if (read.nextOffset === null) break;
    assert.ok(read.nextOffset > offset);
    offset = read.nextOffset;
  }
  assert.ok(pages >= 1);
  assert.deepEqual(JSON.parse(text), { ...child.spec, uid: child.metadata.uid, directNoteCount: 4, subtreeNoteCount: 4, directInputCount: 0, subtreeInputCount: 0, directWorkCount: 0, subtreeWorkCount: 0, persons: preview.persons, conditions: child.status.conditions, summaryNotes: [summaryReference(aide.topics.resources, child)], summary: summaryText(aide.topics.resources, child), summaryUid: summaryReference(aide.topics.resources, child)?.uid, summaryNote: summaryReference(aide.topics.resources, child), notes: preview.notes });
});
