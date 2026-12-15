import type { ResourceStorage } from "../../../src/host/resource/storage.ts";
import { summaryDemand } from "../context.ts";
import { NOTE_TYPE, NoteSpecSchema, NoteStatusSchema, type NoteResource } from "./model.ts";
import { summaryRevision } from "./summary.ts";

/** @spec Remove per-Note budgets before strict decoding and publish the resulting Summary revisions atomically.
 * @why Legacy revisions hashed the entire spec. Preserve acknowledgements only for the revision already reviewed.
 * @link docs/personal/note.md
 * @case tests/note-knowledge.test.ts
 */
export function upgradeNoteBudgets(storage: ResourceStorage): number {
  return storage.transaction(() => {
    const rows = storage.db.prepare(`SELECT key,data FROM resources WHERE scope='personal' AND kind='aide.dev/Note'
      AND json_extract(data,'$.object.apiVersion')=? AND json_type(data,'$.object.spec.maxChars') IS NOT NULL`).all(NOTE_TYPE.apiVersion);
    if (!rows.length) return 0;
    const update = storage.db.prepare("UPDATE resources SET data=?, bytes=bytes+? WHERE key=?");
    const groups = new Map<string, NoteResource[]>();
    for (const row of rows) {
      const stored = JSON.parse(String(row.data));
      const { metadata, spec, status } = stored.object;
      delete spec.maxChars;
      metadata.generation++;
      metadata.resourceVersion = String(Number(metadata.resourceVersion) + 1);
      const data = JSON.stringify(stored);
      update.run(data, Buffer.byteLength(data) - Buffer.byteLength(String(row.data)), String(row.key));
      if (spec.summaryOf && !metadata.deletionTimestamp && !status.retired) groups.set(spec.summaryOf.uid, []);
    }
    if (!groups.size) return rows.length;

    // Include siblings that never had an explicit budget. Index preparation has not run yet.
    const summaries = storage.db.prepare(`SELECT data FROM resources WHERE scope='personal' AND kind='aide.dev/Note'
      AND json_extract(data,'$.object.apiVersion')=? AND json_type(data,'$.object.spec.summaryOf')='object'`);
    for (const row of summaries.iterate(NOTE_TYPE.apiVersion)) {
      const { object } = JSON.parse(String(row.data));
      const group = groups.get(object.spec.summaryOf.uid);
      if (!group || object.metadata.deletionTimestamp || object.status.retired) continue;
      group.push({ ...object, spec: NoteSpecSchema.parse(object.spec), status: NoteStatusSchema.parse(object.status) });
    }
    const owner = storage.db.prepare("SELECT key,data FROM resources WHERE scope='personal' AND uid=?");
    for (const [uid, notes] of groups) {
      const row = owner.get(uid);
      if (!row) continue;
      const stored = JSON.parse(String(row.data));
      const { kind, metadata, status } = stored.object;
      const revision = summaryRevision(notes);
      if (status.summaryRevision && status.summaryDemandSeen === summaryDemand(kind, status.summaryRevision).key)
        status.summaryDemandSeen = summaryDemand(kind, revision).key;
      status.summaryRevision = revision;
      metadata.resourceVersion = String(Number(metadata.resourceVersion) + 1);
      const data = JSON.stringify(stored);
      update.run(data, Buffer.byteLength(data) - Buffer.byteLength(String(row.data)), String(row.key));
    }
    return rows.length;
  });
}
