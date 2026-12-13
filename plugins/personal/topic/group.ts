import { randomUUID } from "node:crypto";
import type { ResourceClient, ResourceCommit } from "@compforge/aide-plugin";
import { digest } from "../identity.ts";
import { resourceRef } from "../input/state.ts";
import { readNotes } from "../note/query.ts";
import { prepareSummary, type SummaryUpdate } from "../note/summary.ts";
import { commitStatus } from "../status.ts";
import { changedTree, TOPIC_TYPE, type TopicResource, type TopicSpec, type TopicStatus } from "./model.ts";
import { ensureGateTopic } from "./root.ts";
import { readProcessingOwner } from "./scope.ts";
import { understandingVersion } from "./tree.ts";

interface TopicVersion { uid: string; version: string }
interface Group {
  topics: (TopicVersion & { reason: string })[];
  parent?: TopicVersion | null;
  name?: string;
}

export async function resolveTopicGroup(resources: ResourceClient, group: Group) {
  const refs = [...group.topics, ...(group.parent ? [group.parent] : [])];
  if (new Set(refs.map(t => t.uid)).size !== refs.length) throw new Error("Distinct Topics required");
  const pages = await Promise.all(refs.map(ref => resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { limit: 1, matchIndex: { name: "uid", value: ref.uid } })));
  const all = pages.flatMap(page => page.items);
  const versions = new Map(await Promise.all(all.map(async t => [t.metadata.uid, understandingVersion(t, await readNotes(resources, t.metadata.uid, "subject"))] as const)));
  const resolve = (ref: { uid: string; version: string }) => {
    const topic = all.find(t => t.metadata.uid === ref.uid);
    if (!topic || topic.metadata.deletionTimestamp || !topic.status.move?.parentRef || (topic.spec.default && ref.uid !== group.parent?.uid))
      throw new Error("Only available non-Default Topics can be grouped as children");
    if (versions.get(topic.metadata.uid) !== ref.version) throw new Error("Topic understanding changed; read again");
    return topic;
  };
  const children = group.topics.map(resolve);
  const target = group.parent === null ? await ensureGateTopic(resources) : group.parent && resolve(group.parent);
  const changes = children.filter(c => c.status.move?.parentRef.uid !== target?.metadata.uid);
  return { group, children, target, changes };
}

type Authority = { actorUid: string; fence: ResourceCommit; summary?: SummaryUpdate }
  | { actorUid: string; executionId: string; gateInputUid: string };

/** @spec Gate and Weave publish all parent edges together, preserving child identity and material ownership.
 * @link docs/personal/topic.md#归属调整与责任交接
 * @case tests/weave.test.ts
 * @case tests/gate.test.ts
 */
export async function commitTopicGroup(resources: ResourceClient, selection: Awaited<ReturnType<typeof resolveTopicGroup>>, authority: Authority) {
  const { group, children, target, changes } = selection;
  const manual = "gateInputUid" in authority;
  const actor = manual ? authority : { actorUid: authority.actorUid };
  let parent: TopicResource;
  if (target) parent = target;
  else {
    // The Resource API assigns UIDs on create. The new empty root is valid on its own;
    // all parent edges and synthesized understanding are then published in one commit.
    const id = randomUUID();
    parent = await resources.create(TOPIC_TYPE, { name: digest(id), spec: { id, name: group.name! },
      status: { receipts: [] } });
  }
  try {
    const prepared = !manual && authority.summary ? await prepareSummary(resources, parent, authority.summary) : { writes: [], status: {} };
    if (manual && !changes.length) return parent;
    const at = new Date().toISOString();
    const owners = new Map<string, TopicResource>();
    for (const topic of [...changes, ...(manual && changes.length && group.parent ? [parent] : [])]) {
      const owner = await readProcessingOwner(resources, resourceRef(topic));
      if (!owner) throw new Error("Topic processing owner changed");
      if (!manual && owner.metadata.uid === parent.metadata.uid)
        throw new Error("Chief Organize moves Topics within their own domain");
      if (owner.metadata.uid !== parent.metadata.uid && !children.some(c => c.metadata.uid === owner.metadata.uid))
        owners.set(owner.metadata.uid, owner);
    }
    await commitStatus(resources, [
      ...prepared.writes,
      ...Array.from(owners.values(), resource => ({ operation: "patchStatus" as const, resource, patch: changedTree(resource.status, at) })),
      ...children.map((resource, index) => {
        const { reason, version } = group.topics[index]!;
        const moved = resource.status.move?.parentRef.uid !== parent.metadata.uid;
        const move = { parentRef: resourceRef(parent), since: resource.status.move?.since, reason };
        const revised = !manual && !moved && reason !== resource.status.move?.reason;
        return { operation: "replace" as const, resource, spec: resource.spec,
          status: { ...resource.status, move: moved ? move : revised ? {
            ...move, reviewedContentVersion: version,
          } : resource.status.move,
            ...(moved && { reviewCheckedAt: null, idleReviewCount: 0, idleReviewReset: null, idleSince: at, ...(group.parent === null && changedTree(resource.status, at)),
              organization: { at, ...actor, reviewedVersion: version,
                fromUid: resource.status.move?.parentRef.uid, ...(group.parent !== null && { toUid: parent.metadata.uid }), reason } }) } };
      }),
      ...(!manual && group.parent && !changes.length && children.some((child, index) => child.status.move?.reason !== group.topics[index]!.reason) ? [{
        operation: "patchStatus" as const, resource: parent, patch: { move: {
          ...parent.status.move!, reviewedContentVersion: group.parent?.version,
        } },
      }] : []),
      ...(group.parent !== null && changes.length ? [{
        operation: "patchStatus" as const, resource: parent, patch: { organization: { at, ...actor, reviewedVersion: group.parent?.version, reason: [...new Set(group.topics.map(child => child.reason))].join("\n").slice(0, 2000) }, ...changedTree(parent.status, at), ...prepared.status,
          lastInputAt: [parent, ...children].flatMap(t => t.status.lastInputAt ? [t.status.lastInputAt] : []).sort().at(-1) },
      }] : []),
      ...(!manual ? [authority.fence] : []),
    ]);
  } catch (error) {
    if (group.parent === undefined) {
      try { await resources.delete(TOPIC_TYPE, parent.metadata.name, "v1", { uid: parent.metadata.uid, resourceVersion: parent.metadata.resourceVersion }); }
      catch (cleanup) { throw new AggregateError([error, cleanup], `Grouping failed; unused parent ${parent.metadata.uid} requires inspection`); }
    }
    throw error;
  }
  return parent;
}
