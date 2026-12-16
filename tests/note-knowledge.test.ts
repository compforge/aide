import { stageNodeAdvice, importNodeAdvice } from "../plugins/personal/node/upgrade.ts";
import { appendComment, commentsFor } from "../plugins/personal/node/comment.ts";
import { groupTopics } from "../plugins/personal/weave/service.ts";
import { WEAVE_TYPE, type WeaveStatus } from "../plugins/personal/weave/model.ts";
import { candidatePage } from "../plugins/personal/weave/candidates.ts";
import { confirmCuratedNotes } from "../plugins/personal/note/confirm.ts";
import { deliverInput, routeTo } from "./input-state-fixture.ts";
import { upsertOngoing, readOngoing } from "../plugins/personal/ongoing/service.ts";
import { prepareOngoingCheck } from "./maintenance-fixture.ts";
import { topicPolicy } from "../plugins/personal/topic/config.ts";
import { fixtureMe } from "./address-fixture.ts";
import { fixtureGateRef } from "./summary-fixture.ts";
import { collectResources } from "./fixtures/resource-gc.ts";
import { createWithSummary, patchSummary } from "./summary-fixture.ts";
import { createMaintenanceInput } from "../plugins/personal/secretary/input.ts";
import { maintenanceAgenda } from "../plugins/personal/secretary/maintenance.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import type { ResourceClient, PluginContext } from "@compforge/aide-plugin";
import { Aide } from "../src/app.ts";
import { fakeOptions } from "./fake-harness.ts";
import { TOPIC_TYPE, type TopicSpec, type TopicStatus } from "../plugins/personal/topic/model.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
import { upsertTopicNote } from "../plugins/personal/topic/state.ts";
import { readNote, retireNote } from "../plugins/personal/note/service.ts";
import { moveNote } from "../plugins/personal/note/operations.ts";
import { listNotes, notes } from "../plugins/personal/note/query.ts";
import { NOTE_TYPE, noteVersion, type NoteSpec, type NoteStatus } from "../plugins/personal/note/model.ts";
import { reconcileNote } from "../plugins/personal/note/reconcile.ts";
import { collectTopic } from "../plugins/personal/chief/session.ts";
import { ResourceStorageConfigSchema } from "../src/host/resource/storage.ts";
import { emptyConnectors } from "../src/connector/client.ts";
import { chiefTools } from "../plugins/personal/chief/agent/chief-tools.ts";
import { chiefNoteTools } from "../plugins/personal/chief/agent/note-tools.ts";
import { toolsForInput } from "../plugins/personal/chief/agent/input-tools.ts";
import { topicTools } from "../plugins/personal/chief/agent/topic-tools.ts";
import { reclamationVersion } from "../plugins/personal/topic/retention.ts";
import { ROUTINE_TYPE } from "../plugins/personal/routine/model.ts";
import { INPUT_TYPE, InputAttention } from "../plugins/personal/input/model.ts";
import { reconcileChief } from "../plugins/personal/chief/reconcile.ts";
const log = pino({ level: "silent" });
async function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "aide-knowledge-"));
  const aide = new Aide(home, fakeOptions({ async execute() { throw new Error("Unexpected inference"); } }, home), log);
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const resources = aide.runtime.plugins.resourceClient("personal");
  const original = await aide.topics.ensure("knowledge");
  const root = await resources.patchStatus(original, { execution: { id: "live", startedAt: new Date().toISOString() } });
  const read = () => aide.topics.resource("knowledge")!;
  const note = async (raw: unknown, callId: string) => {
    const { noteId, version } = await upsertTopicNote(resources, read(), "live", raw, callId);
    return { noteId, version };
  };
  const get = async (id: string) => (await resources.get<NoteSpec, NoteStatus>({ ...NOTE_TYPE, namespace: "v1", name: id }))!;
  const context = { resources, logger: { info() {}, debug() {} }, instance: { config: { topic: { idleMs: 1000 } } } } as unknown as PluginContext;
  return { aide, resources, root, read, note, get, context, home };
}

test("Note discovery covers retained history beyond recent with bounded search pages", async t => {
  const f = await setup(t), ids = new Set<string>();
  for (let i = 0; i < 45; i++) ids.add((await f.note({ nature: "semantic", text: `matter-${i}: ${"x".repeat(1000)}` }, String(i))).noteId);
  let token = "", scanned = 0, found = 0;
  do {
    const page = await listNotes(f.resources, { subject: f.root.metadata.uid, q: "matter-44:", continue: token, limit: 7 });
    assert.ok(page.scanned <= 7);
    scanned += page.scanned; found += page.items.length;
    for (const n of page.items) { assert.ok(n.truncated); assert.equal(n.text.length, 500); assert.ok(ids.has(n.id)); }
    token = page.continue;
  } while (token);
  assert.equal(scanned, 45); assert.equal(found, 1);
});

test("Chief Note writes honor the selected Input for new and existing summaries", async t => {
  const f = await setup(t);
  const write = (origin: import("../plugins/personal/input/model.ts").InputOrigin, args: unknown) =>
    upsertTopicNote(f.resources, f.read(), "live", args, "call", origin);
  const create = { summaryOf: resourceRef(f.read()), text: "Verified scope" };
  for (const origin of ["channel", "chief", "source", "aide:followup", "aide:curate", "aide:organize"] as const)
    await assert.rejects(write(origin, create), /read-only/);
  const summary = await write("aide:summary", create);
  for (const origin of ["channel", "chief", "source", "aide:followup", "aide:curate", "aide:organize"] as const)
    await assert.rejects(write(origin, { noteId: summary.noteId, version: summary.version, text: "temporary claim" }), /read-only/);
  assert.equal((await readNote(f.resources, summary.noteId)).text, create.text);
  const edited = await write("aide:summary", { noteId: summary.noteId, version: summary.version, text: "" });
  assert.equal(edited.uid, summary.uid);
  assert.equal((await readNote(f.resources, summary.noteId)).text, "");
  const person = await f.aide.persons.observe({ provider: "test", scope: "knowledge", id: "operator" });
  const personal = { summaryOf: resourceRef(person), text: "Verified role" };
  await assert.rejects(write("aide:organize", personal), /read-only/);
  const profile = await write("aide:summary", personal);
  await assert.rejects(write("aide:organize", { noteId: profile.noteId, version: profile.version, text: "New role" }), /read-only/);
});

test("organize splits a mixed Note across Topics through its admitted tools", async t => {
  const f = await setup(t);
  const initial = await f.aide.topics.ensure("metrics");
  const child = await f.resources.replace(initial, initial.spec, { ...initial.status, move: { parentRef: { ...resourceRef(f.root), kind: "Topic", namespace: "v1" } } });
  const incident = "The oncall review is pending.", method = "Measure acknowledgement time from the first page.";
  const source = await f.note({ nature: "semantic", text: incident + " " + method }, "mixed");
  const tools = [...chiefTools(emptyConnectors), ...chiefNoteTools(f.note), ...topicTools(f.aide.personal.store, f.read, log, () => "aide:organize")];
  const available = toolsForInput(tools, "aide:organize");
  for (const name of ["upsert_note", "prune_note", "retire_note", "split_note", "move_note", "move_input", "move_work", "comment_node"])
    assert.ok(available.includes(name), name);
  assert.ok(!available.includes("create_topic") && available.includes("move_topic"));
  const curate = toolsForInput(tools, "aide:curate");
  assert.ok(!curate.includes("move_topic"));
  assert.ok(curate.includes("upsert_note") && available.includes("upsert_note"));
  const execute = (name: string, args: Record<string, unknown>) =>
    tools.find(tool => tool.name === name && available.includes(name))!.execute(name, args, undefined, undefined, {} as never);
  for (const origin of ["chief", "source", "channel", "aide:followup"] as const)
    assert.ok(!toolsForInput(tools, origin).includes("split_note"));
  const args = { ...source, text: incident, reason: "File the method under metrics", parts: [
    { subject: resourceRef(child), text: method, nature: "procedural" }] };
  const outside = await f.aide.topics.ensure("outside-split");
  await assert.rejects(execute("split_note", { ...args, parts: [{ text: method }] }), /nature/);
  assert.equal((await f.get(source.noteId)).spec.text, incident + " " + method);
  await assert.rejects(execute("split_note", { ...args, parts: [...args.parts, { text: "Another part", nature: "semantic", subject: resourceRef(outside) }] }), /outside/);
  assert.equal((await f.get(source.noteId)).spec.text, incident + " " + method);
  assert.equal((await listNotes(f.resources, { subject: child.metadata.uid })).items.length, 0);
  const scoped = await f.note({ nature: "semantic", text: incident + " " + method, visibility: "topic" }, "scoped");
  await assert.rejects(execute("split_note", { ...args, ...scoped }), /disclosure audience/);
  assert.equal((await f.get(scoped.noteId)).spec.text, incident + " " + method);
  await Promise.all([execute("split_note", args), execute("split_note", args)]);
  await execute("split_note", args);
  const destination = (await listNotes(f.resources, { subject: child.metadata.uid })).items;
  assert.equal(destination.length, 1);
  assert.equal((await readNote(f.resources, destination[0]!.id)).text, method);
  assert.equal(destination[0]!.nature, "procedural");
  const remaining = await readNote(f.resources, source.noteId);
  assert.equal(remaining.text, incident);
  assert.equal(remaining.subject.uid, f.root.metadata.uid);
});

test("a long Summary splits into three readable parts and organizes into an existing child Summary", async t => {
  const f = await setup(t);
  const { summaryDemands } = await import("../plugins/personal/secretary/summary-demand.ts");
  const { ownerSummary, writeSummary } = await import("../plugins/personal/note/summary.ts");
  const { NodeDirectory } = await import("../plugins/personal/node/directory.ts");
  const child = await createWithSummary<TopicSpec, TopicStatus>(f.resources, TOPIC_TYPE, { name: "smoke", spec: { id: "smoke", parentRef: resourceRef(f.root) }, status: { summary: "Child context." } });
  const getChild = async () => (await f.resources.get<TopicSpec, TopicStatus>(resourceRef(child)))!;
  const demand = async () => summaryDemands(f.context, f.read(), [f.read(), await getChild()]);
  const atLimit = "要".repeat(1500);
  await writeSummary(f.resources, f.read(), { text: atLimit });
  assert.equal((await demand()).length, 0, "a Summary at the threshold needs no review");
  const original = await writeSummary(f.resources, f.read(), { text: atLimit + "点" });
  const tool = (origin: "aide:summary" | "aide:organize", name: string, args: Record<string, unknown>) =>
    topicTools(f.aide.personal.store, f.read, log, () => origin).find(t => t.name === name)!.execute("call", args, undefined, undefined, {} as never);
  await f.resources.patchStatus(f.read(), { execution: null });
  const review = await (await demand())[0]!.dispatch();
  assert.equal(review?.spec.origin, "aide:summary");
  assert.equal(review?.spec.observation?.trigger, "oversized_summary");
  assert.match(review!.spec.text, /at most 1500 characters per part/);
  assert.equal((await demand()).length, 0);
  await f.resources.patchStatus(f.read(), { execution: { id: "live", startedAt: new Date().toISOString() } });
  await deliverInput(f.resources, f.read(), "live", review!.metadata.name);
  const args = { noteId: original.summaryNote!.id, version: original.summaryNote!.version, text: "Parent scope.", reason: "Distinct child responsibilities",
    parts: [{ asSummary: true, text: "Smoke validates a release." }, { asSummary: true, text: "Inspect failed probes." }] };
  await tool("aide:summary", "split_note", args);
  await tool("aide:summary", "split_note", args);
  const combined = ownerSummary(f.aide.topics.resources, f.read());
  assert.equal(combined.summaryNotes.length, 3);
  assert.equal(combined.summaryNote, undefined);
  const dir = new NodeDirectory(f.aide.personal.store, "domain", f.read());
  assert.equal(JSON.parse(dir.read(".").text).summary, combined.summary);
  const weaveDir = new NodeDirectory(f.aide.personal.store, "weave", f.read());
  const readme = dir.read("README.md");
  assert.equal(readme.text, combined.summary);
  assert.deepEqual("metadata" in readme && readme.metadata?.summaryNotes, combined.summaryNotes);
  assert.equal(dir.stat("README.md").entryType, "file");
  assert.equal(dir.rg("README.md", "failed probes").items[0]?.path, "README.md");
  const snapshot = weaveDir.read(".");
  assert.deepEqual(JSON.parse(snapshot.text).summaryNotes, combined.summaryNotes);
  const candidate = candidatePage([f.read()], 1, () => combined).items[0]!;
  assert.deepEqual(candidate.summaryNotes?.map(n => n?.uid), combined.summaryNotes.map(n => n.uid));
  for (const directory of [dir, weaveDir]) {
    assert.deepEqual(directory.rg(".", "failed probes", { depth: 0 }).items, []);
    assert.equal(directory.rg(".", "failed probes", { depth: 1, glob: ["README.md"] }).items[0]?.ownerRef?.uid, f.root.metadata.uid);
  }
  const entries = await Promise.all(combined.summaryNotes.map(n => readNote(f.resources, n.uid)));
  assert.equal(combined.summary, entries.map(n => n.text).join("\n\n"));
  for (const [index, ref] of combined.summaryNotes.entries()) {
    assert.ok("start" in ref && "end" in ref);
    assert.equal(combined.summary.slice(ref.start, ref.end), entries[index]!.text);
  }
  await f.resources.patchStatus(f.read(), { execution: null });
  const part = entries.find(n => n.text === "Parent scope.")!;
  await writeSummary(f.resources, f.read(), { text: "Revised parent scope." }, undefined, undefined, {}, await f.get(part.id));
  assert.throws(() => dir.read("README.md", 0, readme.contentVersion), /version changed/);
  assert.throws(() => weaveDir.read(".", 0, snapshot.contentVersion), /version changed/);
  const peer = await f.aide.topics.ensure("independent");
  const weave = await f.resources.create<Record<string, never>, WeaveStatus>(WEAVE_TYPE, { name: "global", spec: {}, status: {} });
  await assert.rejects(groupTopics(f.resources, weave, {
    topics: [{ reason: "A shared investigation uses both sources", uid: f.root.metadata.uid, version: snapshot.contentVersion }],
    parent: { uid: peer.metadata.uid, version: weaveDir.read("/topics/" + (peer.spec.name ?? peer.spec.id)).contentVersion },
  }), /understanding changed/);
  const placement = await (await demand())[0]!.dispatch();
  assert.equal(placement?.spec.origin, "aide:organize");
  assert.equal(placement?.spec.observation?.trigger, "multiple_summaries");
  assert.equal((await demand()).length, 0);
  await f.resources.patchStatus(f.read(), { execution: { id: "live", startedAt: new Date().toISOString() } });
  for (const [text, asSummary] of [["Smoke validates a release.", true], ["Inspect failed probes.", false]] as const) {
    const n = entries.find(n => n.text === text)!;
    await tool("aide:organize", "move_note", { noteId: n.id, version: n.version, subject: resourceRef(child), reason: "Smoke-specific", asSummary, ...(!asSummary ? { nature: "procedural" } : {}) });
    const moved = await readNote(f.resources, n.uid);
    assert.equal(moved.subject.uid, child.metadata.uid);
    assert.equal(!!moved.summaryOf, asSummary);
  }
  assert.equal(ownerSummary(f.aide.topics.resources, f.read()).summary, "Revised parent scope.");
  const destination = ownerSummary(f.aide.topics.resources, await getChild());
  assert.equal(destination.summaryNotes.length, 2);
  assert.ok(destination.summary.includes("Smoke validates a release."));
});

test("shared profiles consolidate previously organized parts once and protect concurrent edits", async t => {
  const f = await setup(t);
  const { ensureDefaultTopic } = await import("../plugins/personal/topic/default.ts");
  const { summaryDemands } = await import("../plugins/personal/secretary/summary-demand.ts");
  const { writeSummary, readSummaryNotes, summaryView } = await import("../plugins/personal/note/summary.ts");
  const { splitNote } = await import("../plugins/personal/note/split.ts");
  const { webAddress } = await import("../src/channel/address.ts");
  const { addressRef } = await import("../plugins/personal/address/model.ts");
  const { personRef } = await import("../plugins/personal/person/model.ts");
  const fallback = await ensureDefaultTopic(f.resources);
  const person = await f.aide.persons.observe({ provider: "test", scope: "knowledge", id: "peer" });
  const address = f.aide.addresses.observe(webAddress("profile"));
  const input = await f.aide.topics.submit("profile-evidence", { origin: "source", originId: "fixture", attention: InputAttention.Deferred,
    text: "profile evidence", sender: personRef(person), source: addressRef(address) });
  await routeTo(f.resources, f.root.metadata, input);
  for (const owner of [person, address]) {
    const read = async () => (await f.resources.get<unknown, import("../plugins/personal/note/summary.ts").SummaryResource["status"]>(resourceRef(owner)))!;
    const original = await writeSummary(f.resources, await read(), { text: "General observations. Separate concern.", people: [personRef(person)], addresses: [addressRef(address)] });
    const extract = { noteId: original.summaryNote!.id, version: original.summaryNote!.version, text: "General observations.", reason: "Independent concern" };
    await assert.rejects(splitNote(f.resources, f.read(), { ...extract, parts: [{ text: "Separate concern.", asSummary: true }] }, "aide:summary"), /Only a Topic Summary/);
    await assert.rejects(moveNote(f.resources, f.read(), { noteId: extract.noteId, version: extract.version,
      subject: resourceRef(owner.kind === "Person" ? address : person), reason: "Reassign summary" }, "aide:organize"), /Only a Topic can receive/);
    const result = await splitNote(f.resources, f.read(), { ...extract,
      parts: [{ name: "Local detail", text: "Separate concern.", nature: "semantic" }] }, "aide:summary");
    const detail = await readNote(f.resources, result.parts[0]!.noteId);
    assert.equal(detail.subject.uid, owner.kind === "Person" ? person.metadata.uid : f.root.metadata.uid);
    assert.equal(detail.summaryOf, undefined);
    assert.deepEqual(detail.people, [personRef(person)]);
    assert.deepEqual(detail.addresses, [addressRef(address)]);
    const associated = owner.kind === "Person" ? { people: owner.metadata.uid } : { addresses: owner.metadata.uid };
    assert.ok((await listNotes(f.resources, { ...associated, isSummary: false })).items.some(n => n.id === detail.id));
    assert.equal((await read()).status.summaryRevision, (await readNote(f.resources, extract.noteId)).version);

    // Reproduce a pre-upgrade group whose placement was already acknowledged.
    const source = await f.get(extract.noteId);
    for (const [index, text] of ["Separate concern.", owner.kind === "Person" ? "知".repeat(1573) : "Domain evidence."].entries()) {
      await f.resources.create(NOTE_TYPE, { name: `legacy-${owner.metadata.uid}-${index}`, spec: { ...source.spec, text },
        status: { updatedAt: new Date().toISOString() } });
    }
    await reconcileNote(f.context, source);
    const group = await read();
    assert.match(group.status.summaryRevision!, /^group-/);
    await f.resources.patchStatus(group, { summaryDemandSeen: group.status.summaryRevision });
    assert.equal((await summaryDemands(f.context, fallback, [fallback])).length, 0);
    await f.resources.patchStatus(f.read(), { execution: null });
    const demands = await summaryDemands(f.context, f.read(), [f.read()]);
    assert.equal(demands.length, 1);
    const request = await demands[0]!.dispatch();
    assert.deepEqual(request?.spec.observation?.summaryOwner, resourceRef(owner));
    assert.equal(request?.spec.origin, "aide:summary");
    assert.equal(request.spec.observation?.trigger, "multiple_summaries");
    assert.equal(request.spec.observation?.summaryRevision, group.status.summaryRevision);
    assert.match(request.spec.text, /one Summary of at most 1500 characters/);
    assert.doesNotMatch(request.spec.text, /asSummary=true/);
    assert.equal((await summaryDemands(f.context, f.read(), [f.read()])).length, 0);
    const running = await f.resources.patchStatus(f.read(), { execution: { id: "reviewed", startedAt: new Date().toISOString() } });
    await deliverInput(f.resources, running, "reviewed", request!.metadata.name);
    const snapshot = await read();
    const [first, second, third] = await readSummaryNotes(f.resources, snapshot);
    assert.ok(first && second && third);
    await assert.rejects(f.resources.patchStatus(second, { retired: { at: new Date().toISOString(), reason: "missing replacement" } }), /active replacement/);
    const revised = await writeSummary(f.resources, snapshot, { text: "Revised independently." }, undefined, undefined, {}, second);
    await assert.rejects(writeSummary(f.resources, snapshot, { text: "stale" }), /changed/);
    const view = await summaryView(f.resources, revised);
    assert.equal(view.summaryNotes[0]?.version, noteVersion(first));
    assert.ok(view.summaryText.includes("Revised independently."));
    const retained = await upsertTopicNote(f.resources, f.read(), "reviewed", { noteId: first.metadata.name, version: noteVersion(first),
      text: "General observations. Domain evidence." }, "merge", "aide:summary");
    assert.equal((await readNote(f.resources, retained.noteId)).version, retained.version);
    await retireNote(f.resources, f.read(), { noteId: third.metadata.name, version: noteVersion(third), reason: "Merged into retained Summary" }, "aide:summary");
    assert.ok((await readNote(f.resources, third.metadata.uid)).retired);
    await writeSummary(f.resources, await read(), { text: "User correction." });
    assert.equal((await readSummaryNotes(f.resources, await read())).length, 1);
    assert.equal((await summaryView(f.resources, await read())).summaryText, "User correction.");
    assert.equal((await readNote(f.resources, second.metadata.uid)).text, "Revised independently.");
    assert.ok((await readNote(f.resources, second.metadata.uid)).retired);
  }
});

test("splitting and retiring a Summary preserve role, historical citations and the replacement identity", async t => {
  const f = await setup(t);
  const create = (text: string) => upsertTopicNote(f.resources, f.read(), "live", { summaryOf: resourceRef(f.read()), text }, "summary", "aide:summary");
  const run = (name: string, args: Record<string, unknown>) =>
    topicTools(f.aide.personal.store, f.read, log, () => "aide:summary").find(t => t.name === name)!.execute("call", args, undefined, undefined, {} as never);
  const original = await create("Long-lived scope. A temporary responsibility.");
  await run("split_note", { noteId: original.noteId, version: original.version, text: "Long-lived scope.", reason: "Track the temporary assignment separately",
    parts: [{ text: "A temporary responsibility.", nature: "semantic" }] });
  const active = await readNote(f.resources, original.noteId);
  assert.equal(active.uid, original.uid);
  assert.equal(f.read().status.summaryRevision, active.version);
  const list = async (isSummary: boolean) => (await listNotes(f.resources, { subject: f.root.metadata.uid, isSummary })).items.map(n => n.id);
  assert.deepEqual(await list(true), [active.id]);
  assert.equal((await list(false)).length, 1);
  const args = { noteId: active.id, version: active.version, reason: "Scope was superseded" };
  await assert.rejects(run("move_note", { ...args, subject: resourceRef(f.read()) }), /Only organize/);
  await run("retire_note", args);
  assert.deepEqual(await list(true), []);
  assert.equal(f.read().status.summaryRevision, "");
  const historical = await readNote(f.resources, active.uid);
  assert.equal(historical.text, active.text);
  assert.equal(historical.version, active.version);
  assert.ok(historical.retired);
  const replacement = await create("Updated scope");
  assert.notEqual(replacement.noteId, active.id);
  assert.notEqual(replacement.uid, active.uid);
  await run("retire_note", args);
  assert.deepEqual(await list(true), [replacement.noteId]);
  assert.equal(f.read().status.summaryRevision, replacement.version);
});

test("move_note preserves matter identity and age, rejects stale versions and cross-root moves", async t => {
  const f = await setup(t);
  const child = await createWithSummary<TopicSpec, TopicStatus>(f.resources, TOPIC_TYPE, { name: "child", spec: { id: "child", parentRef: resourceRef(f.root) }, status: { summary: "", receipts: [] } });
  const outsider = await f.aide.topics.ensure("outside");
  const initial = await f.note({ nature: "semantic", text: "One continuing matter" }, "start"), before = await readNote(f.resources, initial.noteId);
  const moved = await moveNote(f.resources, f.read(), { ...initial, subject: resourceRef(child), reason: "Matter belongs to the child" });
  const after = await readNote(f.resources, initial.noteId);
  assert.equal(after.uid, before.uid); assert.equal(after.text, before.text); assert.deepEqual(after.people, before.people);
  assert.equal(after.updatedAt, before.updatedAt); assert.notEqual(after.version, before.version);
  assert.equal((await listNotes(f.resources, { subject: f.root.metadata.uid })).items.length, 0);
  assert.equal((await listNotes(f.resources, { subject: child.metadata.uid })).items.length, 1);
  await assert.rejects(moveNote(f.resources, f.read(), { ...initial, subject: resourceRef(f.root), reason: "stale" }), /version conflict/);
  await assert.rejects(moveNote(f.resources, f.read(), { ...moved, subject: resourceRef(outsider), reason: "outside" }), /outside/);
  const latest = await f.get(initial.noteId);
  await assert.rejects(f.resources.replace(latest, latest.spec, { ...latest.status, move: { parentRef: { ...resourceRef(f.root), kind: "Topic", namespace: "v1" } } }), /organization reason/);
});

test("move_note rechecks ancestor changes in the write transaction and supports Work subjects", async t => {
  const f = await setup(t);
  const child = await createWithSummary<TopicSpec, TopicStatus>(f.resources, TOPIC_TYPE, { name: "child", spec: { id: "child", parentRef: resourceRef(f.root) }, status: { summary: "", receipts: [] } });
  const routine = await createWithSummary(f.resources, ROUTINE_TYPE, { name: "work", spec: { parentRef: resourceRef(f.root), title: "Watch", instruction: "Watch", trigger: { cron: null, event: "tick", timezone: "UTC" } }, status: { summary: "" } });
  const initial = await f.note({ nature: "semantic", text: "A continuing matter" }, "start");
  const moved = await moveNote(f.resources, f.read(), { ...initial, subject: resourceRef(routine), reason: "Delegated" });
  const client: ResourceClient = { ...f.resources, async replace(resource, spec, status) {
    await f.resources.replace(child, child.spec, { ...child.status, move: { parentRef: fixtureGateRef(f.aide.topics.resources) } });
    return f.resources.replace(resource, spec, status);
  } };
  await assert.rejects(moveNote(client, f.read(), { ...moved, subject: resourceRef(child), reason: "Scope changed" }), /outside/);
  assert.equal((await f.get(initial.noteId)).status.move!.parentRef.uid, routine.metadata.uid);
});

test("Topic silence retains knowledge; capacity evicts oldest safe candidates and protects new dependencies", async t => {
  const f = await setup(t), old = "2000-01-01T00:00:00.000Z";
  await f.resources.patchStatus(f.read(), { execution: null, lastInputAt: old });
  await collectTopic(f.context, f.read());
  assert.ok(f.read(), "silence alone never deletes a Topic");
  const protectedTopic = await f.aide.topics.ensure("protected"), newer = await f.aide.topics.ensure("newer");
  await f.resources.patchStatus(protectedTopic, { lastInputAt: "1990-01-01T00:00:00.000Z" });
  await f.resources.patchStatus(newer, { lastInputAt: "2010-01-01T00:00:00.000Z" });
  await f.resources.create(INPUT_TYPE, { name: "pending", spec: { origin: "chief", originId: "test", text: "Unprocessed", attention: InputAttention.Normal },
    status: { topic: resourceRef(protectedTopic), assess: {} } });
  const count = f.aide.topics.list().length + 1;
  f.aide.topics.resources.storage.configure(ResourceStorageConfigSchema.parse({ lowWatermark: 0.95, highWatermark: 0.99, kinds: { "aide.dev/Topic": { maxCount: count } } }));
  await assert.rejects(f.aide.topics.ensure("new-arrival"), /capacity/);
  await collectResources(f.aide.topics.resources.storage);
  await f.aide.topics.ensure("new-arrival");
  assert.equal(f.aide.topics.resource("knowledge"), undefined, "oldest eligible candidate is reclaimed");
  assert.ok(f.aide.topics.resource("protected"), "new pending dependency blocks even an older candidate");
  assert.ok(f.aide.topics.resource("newer"));
});

test("root knowledge needs explicit release; unseen Note changes invalidate approval", async t => {
  const f = await setup(t);
  await patchSummary(f.resources, f.read(), { summary: "Lasting knowledge" });
  const tools = topicTools(f.aide.personal.store, f.read, log);
  const release = tools.find(t => t.name === "release_topic")!;
  const call = (version: string) => release.execute("release", { version, reason: "Retained elsewhere" }, undefined, undefined, {} as never);
  await call(reclamationVersion(f.read(), f.aide.topics.resources));
  const prior = f.read().status.reclamation!.version;
  await f.note({ nature: "semantic", text: "A new unresolved matter" }, "new-evidence");
  assert.notEqual(reclamationVersion(f.read(), f.aide.topics.resources), prior);
  await assert.rejects(call(prior), /understanding changed/);
});

test("full Topic capacity preserves root knowledge until a current explicit release", async t => {
  const f = await setup(t);
  await patchSummary(f.resources, f.read(), { summary: "Lasting knowledge", execution: null });
  const count = f.aide.topics.list().length + 1;
  f.aide.topics.resources.storage.configure(ResourceStorageConfigSchema.parse({ kinds: { "aide.dev/Topic": { maxCount: count } } }));
  await assert.rejects(f.aide.topics.ensure("overflow"), /capacity exhausted/);
  assert.ok(f.read());
  await f.resources.patchStatus(f.read(), { execution: { id: "release", startedAt: new Date().toISOString() } });
  const release = topicTools(f.aide.personal.store, f.read, log).find(t => t.name === "release_topic")!;
  await release.execute("release", { version: reclamationVersion(f.read(), f.aide.topics.resources), reason: "Safe knowledge retained elsewhere" }, undefined, undefined, {} as never);
  await f.resources.patchStatus(f.read(), { execution: null });
  await collectResources(f.aide.topics.resources.storage);
  await f.aide.topics.ensure("overflow");
  assert.equal(f.read(), undefined);
});

test("idle Chief release belongs to the serial agent controller; intake cannot close it", async t => {
  const f = await setup(t);
  await f.resources.replace(f.read(), { ...f.read().spec, review: { enabled: false } }, { ...f.read().status, execution: null,
    agent: { harness: "chief", sessionId: "idle-native" }, lastInputAt: "2000-01-01T00:00:00.000Z" });
  let closes = 0;
  const execution: any = { verbs: { async harness(args: any) {
    assert.equal(args.operation, "close"); closes++;
    return { state: "success", value: { outcome: "accepted" } };
  } } };
  await collectTopic(f.context, f.read());
  assert.equal(closes, 0); assert.ok(f.read().status.agent);
  await reconcileChief(f.context, execution, f.read());
  assert.equal(closes, 1); assert.equal(f.read().status.agent, undefined); assert.ok(f.read());
});

test("pressure review request tolerates unrelated Topic writes and commits its check atomically", async t => {
  const f = await setup(t);
  await f.resources.replace(f.read(), { ...f.read().spec, review: { enabled: false } }, { ...f.read().status, execution: null });
  const agenda = await maintenanceAgenda(f.resources, []);
  let injected = false;
  const resources: ResourceClient = { ...f.resources, async commit(writes) {
    if (!injected) {
      injected = true;
      await f.resources.patchStatus(f.read(), { lastError: "preserved" });
    }
    return f.resources.commit(writes);
  } };
  const input = await createMaintenanceInput({ ...f.context, resources }, f.read(), new Date().toISOString(), agenda, "aide:curate", "note_pressure");
  assert.equal(input.status.assess!.topic!.uid, f.root.metadata.uid);
  assert.equal(f.read().status.lastError, "preserved");
  assert.ok(f.read().status.reviewCheckedAt);
});

for (const race of ["parent", "disabled", "schedule-failure"] as const)
test(`review request rolls back on ${race} at commit`, async t => {
  const f = await setup(t);
  await f.resources.patchStatus(f.read(), { execution: null });
  const parent = await f.aide.topics.ensure("new-root");
  const agenda = await maintenanceAgenda(f.resources, []);
  const resources: ResourceClient = { ...f.resources, async commit(writes) {
    if (race === "parent") await f.resources.replace(f.read(), f.read().spec, { ...f.read().status, move: { parentRef: resourceRef(parent) } });
    if (race === "disabled") await f.resources.replace(f.read(), { ...f.read().spec, review: { enabled: false } }, f.read().status);
    return f.resources.commit(race === "schedule-failure" ? [...writes, { operation: "patchStatus", resource: f.read(), patch: { unknown: true } }] : writes);
  } };
  await assert.rejects(createMaintenanceInput({ ...f.context, resources }, f.read(), new Date().toISOString(), agenda, "aide:curate"), race === "schedule-failure" ? /unknown|Unrecognized/ : /eligible domain/);
  assert.equal(f.aide.topics.inputStore.list().length, 0);
  assert.equal(f.read().status.reviewCheckedAt ?? null, null);
  assert.equal(f.read().status.maintenanceChecks, undefined);
});

for (const sameDue of [true, false])
test(`racing review requests reuse one pending Input (same due: ${sameDue})`, async t => {
  const f = await setup(t);
  await f.resources.patchStatus(f.read(), { execution: null });
  const agenda = await maintenanceAgenda(f.resources, []), due = new Date().toISOString();
  const [a, b] = await Promise.all([
    createMaintenanceInput(f.context, f.read(), due, agenda, "aide:curate", "note_pressure"),
    createMaintenanceInput(f.context, f.read(), sameDue ? due : "2000-01-01T00:00:00.000Z", agenda, "aide:curate", "note_pressure"),
  ]);
  assert.equal(a.metadata.uid, b.metadata.uid);
  assert.equal(f.aide.topics.inputStore.list().length, 1);
  assert.ok(f.read().status.reviewCheckedAt);
});

/** @case Recent projection never decodes retained history outside its index page. */
test("recent Note projection reads at most 40 objects and no full list", async t => {
  const f = await setup(t);
  for (let i = 0; i < 45; i++) await f.note({ nature: "semantic", text: `matter ${i}` }, String(i));
  const storage = f.aide.topics.resources.storage, read = storage.read.bind(storage);
  let reads = 0;
  storage.read = (...args) => { reads++; return read(...args); };
  try {
    const recent = notes(f.aide.topics.resources, f.root.metadata.uid, "subject");
    assert.equal(recent.length, 40); assert.equal(reads, 40);
  } finally { storage.read = read; }
});

test("changing Personal budgets reselects stored Notes without rewriting them", async t => {
  const f = await setup(t);
  const { refreshNotePressure } = await import("../plugins/personal/note/pressure.ts");
  const { summaryDemands } = await import("../plugins/personal/secretary/summary-demand.ts");
  const { writeSummary } = await import("../plugins/personal/note/summary.ts");
  const ordinary = await f.note({ text: "x".repeat(1000), nature: "semantic" }, "long");
  // Force the longest entry past one page if sorting accidentally becomes lexicographic.
  for (let i = 0; i < 22; i++) await f.note({ text: "x".repeat(999), nature: "semantic" }, "short-" + i);
  const summary = await writeSummary(f.resources, f.read(), { text: "y".repeat(800) });
  const context = (maxChars: number, summaryMaxChars: number) => ({ ...f.context,
    instance: { ...f.context.instance, config: { topic: { maxNotes: 30 }, note: { maxChars, summaryMaxChars } } } });
  const atLimit = context(1000, 800);
  await refreshNotePressure(atLimit, f.read());
  assert.equal(f.read().status.notePressure, undefined);
  assert.equal((await summaryDemands(atLimit, f.read(), [f.read()])).length, 0);
  const reduced = context(999, 799);
  await refreshNotePressure(reduced, f.read());
  assert.deepEqual(f.read().status.notePressure?.oversized.map(n => n.noteId), [ordinary.noteId]);
  await refreshNotePressure(atLimit, f.read());
  assert.equal(f.read().status.notePressure, undefined);
  await f.resources.patchStatus(f.read(), { execution: null });
  const [demand] = await summaryDemands(reduced, f.read(), [f.read()]);
  const review = await demand!.dispatch();
  assert.match(review!.spec.text, /at most 799 characters/);
  assert.equal(f.read().status.summaryRevision, summary.summaryNote!.version);
  assert.equal(noteVersion(await f.get(ordinary.noteId)), ordinary.version);
});

test("legacy budgets migrate once and preserve single and multi-part Summary ownership and review", async t => {
  const f = await setup(t);
  const { upgradeNoteBudgets } = await import("../plugins/personal/note/upgrade.ts");
  const { writeSummary, ownerSummary } = await import("../plugins/personal/note/summary.ts");
  const { splitNote } = await import("../plugins/personal/note/split.ts");
  const { NoteSpecSchema } = await import("../plugins/personal/note/model.ts");
  const storage = f.aide.personal.store.resources.storage;
  const db = storage.db;
  const ordinary = await f.note({ text: "Keep classification.", nature: "semantic" }, "ordinary");
  const source = await writeSummary(f.resources, f.read(), { text: "Initial context. More details." });
  const id = source.summaryNote!.id;
  const original = await f.get(id);
  assert.throws(() => NoteSpecSchema.parse({ ...original.spec, maxChars: 8000 }));
  const inject = db.prepare("UPDATE resources SET data=json_set(data,'$.object.spec.maxChars',8000) WHERE uid=?");
  const revision = db.prepare("UPDATE resources SET data=json_set(data,'$.object.status.summaryRevision',?,'$.object.status.summaryDemandSeen',?) WHERE uid=?");
  inject.run(original.metadata.uid);
  inject.run((await f.get(ordinary.noteId)).metadata.uid);
  revision.run("legacy", "legacy", f.root.metadata.uid);
  assert.equal(upgradeNoteBudgets(storage), 2);
  assert.equal(upgradeNoteBudgets(storage), 0);
  assert.equal(f.read().status.summaryDemandSeen, source.summaryNote!.version);
  assert.equal(ownerSummary(f.aide.topics.resources, f.read()).summaryNote!.version, source.summaryNote!.version);
  assert.equal(noteVersion(await f.get(ordinary.noteId)), ordinary.version);
  const args = { noteId: id, version: source.summaryNote!.version, text: "Initial context.", reason: "Separate questions",
    parts: [{ text: "More details.", asSummary: true }] };
  const result = await splitNote(f.resources, f.read(), args, "aide:summary");
  assert.equal(result.replayed, false);
  assert.equal((await splitNote(f.resources, f.read(), args, "aide:summary")).replayed, true);
  assert.ok(!("maxChars" in (await f.get(result.parts[0]!.noteId)).spec));
  const group = f.read().status.summaryRevision;
  inject.run(original.metadata.uid);
  revision.run("group-legacy", "older", f.root.metadata.uid);
  assert.equal(upgradeNoteBudgets(storage), 1);
  assert.equal(f.read().status.summaryRevision, group);
  assert.equal(f.read().status.summaryDemandSeen, "older");
  assert.equal(ownerSummary(f.aide.topics.resources, f.read()).summaryNotes.length, 2);
});

test("Note budgets come from policy, never from the stored knowledge or writer", async t => {
  const f = await setup(t);
  const { upsertNote } = await import("../plugins/personal/note/service.ts");
  const { upsertTopicNote } = await import("../plugins/personal/topic/state.ts");
  const { contentVersion } = await import("../plugins/personal/context-write.ts");
  const policy = { maxChars: 256, summaryMaxChars: 700 };
  const tool = chiefNoteTools(f.note).find(tool => tool.name === "upsert_note")!;
  assert.doesNotMatch(JSON.stringify(tool.parameters), /"maxChars"/);
  await assert.rejects(f.note({ text: "too long", maxChars: 16000 }, "override"), /maxChars/);
  const created = await f.note({ text: "知".repeat(600), nature: "procedural" }, "budget");
  const note = await readNote(f.resources, created.noteId, undefined, policy);
  assert.equal(note.overBudget, true);
  assert.ok(!("maxChars" in (await f.get(created.noteId)).spec));
  assert.equal(note.text.length, 600); assert.equal(note.nature, "procedural"); assert.equal(note.maxChars, 256);
  const updated = await upsertNote(f.resources, f.read(), { ...created, nature: "semantic" }, "classify");
  assert.equal(updated.chars, 600);
  const latest = await readNote(f.resources, created.noteId);
  assert.equal(latest.text, note.text); assert.equal(latest.maxChars, 4000); assert.equal(latest.overBudget, false);
  await upsertTopicNote(f.resources, f.read(), "live", { summaryOf: resourceRef(f.read()), text: "长".repeat(600), nature: "semantic", version: contentVersion(f.read()) }, "summary", "aide:summary");
  const summary = (await listNotes(f.resources, { subject: f.root.metadata.uid })).items.find(n => n.summaryOf)!;
  assert.ok(!("maxChars" in summary)); assert.equal(summary.nature, "semantic");
  const view = await readNote(f.resources, summary.id, undefined, policy);
  assert.equal(view.text.length, 600);
  assert.equal(view.maxChars, 700);
  assert.equal(view.overBudget, false);
  await assert.rejects(upsertNote(f.resources, f.read(), { noteId: created.noteId, version: latest.version, nature: "static" }, "bad"));
});

test("prune and retire enforce versions, active ownership and summary lifetime while preserving citations", async t => {
  const f = await setup(t);
  const { pruneNote, retireNote } = await import("../plugins/personal/note/service.ts");
  const { noteTextVersion } = await import("../plugins/personal/note/model.ts");
  const { writeSummary } = await import("../plugins/personal/note/summary.ts");
  const source = await f.note({ text: "Verified long-term fact. Temporary duplicate details.", nature: "semantic" }, "source");
  const destination = await f.note({ nature: "semantic", text: "Verified long-term fact." }, "destination");
  await assert.rejects(pruneNote(f.resources, f.read(), { ...source, text: "", reason: "empty" }, "empty"));
  await assert.rejects(pruneNote(f.resources, f.read(), { ...source, text: "x".repeat(100), reason: "grow" }, "grow"), /shorter/);
  const pruned = await pruneNote(f.resources, f.read(), { ...source, text: "Temporary duplicate details.", reason: `Fact retained in ${destination.noteId}` }, "prune");
  await assert.rejects(retireNote(f.resources, f.read(), { ...source, reason: "stale" }), /version conflict/);
  const before = await f.get(source.noteId);
  await reconcileNote(f.context, before);
  const retired = await retireNote(f.resources, f.read(), { noteId: source.noteId, version: pruned.version, reason: "No independent value" });
  const after = await f.get(source.noteId);
  assert.equal(after.spec.text, before.spec.text); assert.equal(after.status.updatedAt, before.status.updatedAt);
  assert.equal(noteVersion(after), noteVersion(before)); assert.equal(noteTextVersion(after), noteTextVersion(before));
  assert.equal(retired.retired?.reason, "No independent value");
  assert.equal((await readNote(f.resources, source.noteId)).retired?.writer?.executionId, "live");
  assert.ok(!(await listNotes(f.resources, { subject: f.root.metadata.uid })).items.some(n => n.id === source.noteId));
  assert.ok(!notes(f.aide.topics.resources, f.root.metadata.uid).some(n => n.id === source.noteId));
  await assert.rejects(f.note({ noteId: source.noteId, version: retired.version, text: "revive" }, "revive"), /retired/);
  const summary = await writeSummary(f.resources, f.read(), { text: "Stable summary with repeated detail" }, { resource: resourceRef(f.read()) as typeof before.spec.parentRef & { kind: "Topic" }, executionId: "live" });
  const summaryRef = { noteId: summary.summaryNote!.id, version: summary.summaryNote!.version };
  await assert.rejects(retireNote(f.resources, f.read(), { ...summaryRef, reason: "discard" }), /read-only/);
  const summaryPruned = await pruneNote(f.resources, f.read(), { ...summaryRef, text: "Stable summary", reason: "Remove duplication" }, "prune-summary");
  assert.equal(f.read().status.summaryRevision, summaryPruned.version);
  const outsider = await f.aide.topics.ensure("outside-retire");
  const other = await f.resources.patchStatus(outsider, { execution: { id: "outside", startedAt: new Date().toISOString() } });
  await assert.rejects(retireNote(f.resources, other, { ...destination, reason: "outside" }), /outside/);
});

test("Note pressure counts direct ordinary Notes and delegates oversized summaries", async t => {
  const f = await setup(t);
  const { refreshNotePressure, dueNotePressure } = await import("../plugins/personal/note/pressure.ts");
  const { retireNote } = await import("../plugins/personal/note/service.ts");
  const { writeSummary } = await import("../plugins/personal/note/summary.ts");
  await f.resources.replace(f.read(), { ...f.read().spec, maxNotes: 1 }, f.read().status);
  await f.note({ nature: "semantic", text: "first" }, "one");
  const second = await f.note({ nature: "semantic", text: "second" }, "two");
  const child = await createWithSummary<TopicSpec, TopicStatus>(f.resources, TOPIC_TYPE, { name: "pressure-child", spec: { id: "pressure-child", parentRef: resourceRef(f.root) }, status: {} });
  await f.note({ nature: "semantic", subject: resourceRef(child), text: "child" }, "child-note");
  await refreshNotePressure(f.context, f.read());
  let agenda = await dueNotePressure(f.resources, f.read());
  assert.equal(agenda.length, 1); assert.equal(agenda[0]!.pressure.count, 2);
  await completePressure(f, agenda, "live");
  assert.equal((await dueNotePressure(f.resources, f.read())).length, 0, "unchanged no-progress work must not loop");
  await retireNote(f.resources, f.read(), { ...second, reason: "redundant" });
  await refreshNotePressure(f.context, f.read());
  assert.equal(f.read().status.notePressure, undefined);
  const context = { ...f.context, instance: { ...f.context.instance, config: { note: { maxChars: 256 } } } };
  await writeSummary(f.resources, f.read(), { text: "s".repeat(300) });
  await refreshNotePressure(context, f.read());
  assert.equal((await dueNotePressure(f.resources, f.read())).length, 0);
  await f.note({ nature: "semantic", text: "x".repeat(300) }, "too-long");
  await refreshNotePressure(context, f.read());
  agenda = await dueNotePressure(f.resources, f.read());
  assert.equal(agenda[0]!.pressure.count, 2); assert.equal(agenda[0]!.pressure.oversized.length, 1);
  await completePressure(f, agenda);
  assert.equal((await dueNotePressure(f.resources, f.read())).length, 0, "failed or interrupted rounds respect retry delay");
  assert.equal((await dueNotePressure(f.resources, f.read(), Date.now() + 61_000)).length, 1);
});

test("reducing an older Note outside the count sample continues consolidation without scanning history", async t => {
  const f = await setup(t);
  const { refreshNotePressure, dueNotePressure } = await import("../plugins/personal/note/pressure.ts");
  const { retireNote } = await import("../plugins/personal/note/service.ts");
  await f.resources.replace(f.read(), { ...f.read().spec, maxNotes: 1 }, f.read().status);
  const references = [];
  for (let i = 0; i < 4; i++) references.push(await f.note({ nature: "semantic", text: `matter ${i}` }, `note-${i}`));
  await refreshNotePressure(f.context, f.read());
  const agenda = await dueNotePressure(f.resources, f.read());
  assert.equal(agenda[0]!.pressure.count, 2); assert.equal(agenda[0]!.pressure.truncated, true);
  const outside = references.find(n => !agenda[0]!.pressure.notes.some(candidate => candidate.noteId === n.noteId))!;
  await retireNote(f.resources, f.read(), { ...outside, reason: "no independent value" });
  await refreshNotePressure(f.context, f.read());
  assert.equal(f.read().status.notePressure!.version, agenda[0]!.pressure.version, "bounded sample stayed unchanged");
  await completePressure(f, agenda, "live");
  assert.equal((await dueNotePressure(f.resources, f.read(), Date.now() + 61_000)).length, 1, "real reduction schedules another bounded pass");
  await completePressure(f, agenda, "no-reduction-execution");
  assert.equal((await dueNotePressure(f.resources, f.read(), Date.now() + 61_000)).length, 0, "unchanged pressure extends the retry delay");
});


test("stored per-Note review metadata is discarded without changing content or age", async t => {
  const f = await setup(t), n = await f.note({ nature: "semantic", text: "Existing knowledge" }, "legacy");
  const { NoteStatusSchema } = await import("../plugins/personal/note/model.ts");
  const { TopicDefinition } = await import("../plugins/personal/topic/definition.ts");
  const { noteTools } = await import("../plugins/personal/note/tools.ts");
  const before = await f.get(n.noteId);
  const status = NoteStatusSchema.parse({ ...before.status, reviewTopic: resourceRef(f.root), reviewed: { version: n.version, at: before.status.updatedAt } });
  assert.deepEqual(status, before.status);
  assert.equal(noteVersion({ ...before, status }), n.version);
  const topicStatus = TopicDefinition.schema.status.parse({ ...f.read().status, noteReviewQueue: [n] });
  assert.deepEqual(topicStatus, f.read().status);
  const names = noteTools(f.aide.personal.store, f.read).map(t => t.name);
  assert.ok(!names.includes("review_notes"));
  assert.ok(names.includes("prune_note")); assert.ok(names.includes("retire_note"));
  await reconcileNote(f.context, before);
  assert.deepEqual(await f.get(n.noteId), before);
});

/** Exercise the production creation/completion transactions, including root pressure updates. */
async function completePressure(f: Awaited<ReturnType<typeof setup>>, pressure: import("../plugins/personal/note/pressure.ts").NotePressureTopic[], executionId?: string) {
  if (executionId) await f.resources.patchStatus(f.read(), { execution: { id: executionId, startedAt: new Date().toISOString() } });
  const review = await createMaintenanceInput(f.context, f.read(), new Date().toISOString(),
    await maintenanceAgenda(f.resources, []), "aide:curate", "note_pressure", { cooldownSeconds: 60, instructions: "Review pressure",
      plan: { notePressure: pressure } });
  if (executionId) await deliverInput(f.resources, f.read(), executionId, review.metadata.name);
}

test("Note renaming preserves pressure identity and backoff while text changes reset it", async t => {
  const f = await setup(t);
  const { refreshNotePressure, dueNotePressure } = await import("../plugins/personal/note/pressure.ts");
  await f.resources.replace(f.read(), { ...f.read().spec, maxNotes: 1 }, f.read().status);
  const first = await f.note({ nature: "semantic", name: "before", text: "same content" }, "one");
  await f.note({ nature: "semantic", text: "another matter" }, "two");
  await refreshNotePressure(f.context, f.read());
  const pressure = f.read().status.notePressure!;
  await completePressure(f, await dueNotePressure(f.resources, f.read()), "live");
  const renamed = await f.note({ ...first, name: "after", text: "same content" }, "rename");
  await refreshNotePressure(f.context, f.read());
  assert.equal(f.read().status.notePressure?.version, pressure.version);
  assert.equal(f.read().status.notePressure?.attempts, 1);
  assert.equal((await dueNotePressure(f.resources, f.read())).length, 0);
  await f.note({ ...renamed, text: "new content" }, "change");
  await refreshNotePressure(f.context, f.read());
  assert.notEqual(f.read().status.notePressure?.version, pressure.version);
  assert.equal(f.read().status.notePressure?.attempts, 0);
  assert.equal((await dueNotePressure(f.resources, f.read())).length, 1);
});

test("Secretary separates curation from one-shot followup and fences stale questions on closure", async t => {
  const { prepareNoteMaintenance } = await import("./maintenance-fixture.ts");
  const { topicPolicy } = await import("../plugins/personal/topic/config.ts");
  const f = await setup(t);
  const policy = topicPolicy();
  const ordinary = await f.note({ nature: "semantic", text: "A verified observation" }, "observed");
  const original = await f.get(ordinary.noteId);
  assert.ok((await prepareNoteMaintenance(f.context, original, policy))!.requeueAfterMs > 0);
  await prepareNoteMaintenance(f.context, original, policy, Date.now() + policy.curation.maxWaitSeconds * 1000);
  const curate = f.aide.topics.inputStore.list().filter(i => i.spec.origin === "aide:curate");
  assert.equal(curate.length, 1);
  assert.match(curate[0]!.spec.text, new RegExp(ordinary.noteId));

  await assert.rejects(f.note({ text: "A completed observation", nature: "episodic" }, "old-nature"));
  await assert.rejects(f.note({ nature: "semantic", text: "A note cannot schedule", followup: { checkAt: new Date().toISOString() } }, "not-a-plan"));
});

test("Chief declares all responsibilities through Work tools and keeps Ongoing out of delegation", async t => {
  const f = await setup(t);
  const { workTools } = await import("../plugins/personal/chief/agent/work-tools.ts");
  const tools = [...workTools(f.aide.work("knowledge")), ...topicTools(f.aide.personal.store, f.read, log)];
  const call = async (name: string, args: unknown, key = name) => {
    const value = await tools.find(tool => tool.name === name)!.execute(key, args, undefined, undefined, {} as never);
    return JSON.parse((value.content[0] as { text: string }).text);
  };
  const initialInput = await f.aide.work("knowledge").createInput("Verify approval");
  const input = await f.aide.work("knowledge").createInput("Materials submitted");
  const args = { kind: "ongoing", title: "Approval", inputId: initialInput.inputId, question: "Was it accepted?" };
  const matter = await call("upsert_work", args);
  assert.equal((await call("upsert_work", args)).id, matter.id);
  assert.equal(matter.kind, "ongoing");
  assert.equal((await call("list_work", {})).items.some((w: { id: string }) => w.id === matter.id), true);
  assert.equal((await call("read_work", { id: matter.id })).version, matter.version);
  assert.equal(matter.initialInputId, initialInput.inputId);
  const sourced = await call("upsert_work", { kind: "ongoing", title: "Inspect supporting evidence", sourceId: initialInput.inputId });
  assert.equal(sourced.initialInputId, initialInput.inputId);
  await call("upsert_work", { kind: "ongoing", workId: sourced.id, version: sourced.version, outcome: "Evidence reviewed" });
  assert.ok(f.aide.topics.inputStore.get(initialInput.inputId)?.status.handle?.[matter.uid]?.completedAt);
  const append = () => call("append_input", { workId: matter.id, input: { id: input.inputId } });
  await Promise.all([append(), append()]);
  assert.equal(f.aide.topics.inputStore.get(input.inputId)?.status.handle?.[matter.uid]?.resource.uid, matter.uid);
  await prepareOngoingCheck(f.context, await readOngoing(f.resources, f.read(), matter.id), topicPolicy());
  const reminder = f.aide.topics.inputStore.list().find(i => i.spec.observation?.trigger === "work_input");
  assert.deepEqual(reminder?.spec.observation?.inputIds, [input.inputId]);
  assert.ok(f.aide.topics.inputStore.get(input.inputId)?.status.handle?.[matter.uid]?.completedAt);
  assert.equal((await call("read_work", { id: matter.id })).checkAt, matter.checkAt);
  const followupTools = toolsForInput(tools, "aide:followup");
  assert.ok(followupTools.includes("upsert_work"));
  assert.ok(!followupTools.includes("append_input"));
  await call("upsert_work", { kind: "ongoing", workId: matter.id, version: (await call("read_work", { id: matter.id })).version, outcome: "Confirmed receipt of approval" });
  assert.deepEqual(await call("list_work", { kind: "ongoing" }), { items: [], continue: null });
  assert.equal((await call("list_work", { kind: "ongoing", includeClosed: true })).items[0].status, "closed");
});

test("Ongoing checks have an independent identity, one durable request and one private question", async t => {
  const f = await setup(t);
  const args = { title: "Metrics sign-off", question: "Are the metrics final?" };
  const initial = await upsertOngoing(f.resources, f.read(), args, "metrics");
  const read = () => readOngoing(f.resources, f.read(), initial.id);
  const matter = await read();
  const due = Date.parse(initial.checkAt!);
  assert.equal(due - Date.parse(matter.status.updatedAt), 3_600_000);
  assert.equal((await upsertOngoing(f.resources, f.read(), args, "metrics")).uid, initial.uid);
  const policy = topicPolicy();
  assert.deepEqual(await prepareOngoingCheck(f.context, matter, policy, due - 1), { requeueAfterMs: 1 });
  await Promise.all([prepareOngoingCheck(f.context, matter, policy, due), prepareOngoingCheck(f.context, matter, policy, due)]);
  await prepareOngoingCheck(f.context, await read(), policy, due);
  const requests = f.aide.topics.inputStore.list().filter(i => i.spec.origin === "aide:followup");
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.equal(request.spec.observation?.ongoingUid, initial.uid);
  assert.equal(request.spec.observation?.trigger, "question_due");
  await f.resources.patchStatus(request, { assess: { ...request.status.assess, executionId: "live", startedAt: new Date().toISOString() } });
  const ask = () => f.aide.topics.say("knowledge", undefined, args.question, "live",
    { workId: initial.id, purpose: "question", to: { me: true }, inputIds: [request.metadata.name] });
  await fixtureMe(f.aide);
  await deliverInput(f.resources, f.read(), "live", request.metadata.name);
  await upsertOngoing(f.resources, f.read(), { ongoingId: initial.id, version: (await read()).metadata.resourceVersion,
    checkAt: new Date(due + 86_400_000).toISOString() }, "reschedule");
  const first = await ask();
  assert.deepEqual(await ask(), first);
  assert.equal(f.aide.topics.outputStore.get(first.outputId)?.spec.target.uid, f.aide.defaultAddress().uid);
  assert.equal(f.aide.topics.outputStore.get(first.outputId)?.spec.work?.uid, initial.uid);
  assert.equal(f.aide.topics.outputStore.get(first.outputId)?.spec.purpose, "question");
  assert.equal((await read()).status.closure, undefined);
  const closed = await upsertOngoing(f.resources, f.read(), { ongoingId: initial.id,
    version: (await read()).metadata.resourceVersion, outcome: "Me confirmed final sign-off" }, "close");
  await assert.rejects(ask(), /open Ongoing/);
  assert.equal(closed.closure?.outcome, "Me confirmed final sign-off");
  assert.equal(closed.checkAt, undefined);
  assert.equal(await prepareOngoingCheck(f.context, await read(), policy, due), undefined);
});

test("Chief can ask about the current question it revised in the same followup", async t => {
  const f = await setup(t);
  await fixtureMe(f.aide);
  const matter = await upsertOngoing(f.resources, f.read(), {
    title: "Sign-off", question: "Is sign-off complete?", checkAt: new Date(0).toISOString(),
  }, "signoff");
  const read = () => readOngoing(f.resources, f.read(), matter.id);
  await prepareOngoingCheck(f.context, await read(), topicPolicy());
  const request = f.aide.topics.inputStore.get((await read()).status.followupInputId!)!;
  await deliverInput(f.resources, f.read(), "live", request.metadata.name);
  const question = "When is sign-off scheduled?";
  await upsertOngoing(f.resources, f.read(), { ongoingId: matter.id, version: (await read()).metadata.resourceVersion, question }, "revise");
  const ask = () => f.aide.topics.say("knowledge", undefined, question, "live", {
    workId: matter.id, purpose: "question", to: { me: true }, inputIds: [request.metadata.name] });
  const first = await ask();
  assert.deepEqual(await ask(), first);
  assert.equal(f.aide.topics.outputStore.get(first.outputId)?.spec.work?.uid, matter.uid);
  assert.equal(f.aide.outputs().length, 1);
});

test("new material and a due appointment share one followup and one question opportunity", async t => {
  const f = await setup(t), work = f.aide.work("knowledge");
  const matter = await work.create({ kind: "ongoing", title: "Verify approval", checkAt: "2024-01-01T00:00:00.000Z" });
  const { inputId } = await work.appendInput(matter.id, { text: "Approval is still pending." });
  const read = () => readOngoing(f.resources, f.read(), matter.id);
  await prepareOngoingCheck(f.context, await read(), topicPolicy());
  const request = f.aide.topics.inputStore.list().find(i => i.spec.origin === "aide:followup")!;
  assert.deepEqual(request.spec.observation?.inputIds, [inputId]);
  assert.equal((await read()).status.followupInputId, request.metadata.name);
  assert.equal(await prepareOngoingCheck(f.context, await read(), topicPolicy()), undefined);
});

test("business Inputs and delivered Batch members can ask about an open Work before its timer", async t => {
  const { prepareBatch } = await import("../plugins/personal/batch/prepare.ts");
  const { BATCH_TYPE } = await import("../plugins/personal/batch/model.ts");
  const { assignInput } = await import("../plugins/personal/input/assignment.ts");
  const f = await setup(t);
  await fixtureMe(f.aide);
  const matter = await upsertOngoing(f.resources, f.read(), { title: "Approval", question: "Is approval final?" }, "approval");
  for (const batched of [false, true]) {
    const input = await f.aide.topics.submit(`evidence-${batched}`, { origin: "source", originId: "fixture", text: "The draft was submitted",
      attention: batched ? InputAttention.Deferred : InputAttention.Normal });
    await routeTo(f.resources, f.read().metadata, input);
    const routed = f.aide.topics.inputStore.get(input.metadata.name)!;
    const ask = () => f.aide.topics.say("knowledge", undefined, "Is approval final?", "live", {
      workId: matter.id, purpose: "question", to: { me: true }, inputIds: [input.metadata.name] });
    await assert.rejects(ask(), /admitted/);
    if (batched) {
      const batch = await prepareBatch(f.context, f.read(), [routed], new Date().toISOString());
      const ready = await f.resources.get({ ...BATCH_TYPE, namespace: "v1", name: batch!.metadata.name });
      await f.resources.patchStatus(ready!, { phase: "running", assess: { executionId: "live", startedAt: new Date().toISOString() } });
    } else {
      await assignInput(f.context, routed);
      await deliverInput(f.resources, f.read(), "live", input.metadata.name);
    }
    const accepted = await ask();
    assert.deepEqual(await ask(), accepted);
    assert.equal(f.aide.topics.outputStore.get(accepted.outputId)?.spec.inputUids?.[input.metadata.name], input.metadata.uid);
  }
  const view = await f.aide.work("knowledge").readItem(matter.id);
  assert.ok(view.kind === "ongoing");
  assert.deepEqual(view.outputs.map(o => o.phase), ["pending", "pending"]);
});

test("startup converts existing Ongoing checks without rearming a consumed appointment", async t => {
  const { upgradeOngoingChecks } = await import("../plugins/personal/ongoing/upgrade.ts");
  const { digest } = await import("../plugins/personal/identity.ts");
  const f = await setup(t);
  const matter = await upsertOngoing(f.resources, f.read(), { title: "Await response" }, "legacy");
  const storage = f.aide.topics.inputStore.storage;
  const priorId = `followup-${digest([matter.uid, 2])}`;
  storage.db.prepare(`UPDATE resources SET data = json_set(json_remove(data,'$.object.status.nextCheckAt'),
    '$.object.status.planRevision',2,'$.object.status.followupInputId',?,'$.object.status.askedFollowupId',?,'$.object.spec.checkAt',?) WHERE uid=?`)
    .run(priorId, priorId, matter.checkAt!, matter.uid);
  assert.equal(upgradeOngoingChecks(storage), 1);
  assert.equal(upgradeOngoingChecks(storage), 0);
  const saved = await readOngoing(f.resources, f.read(), matter.id);
  assert.equal(saved.status.followupInputId, priorId);
  assert.equal(saved.status.nextCheckAt, matter.checkAt);
  await prepareOngoingCheck(f.context, saved, topicPolicy(), Date.parse(matter.checkAt!) + 1);
  const renewed = await readOngoing(f.resources, f.read(), matter.id);
  assert.equal(renewed.status.nextCheckAt, new Date(Date.parse(matter.checkAt!) + 3_600_000).toISOString());
  assert.equal(renewed.status.followupInputId, undefined);
  assert.ok(!f.aide.topics.inputStore.list().some(i => i.spec.origin === "aide:followup"));
});

test("An Ongoing comment changes priority only when due and stops counting after delivery", async t => {
  const f = await setup(t);
  const matter = await upsertOngoing(f.resources, f.read(), { title: "Verify the deployment" }, "deployment");
  const read = () => readOngoing(f.resources, f.read(), matter.id);
  const current = await read();
  const due = Date.parse(matter.checkAt!);
  const at = new Date(Date.parse(current.status.updatedAt) + 1).toISOString();
  appendComment(f.aide.topics.resources, resourceRef(current), "one", { text: "Check the rollout", author: { kind: "person" } }, at);
  assert.deepEqual(await read(), current);
  assert.equal((await prepareOngoingCheck(f.context, await read(), topicPolicy(), due - 1))?.input, undefined);
  const request = (await prepareOngoingCheck(f.context, await read(), topicPolicy(), due))!.input!;
  assert.equal(request.spec.attention, InputAttention.High);
  await f.resources.patchStatus(request, { assess: { ...request.status.assess, executionId: "live", startedAt: new Date().toISOString() } });
  await deliverInput(f.resources, f.read(), "live", request.metadata.name);
  const next = await read();
  assert.ok(next.status.lastCheckAt && next.status.lastCheckAt >= at);
  const second = await prepareOngoingCheck(f.context, next, topicPolicy(), Date.parse(next.status.nextCheckAt!));
  assert.equal(second?.input?.spec.attention, InputAttention.Normal);
});

test("delivered time-only checks schedule the next hour once and stay silent", async t => {
  const f = await setup(t);
  const matter = await upsertOngoing(f.resources, f.read(), { title: "Awaiting approval" }, "approval");
  const read = () => readOngoing(f.resources, f.read(), matter.id);
  const due = Date.parse(matter.checkAt!);
  await prepareOngoingCheck(f.context, await read(), topicPolicy(), due);
  const request = f.aide.topics.inputStore.list().find(i => i.spec.origin === "aide:followup")!;
  assert.equal(request.spec.observation?.trigger, "ongoing_check_due");
  await f.resources.patchStatus(request, { assess: { ...request.status.assess, executionId: "live", startedAt: new Date().toISOString() } });
  await deliverInput(f.resources, f.read(), "live", request.metadata.name);
  assert.equal((await read()).status.closure, undefined);
  assert.equal(f.aide.outputs().length, 0);
  const delivered = f.aide.topics.inputStore.get(request.metadata.name)!.status.assess!.completedAt!;
  const next = Date.parse(delivered) + 3_600_000;
  assert.equal((await read()).status.nextCheckAt, new Date(next).toISOString());
  assert.equal((await read()).status.followupInputId, undefined);
  await deliverInput(f.resources, f.read(), "live", request.metadata.name);
  assert.equal((await read()).status.nextCheckAt, new Date(next).toISOString());
  assert.equal((await prepareOngoingCheck(f.context, await read(), topicPolicy(), next - 1))?.requeueAfterMs, 1);
  const second = await prepareOngoingCheck(f.context, await read(), topicPolicy(), next);
  assert.notEqual(second?.input?.metadata.name, request.metadata.name);
  assert.ok(second?.input);
});

test("curating or retiring evidence leaves its Ongoing open; updated plans fence stale writes", async t => {
  const f = await setup(t);
  const checkAt = new Date(Date.now() + 72 * 3_600_000).toISOString();
  const question = "Has the release been approved?";
  const matter = await upsertOngoing(f.resources, f.read(), { title: "Release approval", question, checkAt }, "release");
  const evidence = await f.note({ nature: "semantic", text: "Initial release evidence" }, "evidence");
  const { retireNote } = await import("../plugins/personal/note/service.ts");
  await retireNote(f.resources, f.read(), { ...evidence, reason: "Duplicate evidence" }, "aide:curate");
  const read = () => readOngoing(f.resources, f.read(), matter.id);
  assert.equal((await read()).metadata.resourceVersion, matter.version);
  const paused = await upsertOngoing(f.resources, f.read(), { ongoingId: matter.id, version: matter.version, checkAt: null }, "wait");
  assert.equal(paused.checkAt, undefined);
  assert.equal(paused.question, question);
  assert.equal(await prepareOngoingCheck(f.context, await read(), topicPolicy()), undefined);
  await assert.rejects(upsertOngoing(f.resources, f.read(), { ongoingId: matter.id, version: matter.version, outcome: "stale" }, "late"), /version/);
  const other = await f.aide.topics.ensure("other-domain");
  await assert.rejects(readOngoing(f.resources, other, matter.id), /scope/);
  const rescheduled = await upsertOngoing(f.resources, f.read(), { ongoingId: matter.id, version: paused.version, checkAt }, "resume");
  assert.equal(rescheduled.checkAt, checkAt);
  assert.equal((await read()).status.nextCheckAt, checkAt);
});

test("retrospective decisions reuse sourced Work across rounds and retain the Note's independent evidence", async t => {
  const f = await setup(t);
  const { workTools } = await import("../plugins/personal/chief/agent/work-tools.ts");
  const tools = workTools(f.aide.work("knowledge"));
  assert.ok(toolsForInput(tools, "aide:curate").includes("append_input"));
  const upsert = tools.find(tool => tool.name === "upsert_work")!;
  const note = await f.note({ nature: "semantic", text: "The handover happened. An audit and recurring checks are authorized; await acknowledgment." }, "handover");
  const source = await f.get(note.noteId);
  const create = async (args: object, callId: string) => {
    const response = await upsert.execute(callId, { ...args, sourceId: note.noteId }, undefined, undefined, {} as never);
    return JSON.parse((response.content[0] as { text: string }).text);
  };
  const task = { kind: "task", title: "Audit handover", instruction: "Check the signed handover", trigger: null };
  const routine = { kind: "routine", title: "Review each handover", instruction: "Check the handover on receipt",
    trigger: { cron: null, timezone: "UTC", event: "handover" } };
  const ongoing = { kind: "ongoing", title: "Await acknowledgment" };
  for (const args of [task, routine, ongoing]) {
    const created = await create(args, "first");
    assert.equal(created.sourceUid, source.metadata.uid);
    assert.equal((await create(args, "later")).id, created.id);
    if (args.kind === "task") {
      const decision = f.aide.topics.inputStore.list().find(i => i.status.handle?.[created.uid]);
      assert.equal(decision?.spec.origin, "chief");
      assert.equal(decision?.spec.text, task.instruction);
    }
  }
  assert.equal(f.aide.work("knowledge").listItems().length, 3);
  assert.equal((await f.get(note.noteId)).spec.text, source.spec.text);
  const secondGoal = await create({ ...task, title: "Deliver audit report" }, "second-goal");
  assert.notEqual(secondGoal.id, (await create(task, "repeat")).id);
});

test("two stale-only assessments defer that material behind other pending drafts", async t => {
  const { pendingCuration } = await import("../plugins/personal/note/model.ts");
  const { prepareNoteMaintenance } = await import("./maintenance-fixture.ts");
  const f = await setup(t);
  const policy = topicPolicy({ curation: { count: 1 } });
  const draft = await f.note({ nature: "semantic", text: "Waiting for the receipt" }, "first");
  await prepareNoteMaintenance(f.context, await f.get(draft.noteId), policy);
  const req = f.aide.topics.inputStore.list().find(i => i.spec.origin === "aide:curate")!;
  await f.resources.patchStatus(req, { assess: { ...req.status.assess, executionId: "live" } });
  await f.note({ ...draft, text: "Receipt arrived" }, "changed");
  const other = await f.note({ nature: "semantic", text: "Another handover" }, "another");
  const finish = () => confirmCuratedNotes(f.resources, f.read(), "live", { inputId: req.metadata.name, curatedNotes: [draft] });
  await deliverInput(f.resources, f.read(), "live", req.metadata.name);
  const deferred = await finish();

  assert.deepEqual(deferred.noteResults, [{ noteId: draft.noteId, status: "version_changed" }]);
  assert.deepEqual(await finish(), deferred);
  assert.ok(pendingCuration(await f.get(other.noteId))! <= pendingCuration(await f.get(draft.noteId))!);
  assert.equal((await f.get(draft.noteId)).status.curated, undefined);
});

test("Note dispatch cooldown follows the material across overlapping batches and survives reopening", async t => {
  const { prepareNoteMaintenance } = await import("./maintenance-fixture.ts");
  const f = await setup(t), policy = topicPolicy({ curation: { count: 1 } });
  const a = await f.note({ nature: "semantic", text: "A" }, "a");
  const b = await f.note({ nature: "semantic", text: "B" }, "b");
  const now = Date.now();
  const requests = () => f.aide.topics.inputStore.list().filter(i => i.spec.origin === "aide:curate");
  await Promise.all([a, b].map(async n => prepareNoteMaintenance(f.context, await f.get(n.noteId), policy, now)));
  assert.equal(requests().length, 1);
  const first = requests()[0]!;
  assert.deepEqual(new Set((first.spec.observation!.notes as typeof a[]).map(n => n.noteId)), new Set([a.noteId, b.noteId]));
  const retryAt = (await f.get(a.noteId)).status.curateAt!;
  assert.equal((await f.get(b.noteId)).status.curateAt, retryAt);
  assert.ok(Date.parse(retryAt) >= now + policy.curation.maxWaitSeconds * 1000);

  const c = await f.note({ nature: "semantic", text: "C" }, "c");
  await prepareNoteMaintenance(f.context, await f.get(c.noteId), policy, now + 1);
  assert.equal((await f.get(c.noteId)).status.curateAt, undefined);
  await deliverInput(f.resources, f.read(), "live", first.metadata.name);
  await prepareNoteMaintenance(f.context, await f.get(c.noteId), policy, now + 2);
  const second = requests().find(i => i.metadata.uid !== first.metadata.uid)!;
  assert.deepEqual(second.spec.observation!.notes, [c]);
  await deliverInput(f.resources, f.read(), "live", second.metadata.name);
  const renamed = await f.note({ ...a, name: "new label" }, "rename");
  assert.equal((await f.get(a.noteId)).status.curateAt, retryAt);
  await f.note({ ...renamed, text: "A changed" }, "edit");
  assert.equal((await f.get(a.noteId)).status.curateAt, undefined);

  const { home } = f;
  await f.aide.close();
  const reopened = new Aide(home, fakeOptions({ async execute() { throw new Error("Unexpected inference"); } }, home), log);
  try {
    const resources = reopened.runtime.plugins.resourceClient("personal");
    const saved = (await resources.get<NoteSpec, NoteStatus>({ ...NOTE_TYPE, name: b.noteId, namespace: "v1" }))!;
    assert.equal(saved.status.curateAt, retryAt);
    const ctx = { ...f.context, resources };
    assert.equal(await prepareNoteMaintenance(ctx, saved, policy, Date.parse(retryAt) - 1), undefined);
    await prepareNoteMaintenance(ctx, saved, policy, Date.parse(retryAt));
    const retried = await resources.get<NoteSpec, NoteStatus>(resourceRef(saved));
    assert.equal(retried!.status.curateAt, retryAt);
    assert.deepEqual(retried!.status.curationDelivery, saved.status.curationDelivery);
    assert.equal(saved.status.curationDelivery?.inputUid, first.metadata.uid);
  } finally { await reopened.close(); }
});

test("curate batches classified drafts and acknowledges only final versions it actually reviewed", async t => {
  const { prepareNoteMaintenance } = await import("./maintenance-fixture.ts");
  const { topicPolicy } = await import("../plugins/personal/topic/config.ts");
  const { pendingCuration } = await import("../plugins/personal/note/model.ts");
  const f = await setup(t);
  await f.aide.topics.setReviewEnabled(f.root.spec.id, false);
  const policy = topicPolicy({ curation: { count: 2 } });
  const first = await f.note({ nature: "semantic", text: "Me provisionally owns the metrics" }, "handoff");
  const initial = await f.get(first.noteId);
  await prepareNoteMaintenance(f.context, initial, policy);
  const requests = () => f.aide.topics.inputStore.list().filter(i => i.spec.origin === "aide:curate");
  assert.equal(requests().length, 0);
  const child = await createWithSummary<TopicSpec, TopicStatus>(f.resources, TOPIC_TYPE, {
    name: "metrics", spec: { id: "metrics", parentRef: resourceRef(f.root) }, status: { receipts: [] } });
  const other = await f.note({ nature: "semantic", text: "The role changes each quarter", subject: resourceRef(child) }, "policy");
  await prepareNoteMaintenance(f.context, await f.get(other.noteId), policy);
  const [request] = requests();
  assert.equal(request!.spec.observation?.trigger, "notes_changed");
  assert.deepEqual(new Set((request!.spec.observation?.notes as typeof first[]).map(n => n.noteId)), new Set([first.noteId, other.noteId]));
  await f.resources.patchStatus(request!, { assess: { ...request!.status.assess, executionId: "live", startedAt: new Date().toISOString() } });
  const revised = await f.note({ ...first, text: "Metrics ownership transferred to the new lead" }, "curate-edit");
  const destination = await f.note({ nature: "procedural", text: "Confirm the current owner in the oncall schedule" }, "curate-split");
  const concurrent = await f.note({ ...other, text: "Rotation now takes place monthly" }, "business-update");
  await deliverInput(f.resources, f.read(), "live", request!.metadata.name);
  const assess = () => confirmCuratedNotes(f.resources, f.read(), "live", { inputId: request!.metadata.name,
    curatedNotes: [revised, destination, other] });
  const receipt = await assess();
  assert.deepEqual(receipt.noteResults?.map(n => n.status), ["confirmed", "confirmed", "version_changed"]);
  assert.deepEqual((await assess()).noteResults.map(n => n.status), ["already_curated", "already_curated", "version_changed"]);
  assert.equal(pendingCuration(await f.get(first.noteId)), undefined);
  assert.equal(pendingCuration(await f.get(destination.noteId)), undefined);
  assert.ok(pendingCuration(await f.get(concurrent.noteId)));
  assert.equal(await prepareNoteMaintenance(f.context, await f.get(first.noteId), policy), undefined);
  const renamed = await f.note({ ...revised, name: "Metrics handover" }, "display");
  assert.equal(pendingCuration(await f.get(renamed.noteId)), undefined);
  const closed = await f.note({ ...renamed, text: "Verified the final assignment" }, "confirmed");
  assert.ok(pendingCuration(await f.get(closed.noteId)));
});

test("an unclassified draft stays pending through edits until its classified version is acknowledged", async t => {
  const { pendingCuration } = await import("../plugins/personal/note/model.ts");
  const { prepareNoteMaintenance } = await import("./maintenance-fixture.ts");
  const { topicPolicy } = await import("../plugins/personal/topic/config.ts");
  const f = await setup(t), policy = topicPolicy();
  const draft = await f.note({ text: "Prepare oncall metrics and document the process" }, "draft");
  assert.equal((await f.get(draft.noteId)).spec.nature, undefined);
  const since = pendingCuration(await f.get(draft.noteId))!;
  const edited = await f.note({ ...draft, text: "Document the oncall metrics process" }, "progress");
  assert.equal(pendingCuration(await f.get(draft.noteId)), since);
  await prepareNoteMaintenance(f.context, await f.get(draft.noteId), policy, Date.parse(since) + policy.curation.maxWaitSeconds * 1000);
  const request = f.aide.topics.inputStore.list().find(i => i.spec.origin === "aide:curate")!;
  await f.resources.patchStatus(request, { assess: { ...request.status.assess, executionId: "live", startedAt: new Date().toISOString() } });
  await deliverInput(f.resources, f.read(), "live", request.metadata.name);
  const finish = (receipt: typeof draft) => confirmCuratedNotes(f.resources, f.read(), "live",
    { inputId: request.metadata.name, curatedNotes: [receipt] });
  assert.deepEqual((await finish(edited)).noteResults, [{ noteId: edited.noteId, status: "needs_nature" }]);
  assert.ok(f.aide.topics.inputStore.get(request.metadata.name)?.status.assess?.completedAt);
  const classified = await f.note({ ...edited, nature: "procedural" }, "classify");
  await finish(classified);
  assert.equal(pendingCuration(await f.get(draft.noteId)), undefined);
});

test("evidence that a matter is still ongoing settles the old check without asking Me", async t => {
  const { topicPolicy } = await import("../plugins/personal/topic/config.ts");
  const f = await setup(t);
  const matter = await upsertOngoing(f.resources, f.read(), { title: "Awaiting final sign-off",
    question: "Has sign-off happened?", checkAt: new Date(0).toISOString() }, "signoff");
  const read = () => readOngoing(f.resources, f.read(), matter.id);
  await prepareOngoingCheck(f.context, await read(), topicPolicy());
  const request = f.aide.topics.inputStore.list().find(i => i.spec.origin === "aide:followup")!;
  await f.resources.patchStatus(request, { assess: { ...request.status.assess, executionId: "live", startedAt: new Date().toISOString() } });
  const followup = { question: "Did the scheduled sign-off complete?", checkAt: new Date(Date.now() + 86_400_000).toISOString() };
  await upsertOngoing(f.resources, f.read(), { ongoingId: matter.id, version: (await read()).metadata.resourceVersion,
    progress: "Owner confirmed review and scheduled sign-off for tomorrow", ...followup }, "progress");
  await deliverInput(f.resources, f.read(), "live", request.metadata.name);
  const updated = await read();
  assert.equal(updated.status.closure, undefined);
  assert.equal(updated.status.nextCheckAt, followup.checkAt);
  assert.equal(updated.spec.question, followup.question);
  assert.equal(f.aide.outputs().length, 0);
});

test("window expiry preserves pending Notes without forcing a final curation", async t => {
  const { selectChiefIntake } = await import("../plugins/personal/secretary/intake.ts");
  const f = await setup(t);
  await f.note({ nature: "semantic", text: "Evidence for a later review" }, "draft");
  const policy = topicPolicy({ curation: { count: 1 } });
  await f.resources.patchStatus(f.read(), { execution: null, lastInputAt: new Date(Date.now() - 1801_000).toISOString() });
  assert.equal((await selectChiefIntake(f.context, f.read(), policy)).intake, undefined);
  await f.resources.patchStatus(f.read(), { lastInputAt: new Date().toISOString() });
  assert.equal((await selectChiefIntake(f.context, f.read(), policy)).intake?.inputs[0]?.spec.origin, "aide:curate");
});

test("Environment-specific Ongoing follows its complete responsibility and its original appointment", async t => {
  const f = await setup(t);
  const { createChildTopic } = await import("./fixtures/topic-organization.ts");
  const { moveOngoing } = await import("../plugins/personal/ongoing/service.ts");
  const env = await createChildTopic(f.resources, f.read(), { name: "test", reason: "Track test environment workloads" }, "test");
  const rootUid = f.read().metadata.uid;
  const cross = await f.aide.work("knowledge").create({ kind: "ongoing", title: "kubevpn across environments" });
  const matter = await f.aide.work("knowledge").create({ kind: "ongoing", topicUid: env.metadata.uid, title: "wiki-worker recovery", progress: "Awaiting readiness" });
  assert.equal(cross.topic.uid, rootUid);
  assert.equal(matter.topic.uid, env.metadata.uid);
  const read = () => readOngoing(f.resources, f.read(), matter.id);
  const args = { id: matter.id, topicUid: rootUid, reason: "Follow the responsibility shared by two environments" };
  const policy = topicPolicy();
  const due = Date.parse(matter.checkAt!);
  const pending = await prepareOngoingCheck(f.context, await read(), policy, due);
  assert.ok(pending?.input);
  await assert.rejects(moveOngoing(f.resources, f.read(), { ...args, version: (await read()).metadata.resourceVersion }), /pending followup/);
  await deliverInput(f.resources, f.read(), "live", pending.input.metadata.name);
  const before = await read();
  await assert.rejects(moveOngoing(f.resources, f.read(), { ...args, version: matter.version }), /version changed/);
  const moved = await moveOngoing(f.resources, f.read(), { ...args, version: before.metadata.resourceVersion });
  assert.equal(moved.metadata.uid, matter.uid);
  assert.deepEqual(moved.spec, before.spec);
  assert.deepEqual(moved.status.move?.parentRef, resourceRef(f.read()));
  assert.equal(moved.status.move?.reason, args.reason);
  assert.ok(moved.status.move?.since);
  assert.deepEqual(moved.status, { ...before.status, move: moved.status.move, organization: moved.status.organization });
  assert.equal((await moveOngoing(f.resources, f.read(), args)).metadata.resourceVersion, moved.metadata.resourceVersion);
  assert.equal(f.aide.topics.inputStore.list().filter(i => i.spec.observation?.ongoingUid === matter.uid).length, 1);
});

test("Curate can suggest a Person summary without scheduling a review outside the work window", async t => {
  const { prepareNoteMaintenance } = await import("./maintenance-fixture.ts");
  const { selectChiefIntake } = await import("../plugins/personal/secretary/intake.ts");
  const { ensureDefaultTopic } = await import("../plugins/personal/topic/default.ts");
  const f = await setup(t), policy = topicPolicy({ curation: { count: 1 } });
  const shared = await ensureDefaultTopic(f.resources);
  const person = await f.aide.persons.observe({ provider: "test", scope: "summary", id: "owner" });
  const people = [resourceRef(person)];
  const first = await f.note({ nature: "semantic", people, text: "The owner prefers written decisions. Other domain material." }, "preference");
  await prepareNoteMaintenance(f.context, await f.get(first.noteId), policy);
  const curate = f.aide.topics.inputStore.list().find(i => i.spec.origin === "aide:curate")!;
  await f.resources.patchStatus(curate, { assess: { ...curate.status.assess, executionId: "live" } });
  await deliverInput(f.resources, f.read(), "live", curate.metadata.name);
  const second = await f.note({ nature: "semantic", people, text: "The owner leads design reviews." }, "from-session");
  const incidental = await f.note({ nature: "semantic", people, text: "Attended once." }, "attendance");
  const changed = await f.note({ nature: "semantic", people, text: "Temporary responsibility." }, "old-role");
  await confirmCuratedNotes(f.resources, f.read(), "live", { inputId: curate.metadata.name,
    curatedNotes: [first, second, changed, incidental].map(({ noteId, version }) => ({ noteId, version })) });
  const comment = topicTools(f.aide.personal.store, f.read, log).find(t => t.name === "comment_node")!;
  const args = { uid: person.metadata.uid, purpose: "summary", text: "Consider the preference for written decisions.",
    evidence: { uid: (await f.get(first.noteId)).metadata.uid, version: first.version } };
  await comment.execute("review", args, undefined, undefined, {} as never);
  await comment.execute("review", args, undefined, undefined, {} as never);
  const profile = await f.aide.persons.readProfile(person.metadata.name, person.metadata.uid, true);
  assert.ok("comments" in profile);
  assert.equal(profile.comments?.length, 1);
  assert.equal(profile.comments?.[0]?.text, args.text);
  assert.equal(profile.comments?.[0]?.author.kind, "agent");
  assert.equal((await selectChiefIntake(f.context, shared, policy)).intake, undefined);
  await f.resources.patchStatus(f.read(), { execution: null, lastInputAt: "2001-01-01T00:00:00.000Z" });
  assert.equal((await selectChiefIntake(f.context, f.read(), policy)).intake, undefined);
  assert.equal(f.aide.topics.inputStore.list().filter(i => i.spec.origin === "aide:summary").length, 0);
});

test("Upgrading Person advice preserves exact Note references without republishing private excerpts", async t => {
  const f = await setup(t);
  const person = await f.aide.persons.observe({ provider: "test", scope: "migration", id: "owner" });
  const note = await f.note({ nature: "semantic", text: "Private quotation", people: [resourceRef(person)] }, "evidence");
  const store = f.aide.topics.resources, { db } = store.storage;
  const key = store.key(person, person.metadata.name);
  const stored = JSON.parse(String(db.prepare("SELECT data FROM resources WHERE key=?").get(key)!.data));
  const since = new Date().toISOString();
  stored.object.status.pendingSummary = { since, notes: [{ ...note, start: 0, length: 8 }] };
  const data = JSON.stringify(stored);
  db.prepare("UPDATE resources SET data=?,bytes=? WHERE key=?").run(data, Buffer.byteLength(data), key);
  assert.equal(stageNodeAdvice(store.storage), 1);
  assert.equal(stageNodeAdvice(store.storage), 0);
  assert.equal(importNodeAdvice(store), 1);
  assert.equal(importNodeAdvice(store), 0);
  const [comment] = commentsFor(store, person.metadata.uid);
  assert.equal(comment?.purpose, "summary");
  assert.equal(comment?.at, since);
  assert.deepEqual(comment?.evidence, { uid: (await f.get(note.noteId)).metadata.uid, version: note.version });
  assert.ok(!JSON.stringify(comment).includes("Private"));
  assert.equal(f.aide.topics.inputStore.list().filter(i => i.spec.origin === "aide:summary").length, 0);
});
