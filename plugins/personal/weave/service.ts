import { changedTree } from "../topic/model.ts";
import { isDomainTopic } from "../topic/boundary.ts";
import { prepareSummary } from "../note/summary.ts";
import { readNotes } from "../note/query.ts";
import { commitStatus } from "../status.ts";
import { ORGANIZATION_COOLDOWN_MS, separationCoolingDown } from "./config.ts";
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
  const refs = [...group.topics, ...(group.parent ? [group.parent] : [])];
  if (new Set(refs.map(t => t.uid)).size !== refs.length) throw new Error("Distinct roots required");
  const pages = await Promise.all(refs.map(ref => resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { limit: 1, matchIndex: { name: "uid", value: ref.uid } })));
  const all = pages.flatMap(page => page.items);
  const versions = new Map(await Promise.all(all.map(async t => [t.metadata.uid, understandingVersion(t, await readNotes(resources, t.metadata.uid, "subject"))] as const)));
  const resolve = (ref: { uid: string; version: string }) => {
    const topic = all.find(t => t.metadata.uid === ref.uid);
    if (!topic || topic.metadata.deletionTimestamp || !isDomainTopic(topic) || topic.spec.default) throw new Error("Only available non-Default roots can be grouped");
    if (separationCoolingDown(topic))
      throw new Error("Topic organization is cooling down; respect the recorded boundary and retry later");
    if (versions.get(topic.metadata.uid) !== ref.version) throw new Error("Topic understanding changed; read again");
    return topic;
  };
  const children = group.topics.map(resolve);
  let parent: TopicResource;
  if (group.parent) parent = resolve(group.parent);
  else {
    // The Resource API assigns UIDs on create. The new empty root is valid on its own;
    // all parent edges and synthesized understanding are then published in one commit.
    const id = randomUUID();
    parent = await resources.create(TOPIC_TYPE, { name: digest(id), spec: { id, name: group.name! },
      status: { receipts: [] } });
  }
  try {
    const prepared = group.parent ? { writes: [], status: {} } : await prepareSummary(resources, parent, { maxChars, text: group.summary!, people: group.people });
    await commitStatus(resources, [
      ...prepared.writes,
      ...children.map((resource, index) => {
        const { parentRationale: _previous, ...spec } = resource.spec;
        const { parentRationale } = group.topics[index]!;
        return { operation: "replace" as const, resource, spec: { ...spec, parentRef: resourceRef(parent), ...(parentRationale && { parentRationale }) },
        status: { ...resource.status, placements: { ...resource.status.placements, [resource.metadata.uid]: {
          kind: "Topic", id: resource.spec.id, uid: resource.metadata.uid, ownerUid: parent.metadata.uid,
          reason: group.reason, evidenceId: resource.metadata.uid, fingerprint: digest([resource.metadata.uid, parent.metadata.uid, resource.metadata.resourceVersion]),
          dueAt: new Date(Date.now() + ORGANIZATION_COOLDOWN_MS).toISOString() } }, reviewCheckedAt: null, idleReviewCount: 0, idleReviewReset: null, organization: { at: new Date().toISOString(), actorUid: weave.metadata.uid,
          reviewedVersion: versions.get(resource.metadata.uid), toUid: parent.metadata.uid, reason: group.reason } } };
      }),
      { operation: "patchStatus", resource: parent, patch: { organization: { at: new Date().toISOString(), actorUid: weave.metadata.uid, ...(group.parent ? { reviewedVersion: versions.get(parent.metadata.uid) } : {}), reason: group.reason }, ...changedTree(parent.status, new Date().toISOString()),
        ...prepared.status,
        lastInputAt: (group.parent ? [parent, ...children] : children).flatMap(t => t.status.lastInputAt ? [t.status.lastInputAt] : []).sort().at(-1),
      } },
      { operation: "patchStatus", resource: weave, patch: {} },
    ]);
  } catch (error) {
    if (!group.parent) {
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
export async function keepDomain(resources: ResourceClient, weave: WeaveResource, uid: string, version: string, reason: string) {
  const topic = (await resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { limit: 1, matchIndex: { name: "uid", value: uid } })).items[0];
  if (!topic || topic.metadata.deletionTimestamp || !isDomainTopic(topic) || topic.spec.default || candidateVersion(topic) !== version)
    throw new Error("Weave candidate changed; review the current domain");
  const review = { version, reason, at: new Date().toISOString() };
  await commitStatus(resources, [
    { operation: "patchStatus", resource: topic, patch: { weaveReview: review } },
    { operation: "patchStatus", resource: weave, patch: {} },
  ]);
  return { uid, ...review };
}
