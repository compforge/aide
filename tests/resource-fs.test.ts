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
  let reads = 0;
  current.register("example", [{ ...definition, fs: { catalog: "projects", open: r => ({
    parentRef: null, name: r.spec.label, read() { reads++; return { text: r.metadata.name }; },
  }) } }, hidden]);
  await current.prepare();
  assert.deepEqual(current.db.prepare("SELECT key,data FROM resources ORDER BY key").all(), before);
  const fs = new ResourceFilesystem(current, "example", { resources: {} as FSReadContext["resources"], streams: { reader() { throw new Error("unused"); } } });
  assert.deepEqual(fs.ls("/").items.map(e => e.name), ["projects"]);
  const first = fs.ls("/projects"), second = fs.ls("/projects", first.next!);
  assert.equal(first.items.length, 20);
  assert.equal(second.items.length, 3);
  assert.equal(second.next, null);
  assert.equal(reads, 0);
  assert.throws(() => fs.read("/projects/duplicate"), /Ambiguous/);
  const segment = fsUidSegment("a/b%2F");
  assert.equal(segment, "@a%2Fb%252F");
  assert.equal(first.items[0]!.segment, segment);
  assert.equal(JSON.parse(fs.read("/projects/" + segment).text).text, "project-00");
  assert.equal(reads, 1);
  assert.throws(() => fs.write("/projects/duplicate", {}), /writer/);
});
