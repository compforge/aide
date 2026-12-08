import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { fsUidSegment, type FSReadContext, type ResourceDefinition } from "@compforge/aide-plugin";
import { ResourceFilesystem } from "../src/host/resource/fs.ts";
import { ResourceStorage } from "../src/host/resource/storage.ts";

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
      resourceVersion: "7", generation: 1 }, spec: { label: i <= 1 ? "duplicate" : name }, status: {} } });
  }
  const before = old.db.prepare("SELECT key,data FROM resources ORDER BY key").all();
  let reads = 0, searches = 0;
  current.register("example", [{ ...definition, fs: { catalog: "projects", entryType: "file", open: r => ({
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
  const path = "/projects/" + fsUidSegment("a/b%2F");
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
  assert.equal(fs.find("/projects", { name: "*PLICATE", kind: "Project", depth: 1 }).items.length, 2);
  assert.equal(searches, 0);
  const page = fs.rg("/projects", "PROJECT-22", { limit: 3, depth: 1 });
  assert.ok(page.next);
  assert.equal(page.items.length, 0);
  assert.throws(() => fs.rg("/projects", "changed", { after: page.next! }), /cursor/);
  assert.throws(() => fs.tree("/", { after: page.next! }), /cursor/);
  assert.equal(fs.rg(path, "Project-00").items[0]?.excerpt, "project-00");
  assert.equal(reads, 0);
  assert.throws(() => fs.read("/projects/duplicate"), /Ambiguous/);
  const segment = fsUidSegment("a/b%2F");
  assert.equal(segment, "@a%2Fb%252F");
  assert.equal(first.items[0]!.segment, segment);
  assert.equal(JSON.parse(fs.read("/projects/" + segment).text).text, "project-00");
  assert.equal(reads, 1);
  assert.throws(() => fs.write("/projects/duplicate", {}), /writer/);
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
      links: r.spec.links.map(ref), read: () => "private", searchText: () => "private" }) } };
  store.register("example", [groups]);
  for (const [name, parent, links] of [["a", undefined, ["b"]], ["b", "a", []], ["c", "b", []]] as const) {
    store.write(name, "example", { object: { ...type, metadata: { name, uid: name, namespace: "v1",
      creationTimestamp: new Date(0).toISOString(), resourceVersion: "1", generation: 1 }, spec: { parent, links: [...links] }, status: {} } });
  }
  const ctx = { resources: {} as FSReadContext["resources"], streams: { reader() { throw new Error("unused"); } } };
  let hidden = "";
  const fs = new ResourceFilesystem(store, "example", ctx, { view: "limited", visible: e => e.ref.uid !== hidden,
    project: () => ({ read: () => ({ version: "public-1", content: "public" }) }) });
  const paths = fs.tree("/groups", { followLinks: true, depth: 5 }).items.map(i => i.path);
  assert.deepEqual(paths, ["/groups", "/groups/@a", "/groups/@a/@b", "/groups/@a/@b/@a", "/groups/@a/@b/@c"]);
  assert.deepEqual(fs.find("/groups", { entryType: "symlink" }).items.map(i => i.target?.uid), ["a"]);
  assert.equal(fs.read("/groups/a").text, "public");
  assert.equal(fs.rg("/groups", "private").items.length, 0);
  const first = fs.tree("/groups", { limit: 3, depth: 5 });
  assert.ok(first.next);
  hidden = "b";
  assert.throws(() => fs.tree("/groups", { after: first.next!, depth: 5 }), /unavailable/);
  assert.deepEqual(fs.tree("/groups").items.map(i => i.name), ["groups", "a"]);
});
