import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { fsNameSegment, type FSReadContext, type ResourceDefinition } from "@compforge/aide-plugin";
import { resourceFSTools } from "../src/host/harness/pi/resource-fs-tools.ts";
import { ResourceFilesystem } from "../src/host/resource/fs.ts";
import { ResourceStorage } from "../src/host/resource/storage.ts";

/** @case Hidden pages and sparse matches advance under one tool call without disclosing a cursor. */
test("Agent FS separates visible results, scan budget and serialized output budget", async t => {
  const home = mkdtempSync(join(tmpdir(), "aide-agent-fs-"));
  const storage = new ResourceStorage(home);
  t.after(() => { storage.db.close(); rmSync(home, { recursive: true, force: true }); });
  const type = { apiVersion: "example.dev/v1", kind: "Record" };
  storage.register("sample", [{ type, schema: { spec: z.object({}), status: z.object({}) },
    fs: { catalog: "records", entryType: "file", open: r => ({ parentRef: null, name: r.metadata.name,
      read: () => ({}), searchText: () => r.metadata.name }) } }]);
  await storage.prepare();
  storage.transaction(() => {
    for (let i = 0; i < 1100; i++) {
      const name = "record-" + String(i).padStart(4, "0");
      storage.write(name, "sample", { object: { ...type, metadata: { uid: name, name, namespace: "v1",
        creationTimestamp: new Date(0).toISOString(), resourceVersion: "1", generation: 1 }, spec: {}, status: {} } });
    }
  });
  const fs = new ResourceFilesystem(storage, "sample", {} as FSReadContext, { visible: entry => entry.ref.name >= "record-0100" });
  const tools = resourceFSTools(() => fs);
  const call = async (name: string, args = {}) => {
    const tool = tools.find(t => t.name === name)!;
    assert.doesNotMatch(JSON.stringify(tool.parameters), /"(after|kind)":/);
    const r = await tool.execute("fs", { path: "/records", ...args }, undefined, undefined, {} as never);
    const page = JSON.parse((r.content[0] as { text: string }).text);
    assert.ok(!("next" in page));
    return page;
  };
  const list = await call("ls_nodes", { limit: 2 });
  assert.equal(list.truncated, true);
  assert.deepEqual(list.items.map((i: { path: string }) => i.path), ["/records/record-0100", "/records/record-0101"]);
  const tree = await call("tree_nodes", { depth: 1, limit: 2 });
  assert.equal(tree.items[1].path, list.items[0].path);
  for (const result of [await call("rg_nodes", { query: "record-1099" }), await call("find_nodes", { name: "record-1099" })]) {
    assert.deepEqual(result.items.map((e: { name: string }) => e.name), ["record-1099"]);
    assert.equal(result.scanned, 1101);
    assert.equal(result.truncated, false);
  }
  const empty = fs.find("/records", { name: "record-1099", limit: 1 });
  assert.deepEqual(empty.items, []);
  assert.ok(empty.next);
  assert.equal(fs.find("/records", { name: "record-1099", after: empty.next, limit: 1 }).items[0]?.name, "record-1099");
  assert.throws(() => fs.find("/records", { name: "record-1099", after: empty.next!, glob: ["!record*"] }), /cursor/);
  const limited = await call("find_nodes", { name: "record-*", limit: 2 });
  assert.equal(limited.items.length, 2);
  assert.equal(limited.truncated, true);
  const hidden = await call("find_nodes", { name: "record-0001" });
  assert.deepEqual(hidden.items, []);
  assert.equal(hidden.truncated, false);
  const long = await call("ls_nodes", { path: "/records" + "/.".repeat(500) });
  assert.ok(long.items.length > 0 && long.items.length < 50);
  assert.ok(long.scanned < 200 && long.truncated);
});

/** An existing plugin opts one type into FS without changing any stored CRD or fetching list bodies. */
test("FS registration backfills a projection over existing CRDs and dispatches to the registered kind", async t => {
  const home = mkdtempSync(join(tmpdir(), "aide-crd-fs-"));
  const old = new ResourceStorage(home), current = new ResourceStorage(home);
  t.after(() => { current.db.close(); old.db.close(); rmSync(home, { recursive: true, force: true }); });
  const type = { apiVersion: "example.dev/v1", kind: "Project" };
  const definition: ResourceDefinition<{ label: string }, {}> = { type, schema: { spec: z.object({ label: z.string() }), status: z.object({}) } };
  const hidden = { ...definition, type: { ...type, kind: "Internal" } };
  old.register("example", [definition, hidden]);
  for (let i = 0; i < 23; i++) {
    const name = "project-" + i.toString().padStart(2, "0");
    old.write(name, "example", { object: { ...type, metadata: { uid: i === 0 ? "a/b%2F" : name, name, namespace: "v1", creationTimestamp: new Date(0).toISOString(),
      resourceVersion: "7", generation: 1 }, spec: { label: i === 0 || i === 22 ? "duplicate" : i === 1 ? "@进度/a%;b" : name }, status: {} } });
  }
  const before = old.db.prepare("SELECT key,data FROM resources ORDER BY key").all();
  let reads = 0, searches = 0;
  current.register("example", [{ ...definition, fs: { catalog: "projects", entryType: "file", open: r => ({
    updatedAt: r.metadata.name === "project-21" ? "2026-01-02T09:00:00+08:00" : undefined,
    parentRef: null, name: r.spec.label, searchText() { searches++; return r.metadata.name; }, read() { reads++; return { text: r.metadata.name }; },
  }) } }, hidden]);
  await current.prepare();
  assert.deepEqual(current.db.prepare("SELECT key,data FROM resources ORDER BY key").all(), before);
  const fs = new ResourceFilesystem(current, "example", { resources: {} as FSReadContext["resources"], streams: { reader() { throw new Error("unused"); } } });
  assert.deepEqual(fs.ls("/").items.map(e => e.name), ["projects"]);
  const first = fs.ls("/projects"), second = fs.ls("/projects", first.next!);
  assert.equal(first.items.length, 20);
  assert.equal(second.items.length, 3);
  assert.equal(second.next, null);
  const named = fs.ls("/projects", "", "name");
  assert.ok(named.next);
  const rest = fs.ls("/projects", named.next, "name");
  assert.equal(rest.next, null);
  assert.deepEqual([...named.items, ...rest.items], [...first.items, ...second.items]
    .sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name))));
  assert.throws(() => fs.ls("/projects", named.next!, "updatedAt"), /cursor/);
  const recent = fs.ls("/projects", "", "updatedAt");
  assert.equal(recent.items[0]?.uid, "project-21");
  assert.equal(recent.items[0]?.updatedAt, "2026-01-02T01:00:00.000Z");
  assert.equal(fs.stat("/projects/project-21").updatedAt, recent.items[0]?.updatedAt);
  assert.equal(recent.items[1]?.updatedAt, new Date(0).toISOString());
  assert.ok(recent.next);
  assert.throws(() => fs.ls("/projects", recent.next!), /cursor/);
  assert.throws(() => fs.ls("/projects", first.next!, "updatedAt"), /cursor/);
  const tail = fs.ls("/projects", recent.next!, "updatedAt");
  assert.equal(tail.next, null);
  const expected = [...first.items, ...second.items].reverse().filter(e => e.uid !== "project-21");
  assert.deepEqual([...recent.items.slice(1), ...tail.items], expected);
  const hiddenRecent = new ResourceFilesystem(current, "example", {} as FSReadContext, {
    visible: item => item.ref.name < "project-03",
  });
  const emptyRecent = hiddenRecent.ls("/projects", "", "updatedAt");
  assert.deepEqual(emptyRecent.items, []);
  assert.ok(emptyRecent.next);
  assert.deepEqual(hiddenRecent.ls("/projects", emptyRecent.next!, "updatedAt").items.map(e => e.ref?.name),
    ["project-02", "project-01", "project-00"]);
  let visibilityChecks = 0;
  const unique = new ResourceFilesystem(current, "example", {} as FSReadContext, {
    visible(entry) { visibilityChecks++; return entry.ref.name !== "project-22"; },
  });
  assert.equal(unique.ls("/projects").items[0]?.segment, "duplicate");
  // Only the cross-page duplicate needs another visibility check.
  assert.ok(visibilityChecks <= first.items.length + 2);
  const scoped = new ResourceFilesystem(current, "example", {} as FSReadContext, {
    view: "limited", visible: entry => entry.ref.name > "project-19",
  });
  const filtered = scoped.ls("/projects", "", "name");
  assert.deepEqual(filtered.items.map(e => e.uid), ["project-22"]);
  assert.ok(filtered.next);
  assert.deepEqual(scoped.ls("/projects", filtered.next, "name").items.map(e => e.uid), ["project-20", "project-21"]);
  const empty = scoped.ls("/projects");
  assert.deepEqual(empty.items, []);
  assert.ok(empty.next);
  assert.ok(!empty.next.includes("project-19"));
  assert.deepEqual(scoped.ls("/projects", empty.next).items.map(e => e.ref?.name), ["project-20", "project-21", "project-22"]);
  assert.throws(() => scoped.ls("/", empty.next!), /cursor/);
  assert.throws(() => fs.ls("/projects", empty.next!), /cursor/);
  assert.throws(() => scoped.tree("/projects", { after: empty.next! }), /cursor/);
  assert.throws(() => scoped.ls("/projects", "project-19"), /cursor/);
  const path = "/projects/" + fsNameSegment("duplicate", { ...type, name: "project-00" });
  // Old names remain readable. Short segments have to work across pages and respect the current view.
  const compact = new ResourceFilesystem(current, "example", {} as FSReadContext, { compactNames: true });
  const duplicates = compact.find("/projects", { name: "duplicate", limit: 100 }).items;
  assert.equal(new Set(duplicates.map(item => item.segment)).size, 2);
  for (const item of duplicates) {
    assert.match(item.segment, /^duplicate@[a-f0-9]{8}$/);
    assert.equal(compact.stat(item.path).uid, item.uid);
  }
  assert.equal(compact.stat(path).uid, compact.stat(duplicates[0]!.path).uid);
  const limited = new ResourceFilesystem(current, "example", {} as FSReadContext, {
    compactNames: true, visible: item => item.ref.name !== "project-22",
  });
  assert.equal(limited.ls("/projects").items[0]!.segment, "duplicate");
  assert.throws(() => limited.stat(duplicates[1]!.path), /unavailable/);
  const info = fs.stat(path);
  assert.equal(info.entryType, "file");
  assert.equal(info.ref?.kind, "Project");
  assert.equal("resourceVersion" in info && info.resourceVersion, "7");
  const seen: string[] = [];
  let tree = fs.tree("/projects", { depth: 2, limit: 3 });
  for (;;) {
    assert.ok(tree.scanned <= 3);
    seen.push(...tree.items.map(e => e.path));
    if (!tree.next) break;
    tree = fs.tree("/projects", { depth: 2, limit: 3, after: tree.next });
  }
  assert.equal(seen.length, 24);
  assert.equal(new Set(seen).size, 24);
  assert.ok(seen.includes(path));
  assert.equal(fs.find("/projects", { name: "*PLICATE", entryType: "file", depth: 1, limit: 100 }).items.length, 2);
  for (const name of ["*进度*", "*进度/a*", "*进度?a*"]) {
    assert.deepEqual(fs.find("/projects", { name }).items.map(item => item.path), ["/projects/@进度%2Fa%25%3Bb"]);
  }
  assert.equal(searches, 0);
  const sparse = fs.rg("/projects", "PROJECT-22", { limit: 1, depth: 1 });
  assert.equal(sparse.items[0]?.uid, "project-22");
  assert.equal(sparse.scanned, 24);
  const page = fs.rg("/projects", "PROJECT", { limit: 3, depth: 1 });
  assert.ok(page.next);
  assert.equal(page.items.length, 3);
  assert.throws(() => fs.rg("/projects", "changed", { after: page.next! }), /cursor/);
  assert.throws(() => fs.tree("/", { after: page.next! }), /cursor/);
  assert.equal(fs.rg(path, "Project-00").items[0]?.excerpt, "project-00");
  assert.equal(reads, 0);
  assert.throws(() => fs.read("/projects/duplicate"), /Ambiguous/);
  assert.equal(info.uid, "a/b%2F");
  assert.throws(() => fs.stat("/projects/@a%2Fb%252F"), /unavailable/);
  const escaped = first.items[1]!;
  assert.equal(escaped.segment, "@进度%2Fa%25%3Bb");
  assert.equal(fs.stat("/projects/" + escaped.segment).ref?.name, "project-01");
  assert.equal(fsNameSegment(".."), "%2E%2E");
  const segment = "duplicate;project-00;Project;example.dev%2Fv1";
  assert.equal(first.items[0]!.segment, segment);
  assert.equal(JSON.parse(fs.read("/projects/" + segment).text).text, "project-00");
  assert.equal(reads, 1);
  assert.throws(() => fs.write("/projects/duplicate", {}), /writer/);

  const alias = duplicates[0]!.segment;
  current.write("literal", "example", { object: { ...type, metadata: { ...first.items[0]!.ref!, name: "literal", uid: "literal",
    creationTimestamp: new Date(0).toISOString(), resourceVersion: "1", generation: 1 }, spec: { label: alias }, status: {} } });
  assert.equal(compact.stat("/projects/" + alias).uid, "literal");
  const qualified = compact.find("/projects", { name: "duplicate", limit: 100 }).items[0]!;
  assert.equal(qualified.segment, segment);
  assert.equal(compact.stat(qualified.path).uid, info.uid);

  // Equal names straddle the 20-row boundary. Both short paths must still resolve.
  current.write("twin", "example", { object: { ...type, metadata: { ...first.items[0]!.ref!, name: "twin", uid: "twin",
    creationTimestamp: new Date(0).toISOString(), resourceVersion: "1", generation: 1 }, spec: { label: "project-17" }, status: {} } });
  const head = compact.ls("/projects", "", "name");
  const next = compact.ls("/projects", head.next!, "name");
  const twins = [head.items.at(-1)!, next.items[0]!];
  assert.deepEqual(twins.map(e => e.name), ["project-17", "project-17"]);
  assert.deepEqual(twins.map(e => compact.stat("/projects/" + e.segment).uid), ["project-17", "twin"]);
});

test("Recursive FS queries respect link cycles, live visibility and a view's search projection", t => {
  const home = mkdtempSync(join(tmpdir(), "aide-fs-tree-"));
  const store = new ResourceStorage(home);
  t.after(() => { store.db.close(); rmSync(home, { recursive: true, force: true }); });
  const type = { apiVersion: "example.dev/v1", kind: "Group" };
  const ref = (name: string) => ({ ...type, name, uid: name, namespace: "v1" as const });
  const spec = z.object({ parent: z.string().optional(), links: z.array(z.string()) });
  const groups: ResourceDefinition<z.infer<typeof spec>, {}> = { type, schema: { spec, status: z.object({}) },
    fs: { catalog: "groups", open: r => ({ name: r.metadata.name, parentRef: r.spec.parent ? ref(r.spec.parent) : null,
      parent: r.spec.parent ? { reason: `belongs to ${r.spec.parent}` } : undefined, links: r.spec.links.map(ref), read: () => "private", searchText: () => "private" }) } };
  store.register("example", [groups]);
  for (const [name, parent, links] of [["a", undefined, ["b"]], ["b", "a", ["c"]], ["c", "b", []]] as const) {
    store.write(name, "example", { object: { ...type, metadata: { name, uid: name, namespace: "v1",
      creationTimestamp: new Date(0).toISOString(), resourceVersion: "1", generation: 1 }, spec: { parent, links: [...links] }, status: {} } });
  }
  const ctx = { resources: {} as FSReadContext["resources"], streams: { reader() { throw new Error("unused"); } } };
  let hidden = "", checks = 0;
  const fs = new ResourceFilesystem(store, "example", ctx, { view: "limited", visible(e) { checks++; return e.ref.uid !== hidden; },
    project: () => ({ read: () => ({ version: "public-1", content: "public" }) }) });
  const paths = fs.tree("/groups", { followLinks: true, depth: 5 }).items.map(i => i.path);
  assert.equal(checks, paths.length - 1);
  assert.deepEqual(paths, ["/groups", "/groups/a", "/groups/a/b", "/groups/a/b/a", "/groups/a/b/c", "/groups/a/b/c/b"]);
  assert.deepEqual(fs.find("/groups", { entryType: "symlink" }).items.map(i => i.target?.uid), ["a", "b"]);
  assert.equal(fs.read("/groups/a").text, "public");
  // A visible working directory can have a hidden primary parent.
  const fromB = new ResourceFilesystem(store, "example", ctx, { cwd: ref("b"), visible: e => e.ref.uid !== hidden });
  for (const item of [fromB.stat("c"), fromB.read("c")]) assert.equal("parent" in item && item.parent?.reason, "belongs to b");
  const alias = fromB.stat("a");
  assert.equal(alias.entryType, "symlink");
  assert.ok(!("parent" in alias));
  const fromChild = new ResourceFilesystem(store, "example", ctx, { cwd: ref("c"), visible: e => e.ref.uid !== hidden });
  assert.ok(!("parent" in fromChild.stat("b")));
  for (const result of [fromChild.stat("b", true), fromChild.read("b")])
    assert.equal("parent" in result && result.parent?.reason, "belongs to a");
  assert.equal(fs.rg("/groups", "private").items.length, 0);
  const first = fs.tree("/groups", { limit: 3, depth: 5 });
  assert.ok(first.next);
  hidden = "b";
  for (const item of [fromChild.stat("."), fromChild.read(".")]) assert.ok(!("parent" in item));
  assert.throws(() => fs.tree("/groups", { after: first.next!, depth: 5 }), /unavailable/);
  assert.deepEqual(fs.tree("/groups").items.map(i => i.name), ["groups", "a"]);
});

test("Virtual files and grouped children use one traversal and defer explicit node stat", t => {
  const home = mkdtempSync(join(tmpdir(), "aide-fs-layout-"));
  const store = new ResourceStorage(home);
  t.after(() => { store.db.close(); rmSync(home, { recursive: true, force: true }); });
  const type = { apiVersion: "example.dev/v1", kind: "Folder" };
  const parent = { ...type, uid: "root", name: "root", namespace: "v1" as const };
  const schema = { spec: z.object({}), status: z.object({}) };
  let stats = 0, bodies = 0;
  const root: ResourceDefinition<{}, {}> = { type, schema, fs: { catalog: "folders", directories: { archive: [], "archive/records": ["Record"] },
    open: () => ({ name: "root", parentRef: null, read: () => "root", stat: () => { stats++; return { label: "primary" }; },
      files: { "index.txt": { searchable: true, version: "v1", updatedAt: () => "2026-01-02T09:00:00+08:00", read: () => { bodies++; return { text: "Overview" }; } } } }) } };
  const record: ResourceDefinition<{}, {}> = { type: { ...type, kind: "Record" }, schema, fs: { entryType: "file",
    open: r => ({ parentRef: parent, name: r.metadata.name, read: () => "record" }) } };
  store.register("example", [root, record]);
  for (const [definition, name] of [[root, "root"], [record, "record"]] as const) {
    store.write(name, "example", { object: { ...definition.type, metadata: { name, uid: name, namespace: "v1", creationTimestamp: new Date(0).toISOString(),
      resourceVersion: "1", generation: 1 }, spec: {}, status: {} } });
  }
  const fs = new ResourceFilesystem(store, "example", { resources: {} as FSReadContext["resources"], streams: { reader() { throw new Error("unused"); } } });
  const rootPath = "/folders/root";
  const paths: string[] = [];
  let next: string | null = null;
  do {
    const page = fs.tree(rootPath, { depth: 4, limit: 1, after: next ?? undefined });
    paths.push(...page.items.map(e => e.path)); next = page.next;
  } while (next);
  assert.deepEqual(paths, [rootPath, rootPath + "/archive", rootPath + "/archive/records", rootPath + "/archive/records/record", rootPath + "/index.txt"]);
  assert.equal(fs.find(rootPath, { glob: ["archive/**"], entryType: "file" }).items.length, 1);
  assert.equal(stats, 0); assert.equal(bodies, 0);
  const info = fs.stat(rootPath);
  assert.deepEqual("metadata" in info && info.metadata, { label: "primary" });
  assert.equal(stats, 1);
  assert.deepEqual(fs.find(rootPath, { glob: ["!archive"] }).items.map(i => i.path), [rootPath, rootPath + "/index.txt"]);
  assert.deepEqual(fs.rg(rootPath, "overview", { glob: ["**/records/*"] }).items, []);
  assert.equal(bodies, 0);
  assert.equal(fs.rg(rootPath, "overview").items[0]?.path, rootPath + "/index.txt");
  assert.equal(bodies, 1);
  assert.equal(fs.read(rootPath + "/record").text, fs.read(rootPath + "/archive/records/record").text);
  assert.throws(() => fs.read(rootPath + "/archive/record"), /unavailable/);

  const child = { ...record, type: { ...type, kind: "Child" } };
  store.register("example", [child]);
  store.write("child", "example", { object: { ...child.type, metadata: { ...parent, uid: "child", name: "index.txt",
    creationTimestamp: new Date(0).toISOString(), resourceVersion: "1", generation: 1 }, spec: {}, status: {} } });
  const recent = fs.ls(rootPath, "", "updatedAt");
  assert.deepEqual(recent.items.map(e => e.updatedAt), ["2026-01-02T01:00:00.000Z", new Date(0).toISOString(), undefined]);
  assert.equal(recent.items[0]?.virtualPath, "index.txt");
  assert.equal(bodies, 1);
  assert.deepEqual(fs.ls(rootPath, "", "name").items.map(e => e.virtualPath ?? e.uid), ["archive", "index.txt", "child"]);
  const collision = fs.ls(rootPath).items.filter(item => item.name === "index.txt");
  assert.equal(collision.length, 2);
  assert.equal(fs.read(rootPath + "/" + collision[0]!.segment).text, "Overview");
  assert.equal(fs.stat(rootPath + "/" + collision[1]!.segment).uid, "child");
});
