import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { PluginContext, ResourceClient, ResourceListOptions, ResourceType } from "@compforge/aide-plugin";
import { Aide } from "../src/app.ts";
import { fakeOptions } from "./fake-harness.ts";
import { topicPath, topicSubtree, readTopicSubtree } from "../plugins/personal/topic/tree.ts";
import { readProcessingOwner } from "../plugins/personal/topic/scope.ts";
import { resourceRef, topicScope } from "../plugins/personal/input/state.ts";
import { TOPIC_TYPE, type TopicResource } from "../plugins/personal/topic/model.ts";
import { relatedWork, topicParts } from "../plugins/personal/background.ts";
import { reconcileChief } from "../plugins/personal/chief/reconcile.ts";
import { routeByRules } from "../plugins/personal/route/rules.ts";
import { InputAttention } from "../plugins/personal/input/model.ts";
import { topicTools } from "../plugins/personal/chief/agent/topic-tools.ts";

function fixture(t: { after(fn: () => Promise<void>): void }) {
  const home = mkdtempSync(join(tmpdir(), "aide-topic-tree-"));
  const aide = new Aide(home, fakeOptions({ async execute() { throw new Error("Unexpected inference"); } }, home), pino({ level: "silent" }));
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const resources = aide.runtime.plugins.resourceClient("personal");
  const current = (topic: TopicResource) => aide.topics.resource(topic.spec.id)!;
  const attach = async (child: TopicResource, parent: TopicResource) => {
    const value = current(child);
    return resources.replace(value, value.spec, { ...value.status, move: { parentRef: resourceRef(parent) } });
  };
  return { aide, resources, current, attach };
}

/** @case Tree queries read only indexed descendants, preserve parent-first topology, and follow reparenting without stale root ownership. */
test("Topic reads follow the parent index in topological order within the selected tree", async t => {
  const f = fixture(t);
  const root = await f.aide.topics.ensure("root"), other = await f.aide.topics.ensure("other");
  const a = await f.aide.topics.ensure("a"), b = await f.aide.topics.ensure("b"), leaf = await f.aide.topics.ensure("leaf");
  await f.attach(a, root); await f.attach(b, root); await f.attach(leaf, a);
  const allowed = new Set([root, a, b, leaf].map(topic => topic.metadata.uid));
  const gate = f.aide.topics.resource("gate")!;
  const all = await f.resources.list<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE);
  const descendants = topicSubtree(gate, parent => all.filter(t => t.status.move?.parentRef.uid === parent.metadata.uid));
  assert.deepEqual(new Set(descendants.map(t => t.metadata.uid)), new Set(all.map(t => t.metadata.uid)));
  assert.deepEqual((await readTopicSubtree(f.resources, resourceRef(gate))).map(t => t.metadata.uid).sort(),
    descendants.map(t => t.metadata.uid).sort());
  assert.deepEqual(topicPath(all, f.current(leaf)).map(t => t.spec.id), ["leaf", "a", "root", "gate"]);
  assert.deepEqual(f.aide.topics.scope(gate.metadata.uid).map(t => t.spec.id), ["gate"]);
  const queried: string[] = [];
  const reader: ResourceClient = { ...f.resources, async list<S, T>(type: ResourceType, options?: ResourceListOptions) {
    assert.equal(type.kind, "Topic"); assert.equal(options?.matchIndex?.name, "parent");
    assert.ok(allowed.has(options!.matchIndex!.value), "unrelated parent was queried");
    queried.push(options!.matchIndex!.value);
    return f.resources.list<S, T>(type, options);
  } };
  assert.deepEqual((await topicScope(reader, resourceRef(gate))).map(t => t.spec.id), ["gate"]);
  assert.deepEqual(queried, []);
  const topics = await readTopicSubtree(reader, resourceRef(root));
  assert.equal(topics[0]!.metadata.uid, root.metadata.uid);
  assert.deepEqual(new Set(topics.map(topic => topic.metadata.uid)), allowed);
  for (const topic of topics.slice(1)) assert.ok(topics.indexOf(topics.find(parent => parent.metadata.uid === topic.status.move!.parentRef.uid)!) < topics.indexOf(topic));
  assert.equal(queried.length, allowed.size);
  assert.equal((await readProcessingOwner(reader, resourceRef(leaf)))!.metadata.uid, root.metadata.uid);
  assert.deepEqual(await readTopicSubtree(reader, { ...resourceRef(root), uid: "stale-uid" }), []);
  assert.deepEqual(new Set(f.aide.topics.scope(root.metadata.uid).map(topic => topic.metadata.uid)), allowed);

  await f.attach(a, other);
  assert.deepEqual(new Set((await topicScope(f.resources, resourceRef(root))).map(topic => topic.spec.id)), new Set(["root", "b"]));
  assert.deepEqual(new Set(f.aide.topics.scope(other.metadata.uid).map(topic => topic.spec.id)), new Set(["other", "a", "leaf"]));
  assert.equal((await readProcessingOwner(f.resources, resourceRef(leaf)))!.metadata.uid, other.metadata.uid);
  const latestLeaf = f.current(leaf);
  await f.resources.delete(TOPIC_TYPE, latestLeaf.metadata.name, "v1", { uid: latestLeaf.metadata.uid, resourceVersion: latestLeaf.metadata.resourceVersion });
  assert.deepEqual(new Set((await readTopicSubtree(f.resources, resourceRef(other))).map(topic => topic.spec.id)), new Set(["other", "a"]));
});

/** @case Chief reconcile, context, tools and Work lookup never enumerate unrelated resources. */
test("Chief reads its Topic tree and related Work through scoped indexes", async t => {
  const f = fixture(t);
  const root = await f.aide.topics.ensure("root"), child = await f.aide.topics.ensure("child"), other = await f.aide.topics.ensure("other");
  await f.attach(child, root);
  await f.resources.replace(f.current(root), { ...root.spec, review: { enabled: false } }, root.status);
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const context = { resources: f.resources, logger, instance: { config: {} } } as unknown as PluginContext;
  for (const topic of [child, other]) {
    const fact = await f.aide.topics.submit(`fact-${topic.spec.id}`, { origin: "source", originId: "fixture", topicId: topic.spec.id,
      attention: InputAttention.Deferred, text: `evidence for ${topic.spec.id}` });
    await routeByRules(context, fact);
    await f.aide.work(topic.spec.id).create({ kind: "task", title: topic.spec.id, instruction: "Inspect evidence", trigger: null }, fact.metadata.name, `call-${topic.spec.id}`);
  }
  const childWork = f.aide.work(child.spec.id).list()[0]!;
  const store = f.aide.personal.store, originalList = store.resources.list.bind(store.resources);
  const allowed = new Set([root.metadata.uid, child.metadata.uid, root.spec.id, child.spec.id, childWork.uid!]);
  store.resources.list = (type, options) => {
    assert.ok(options?.matchIndex, `Unscoped ${type.kind} read`);
    assert.ok(allowed.has(options.matchIndex.value), `Unrelated ${type.kind} read`);
    return originalList(type, options);
  };
  const scoped: ResourceClient = { ...f.resources, async list<S, T>(type: ResourceType, options?: ResourceListOptions) {
    assert.ok(options?.matchIndex, `Unscoped Runner ${type.kind} read`);
    assert.ok(allowed.has(options.matchIndex.value), `Unrelated Runner ${type.kind} read`);
    return f.resources.list<S, T>(type, options);
  } };
  const current = f.current(root);
  const result = await reconcileChief({ ...context, resources: scoped }, { executionId: "quiet" } as any, current);
  assert.ok(result?.requeueAfterMs);
  assert.deepEqual(f.aide.topics.pending(root.metadata.uid).map(input => input.metadata.name), ["fact-child"]);
  assert.deepEqual(f.aide.work(root.spec.id).list().map(work => work.title), ["child"]);
  assert.deepEqual(relatedWork(store, root.spec.id).map(work => work.title), ["child"]);
  assert.ok(!JSON.stringify(topicParts(store, current)).includes('"title":"other"'));
  assert.deepEqual(f.aide.topics.inputs(root.spec.id).map(input => input.metadata.name), ["fact-child"]);
  const tools = topicTools(store, () => f.current(root));
  const list = tools.find(tool => tool.name === "ls_nodes")!;
  const view = await list.execute("read-children", {}, undefined, undefined, {} as never);
  assert.match(JSON.stringify(view), /child/);
  const read = tools.find(tool => tool.name === "read_topic")!;
  await assert.rejects(read.execute("outside", { uid: other.metadata.uid }, undefined, undefined, {} as never), /outside this root/);
});
