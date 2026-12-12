import type { PluginResourceStore } from "../../../src/host/plugin/resource/store.ts";
import { appendComment } from "../node/comment.ts";
import { attachment } from "../node/move.ts";
import { isDomainTopic } from "../topic/boundary.ts";
import { ensureGateTopic } from "../topic/root.ts";
import { changedTree } from "../topic/model.ts";
import { readProcessingOwner } from "../topic/scope.ts";
import { prepareSummary } from "../note/summary.ts";
import { readNotes } from "../note/query.ts";
import { commitStatus, statusPatch } from "../status.ts";
import { separationCoolingDown } from "./config.ts";
import { randomUUID } from "node:crypto";
import type { ResourceClient } from "@compforge/aide-plugin";
import { digest } from "../identity.ts";
import { TOPIC_TYPE, type TopicResource, type TopicSpec, type TopicStatus } from "../topic/model.ts";
import { understandingVersion } from "../topic/tree.ts";
import { resourceRef } from "../input/state.ts";
import { candidateVersion } from "./candidates.ts";
import { GroupSchema, type WeaveResource } from "./model.ts";

/**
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
  const refs = [...group.topics, ...(group.parent ? [group.parent] : [])];
  if (new Set(refs.map(t => t.uid)).size !== refs.length) throw new Error("Distinct Topics required");
  const pages = await Promise.all(refs.map(ref => resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { limit: 1, matchIndex: { name: "uid", value: ref.uid } })));
  const all = pages.flatMap(page => page.items);
  const versions = new Map(await Promise.all(all.map(async t => [t.metadata.uid, understandingVersion(t, await readNotes(resources, t.metadata.uid, "subject"))] as const)));
  const resolve = (ref: { uid: string; version: string }) => {
    const topic = all.find(t => t.metadata.uid === ref.uid);
    if (!topic || topic.metadata.deletionTimestamp || !topic.status.move?.parentRef || topic.spec.default) throw new Error("Only available non-Default Topics can be grouped");
    if (review?.kind === "domains" && !isDomainTopic(topic)) throw new Error("Domain review groups existing domains");
    if (versions.get(topic.metadata.uid) !== ref.version) throw new Error("Topic understanding changed; read again");
    return topic;
  };
  const children = group.topics.map(resolve);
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
  let parent: TopicResource;
  if (group.parent === null) parent = await ensureGateTopic(resources);
  else if (group.parent) parent = resolve(group.parent);
  else {
    // The Resource API assigns UIDs on create. The new empty root is valid on its own;
    // all parent edges and synthesized understanding are then published in one commit.
    const id = randomUUID();
    parent = await resources.create(TOPIC_TYPE, { name: digest(id), spec: { id, name: group.name! },
      status: { receipts: [] } });
  }
  try {
    const prepared = group.parent !== undefined ? { writes: [], status: {} } : await prepareSummary(resources, parent, { maxChars, text: group.summary!, people: group.people });
    const changes = children.filter(c => c.status.move?.parentRef.uid !== parent.metadata.uid);
    if (changes.some(topic => separationCoolingDown(topic)) || changes.length && separationCoolingDown(parent))
      throw new Error("Topic organization is cooling down; respect the recorded boundary and retry later");
    if (review?.kind === "placement" && group.parent && changes.length) {
      const [currentDomain, targetDomain] = await Promise.all([readProcessingOwner(resources, resourceRef(changes[0]!)),
        readProcessingOwner(resources, resourceRef(parent))]);
      if (!currentDomain || !targetDomain) throw new Error("Topic processing owner changed");
      if (currentDomain.metadata.uid === targetDomain.metadata.uid) throw new Error("Chief Organize moves Topics within their own domain");
    }
    const at = new Date().toISOString();
    const owners = new Map<string, TopicResource>();
    for (const topic of [...changes, ...(changes.length && group.parent ? [parent] : [])]) {
      const owner = await readProcessingOwner(resources, resourceRef(topic));
      if (!owner) throw new Error("Topic processing owner changed");
      if (owner.metadata.uid !== parent.metadata.uid && !children.some(c => c.metadata.uid === owner.metadata.uid))
        owners.set(owner.metadata.uid, owner);
    }
    await commitStatus(resources, [
      ...prepared.writes,
      ...Array.from(owners.values(), resource => ({ operation: "patchStatus" as const, resource, patch: changedTree(resource.status, new Date().toISOString()) })),
      ...children.map((resource, index) => {
        const { reason } = group.topics[index]!;
        const moved = resource.status.move?.parentRef.uid !== parent.metadata.uid;
        const move = { parentRef: resourceRef(parent), since: resource.status.move?.since, reason };
        const revised = !moved && reason !== resource.status.move?.reason;
        return { operation: "replace" as const, resource, spec: resource.spec,
          status: { ...resource.status, move: moved ? move : revised ? {
            ...move, reviewedAt: at, reviewedVersion: candidateVersion({ ...resource, status: { ...resource.status, move } }),
            reviewedContentVersion: versions.get(resource.metadata.uid),
          } : resource.status.move,
            ...(moved && { reviewCheckedAt: null, idleReviewCount: 0, idleReviewReset: null, idleSince: at, ...changedTree(resource.status, at),
              organization: { at, actorUid: weave.metadata.uid, reviewedVersion: versions.get(resource.metadata.uid),
                fromUid: resource.status.move?.parentRef.uid, ...(group.parent !== null && { toUid: parent.metadata.uid }), reason } }) } };
      }),
      ...(group.parent && !changes.length && children.some((child, index) => child.status.move?.reason !== group.topics[index]!.reason) ? [{
        operation: "patchStatus" as const, resource: parent, patch: { move: {
          ...parent.status.move!, reviewedAt: at, reviewedVersion: candidateVersion(parent), reviewedContentVersion: versions.get(parent.metadata.uid),
        } },
      }] : []),
      ...(group.parent !== null && changes.length ? [{
        operation: "patchStatus" as const, resource: parent, patch: { organization: { at: new Date().toISOString(), actorUid: weave.metadata.uid, reviewedVersion: versions.get(parent.metadata.uid), reason: group.topics.map(child => child.reason).join("\n").slice(0, 2000) }, ...changedTree(parent.status, new Date().toISOString()), ...prepared.status,
          lastInputAt: [parent, ...children].flatMap(t => t.status.lastInputAt ? [t.status.lastInputAt] : []).sort().at(-1) },
      }] : []),
      { operation: "patchStatus", resource: weave, patch: {} },
    ]);
  } catch (error) {
    if (group.parent === undefined) {
      try { await resources.delete(TOPIC_TYPE, parent.metadata.name, "v1", { uid: parent.metadata.uid, resourceVersion: parent.metadata.resourceVersion }); }
      catch (cleanup) { throw new AggregateError([error, cleanup], `Grouping failed; unused parent ${parent.metadata.uid} requires inspection`); }
    }
    throw error;
  }
  return { parentUid: parent.metadata.uid, childUids: children.map(t => t.metadata.uid), state: "grouped" };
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
    const at = new Date().toISOString();
    if (reason !== undefined) {
      const executionId = weave.status.execution?.id;
      if (!executionId) throw new Error("Comment requires a live Weave execution");
      appendComment(resources, resourceRef(topic), "keep:" + version, {
        author: { kind: "agent", role: weave.kind, uid: weave.metadata.uid, executionId },
        purpose: "move", targetVersion: version, text: reason,
      }, at);
    }
    const move = { ...attachment(topic.status.move), reviewedAt: at, reviewedVersion: version };
    resources.replace(TOPIC_TYPE, topic.metadata.name, topic.spec, statusPatch(topic, { move }),
      { expectedUid: uid, expectedResourceVersion: topic.metadata.resourceVersion });
    return { uid, version, at };
  });
}
