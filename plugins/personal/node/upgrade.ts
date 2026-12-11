import type { ResourceStorage } from "../../../src/host/resource/storage.ts";
import { NOTE_TYPE } from "../note/model.ts";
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
        const request = status.placements?.[metadata.uid];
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
          ...(edge?.reason && { reason: edge.reason }),
          ...(request?.kind === "Topic" && !request.dispatchedAt && { request: request.reason, requestAt: request.dueAt }) };
        if (request?.kind === "Topic") delete request.dueAt;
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
