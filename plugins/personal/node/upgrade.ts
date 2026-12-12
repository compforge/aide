import type { PluginResourceStore } from "../../../src/host/plugin/resource/store.ts";
import { appendComment, commentId, commentsFor, commentLifetime, type Comment, type CommentTarget } from "./comment.ts";
import { targets } from "./targets.ts";
import { resourceRef } from "../input/state.ts";
import type { ResourceStorage } from "../../../src/host/resource/storage.ts";
import { NOTE_TYPE, noteVersion, type NoteResource } from "../note/model.ts";
import { ONGOING_TYPE } from "../ongoing/model.ts";
import { ROUTINE_TYPE } from "../routine/model.ts";
import { TASK_TYPE } from "../task/model.ts";
import { TOPIC_TYPE } from "../topic/model.ts";

/** @spec Preserve the live tree before rebuilding its indexes. A legacy current edge alone cannot prove its first parent.
 * @link docs/personal/topic.md
 * @case tests/topic-ownership.test.ts
 */
export function upgradeNodeMoves(storage: ResourceStorage): number {
  return storage.transaction(() => {
    const read = storage.db.prepare(`SELECT key,data FROM resources WHERE scope='personal' AND kind=?
      AND json_extract(data,'$.object.apiVersion')=? AND json_type(data,'$.object.spec.parentRef')='object'
      AND json_type(data,'$.object.status.move') IS NULL`);
    const originalTopic = storage.db.prepare("SELECT data FROM resources WHERE scope='personal' AND kind='aide.dev/Topic' AND uid=?");
    const update = storage.db.prepare("UPDATE resources SET data=?, bytes=bytes+? WHERE key=?");
    let count = 0;
    for (const type of [TOPIC_TYPE, NOTE_TYPE, TASK_TYPE, ROUTINE_TYPE, ONGOING_TYPE]) {
      for (const row of read.all("aide.dev/" + type.kind, type.apiVersion)) {
        const stored = JSON.parse(String(row.data));
        const { metadata, spec, status } = stored.object;
        const edge = status.parent;
        const current = spec.parentRef;
        let initial = metadata.generation === 1 ? current : undefined;
        // A single spec revision and a recorded move prove its original owner.
        const change = status.organization;
        if (metadata.generation === 2 && change?.from && change.to?.uid === current.uid) initial = change.from;
        if (metadata.generation === 2 && change?.fromUid && change.fromUid !== current.uid
            && (change.toUid === current.uid || (!change.toUid && edge?.since === change.at))) {
          const row = originalTopic.get(change.fromUid);
          if (row) {
            const { apiVersion, kind, metadata: parent } = JSON.parse(String(row.data)).object;
            initial = { apiVersion, kind, name: parent.name, namespace: parent.namespace, uid: parent.uid };
          }
        }
        status.move = { parentRef: current, since: edge?.since ?? (metadata.generation === 1 ? metadata.creationTimestamp : new Date().toISOString()),
          ...(edge?.reason && { reason: edge.reason }) };
        if (initial) spec.parentRef = initial;
        else delete spec.parentRef;
        delete status.parent;
        metadata.resourceVersion = String(Number(metadata.resourceVersion) + 1);
        const data = JSON.stringify(stored);
        update.run(data, Buffer.byteLength(data) - Buffer.byteLength(String(row.data)), String(row.key));
        count++;
      }
    }
    return count;
  });
}

type LegacyPlacement = { kind: CommentTarget["kind"]; uid: string; dispatchedAt?: string; dueAt?: string;
  reason: string; fingerprint: string };
type Advice = { kind: CommentTarget["kind"]; uid: string; at: string; key: string; text: string;
  reviewVersion?: string; note?: { name: string; version: string } };

/** @spec Remove obsolete fields before strict decoding. Persist the handoff across a crash during index preparation.
 * @link docs/personal/comment.md
 * @case tests/topic-ownership.test.ts
 */
export function stageNodeAdvice(storage: ResourceStorage) {
  return storage.transaction(() => {
    const rows = storage.db.prepare(`SELECT key,data FROM resources WHERE scope='personal'
      AND kind IN ('aide.dev/Topic','aide.dev/Person','aide.dev/Note','aide.dev/Task','aide.dev/Routine','aide.dev/Ongoing')
      AND (json_type(data,'$.object.status.weaveReview') IS NOT NULL
        OR json_type(data,'$.object.status.move.reviewedAt') IS NOT NULL
        OR json_type(data,'$.object.status.move.reviewedVersion') IS NOT NULL
        OR json_type(data,'$.object.status.placements') IS NOT NULL OR json_type(data,'$.object.status.move.request') IS NOT NULL
        OR json_type(data,'$.object.status.move.requestAt') IS NOT NULL OR json_type(data,'$.object.status.pendingSummary') IS NOT NULL
        OR json_type(data,'$.object.status.maintenanceChecks.placement_review') IS NOT NULL)`).all();
    if (!rows.length) return 0;
    storage.db.exec("CREATE TABLE IF NOT EXISTS personal_node_advice (data TEXT NOT NULL)");
    const save = storage.db.prepare("INSERT INTO personal_node_advice VALUES (?)");
    const update = storage.db.prepare("UPDATE resources SET data=?, bytes=bytes+? WHERE key=?");
    const stage = (a: Advice) => {
      if (a.text && Date.parse(a.at) > Date.now() - commentLifetime) save.run(JSON.stringify(a));
    };
    for (const row of rows) {
      const stored = JSON.parse(String(row.data));
      const { metadata, status, kind } = stored.object;
      const uid = metadata.uid;
      const review = status.weaveReview ?? { at: status.move?.reviewedAt, version: status.move?.reviewedVersion };
      if (kind === "Topic" && review.at && review.version && status.move && review.at >= status.move.since) {
        if (!stored.object.spec.default) stage({ kind, uid, at: review.at, key: "keep:" + review.version,
          text: review.reason ?? "复核后保留当前挂靠。", reviewVersion: review.version });
      }
      delete status.move?.reviewedAt;
      delete status.move?.reviewedVersion;
      delete status.weaveReview;
      const pending = status.pendingSummary;
      if (kind === "Person" && pending) for (const note of pending.notes) {
        stage({ kind, uid, at: pending.since, key: "summary:" + note.noteId + ":" + note.version,
          text: "Review this Note for lasting knowledge about the person.", note: { name: note.noteId, version: note.version } });
      }
      for (const placement of Object.values<LegacyPlacement>(status.placements ?? {})) {
        if (!placement.dispatchedAt && placement.dueAt && !(placement.uid === uid && status.move?.request))
          stage({ kind: placement.kind, uid: placement.uid, at: placement.dueAt, text: placement.reason, key: placement.fingerprint });
      }
      if (status.move?.request) stage({ kind, uid, at: status.move.requestAt, text: status.move.request, key: "move:" + status.move.requestAt });
      delete status.placements;
      delete status.pendingSummary;
      delete status.move?.request;
      delete status.move?.requestAt;
      delete status.maintenanceChecks?.placement_review;
      metadata.resourceVersion = String(Number(metadata.resourceVersion) + 1);
      const data = JSON.stringify(stored);
      update.run(data, Buffer.byteLength(data) - Buffer.byteLength(String(row.data)), String(row.key));
    }
    return rows.length;
  });
}

export function importNodeAdvice(store: PluginResourceStore) {
  const { storage } = store;
  if (!storage.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='personal_node_advice'").get()) return 0;
  return storage.transaction(() => {
    let count = 0;
    for (const row of storage.db.prepare("SELECT data FROM personal_node_advice").all()) {
      const a: Advice = JSON.parse(String(row.data));
      const owner = storage.getByUid(store.scope, targets[a.kind], a.uid);
      if (!owner || Date.parse(a.at) <= Date.now() - commentLifetime) continue;
      const note = a.note && store.find<NoteResource["spec"], NoteResource["status"]>(NOTE_TYPE, a.note.name);
      if (a.note && (!note || note.metadata.deletionTimestamp || note.status.retired || noteVersion(note) !== a.note.version)) continue;
      if (a.reviewVersion && commentsFor(store, a.uid).some(c => c.at === a.at && c.targetVersion === a.reviewVersion
          && c.author.kind === "agent" && c.author.role === "Weave" && c.purpose === "move" && c.id === commentId(a.uid, c.author, a.key))) continue;
      const draft: Omit<Comment, "id" | "at"> = { author: { kind: "legacy" }, text: a.text.slice(0, 2000),
        purpose: a.note ? "summary" : "move", ...(a.reviewVersion && { targetVersion: a.reviewVersion }),
        ...(a.note && note && { evidence: { uid: note.metadata.uid, version: a.note.version } }) };
      if (appendComment(store, resourceRef(owner), a.key, draft, a.at)) count++;
    }
    storage.db.exec("DROP TABLE personal_node_advice");
    return count;
  });
}
