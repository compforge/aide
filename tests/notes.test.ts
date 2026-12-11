import { domainNoteFilter } from "../plugins/personal/node/directory.ts";
import { digest } from "../plugins/personal/identity.ts";
import { collectResources } from "./fixtures/resource-gc.ts";
import { composeMail, mailView } from "../plugins/personal/stream/writer.ts";
import { mailDraft } from "../plugins/personal/output.ts";
import { webAddress } from "../src/channel/address.ts";
import { summaryText } from "../plugins/personal/note/summary.ts";
import { patchSummary, createWithSummary } from "./summary-fixture.ts";
import { groupTopics } from "../plugins/personal/weave/service.ts";
import { WEAVE_TYPE } from "../plugins/personal/weave/model.ts";
import { readNote } from "../plugins/personal/note/service.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { ResourceClient } from "@compforge/aide-plugin";
import { Aide } from "../src/app.ts";
import { fakeOptions } from "./fake-harness.ts";
import { TOPIC_TYPE, type TopicSpec, type TopicStatus } from "../plugins/personal/topic/model.ts";
import { upsertTopicNote } from "../plugins/personal/topic/state.ts";
import { understandingVersion } from "../plugins/personal/topic/tree.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
import { contentVersion } from "../plugins/personal/context-write.ts";
import { notes, readNotes } from "../plugins/personal/note/query.ts";
import { NOTE_TYPE, type NoteSpec, type NoteStatus } from "../plugins/personal/note/model.ts";
import { PERSON_TYPE, type PersonRef } from "../plugins/personal/person/model.ts";
import { ResourceStorageConfigSchema } from "../src/host/resource/storage.ts";
import { chiefNoteTools } from "../plugins/personal/chief/agent/note-tools.ts";
import { workContextTools } from "../plugins/personal/work/context.ts";
import { ROUTINE_TYPE } from "../plugins/personal/routine/model.ts";
import type { WorkResource } from "../plugins/personal/work/resources.ts";
const log = pino({ level: "silent" });
async function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "aide-notes-"));
  const aide = new Aide(home, fakeOptions({ async execute() { throw new Error("Unexpected inference"); } }, home), log);
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const resources = aide.runtime.plugins.resourceClient("personal");
  const original = await aide.topics.ensure("notes");
  const root = await patchSummary(resources, original, { execution: { id: "live", startedAt: new Date().toISOString() }, summary: "Distinguish reported and verified completion." });
  const read = () => aide.topics.resource("notes")!;
  const recent = () => notes(aide.topics.resources, root.metadata.uid, "subject");
  const upsert = (raw: unknown, callId: string, client = resources) => upsertTopicNote(client, root, "live", raw, callId);
  return { aide, resources, root, read, recent, upsert };
}
test("one independent Note follows progress; tool retries preserve newer content and concurrent notes do not conflict", async t => {
  const f = await setup(t), initial = f.read();
  const first = await f.upsert({ nature: "semantic", text: "Started X" }, "start");
  assert.equal(first.uid, (await readNote(f.resources, first.noteId)).uid);
  const at = f.recent()[0]!.createdAt;
  await f.resources.patchStatus(initial, { reviewCheckedAt: new Date().toISOString(), idleReviewCount: 5 });
  const other = await f.upsert({ nature: "semantic", text: "Separate matter" }, "other");
  const done = await f.upsert({ noteId: first.noteId, version: first.version, text: "X reported complete; verification pending" }, "done");
  assert.notEqual(other.noteId, done.noteId);
  assert.equal(done.nature, "semantic");
  const replay = await f.upsert({ nature: "semantic", text: "Started X" }, "start");
  assert.equal(replay.version, done.version);
  assert.equal(replay.uid, first.uid); assert.equal(done.uid, first.uid);
  assert.equal((await f.upsert({ noteId: done.noteId, version: done.version, text: "X reported complete; verification pending" }, "same")).version, done.version);
  assert.equal(f.recent().find(n => n.id === first.noteId)!.createdAt, at);
  assert.equal(f.read().status.summaryRevision, initial.status.summaryRevision);
  assert.equal("recent" in f.read().status, false);
  await assert.rejects(f.upsert({ noteId: first.noteId, version: first.version, text: "stale edit" }, "stale"), /version conflict/);
  await assert.rejects(f.upsert({ noteId: "missing", version: done.version, text: "resurrection" }, "missing"), /no longer exists/);
});
test("Note reads resolve unique ID prefixes and report ambiguous or missing matches", async t => {
  const f = await setup(t);
  const receipt = await f.upsert({ nature: "semantic", text: "Evidence" }, "prefix");
  const prefix = receipt.noteId.slice(0, 13);
  const full = await readNote(f.resources, receipt.noteId);
  assert.deepEqual(await readNote(f.resources, receipt.uid), full);
  assert.deepEqual(await readNote(f.resources, prefix), full);
  await assert.rejects(readNote(f.resources, prefix.slice(0, -1)), /at least 8 hex digits/);
  await assert.rejects(readNote(f.resources, "note-00000000"), /No Note matches ID prefix.*full Note ID/);

  const original = (await f.resources.get<NoteSpec, NoteStatus>({ ...NOTE_TYPE, namespace: "v1", name: receipt.noteId }))!;
  const otherDigit = receipt.noteId[13] === "0" ? "1" : "0";
  const collision = await f.resources.create(NOTE_TYPE, {
    name: prefix + otherDigit + "0".repeat(23), spec: { ...original.spec, text: "Unrelated evidence" }, status: original.status,
  });
  await assert.rejects(readNote(f.resources, prefix), /Ambiguous Note ID prefix.*full Note ID/);
  assert.deepEqual(await readNote(f.resources, receipt.noteId.slice(0, 14)), full);
  assert.deepEqual(await readNote(f.resources, receipt.noteId), full);

  await f.resources.delete(NOTE_TYPE, collision.metadata.name);
  assert.deepEqual(await readNote(f.resources, prefix), full);
});
test("Domain Note tools resolve only visible ID prefixes and filter linked evidence on every page", async t => {
  const f = await setup(t);
  const { listNotes } = await import("../plugins/personal/note/query.ts");
  const { writeSummary } = await import("../plugins/personal/note/summary.ts");
  const { addressRef } = await import("../plugins/personal/address/model.ts");
  const { personRef } = await import("../plugins/personal/person/model.ts");
  const person = await f.aide.persons.observe({ provider: "test", scope: "notes", id: "peer" });
  const address = f.aide.addresses.observe(webAddress("shared"));
  const links = { people: [personRef(person)], addresses: [addressRef(address)] };
  const own = await f.upsert({ text: "Local evidence", ...links }, "local");
  const prefix = own.noteId.slice(0, 13);
  const other = await f.resources.patchStatus(await f.aide.topics.ensure("neighbor"), { execution: { id: "foreign", startedAt: new Date().toISOString() } });
  const id = prefix + (own.noteId[13] === "0" ? "1" : "0") + "0".repeat(23);
  const hidden = await f.resources.create(NOTE_TYPE, { name: id, spec: { parentRef: resourceRef(other), text: "Private evidence", nature: "semantic", ...links },
    status: { updatedAt: new Date().toISOString(), writer: { resource: resourceRef(other), executionId: "foreign" } } });
  const visible = domainNoteFilter(f.aide.personal.store, f.root);
  assert.equal((await readNote(f.resources, prefix, visible)).uid, own.uid);
  assert.equal((await readNote(f.resources, id)).uid, hidden.metadata.uid);
  for (const key of [id, hidden.metadata.uid]) await assert.rejects(readNote(f.resources, key, visible), /no longer exists/);
  await assert.rejects(readNote(f.resources, id.slice(0, 14), visible), /No Note matches/);
  for (const owner of [person, address]) {
    const summary = await writeSummary(f.resources, owner, { text: "Shared profile" });
    assert.equal((await readNote(f.resources, summary.summaryNote!.id, visible)).text, "Shared profile");
  }
  for (const filter of [{}, { people: person.metadata.uid }, { addresses: address.metadata.uid }]) {
    let cursor = "";
    const found = [];
    do {
      const page = await listNotes(f.resources, { ...filter, q: "evidence", limit: 1, continue: cursor }, visible);
      found.push(...page.items.map(n => n.id));
      cursor = page.continue;
    } while (cursor);
    assert.deepEqual(found, [own.noteId]);
  }
});
test("Domain Chief profile tools and Me background share the domain Note directory", async t => {
  const f = await setup(t);
  const { topicWorld } = await import("../plugins/personal/topic/world.ts");
  const { topicPolicy } = await import("../plugins/personal/topic/config.ts");
  const { emptyConnectors } = await import("../src/connector/client.ts");
  const { LOCAL_ME, personRef } = await import("../plugins/personal/person/model.ts");
  const { addressRef } = await import("../plugins/personal/address/model.ts");
  const me = await f.aide.persons.observe(LOCAL_ME);
  const address = addressRef(f.aide.addresses.observe(webAddress("meeting")));
  const links = { people: [personRef(me)], addresses: [address] };
  const own = await f.upsert({ text: "Domain meeting agenda", ...links }, "local");
  const neighbor = await f.resources.patchStatus(await f.aide.topics.ensure("neighbor"),
    { execution: { id: "neighbor-chief", startedAt: new Date().toISOString() } });
  const privateNote = await upsertTopicNote(f.resources, neighbor, "neighbor-chief", { text: "Confidential first line\nMore details", ...links }, "private");
  const world = topicWorld(f.root, undefined, f.read, { store: f.aide.personal.store, plugins: f.aide.runtime.plugins, log,
    persons: f.aide.persons, mailSender: f.aide.personal.mailSender, connectors: emptyConnectors, policy: topicPolicy() }, () => undefined);
  for (const [name, args] of [["read_person", { id: me.metadata.name, uid: me.metadata.uid }], ["read_address", { address }]] as const) {
    const tool = world.io.tools.find(t => t.name === name)!;
    const result = await tool.execute("read", args, undefined, undefined, {} as never);
    const { notes } = JSON.parse((result.content[0] as { text: string }).text);
    assert.deepEqual(notes.items.map((n: { id: string }) => n.id), [own.noteId]);
    assert.equal(notes.total, 1);
    assert.doesNotMatch(JSON.stringify(result.content), /Confidential first line/);
  }
  const meContext = (await world.readKnowledge()).text().split("<me>").at(-1)!;
  assert.ok(meContext.includes(own.noteId));
  assert.ok(!meContext.includes(privateNote.noteId));
  assert.doesNotMatch(meContext, /Confidential first line/);
  assert.ok((await f.aide.persons.noteDirectory(me.metadata.name, me.metadata.uid)).items.some(n => n.id === privateNote.noteId));
});

test("Note receipts report stored classification across defaults, partial edits and retries", async t => {
  const f = await setup(t);
  const first = await f.upsert({ nature: "semantic", text: "Current finding" }, "classification-default");
  assert.equal(first.sensitivity, "L3"); assert.equal(first.visibility, "people");
  const lowered = await f.upsert({ noteId: first.noteId, version: first.version, sensitivity: "L1" }, "lower");
  assert.equal(lowered.sensitivity, "L1"); assert.equal(lowered.visibility, "people");
  const scoped = await f.upsert({ noteId: lowered.noteId, version: lowered.version, visibility: "any" }, "scope");
  assert.equal(scoped.sensitivity, "L1"); assert.equal(scoped.visibility, "any");
  assert.equal((await readNote(f.resources, scoped.noteId)).text, "Current finding");
  const unchanged = await f.upsert({ noteId: scoped.noteId, version: scoped.version, text: "Current finding" }, "same-classification");
  assert.deepEqual(unchanged, scoped);
  const replay = await f.upsert({ nature: "semantic", text: "Current finding" }, "classification-default");
  assert.deepEqual(replay, scoped);
  const raised = await f.upsert({ noteId: scoped.noteId, version: scoped.version, sensitivity: "L2" }, "raise");
  assert.equal(raised.sensitivity, "L2"); assert.equal(raised.visibility, "any");
  const actual = await readNote(f.resources, raised.noteId);
  assert.equal(raised.version, actual.version);
  assert.equal(raised.sensitivity, actual.sensitivity); assert.equal(raised.visibility, actual.visibility);
  await assert.rejects(f.upsert({ noteId: first.noteId, version: first.version, sensitivity: "L1" }, "stale-classification"), /version conflict/);
});
test("summary edits survive scheduling and Note changes, but reject concurrent content changes", async t => {
  const f = await setup(t), original = f.read(), version = contentVersion(original);
  await f.resources.patchStatus(original, { reviewCheckedAt: new Date().toISOString(), idleReviewCount: 2 });
  await f.upsert({ nature: "semantic", text: "Recent evidence" }, "evidence");
  const result = await upsertTopicNote(f.resources, original, "live", { summaryOf: resourceRef(original), version, text: "Durable correction" }, "summary", 4000, "aide:summary");
  assert.equal(result.version, f.read().status.summaryRevision); assert.equal(f.read().status.idleReviewCount, 2);
  assert.equal(f.recent().length, 1);
  await assert.rejects(upsertTopicNote(f.resources, original, "live", { summaryOf: resourceRef(original), version, text: "old interpretation" }, "summary", 4000, "aide:summary"), /version conflict/);
  const current = f.read();
  const race: ResourceClient = { ...f.resources, async commit(writes) {
    await patchSummary(f.resources, current, { summary: "Concurrent user correction" });
    return f.resources.commit(writes);
  } };
  await assert.rejects(upsertTopicNote(race, current, "live", { summaryOf: resourceRef(current), version: contentVersion(current), text: "overwrite" }, "summary", 4000, "aide:summary"), /Test operation failed/);
  assert.equal(summaryText(f.aide.topics.resources, f.read()), "Concurrent user correction");
});
test("content writes validate execution and intermediate Topic ownership inside the transaction", async t => {
  const f = await setup(t);
  const other = await f.aide.topics.ensure("other");
  const middle = await createWithSummary<TopicSpec, TopicStatus>(f.resources, TOPIC_TYPE, { name: "middle", spec: { id: "middle", parentRef: resourceRef(f.root) }, status: { summary: "", receipts: [] } });
  const leaf = await createWithSummary<TopicSpec, TopicStatus>(f.resources, TOPIC_TYPE, { name: "leaf", spec: { id: "leaf", parentRef: resourceRef(middle) }, status: { summary: "", receipts: [] } });
  const race: ResourceClient = { ...f.resources, async commit(writes) {
    await f.resources.replace(middle, middle.spec, { ...middle.status, move: { parentRef: resourceRef(other) } });
    return f.resources.commit(writes);
  } };
  await assert.rejects(upsertTopicNote(race, f.root, "live", { summaryOf: resourceRef(leaf), version: contentVersion(leaf), text: "outside" }, "summary", 4000, "aide:summary"), /outside/);
  const switchExecution: ResourceClient = { ...f.resources, async create(type, init) {
    await f.resources.patchStatus(f.root, { execution: { id: "new", startedAt: new Date().toISOString() } });
    return f.resources.create(type, init);
  } };
  await assert.rejects(f.upsert({ nature: "semantic", text: "old execution" }, "late", switchExecution), /no longer active/);
  assert.equal(f.recent().length, 0);
});
test("one Chief tool writes subject and people; Person and Topic queries find the same Note", async t => {
  const f = await setup(t), person = await f.aide.persons.observe({ provider: "test", scope: "team", id: "one" }, "Alice");
  const ref = resourceRef(person) as PersonRef;
  const tool = chiefNoteTools((input, id) => f.upsert(input, id))[0]!;
  await tool.execute("one", { nature: "semantic", text: "Alice is investigating X", people: [ref, ref] }, undefined, undefined, {} as never);
  const a = f.recent()[0]!, b = (await f.aide.persons.read(person.metadata.name)).recent[0]!;
  assert.equal(a.id, b.id); assert.deepEqual(a.people, [ref]); assert.equal(a.subject.uid, f.root.metadata.uid);
  await f.upsert({ noteId: a.id, version: a.version, text: "Alice has new evidence" }, "progress");
  assert.deepEqual(f.recent()[0]!.people, [ref]);
  await f.resources.delete(PERSON_TYPE, person.metadata.name); f.aide.topics.resources.finalizeDeletion(PERSON_TYPE, person.metadata.name);
  assert.equal(f.recent()[0]!.people[0]!.uid, person.metadata.uid, "Deleting a Person preserves historical attribution");
  const latest = f.recent()[0]!;
  await f.upsert({ noteId: latest.id, version: latest.version, text: latest.text, people: [] }, "clear");
  assert.deepEqual(await readNotes(f.resources, person.metadata.uid, "people"), []);
});
test("Notes outlive subjects and capacity evicts old Notes without recreating evicted updates", async t => {
  const f = await setup(t);
  f.aide.topics.resources.storage.configure(ResourceStorageConfigSchema.parse({ kinds: { "aide.dev/Note": { maxCount: 2 } }, lowWatermark: 0.95, highWatermark: 0.99 }));
  const first = await f.upsert({ nature: "semantic", text: "Old" }, "first");
  const old = (await f.resources.get({ ...NOTE_TYPE, namespace: "v1", name: first.noteId }))!;
  await f.resources.patchStatus(old, { updatedAt: "2000-01-01T00:00:00.000Z" });
  await collectResources(f.aide.topics.resources.storage);
  await f.upsert({ nature: "semantic", text: "Second" }, "second");
  await collectResources(f.aide.topics.resources.storage);
  await f.upsert({ nature: "semantic", text: "Third" }, "third");
  assert.ok((await f.resources.list(NOTE_TYPE)).length <= 2);
  await assert.rejects(f.upsert({ noteId: first.noteId, version: first.version, text: "revive" }, "revive"), /no longer exists/);
  const retained = await f.resources.list(NOTE_TYPE);
  assert.ok(retained.length > 0);
  const live = f.read();
  await f.resources.patch(live, { type: "json", value: [{ op: "remove", path: "/status/execution" }] });
  await f.resources.delete(TOPIC_TYPE, live.metadata.name); f.aide.topics.resources.finalizeDeletion(TOPIC_TYPE, live.metadata.name);
  assert.deepEqual(await f.resources.list(NOTE_TYPE), retained);
});

test("Work summary and Notes use content versions and enforce the bound subject", async t => {
  const f = await setup(t);
  const original = await createWithSummary(f.resources, ROUTINE_TYPE, { name: "work", spec: { parentRef: resourceRef(f.root), title: "Monitor", instruction: "Check", paused: false, trigger: { cron: null, event: "tick", timezone: "UTC" } },
    status: { summary: "", execution: { id: "work-live", startedAt: new Date().toISOString() } } }) as WorkResource;
  const tools = workContextTools("routine", f.resources, () => original, log);
  const contextNote = await f.upsert({ nature: "semantic", name: "Root evidence", text: "Relevant domain evidence" }, "root-evidence");
  const readResult = await tools.find(t => t.name === "read_note")!.execute("read-root", { noteId: contextNote.noteId }, undefined, undefined, {} as never);
  assert.match(JSON.stringify(readResult), /Relevant domain evidence/);
  await assert.rejects(tools.find(t => t.name === "upsert_note")!.execute("write-root", { noteId: contextNote.noteId, version: contextNote.version, text: "Wrong owner" }, undefined, undefined, {} as never), /another resource|own|scope|subject/i);
  await f.resources.patchStatus(original, { nextTriggerAt: new Date().toISOString() });
  await tools.find(t => t.name === "summarize_routine")!.execute("summary", { version: contentVersion(original), summary: "Stable" }, undefined, undefined, {} as never);
  const tool = tools.find(t => t.name === "upsert_note")!;
  await assert.rejects(tool.execute("missing-nature", { text: "Observed fact" }, undefined, undefined, {} as never), /requires nature/);
  await tool.execute("note", { nature: "semantic", text: "Current check" }, undefined, undefined, {} as never);
  const current = (await f.resources.get<WorkResource["spec"], WorkResource["status"]>(resourceRef(original)))!;
  assert.equal((await readNotes(f.resources, current.metadata.uid, "subject")).length, 1);
  const race: ResourceClient = { ...f.resources, async commit(writes) {
    await patchSummary(f.resources, current, { summary: "Concurrent correction" });
    return f.resources.commit(writes);
  } };
  const summarize = workContextTools("routine", race, () => current, log).find(t => t.name === "summarize_routine")!;
  await assert.rejects(summarize.execute("race", { version: contentVersion(current), summary: "Unseen overwrite" }, undefined, undefined, {} as never),
    /Test operation failed/);
  assert.equal(summaryText(f.aide.topics.resources, (await f.resources.get<WorkResource["spec"], WorkResource["status"]>(resourceRef(original)))!), "Concurrent correction");
  await assert.rejects(tool.execute("outside", { nature: "semantic", subject: resourceRef(f.root), text: "Wrong subject" }, undefined, undefined, {} as never), /own content/);
});

test("read_note returns complete content after recent projection truncates it", async t => {
  const f = await setup(t);
  const text = "Evidence ".repeat(1700);
  const first = await f.upsert({ nature: "semantic", text }, "long-first");
  const second = await f.upsert({ nature: "semantic", text }, "long-second");
  const window = f.recent();
  assert.ok(window.some(n => n.text.length < text.trim().length));
  for (const id of [first.noteId, second.noteId]) assert.equal((await readNote(f.resources, id)).text, text.trim());
});

test("Weave grouping rejects Note-only changes between review and commit", async t => {
  const f = await setup(t), parent = await f.aide.topics.ensure("parent");
  const weave = await f.resources.create(WEAVE_TYPE, { name: "global", spec: {}, status: {} });
  const root = f.read();
  const race: ResourceClient = { ...f.resources, async commit(writes) {
    await f.upsert({ nature: "semantic", text: "Evidence arrived after review" }, "weave-race");
    return f.resources.commit(writes);
  } };
  await assert.rejects(groupTopics(race, weave, {
    topics: [{ reason: "A shared investigation uses both sources", uid: root.metadata.uid, version: understandingVersion(root) }],
    parent: { uid: parent.metadata.uid, version: understandingVersion(parent) },
  }, 4000), /understanding changed/);
  assert.equal(f.read().metadata.resourceVersion, root.metadata.resourceVersion, "Only the independent Note changed");
  assert.equal(f.read().status.move?.parentRef.name, digest("gate"));
  assert.deepEqual(f.aide.topics.resource("parent"), parent, "The grouping transaction rolled back");
});

test("summary response version identifies its committed content, not a later concurrent edit", async t => {
  const f = await setup(t), initial = f.read();
  let committedVersion = "";
  const race: ResourceClient = { ...f.resources, async commit(writes) {
    const written = await f.resources.commit(writes);
    committedVersion = (written.at(-1) as typeof initial).status.summaryRevision!;
    await patchSummary(f.resources, f.read(), { summary: "Later correction" });
    return written;
  } };
  const result = await upsertTopicNote(race, initial, "live", { summaryOf: resourceRef(initial), version: contentVersion(initial), text: "My synthesis" }, "summary", 4000, "aide:summary");
  assert.equal(result.version, committedVersion);
  await assert.rejects(upsertTopicNote(f.resources, initial, "live", { summaryOf: resourceRef(initial), version: result.version, text: "Would overwrite unseen correction" }, "summary", 4000, "aide:summary"), /version conflict/);
});


test("reordering or repeating Note people does not refresh its content version or retention age", async t => {
  const f = await setup(t);
  const a: PersonRef = { ...PERSON_TYPE, namespace: "v1", name: "a", uid: "person-a" };
  const b: PersonRef = { ...PERSON_TYPE, namespace: "v1", name: "b", uid: "person-b" };
  const first = await f.upsert({ nature: "semantic", text: "Matter", people: [b, a, b] }, "first");
  const before = await readNote(f.resources, first.noteId);
  assert.deepEqual(before.people, [a, b]);
  const again = await f.upsert({ noteId: first.noteId, version: first.version, people: [b, a, a] }, "reorder");
  assert.equal(again.version, first.version); assert.equal(again.uid, first.uid);
  assert.equal((await readNote(f.resources, first.noteId)).updatedAt, before.updatedAt);
  const changed = await f.upsert({ noteId: again.noteId, version: again.version, people: [a] }, "remove");
  assert.notEqual(changed.version, first.version);
});


test("upsert_note receipt supplies an exact citation for a newly submitted Output", async t => {
  const f = await setup(t);
  const tools = chiefNoteTools((input, id) => f.upsert(input, id), undefined, id => readNote(f.resources, id));
  const result = await tools.find(tool => tool.name === "upsert_note")!.execute("citation-note", { nature: "semantic", text: "Verified finding", sensitivity: "L1", visibility: "any" }, undefined, undefined, {} as never);
  const receipt = JSON.parse((result.content[0] as { text: string }).text);
  const actual = await readNote(f.resources, receipt.noteId);
  assert.equal(receipt.uid, actual.uid); assert.equal(receipt.version, actual.version);
  assert.equal(receipt.sensitivity, actual.sensitivity); assert.equal(receipt.visibility, actual.visibility);
  const output = composeMail(f.aide.outputStore, "notes", "receipt-citation", mailDraft(f.root, { text: actual.text, topicId: "notes", target: webAddress("notes") },
    { notes: [{ uid: receipt.uid, version: receipt.version }] }));
  const mail = mailView(f.aide.outputStore, output);
  assert.equal(mail.references[0]!.uid, actual.uid); assert.ok(mail.references[0]!.contentVersion);
});

/** @case Chief edits child Notes without relocation; new Notes default to root or explicitly target a child. */
test("Chief upsert_note preserves existing placement and accepts topicId only on creation", async t => {
  const f = await setup(t);
  const original = await f.aide.topics.ensure("child");
  const child = await f.resources.replace(original, original.spec, { ...original.status, move: { parentRef: resourceRef(f.root) } });
  const created = await f.upsert({ nature: "semantic", topicId: "child", text: "Initial child matter" }, "new-child");
  assert.equal((await readNote(f.resources, created.noteId)).subject.uid, child.metadata.uid);
  const edited = await f.upsert({ noteId: created.noteId, version: created.version, text: "Updated from root business Input" }, "edit-child");
  assert.equal((await readNote(f.resources, edited.noteId)).subject.uid, child.metadata.uid);
  const root = await f.upsert({ nature: "semantic", text: "New unfiled matter" }, "new-root");
  assert.equal((await readNote(f.resources, root.noteId)).subject.uid, f.root.metadata.uid);
  await assert.rejects(f.upsert({ noteId: edited.noteId, version: edited.version, topicId: "notes", text: "Move implicitly" }, "bad-move"), /move_note/);
  await f.aide.topics.ensure("unrelated");
  await assert.rejects(f.upsert({ nature: "semantic", topicId: "unrelated", text: "Outside the tree" }, "outside"), /outside this root/);
});


test("mutable Note names preserve identity and body citations; current directories refresh independently of body budgets", async t => {
  const f = await setup(t);
  const { noteDirectory } = await import("../plugins/personal/note/directory.ts");
  const { noteTextVersion } = await import("../plugins/personal/note/model.ts");
  const { listNotes } = await import("../plugins/personal/note/query.ts");
  const { retireNote } = await import("../plugins/personal/note/service.ts");
  const directory = () => noteDirectory(f.aide.personal.store.resources.storage, f.root.metadata.uid);
  const old = await f.upsert({ nature: "semantic", text: "\nLegacy label\nDetails" }, "legacy-name");
  assert.equal((await readNote(f.resources, old.noteId)).name, "Legacy label");
  assert.equal(directory().items.find(n => n.id === old.noteId)!.nameMissing, true);
  const labeled = await f.upsert({ noteId: old.noteId, version: old.version, name: "Legacy matter" }, "label-legacy");
  assert.equal(labeled.noteId, old.noteId);
  assert.equal(directory().items.find(n => n.id === old.noteId)!.nameMissing, undefined);
  const first = await f.upsert({ name: "Deployment investigation", nature: "semantic", text: "Evidence ".repeat(1700) }, "named");
  const before = await f.resources.get<import("../plugins/personal/note/model.ts").NoteSpec, import("../plugins/personal/note/model.ts").NoteStatus>({ ...NOTE_TYPE, namespace: "v1", name: first.noteId });
  const renamed = await f.upsert({ noteId: first.noteId, version: first.version, name: "Deployment recovery" }, "rename");
  const after = await f.resources.get<import("../plugins/personal/note/model.ts").NoteSpec, import("../plugins/personal/note/model.ts").NoteStatus>({ ...NOTE_TYPE, namespace: "v1", name: first.noteId });
  assert.equal(directory().items.find(n => n.id === first.noteId)!.nameMissing, undefined);
  assert.equal(renamed.noteId, first.noteId); assert.equal(renamed.uid, first.uid);
  assert.notEqual(renamed.version, first.version);
  assert.equal(noteTextVersion(before!), noteTextVersion(after!));
  assert.equal((await listNotes(f.resources, { q: "Deployment recovery" })).items[0]!.id, first.noteId);
  const second = await f.upsert({ nature: "semantic", name: "Separate large note", text: "Other evidence ".repeat(1000) }, "large");
  const current = directory();
  assert.equal(current.total, 3); assert.equal(current.items.length, 3);
  assert.equal(current.items.find(n => n.id === first.noteId)!.name, "Deployment recovery");
  assert.ok(current.items.every(n => !("text" in n)));
  await retireNote(f.resources, f.read(), { noteId: second.noteId, version: second.version, reason: "No longer useful" });
  assert.equal(directory().total, 2);
  assert.ok(!directory().items.some(n => n.id === second.noteId));
  await assert.rejects(f.upsert({ noteId: first.noteId, version: first.version, name: "Stale" }, "stale-name"), /version conflict/);
});
