/** One-time offline upgrade. Produce a new database, never edit the source or run controllers. */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ResourceStorage } from "../src/host/resource/storage.ts";
import { PluginResourceStore } from "../src/host/plugin/resource/store.ts";
import { larkEndpoint, larkGroupKey } from "../src/channel/address.ts";
import definitions from "../plugins/personal/definitions.ts";
import { PersonDefinition } from "../plugins/personal/person/definition.ts";
import { personRefs } from "../plugins/personal/person/model.ts";
import { ADDRESS_TYPE, locators, type AddressResource } from "../plugins/personal/address/model.ts";
import { TOPIC_TYPE, initialTopicName, type TopicResource } from "../plugins/personal/topic/model.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
import { ownerSummary, summaryRevision } from "../plugins/personal/note/summary.ts";
import type { NoteResource } from "../plugins/personal/note/model.ts";

const [source, dest, bot] = process.argv.slice(2);
assert(source && dest && bot, "Usage: bun scripts/migrate-lark-groups.ts SOURCE_HOME NEW_HOME BOT_APP_ID");
mkdirSync(dest, { mode: 0o700 });
const original = new DatabaseSync(join(source, "resources.sqlite"), { readOnly: true });
original.prepare("VACUUM INTO ?").run(join(dest, "resources.sqlite"));
original.close();

const storage = ResourceStorage.open(dest), db = storage.db;
storage.register("personal", [...definitions, PersonDefinition]);
const store = new PluginResourceStore({ home: dest, pluginInstanceId: "personal" });
const scope = "personal";
function rows(kind: string) {
  return db.prepare("SELECT key,data FROM resources WHERE scope=? AND kind=? ORDER BY created,key").all(scope, "aide.dev/" + kind) as { key: string; data: string }[];
}
function parse(data: string) {
  const r = JSON.parse(data).object;
  const { schema } = storage.definition(scope, r);
  return { ...r, spec: schema.spec.parse(r.spec), status: schema.status.parse(r.status) };
}
const live = <T extends AddressResource | TopicResource>(kind: string) => rows(kind)
  .map(row => parse(row.data) as T).filter(r => !r.metadata.deletionTimestamp);
const groups = new Map<string, AddressResource[]>(), keys = new Map<string, string>();
for (const a of live<AddressResource>("Address")) {
  if (a.spec.type !== "group" || a.status.retiring) continue;
  for (const value of a.spec.locators) {
    const chat = larkEndpoint(value);
    if (chat?.receiveIdType !== "chat_id") continue;
    const group = larkGroupKey(chat.receiveId);
    keys.set(`lark:${chat.appId}:${chat.receiveId}`, group);
    const members = groups.get(group) ?? [];
    if (!members.includes(a)) members.push(a);
    groups.set(group, members);
  }
}
function canonical(key: string) {
  const [base] = key.split(":thread:");
  const group = keys.get(base!);
  return group ? group + key.slice(base!.length) : key;
}
const topics = new Map<string, TopicResource[]>(), changed = new Map<string, AddressResource | TopicResource>();
const merged = new Map<string, ReturnType<typeof resourceRef>>();
for (const t of live<TopicResource>("Topic")) {
  const old = t.spec.topicKey;
  if (!old || !groups.has(canonical(old).split(":thread:")[0]!)) continue;
  const key = canonical(old);
  topics.set(key, [...topics.get(key) ?? [], t]);
  if (old !== key) changed.set(t.metadata.uid, t);
}
for (const [key, members] of groups) {
  if (members.length < 2) continue;
  const keep = members.find(a => [...a.spec.locators].some(l => larkEndpoint(l)?.appId === bot)) ?? members[0]!;
  keep.spec.locators = locators(members.flatMap(a => [...a.spec.locators]));
  keep.status.people = personRefs(members.flatMap(a => [...a.status.people]));
  // This one-time consolidation keeps an explicit permission to speak from either group record.
  keep.spec.muted = members.every(a => a.spec.muted);
  for (const a of members) if (a !== keep) merged.set(a.metadata.uid, resourceRef(keep));
  changed.set(keep.metadata.uid, keep);
  console.log("Address", key, "keep", keep.metadata.uid, "muted", keep.spec.muted);
}
for (const [key, members] of topics) {
  const keep: TopicResource = members.find(t => t.spec.topicKey?.startsWith(`lark:${bot}:`)) ?? members[0]!;
  for (const t of members) {
    if (t === keep) continue;
    assert(!t.status.execution && !t.status.agent && !t.status.receipts.length, "Topic owns execution state, inspect before merging");
    assert.equal(t.status.move?.parentRef.uid, keep.status.move?.parentRef.uid, "Different parents need review");
    assert(!t.spec.people?.size && !keep.spec.people?.size, "Review explicit Topic visibility before merging");
    merged.set(t.metadata.uid, resourceRef(keep));
    console.log("Topic", key, "keep", keep.metadata.uid, "remove", t.metadata.uid);
  }
  keep.spec.topicKey = key;
}
const summaries = new Map<string, NoteResource[]>(), refresh = new Set<string>();
const stats: Record<string, number> = {};
const outputs = rows("Output");
const evidence = () => db.prepare(`SELECT uid, json_extract(data,'$.object.spec.text') AS body FROM resources
  WHERE scope='personal' AND kind IN ('aide.dev/Note','aide.dev/Input') ORDER BY uid`).all();
const before = evidence();
// Migrate live bindings only. Receipt history, authored text, platform observations and delivery targets stay intact.
storage.transaction(() => {
  for (const { data } of outputs) {
    const { spec, status } = JSON.parse(data).object;
    for (const ref of [spec.topic, spec.target, status.delivery?.address, status.waitingAddress])
      assert(!merged.has(ref?.uid), "Historical Output needs its original owner; choose that owner as survivor");
    assert(!["pending","sending","uncertain"].includes(status.phase), "Resolve outstanding Output before migration");
  }
  for (const kind of ["Input", "MessageSource", "Note", "Ongoing", "Task", "Routine", "NodeComments", "Address", "Topic"]) {
    for (const { key, data } of rows(kind)) {
      const envelope = JSON.parse(data);
      const r = envelope.object, { metadata: m, spec, status } = r;
      if (merged.has(m.uid)) { storage.remove(key); continue; }
      const replacement = changed.get(m.uid);
      if (replacement) {
        Object.assign(spec, replacement.spec);
        if ("people" in replacement.status) status.people = replacement.status.people;
      }
      if (kind === "Input") {
        if (spec.topicKey) spec.topicKey = canonical(spec.topicKey);
        if (typeof envelope.owner === "string") envelope.owner = canonical(envelope.owner);
        if (merged.has(spec.source?.uid)) spec.source = merged.get(spec.source.uid);
        if (merged.has(status.topic?.uid)) {
          assert(!status.assess || status.assess.completedAt, "Pending Input requires assignment review");
          status.topic = merged.get(status.topic.uid);
        }
        if (spec.topicName && !m.deletionTimestamp) {
          const group = groups.get(spec.topicKey);
          const topic = topics.get(spec.topicKey)?.find(t => !merged.has(t.metadata.uid));
          if (group && group.length > 1 && topic && topic.spec.name === initialTopicName(spec.topicName)
            && spec.observation?.chatType === "group" && group.every(a => a.spec.name === group[0]!.spec.name))
            topic.spec.name = initialTopicName(group[0]!.spec.name);
        }
      }
      if (kind === "MessageSource") {
        for (const pending of status.pending ?? []) {
          const plan = pending.delivery?.spec;
          if (plan?.topicKey) plan.topicKey = canonical(plan.topicKey);
        }
      }
      if (merged.has(spec.address?.uid)) spec.address = merged.get(spec.address.uid);
      if (merged.has(status.move?.parentRef.uid)) status.move.parentRef = merged.get(status.move.parentRef.uid);
      if (kind === "Note") {
        if (merged.has(spec.summaryOf?.uid)) spec.summaryOf = merged.get(spec.summaryOf.uid);
        if (spec.addresses?.some((a: { uid: string }) => merged.has(a.uid))) {
          const refs = spec.addresses.map((a: { uid: string }) => merged.get(a.uid) ?? a);
          spec.addresses = [...new Map(refs.map((a: { uid: string }) => [a.uid, a])).values()];
        }
        if (spec.summaryOf && !status.retired && !m.deletionTimestamp) {
          const uid = spec.summaryOf.uid;
          const note = parse(JSON.stringify(envelope)) as NoteResource;
          summaries.set(uid, [...summaries.get(uid) ?? [], note]);
          if (JSON.stringify(envelope) !== data) refresh.add(uid);
        }
      }
      if (refresh.has(m.uid)) status.summaryRevision = summaryRevision(summaries.get(m.uid)!);
      let newKey = key;
      if (kind === "NodeComments" && merged.has(m.owner.uid)) {
        m.owner = merged.get(m.owner.uid);
        m.name = m.owner.uid;
        newKey = store.key(r, m.name);
        assert(!db.prepare("SELECT 1 FROM resources WHERE key=?").get(newKey), "Both owners have comments");
        storage.remove(key);
      }
      if (JSON.stringify(envelope) === data) continue;
      m.resourceVersion = String(Number(m.resourceVersion) + 1);
      if (JSON.stringify(spec) !== JSON.stringify(JSON.parse(data).object.spec)) m.generation++;
      const encoded = JSON.stringify(envelope);
      if (key !== newKey) db.prepare("INSERT INTO resources VALUES (?,?,?,?,?,?,?,?,NULL)")
        .run(newKey, scope, "aide.dev/" + kind, m.uid, encoded, Buffer.byteLength(encoded), m.creationTimestamp, Date.now());
      else db.prepare("UPDATE resources SET data=?, bytes=bytes+? WHERE key=?")
        .run(encoded, Buffer.byteLength(encoded) - Buffer.byteLength(data), key);
      stats[kind] = (stats[kind] ?? 0) + 1;
    }
  }
  for (const kind of Object.keys(stats)) db.prepare("DELETE FROM resource_index_versions WHERE scope=? AND kind=?").run(scope, kind);
});
await storage.prepare();
assert.deepEqual(rows("Output"), outputs, "Output history changed");
assert.deepEqual(evidence(), before, "Note or Input bodies changed");
for (const [type, index, records] of [[ADDRESS_TYPE, "larkGroup", groups], [TOPIC_TYPE, "topicKey", topics]] as const) {
  for (const [value, members] of records) {
    const hits = store.page({ ...type }, { namespace: "v1", matchIndex: { name: index, value }, limit: 2 }).items;
    assert.equal(hits.length, 1, `Non-unique ${index}: ${value}`);
    const owner = hits[0]! as AddressResource | TopicResource;
    assert.equal(owner.metadata.uid, members.find(m => !merged.has(m.metadata.uid))!.metadata.uid);
    if (members.length > 1) ownerSummary(store, owner);
  }
}
for (const uid of merged.keys()) {
  assert(!db.prepare("SELECT 1 FROM resource_refs WHERE target=?").get(uid), `Live dependency on removed resource: ${uid}`);
}
assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
db.close();
console.log("Verified migrated copy", { groups: groups.size, topics: topics.size, removed: merged.size, outputs: outputs.length, evidence: before.length, updated: stats });
