import { decodeCursor, encodeCursor } from "../../../src/host/resource/cursor.ts";
import { summaryText } from "../note/summary.ts";
import { ONGOING_TYPE, type OngoingSpec, type OngoingStatus } from "../ongoing/model.ts";
import { ROUTINE_TYPE } from "../routine/model.ts";
import { TASK_TYPE } from "../task/model.ts";
import { isRootTopic } from "../topic/boundary.ts";
import { TOPIC_TYPE, type TopicResource } from "../topic/model.ts";
import type { WorkAgentStatus } from "./agent-status.ts";
import type { WorkSpec } from "./resources.ts";
import { workDueAt, workPhase } from "./status.ts";
import type { Store } from "./store.ts";

const types = { task: TASK_TYPE, routine: ROUTINE_TYPE, ongoing: ONGOING_TYPE };
export interface WorkPageQuery { kind?: keyof typeof types; includeClosed?: boolean; continue?: string }
const pageSize = 20, characterBudget = 16_000;
const excerpt = (s: string | undefined, limit: number) => s && s.length > limit ? s.slice(0, limit) + "…" : s;

function preview(store: Store, kind: string, name: string) {
  if (kind === ONGOING_TYPE.kind) {
    const r = store.resources.get<OngoingSpec, OngoingStatus>(ONGOING_TYPE, name);
    return { item: { kind: "ongoing", id: name, uid: r.metadata.uid, topicId: store.topicId(r.status.move!.parentRef),
      title: excerpt(r.spec.title, 200), status: r.status.closure ? "closed" : "open", nextAt: r.status.nextCheckAt,
      question: excerpt(r.spec.question, 500), progress: excerpt(r.status.progress, 500) } };
  }
  const type = kind === TASK_TYPE.kind ? TASK_TYPE : ROUTINE_TYPE;
  const r = store.resources.get<WorkSpec, WorkAgentStatus>(type, name);
  return { owner: r, item: { kind: kind.toLowerCase(), id: name, uid: r.metadata.uid, topicId: store.topicId(r.status.move!.parentRef),
    title: excerpt(r.spec.title, 200), status: workPhase(r), nextAt: workDueAt(r),
    question: excerpt(r.status.waiting?.question, 500), lastReport: r.status.lastReport && {
      at: r.status.lastReport.at, text: excerpt(r.status.lastReport.text, 500) } } };
}

/** @spec Chief's preview and list_work share a live UID keyset scoped to the current Topic subtree and filters.
 * @why Select membership from indexes first. Hydrate summaries only for emitted Work; details belong to read_work.
 * @link docs/personal/chief.md
 */
export function domainWorkPage(store: Store, topic: TopicResource | undefined, query: WorkPageQuery = {}) {
  const items: (ReturnType<typeof preview>["item"] & { summary?: string })[] = [];
  if (!topic || topic.metadata.deletionTimestamp) return { items, continue: null };
  const scope = store.resources.scope, storage = store.resources.storage;
  const binding = JSON.stringify(["personal.work", storage.home, scope, topic.metadata.uid, query.kind ?? null, !!query.includeClosed]);
  const after = query.continue ? decodeCursor<string>(query.continue, binding) : "";
  const selected = query.kind ? [types[query.kind]] : Object.values(types);
  return storage.transaction(() => {
    const rows = storage.db.prepare(`WITH RECURSIVE
      kinds(kind, version, membership) AS (VALUES ${selected.map(() => "(?,?,?)").join(",")}),
      tree(uid) AS (SELECT ? UNION SELECT child.uid FROM tree
        JOIN resource_page_indexes p ON p.index_value=tree.uid AND p.index_name='liveParent'
          AND p.scope=? AND p.api_version=? AND p.kind='Topic' AND p.namespace='v1'
        JOIN resources child ON child.key=p.source WHERE ?)
      SELECT r.uid, p.kind, p.resource_name AS name FROM tree JOIN kinds
        JOIN resource_page_indexes p ON p.index_value=tree.uid AND p.index_name=kinds.membership
          AND p.scope=? AND p.api_version=kinds.version AND p.kind=kinds.kind AND p.namespace='v1'
        JOIN resources r ON r.key=p.source WHERE r.uid>? ORDER BY r.uid LIMIT ?`).all(
      ...selected.flatMap(t => [t.kind, t.apiVersion, t.kind === "Ongoing" && !query.includeClosed ? "openTopic" : "liveTopic"]),
      topic.metadata.uid, scope, TOPIC_TYPE.apiVersion, Number(!isRootTopic(topic)), scope, after, pageSize + 1);
    let used = 0;
    for (const row of rows.slice(0, pageSize)) {
      const { item, owner } = preview(store, String(row.kind), String(row.name));
      const entry: typeof items[number] = item;
      // Admit the row before reading its Summary Notes. Reserve space for a truncation marker.
      const minimumSize = JSON.stringify({ ...item, summary: "…" }).length + 1;
      if (items.length && used + minimumSize > characterBudget) break;
      if (owner?.status.summaryRevision) {
        entry.summary = excerpt(summaryText(store.resources, owner), 1000);
        if (used + JSON.stringify(entry).length + 1 > characterBudget) entry.summary = "…";
      }
      items.push(entry);
      used += JSON.stringify(entry).length + 1;
    }
    return { items, continue: rows.length > items.length ? encodeCursor(items.at(-1)!.uid, binding) : null };
  });
}
