import type { ResourceType } from "@compforge/aide-plugin";
import { INPUT_TYPE } from "../../input/model.ts";
import { NOTE_TYPE } from "../../note/model.ts";
import { ONGOING_TYPE } from "../../ongoing/model.ts";
import { isPrimaryTopic, TOPIC_TYPE, type TopicResource } from "../../topic/model.ts";
import { isDomainTopic } from "../../topic/boundary.ts";
import { knowledgeReleased } from "../../topic/retention.ts";
import { DELEGATED_WORK_TYPES } from "../../work/resources.ts";
import type { Store } from "../../work/store.ts";
import { activityWindowMs } from "../workload.ts";

/** Count retained business arrivals for the current subtree only when Weave opens a Topic. */
export function weaveActivity(store: Store, topic: TopicResource) {
  const r = store.resources, uid = topic.metadata.uid;
  const count = (type: ResourceType, name: string) =>
    r.countByIndex(type, { namespace: topic.metadata.namespace, name, values: [uid] })[uid] ?? 0;
  const recent = r.storage.db.prepare(`WITH RECURSIVE tree(uid) AS (
    SELECT ? UNION SELECT r.uid FROM tree t JOIN resource_page_indexes i ON i.index_value=t.uid
    JOIN resources r ON r.key=i.source WHERE i.scope=? AND i.api_version=? AND i.kind='Topic' AND i.index_name='liveParent'
  ) SELECT count(*) AS recentSubtreeInputCount, count(*) FILTER (WHERE t.uid=?) AS recentInputCount
    FROM tree t JOIN resource_page_indexes i ON i.index_value=t.uid JOIN resources r ON r.key=i.source
    WHERE i.scope=? AND i.api_version=? AND i.kind='Input' AND i.index_name='businessTopic' AND r.created>=?`)
    .get(uid, r.scope, TOPIC_TYPE.apiVersion, uid, r.scope, INPUT_TYPE.apiVersion, new Date(Date.now() - activityWindowMs).toISOString());
  return { domain: isDomainTopic(topic), hasTopicKey: !!topic.spec.topicKey, primary: isPrimaryTopic(topic), hasAddress: !!topic.spec.address,
    childCount: count(TOPIC_TYPE, "liveParent"), lastInputAt: topic.status.lastInputAt,
    directInputCount: count(INPUT_TYPE, "businessTopic"), directNoteCount: count(NOTE_TYPE, "recentSubject"),
    directWorkCount: DELEGATED_WORK_TYPES.reduce((n, type) => n + count(type, "liveTopic"), count(ONGOING_TYPE, "liveTopic")),
    knowledgeReleased: knowledgeReleased(topic, r), ...recent };
}
