import type { PluginResourceStore } from "../../../src/host/plugin/resource/store.ts";
import { appendComment } from "../node/comment.ts";
import { isDomainTopic } from "../topic/boundary.ts";
import { commitTopicGroup, resolveTopicGroup } from "../topic/group.ts";
import { readProcessingOwner } from "../topic/scope.ts";
import { separationCoolingDown } from "./config.ts";
import type { ResourceClient } from "@compforge/aide-plugin";
import { TOPIC_TYPE, type TopicResource, type TopicSpec, type TopicStatus } from "../topic/model.ts";
import { resourceRef } from "../input/state.ts";
import { candidateVersion } from "./candidates.ts";
import { GroupSchema, type WeaveResource } from "./model.ts";
import { decisionTopic, type TopicDecision } from "../topic/organization-receipt.ts";

/**
 * @spec Weave can compare any branch but hands it to a domain directly. Chief Organize chooses its position inside the domain.
 * @spec Grouping changes only parent relationships. Existing Chief executions drain naturally; Input and Work ownership never moves.
 * @spec Version guards fence concurrent grouping and understanding changes, without freezing intake or waiting for Work.
 * @link docs/personal/topic.md
 * @case tests/weave.test.ts
 */
export async function groupTopics(resources: ResourceClient, weave: WeaveResource, raw: unknown, maxChars: number) {
  const group = GroupSchema.parse(raw);
  const review = weave.status.review;
  if (review?.kind === "placement" && (!group.topics.some(t => t.uid === review.topicUid)
      || group.parent !== undefined && group.topics.length !== 1))
    throw new Error("Include the selected Topic and only move peers when creating a common domain");
  if (review?.kind === "domains" && group.parent === null) throw new Error("Domain review groups existing domains");
  const selection = await resolveTopicGroup(resources, group);
  const { children, target, changes } = selection;
  if (group.parent && target && !isDomainTopic(target))
    throw new Error("Choose a domain directly under Gate. Chief Organize chooses the parent inside that domain");
  if (review?.kind === "domains" && children.some(t => !isDomainTopic(t)))
    throw new Error("Domain review groups existing domains");
  if (review?.kind === "placement") {
    const selected = children.find(t => t.metadata.uid === review.topicUid)!;
    if (review.candidateVersion && review.candidateVersion !== candidateVersion(selected))
      throw new Error("Weave candidate changed; review the current placement");
    if (group.parent === undefined) {
      const domains = new Set<string>();
      for (const child of children) {
        const domain = await readProcessingOwner(resources, resourceRef(child));
        if (!domain) throw new Error("Topic processing owner changed");
        if (domains.has(domain.metadata.uid)) throw new Error("Choose one subtree per domain for a common parent");
        domains.add(domain.metadata.uid);
      }
    }
  }
  if (changes.some(topic => separationCoolingDown(topic)) || changes.length && target && separationCoolingDown(target))
    throw new Error("Topic organization is cooling down; respect the recorded boundary and retry later");
  const parent = await commitTopicGroup(resources, selection, { actorUid: weave.metadata.uid,
    fence: { operation: "patchStatus", resource: weave, patch: {} },
    summary: group.parent === undefined ? { maxChars, text: group.summary!, people: group.people } : undefined });
  const moved = new Set(changes.map(t => t.metadata.uid));
  const action = group.parent === undefined ? "group" : group.parent === null ? "promote" : "move";
  const decisions = children.map((topic): TopicDecision => moved.has(topic.metadata.uid)
    ? { action, topic: decisionTopic(topic), parent: decisionTopic(parent) }
    : { action: "keep", topic: decisionTopic(topic) });
  return { parentUid: parent.metadata.uid, childUids: children.map(t => t.metadata.uid), state: "grouped", decisions };
}

/** @spec A keep decision acknowledges only the candidate snapshot actually considered.
 * @case tests/weave.test.ts
 */
export function keepDomain(resources: PluginResourceStore, active: () => WeaveResource, uid: string, version: string, reason?: string) {
  return resources.storage.transaction(() => {
    const weave = active();
    if (weave.status.review?.kind === "placement" && weave.status.review.topicUid !== uid)
      throw new Error("Confirm only the Topic selected for placement review");
    const topic = (resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { limit: 1, matchIndex: { name: "uid", value: uid } })).items[0];
    if (topic && weave.status.review?.kind === "domains" && !isDomainTopic(topic)) throw new Error("Confirm only domain Topics in a domain review");
    if (!topic || topic.metadata.deletionTimestamp || !topic.status.move?.parentRef || topic.spec.default || candidateVersion(topic) !== version || (weave.status.review?.kind === "placement" && weave.status.review.candidateVersion && weave.status.review.candidateVersion !== version))
      throw new Error("Weave candidate changed; review the current domain");
    const executionId = weave.status.execution?.id;
    if (!executionId) throw new Error("Comment requires a live Weave execution");
    const at = new Date(Date.now()).toISOString();
    appendComment(resources, resourceRef(topic), "keep:" + version, {
      author: { kind: "agent", role: weave.kind, uid: weave.metadata.uid, executionId },
      purpose: "move", targetVersion: version, text: reason ?? "复核后保留当前挂靠。",
    }, at);
    return { uid, version, at, decisions: [{ action: "keep", topic: decisionTopic(topic) }] satisfies TopicDecision[] };
  });
}
