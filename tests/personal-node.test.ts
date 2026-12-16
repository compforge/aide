import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { hasLocalBearer } from "../src/api/access.ts";
import { httpChannel } from "../src/api/index.ts";
import { Aide } from "../src/app.ts";
import { webAddress } from "../src/channel/address.ts";
import { fsNameSegment } from "@compforge/aide-plugin";
import { ResourceFilesystem } from "../src/host/resource/fs.ts";
import { externalDirectory } from "../plugins/personal/node/external.ts";
import { TOPIC_TYPE, type TopicSpec, type TopicStatus } from "../plugins/personal/topic/model.ts";
import { directoryTools } from "../plugins/personal/node/tools.ts";
import { NodeDirectory } from "../plugins/personal/node/directory.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
import { personRef } from "../plugins/personal/person/model.ts";
import { outputPreviewAnnotation } from "../plugins/personal/output/view.ts";
import { upgradeOutputPreviews } from "../plugins/personal/output/upgrade.ts";
import { textEvent } from "../src/stream/agent.ts";
import { composeMail } from "../plugins/personal/stream/writer.ts";
import { writeSummary } from "../plugins/personal/note/summary.ts";
import { fakeOptions } from "./fake-harness.ts";
import { seedNotes } from "./fixtures/notes.ts";

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "aide-personal-fs-"));
  const aide = new Aide(home, fakeOptions({ async execute() { throw new Error("Unexpected inference"); } }, home), pino({ level: "silent" }));
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const topic = await aide.topics.ensure("example", webAddress("example"), "Example");
  const person = await aide.persons.observe({ provider: "test", scope: "dir", id: "lee" }, "Lee");
  const client = aide.personal.store.client, gate = aide.topics.resource("gate")!;
  return { home, aide, client, topic, person, gate, dir: new NodeDirectory(aide.personal.store, "gate", gate) };
}

test("Weave lists Gate without reading it and opens the exact escaped child path as evidence", async t => {
  const { aide, topic } = await fixture(t);
  const target = await aide.topics.ensure("special", undefined, "API/SDK%; " + "long ".repeat(9));
  const tools = directoryTools(aide.personal.store, "weave", () => {});
  const call = (name: string, path: string) => tools.find(t => t.name === name)!.execute("fs", { path }, undefined, undefined, {} as never);
  for (const path of ["/topics", ".", "/topics/Example/notes"]) await assert.rejects(call("read_node", path), /list-only.*ls_nodes/);
  for (const path of ["/persons/Lee", "/topics/Unknown"]) await assert.rejects(call("read_node", path), /unavailable/);
  const listing = await call("ls_nodes", "/topics");
  const paths = JSON.parse((listing.content[0] as { text: string }).text).items.map((i: { path: string }) => i.path);
  const path = paths.find((p: string) => p.startsWith("/topics/API"));
  assert.match(path, /API%2FSDK%25%3B.*…@[0-9a-f]{8}$/);
  const result = await call("read_node", path);
  const read = JSON.parse((result.content[0] as { text: string }).text);
  assert.equal(read.ref.uid, target.metadata.uid);
  assert.deepEqual((result.details as { details: unknown }).details, { kind: "topic", uid: target.metadata.uid, version: read.contentVersion });
  assert.ok(paths.includes("/topics/" + topic.spec.name));
});

test("Peer catalogs, Note links, and Output links resolve one original record inside the role's scope", async t => {
  const { aide, client, topic, person, dir } = await fixture(t);
  const other = await aide.topics.ensure("other", webAddress("other"), "Other");
  await seedNotes(client, topic, [{ id: "fact", text: "first-hand evidence", people: [personRef(person)] }]);
  await seedNotes(client, other, [{ id: "other", text: "other evidence", people: [personRef(person)] }]);
  await writeSummary(client, person, { text: "person summary", people: [personRef(person)] });
  assert.deepEqual(dir.ls("/").items.map(e => e.name), ["addresses", "inputs", "outputs", "persons", "topics"]);
  const profile = "/persons/Lee", items = dir.ls(profile + "/notes").items;
  const link = items.find(e => e.name === "first-hand evidence")!;
  assert.equal(link.kind, "Symlink");
  assert.equal(items.filter(e => e.name === "person summary").length, 1);
  assert.equal(items.find(e => e.name === "person summary")!.kind, "Note");
  assert.equal(link.targetPath, "/topics/Example/notes/first-hand evidence");
  const alias = profile + "/" + link.segment;
  assert.equal(dir.stat(alias).entryType, "symlink");
  assert.equal(dir.stat(alias, true).ref?.uid, link.uid);
  assert.equal(dir.stat(alias, true).entryType, "file");
  assert.equal(dir.rg(alias, "evidence").items.length, 0);
  assert.equal(dir.rg(alias, "evidence", { followLinks: true }).items[0]?.ref?.uid, link.uid);
  const original = dir.read("/topics/Example/" + link.segment);
  assert.deepEqual(dir.read("/topics/Example/first-hand evidence"), original);
  assert.equal(JSON.parse(original.text).citation.version, JSON.parse(original.text).version);
  assert.deepEqual(dir.read(profile + "/" + link.segment), original);
  assert.equal(original.parentRef?.uid, topic.metadata.uid);
  const address = aide.addresses.observe(webAddress("example"));
  await seedNotes(client, address, [{ id: "context", text: "address evidence" }]);
  const addressPath = "/addresses/" + fsNameSegment(address.spec.name);
  const viaAddress = dir.ls(addressPath + "/notes").items.find(e => e.name === "address evidence")!;
  assert.equal(viaAddress.kind, "Symlink");
  assert.equal(dir.read(addressPath + "/" + viaAddress.segment).ref.uid, viaAddress.uid);
  const domain = new NodeDirectory(aide.personal.store, "domain", topic);
  assert.deepEqual(domain.ls("/topics").items.map(e => e.uid), [topic.metadata.uid]);
  assert.ok(!domain.rg("/topics", "other evidence").items.length);
  assert.ok(!domain.find(profile, { name: "other evidence" }).items.length);
  assert.ok(!domain.ls(profile + "/notes").items.some(e => e.name === "other evidence"));
  const mail = composeMail(aide.topics.outputStore, "fixture", "report", {
    topic: resourceRef(topic), topicId: topic.spec.id, target: webAddress("example"), content: { kind: "text", text: "result" },
  });
  const entry = dir.ls("/outputs").items.find(item => item.uid === mail.metadata.uid)!;
  assert.match(entry.name, /^\d{4}-\d{2}-\d{2} \d{2}-\d{2} result$/);
  const path = "/outputs/" + entry.segment;
  const output = dir.read(path);
  assert.equal(JSON.parse(output.text).text, "result");
  assert.deepEqual(dir.read("/topics/Example/" + entry.segment), output);
  assert.equal(dir.ls("/topics/Example").items.find(e => e.uid === mail.metadata.uid)?.kind, "Symlink");
  assert.equal(dir.ls("/topics/Example").items.find(e => e.uid === mail.metadata.uid)?.targetPath, path);
  assert.equal(aide.topics.outputStore.get("report")?.status.phase, mail.status.phase);
  assert.ok(!new NodeDirectory(aide.personal.store, "domain", other).ls("/outputs").items.length);
  assert.throws(() => new NodeDirectory(aide.personal.store, "route", topic).ls("/persons"), /unavailable/);
});

test("Historical Output previews reindex both paths once and streaming paths survive appends", async t => {
  const { aide, topic, dir } = await fixture(t);
  const store = aide.outputStore;
  const intent = { topic: resourceRef(topic), topicId: topic.spec.id, target: webAddress("example") };
  const text = "周报 / 汇总\n" + "字".repeat(39) + "😀详细结果";
  const mail = composeMail(store, "fixture", "legacy", { ...intent, content: { kind: "text", text } });
  const segmentOf = (uid: string) => dir.ls("/outputs").items.find(item => item.uid === uid)!.segment;
  const expected = segmentOf(mail.metadata.uid);
  assert.match(expected, /周报 %2F 汇总.*…@[0-9a-f]{8}$/);
  const originalName = dir.stat("/outputs/" + expected).name;
  assert.ok(originalName.endsWith("周报 / 汇总 " + "字".repeat(39) + "😀"));
  assert.equal(dir.read("/outputs/" + fsNameSegment(originalName)).ref.uid, mail.metadata.uid);
  store.resources.patchMetadata(mail, "legacy", { annotations: { [outputPreviewAnnotation]: null } });
  assert.equal(segmentOf(mail.metadata.uid), "legacy");
  assert.equal(await upgradeOutputPreviews(store), 1);
  assert.equal(await upgradeOutputPreviews(store), 0);
  assert.equal(segmentOf(mail.metadata.uid), expected);
  assert.equal(dir.read("/topics/Example/" + expected).ref.uid, mail.metadata.uid);
  assert.equal(dir.stat("/outputs/" + expected).ref?.uid, mail.metadata.uid);

  const live = composeMail(store, "fixture", "live", { ...intent, content: { kind: "agent" } });
  const livePath = segmentOf(live.metadata.uid);
  assert.ok(livePath.endsWith(" 回复 example"));
  store.streams.append(live.spec.stream, [textEvent("正文已就绪")]);
  store.streams.complete(live.spec.stream);
  assert.equal(segmentOf(live.metadata.uid), livePath);
  assert.equal(JSON.parse(dir.read("/outputs/" + livePath).text).text, "正文已就绪");
});

test("Writing a Note through a Person link uses its primary identity and content version", async t => {
  const { aide, client, topic, person, dir } = await fixture(t);
  await seedNotes(client, topic, [{ id: "fact", text: "old text", people: [personRef(person)] }]);
  const note = dir.read("/persons/Lee/old text");
  const actor = await client.patchStatus(aide.topics.resource(topic.spec.id)!, {
    execution: { id: "fs-write", startedAt: new Date().toISOString() },
  });
  const store = aide.personal.store;
  const writable = new ResourceFilesystem(store.resources.storage, store.resources.scope, {
    resources: store.resources, streams: store.topics.outputStore.streams,
  }, { writer: { client, authorize(entry) { assert.equal(entry.ref.uid, note.ref.uid); } } });
  const command = { actor, callId: "revise", update: { version: JSON.parse(note.text).version, text: "new text" } };
  await writable.write("/persons/Lee/notes/old text", command);
  assert.throws(() => dir.read("/persons/Lee/notes/old text"), /unavailable/);
  const updated = dir.read("/topics/Example/notes/new text");
  assert.deepEqual(updated.ref, note.ref);
  assert.deepEqual(dir.find("/topics/Example", { name: "old text" }).items, []);
  assert.deepEqual(dir.find("/topics/Example", { name: "new text" }).items.map(item => item.path), ["/topics/Example/notes/new text"]);
  assert.deepEqual(updated.parentRef, note.parentRef);
  assert.equal(JSON.parse(updated.text).text, "new text");
  assert.deepEqual(dir.read("/persons/Lee/new text"), updated);
  await assert.rejects(writable.write("/persons/Lee/notes/new text", command), /version conflict/);
});

test("Unattached Inputs expose searchable text and metadata within the role scope", async t => {
  const { aide, dir, topic } = await fixture(t);
  const input = aide.topics.inputStore.submit("fixture", "unfiled", { origin: "source", originId: "fixture", text: "Incoming fact" });
  const path = "/inputs/" + input.metadata.name;
  const route = new NodeDirectory(aide.personal.store, "route", topic);
  assert.throws(() => route.read(path), /unavailable/);
  assert.throws(() => route.rg("/inputs", "Incoming fact"), /unavailable/);
  assert.throws(() => route.ls("/topics/Example/inputs"), /unavailable/);
  assert.deepEqual(dir.rg("/inputs", "Incoming fact").items.map(({ path, excerpt }) => ({ path, excerpt })),
    [{ path, excerpt: "Incoming fact" }]);
  const info = dir.stat(path);
  assert.deepEqual("metadata" in info && info.metadata, { origin: "source", receivedAt: input.metadata.creationTimestamp });
  const domain = new NodeDirectory(aide.personal.store, "domain", topic);
  assert.throws(() => domain.read(path), /unavailable/);
  assert.deepEqual(domain.rg("/inputs", "Incoming fact").items, []);
  assert.equal(dir.find("/topics", { name: input.metadata.name }).items.length, 0);
  assert.deepEqual(dir.ls("/topics/Example/works").items.map(x => x.name), ["ongoings", "routines", "tasks"]);
  assert.throws(() => dir.read("/topics/Example/README.md"), /unavailable/);
});

test("Topic searches skip unrelated rows but keep recursive matches and cursor order", async t => {
  const { aide, topic, client } = await fixture(t);
  const child = await client.create<TopicSpec, TopicStatus>(TOPIC_TYPE, { name: "nested", spec: {
    id: "nested", name: "Nested", parentRef: resourceRef(topic) }, status: { receipts: [], lastInputAt: "2026-05-01T12:34:00.000Z" } });
  await writeSummary(client, topic, { text: "shared phrase" });
  await writeSummary(client, child, { text: "shared phrase" });
  composeMail(aide.topics.outputStore, "fixture", "other", {
    topic: resourceRef(topic), topicId: topic.spec.id, target: webAddress("example"), content: { kind: "text", text: "shared phrase" },
  });
  const fs = externalDirectory(aide.topics);
  const path = "/topics/Example";
  const expected = [path, path + "/Nested"];
  const dirs = fs.find(path, { entryType: "directory", glob: ["!notes"] });
  assert.deepEqual(dirs.items.map(item => item.path), expected);
  assert.equal(dirs.items[1]?.updatedAt, child.status.lastInputAt);
  assert.equal(fs.find(path, { entryType: "symlink" }).items.length, 1);
  const nested = fs.find(path, { name: "nEsT*", entryType: "directory", limit: 1 });
  assert.equal(nested.items[0]?.path, expected[1]);
  assert.ok(nested.scanned > 1);
  const first = fs.rg(path, "shared phrase", { glob: ["README.md"], limit: 1 });
  assert.deepEqual(first.items.map(item => item.path), [path + "/README.md"]);
  assert.ok(first.next);
  const second = fs.rg(path, "shared phrase", { glob: ["README.md"], after: first.next });
  assert.deepEqual(second.items.map(item => item.path), [path + "/Nested/README.md"]);
  assert.equal(second.next, null);
  assert.deepEqual(fs.rg(path, "shared phrase").items.map(item => item.path), expected.map(dir => dir + "/README.md"));
  assert.deepEqual(fs.rg(path, "shared phrase", { glob: ["*/README.md"], depth: 2 }).items, second.items);
  assert.equal(fs.rg(path, "shared phrase", { followLinks: true }).items.length, 3);
});

test("HTTP FS admits loopback readers with a token and searches the external Topic, Person and Output view", async t => {
  const { aide, topic, client, person } = await fixture(t);
  const token = "fixture-token";
  assert.equal(hasLocalBearer(undefined, "::1", "Bearer undefined"), false);
  assert.equal(hasLocalBearer(token, "192.0.2.1", "Bearer " + token), false);
  const server = httpChannel(aide, pino({ level: "silent" }), undefined, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const post = (body: object, credential = token) => fetch(`http://127.0.0.1:${address.port}/fs/query`, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + credential }, body: JSON.stringify(body),
  });
  await seedNotes(client, topic, [{ id: "external", text: "accepted decision", people: [personRef(person)] }]);
  await writeSummary(client, topic, { text: "project overview" });
  const path = "/topics/Example/notes/accepted decision";
  assert.equal((await post({ op: "ls" }, "wrong")).status, 403);
  assert.equal((await post({ op: "write", path })).status, 400);
  assert.equal((await post({ op: "find", kind: "Topic" })).status, 400);
  assert.equal((await post({ op: "rg", kind: "Topic", query: "test" })).status, 400);
  await writeSummary(client, person, { text: "profile overview", people: [personRef(person)] });
  composeMail(aide.topics.outputStore, "fixture", "report", {
    topic: resourceRef(topic), topicId: topic.spec.id, target: webAddress("example"), content: { kind: "text", text: "final report" },
  });
  const outputs = await (await post({ op: "ls", path: "/outputs" })).json() as { items: { segment: string }[] };
  const segment = outputs.items.find(e => e.segment.endsWith(" final report"))!.segment;
  for (const hidden of ["/addresses", "/inputs", "/topics/Example/works"]) {
    assert.equal((await post({ op: "stat", path: hidden, followLinks: true })).status, 404);
  }
  for (const [path, expected] of [
    ["/persons/Lee", "profile overview"], ["/persons/Lee/README.md", "profile overview"],
    ["/persons/Lee/notes/accepted decision", "accepted decision"],
    ["/outputs/" + segment, "final report"], ["/topics/Example/" + segment, "final report"],
  ] as const) {
    const response = await post({ op: "read", path });
    assert.equal(response.status, 200, path);
    const { text } = await response.json() as { text: string };
    // Delivery can wrap the original Output in a fallback notice while this server is running.
    if (path.endsWith("/" + segment)) assert.ok(text.endsWith(expected), path);
    else assert.equal(text, expected, path);
  }
  for (const [path, query] of [["/outputs", "final report"], ["/persons", "profile overview"]]) {
    const response = await post({ op: "rg", path, query });
    assert.equal(response.status, 200);
    assert.ok((await response.json() as { items: unknown[] }).items.length);
  }
  assert.equal((await post({ op: "read", path: "/outputs/" + segment, expectedVersion: "stale" })).status, 409);
  assert.equal((await post({ op: "read", path: "/topics/Example/inputs" })).status, 404);
  const read = await (await post({ op: "read", path })).json() as { text: string; contentVersion: string };
  assert.equal(read.text, "accepted decision");
  assert.ok(read.contentVersion);
  assert.equal((await post({ op: "read", path, expectedVersion: "stale" })).status, 409);
  const summary = await (await post({ op: "read", path: "/topics/Example/README.md" })).json() as { text: string };
  assert.match(summary.text, /project overview/);
  const query = { op: "rg", path: "/topics", query: "decision", limit: 2, followLinks: true };
  let after: string | null = null;
  const paths: string[] = [];
  do {
    const response = await post({ ...query, ...(after && { after }) });
    assert.equal(response.status, 200);
    const page = await response.json() as { next: string | null; items: {path: string}[] };
    paths.push(...page.items.map(item => item.path));
    after = page.next;
  } while (after);
  assert.deepEqual(paths, [path]);
});

test("aidecli reads the authenticated FS from a different cwd and preserves page and version handles", { timeout: 120_000 }, async t => {
  const { aide, topic, person, client, home } = await fixture(t);
  const token = "cli-fixture";
  const server = httpChannel(aide, pino({ level: "silent" }), undefined, token);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await seedNotes(client, topic, [{ id: "decision", text: "routing evidence", people: [personRef(person)] }]);
  await aide.persons.observe({ provider: "test", scope: "dir", id: "other-lee" }, "Lee");
  await writeSummary(client, person, { text: "# Lee\n\nCoordinates releases.\n\nOther context." });
  const longName = "🥝".repeat(23) + "/Release notes and acceptance criteria";
  const longTopic = await aide.topics.ensure("long-topic", webAddress("long-topic"), longName);
  await writeSummary(client, longTopic, { text: "Rollout details" });
  await writeSummary(client, topic, { text: "routing overview" });
  const binary = join(home, "aidecli");
  const module = fileURLToPath(new URL("../cli/", import.meta.url));
  await promisify(execFile)("go", ["build", "-o", binary, "./cmd/aidecli"], { cwd: module });
  const version = await promisify(execFile)(binary, ["version"], { cwd: home });
  assert.equal(version.stdout, readFileSync(join(module, "VERSION"), "utf8"));
  const run = (args: string[], credential = token) => promisify(execFile)(binary, ["fs", ...args], {
    cwd: home, env: { ...process.env, AIDE_HOME: home, AIDE_BASE_URL: "", AIDE_PORT: String(address.port), AIDE_FS_TOKEN: credential },
  });
  const page = async (...args: string[]) => JSON.parse((await run([...args, "--json"])).stdout);
  assert.equal((await run(["ls"])).stdout, "outputs/\npersons/\ntopics/\n");
  assert.equal((await run(["ls", "--limit", "2"])).stdout, "outputs/\npersons/\n");
  assert.ok((await page("ls", "/topics")).items.some((item: { name: string }) => item.name === "Example"));
  composeMail(aide.topics.outputStore, "fixture", "listing-report", {
    topic: resourceRef(topic), topicId: topic.spec.id, target: webAddress("example"), content: { kind: "text", text: "report body" },
  });
  const people = await page("find", "-l", "/persons", "--depth", "1", "--name", "Lee");
  assert.equal(people.items.length, 2);
  const profile = people.items.find((item: {uid: string}) => item.uid === person.metadata.uid);
  assert.match(profile.path, /^\/persons\/Lee@[a-f0-9]{8}$/);
  assert.equal(profile.details.preview, "Coordinates releases.");
  assert.ok(profile.details.updatedAt);
  const matches = await run(["find", "-l", "/persons", "--depth", "1", "--name", "Lee", "--limit", "1"]);
  assert.match(matches.stdout, /\d{4}-\d\d-\d\d \d\d:\d\d  \/persons\/Lee@[a-f0-9]{8}\n    Coordinates releases\./);
  assert.equal(matches.stdout.trim().split("\n").filter(line => line.startsWith("directory")).length, 1);
  assert.match((await run(["find", "-l", "/persons", "--name", "Lee"])).stdout, /Lee@[a-f0-9]{8}  \[no summary\]/);
  assert.match((await run(["ls", "-l", "/persons"])).stdout, /\n    Coordinates releases\.\n/);
  assert.match((await run(["cat", "-l", profile.path + "/README.md"])).stdout, /^# Lee\nUpdated: .+\n\nCoordinates releases\./);
  const linked = await run(["cat", "-l", profile.path + "/notes/routing evidence"]);
  assert.match(linked.stdout, /Subject: \/topics\/Example\nNature: semantic\nPeople: \/persons\/Lee@[a-f0-9]{8}\n\nrouting evidence$/);
  const short = (await page("find", "/topics", "--type", "d", "--name", "*criteria")).items[0];
  assert.equal(short.name, longName);
  assert.match(short.segment, /^🥝{23}%2F…@[a-f0-9]{8}$/u);
  for (const path of [short.path, "/topics/" + fsNameSegment(longName)]) {
    assert.equal((await run(["cat", path + "/README.md"])).stdout, "Rollout details");
  }
  assert.match((await run(["rg", "-l", "Rollout", "/topics", "-g", "README.md"])).stdout, /README\.md\n  Rollout details\n  \/topics\/.*\/README\.md/);
  const notes = "/topics/Example/notes";
  await seedNotes(client, topic, [
    { id: "a", text: "earlier", updatedAt: "2024-01-01T00:00:00.000Z" },
    { id: "z", text: "latest", updatedAt: "2030-01-01T10:20:30.000Z", people: [personRef(person)] },
  ]);
  assert.equal((await run(["ls", notes])).stdout, "earlier\nlatest\nrouting evidence\n");
  assert.equal((await run(["ls", notes, "--limit", "1"])).stdout, "earlier\n");
  assert.equal((await run(["ls", "-t", notes, "--limit", "1"])).stdout, "latest\n");
  assert.match((await run(["ls", "-lt", notes, "--limit", "1"])).stdout, /\d{4}-\d\d-\d\d \d\d:\d\d  latest\n$/);
  const newest = (await page("ls", "-t", profile.path + "/notes")).items[0];
  assert.equal(newest.updatedAt, "2030-01-01T10:20:30.000Z");
  assert.equal(newest.targetPath, notes + "/latest");
  const ordered = (await page("ls", "-lt", "/topics/Example")).items;
  const readme = ordered.find((entry: { name: string }) => entry.name === "README.md");
  assert.ok(readme.updatedAt);
  assert.equal(readme.updatedAt, (await page("stat", "/topics/Example/README.md")).updatedAt);
  assert.equal(ordered.at(-1).name, "notes");
  const listing = await run(["ls", "-l", "/topics/Example"]);
  assert.match(listing.stdout, /^symlink\s+\d{4}-\d\d-\d\d \d\d:\d\d  (.+ report body) -> \/outputs\/\1$/m);
  const summaries = await run(["rg", "routing", "/topics", "-g", "README.md", "--limit", "2"]);
  assert.equal(summaries.stdout, "/topics/Example/README.md: routing overview\n");
  const search = await run(["rg", "routing evidence", "/topics", "-g", "**/notes/*", "--limit", "1"]);
  assert.match(search.stdout, /routing evidence: routing evidence/);
  assert.equal(search.stderr, "");
  const first = await page("tree", "/topics", "--depth", "2", "--limit", "1");
  assert.ok(first.next);
  assert.ok((await page("tree", "/topics", "--depth", "2", "--limit", "1", "--after", first.next)).items.length);
  const hits = await page("find", "/topics", "--name", "*evidence*", "--type", "f", "-g", "**/notes/*");
  const path = hits.items[0].path;
  assert.equal((await page("rg", "evidence", "/topics", "--follow-links")).items[0].path, path);
  assert.equal((await page("stat", path)).entryType, "file");
  const read = await page("read", path);
  assert.equal(read.text, "routing evidence");
  assert.equal((await page("read", path, "--offset", "8", "--expected-version", read.contentVersion)).text, "evidence");
  await assert.rejects(run(["read", path, "--expected-version", "outdated"]), { code: 1, stdout: "", stderr: /HTTP 409/ });
  await assert.rejects(run(["ls"], "wrong"), { code: 1, stdout: "", stderr: /HTTP 403/ });
  await assert.rejects(run(["ls", "--limit", "0"]), { code: 1, stdout: "", stderr: /limit/ });
});
