import { commentPressure, recentDiscussions, type CommentPressure } from "../node/comment.ts";
import { fsNameSegment } from "@compforge/aide-plugin";
import { isDomainTopic } from "../topic/boundary.ts";
import { readSummary } from "../note/summary.ts";
import { patchStatus } from "../status.ts";
import { candidateVersion, candidatePage, selectPlacement } from "./candidates.ts";
import type { PluginContext, ReconcileContext } from "@compforge/aide-plugin";
import { WEAVE_TYPE, WEAVE_NAME, type WeaveResource } from "./model.ts";
import { weavePolicy, separationCoolingDown } from "./config.ts";
import { runInput, finalizeExecution } from "../execution/loop.ts";
import { TOPIC_TYPE, topicName, type TopicSpec, type TopicStatus, type TopicResource } from "../topic/model.ts";
const request = () => [{ name: WEAVE_NAME, namespace: "v1" as const }];
/** @spec Each Weave batch starts a fresh native session; durable knowledge and scan progress stay in CRDs.
 * @why Old grouping rules and candidate snapshots must not become instructions through session compaction.
 * @link docs/personal/weave.md
 * @case tests/weave.test.ts
 */
async function releasePreviousSession(context: PluginContext, execution: ReconcileContext, owner: WeaveResource) {
  if (!owner.status.agent?.sessionId) return owner;
  const sessionId = owner.status.agent.sessionId;
  const closed = await execution.verbs.harness({ operation: "close", ...owner.status.agent, sessionId, timeoutMs: 30_000 });
  if (closed.state !== "success" || closed.value.outcome !== "accepted") throw new Error("Previous Weave session could not close");
  const { agent: _, ...status } = owner.status;
  const updated = await context.resources.replace(owner, owner.spec, status);
  context.logger.info("Weave previous session released", { attributes: { weaveUid: owner.metadata.uid, sessionId } });
  return updated;
}
async function topicPath(context: PluginContext, topic: TopicResource) {
  const segments: string[] = [], seen = new Set<string>();
  let current = topic;
  while (current.status.move?.parentRef) {
    if (seen.has(current.metadata.uid)) throw new Error("Topic parent cycle");
    seen.add(current.metadata.uid);
    segments.push(fsNameSegment(topicName(current), { ...current, name: current.metadata.name }));
    if (isDomainTopic(current)) break;
    const parent = await context.resources.get<TopicSpec, TopicStatus>(current.status.move?.parentRef);
    if (!parent || parent.metadata.uid !== current.status.move?.parentRef.uid) throw new Error("Topic path changed");
    current = parent;
  }
  return "/topics/" + segments.reverse().join("/");
}
export function registerWeave(context: PluginContext) {
  const policy = weavePolicy(context.instance.config.weave);
  if (!policy.enabled) return;
  context.controllers.register<Record<string, never>, WeaveResource["status"]>({
    resourceType: WEAVE_TYPE, maxConcurrency: 1, watches: [{ resourceType: TOPIC_TYPE, handler: { create: async () => request(), delete: async () => request(),
      update: async ({ oldObject, newObject }) => {
        const a = oldObject as import("../topic/model.ts").TopicResource, b = newObject as import("../topic/model.ts").TopicResource;
        return a.status.move?.parentRef.uid !== b.status.move?.parentRef.uid || candidateVersion(a) !== candidateVersion(b) ? request() : [];
      } } }],
    sources: [{ type: "resource", sourceId: "global", async start(source) { await source.emit({ name: WEAVE_NAME, spec: {} }); } }],
    async reconcile(execution, initial) {
      if (initial.metadata.deletionTimestamp) return;
      if (initial.status.execution) { await finalizeExecution(context, initial, initial.status.execution.id); return { requeueAfterMs: 1 }; }
      const roots = await context.resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, {
        limit: policy.maxRoots + 1, matchIndex: { name: "weaveRoot", value: "root" } });
      const aboveTarget = roots.items.length > policy.maxRoots;
      const now = Date.now();
      const remaining = Date.parse(initial.status.nextAt ?? "") - now;
      const pressureInterval = Math.min(30_000, policy.intervalMs);
      const cooldown = Date.parse(initial.status.lastRunAt ?? "") + pressureInterval - now;
      if (remaining > 0 && (!aboveTarget || cooldown > 0)) return { requeueAfterMs: aboveTarget ? Math.min(remaining, cooldown) : remaining };

      // Placement checks use the regular slot. Domain pressure can also use an earlier wake.
      const topics = new Map<string, TopicResource>();
      const pressures = new Map<string, CommentPressure>();
      if (!(remaining > 0)) {
        const due = await context.resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { limit: policy.batchSize,
          matchIndex: { name: "weavePlacementDue", value: "topic" } });
        for (const t of due.items) topics.set(t.metadata.uid, t);
        const discussions = await recentDiscussions(context.resources, "Topic", now);
        for (const thread of discussions) {
          const ref = thread.metadata.owner!;
          const t = topics.get(ref.uid) ?? await context.resources.get<TopicSpec, TopicStatus>(ref);
          if (!t?.status.move || t.metadata.uid !== ref.uid) continue;
          const since = t.status.move.since;
          const pressure = commentPressure(thread.status.items.filter(c => !since || c.at >= since), t.status.weaveReview?.at, "move", now);
          if (pressure) {
            topics.set(ref.uid, t);
            pressures.set(ref.uid, pressure);
          }
        }
      }
      const candidate = selectPlacement([...topics.values()], now, policy.reviewIntervalMs, pressures);
      let target = candidate && candidate.priority !== "low" ? candidate.topic : undefined;
      const pending: TopicResource[] = [];
      if (aboveTarget && (!target || initial.status.review?.kind === "placement")) {
        const candidates = await context.resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, {
          limit: 40, matchIndex: { name: "weavePending", value: "root" } });
        pending.push(...candidates.items.filter(t => !separationCoolingDown(t)));
        if (pending.length < policy.batchSize) {
          const reviewed = await context.resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, {
            limit: policy.batchSize, matchIndex: { name: "weaveReviewed", value: "root" } });
          pending.push(...reviewed.items.filter(t => !separationCoolingDown(t)
            && Date.parse(t.status.weaveReview!.at) + policy.reviewIntervalMs <= now));
        }
      }
      if (pending.length) target = undefined;
      else if (target) {
        const latest = await context.resources.get<TopicSpec, TopicStatus>({ ...TOPIC_TYPE, namespace: target.metadata.namespace, name: target.metadata.name });
        if (!latest || latest.metadata.deletionTimestamp || latest.metadata.uid !== target.metadata.uid || candidateVersion(latest) !== candidateVersion(target))
          return { requeueAfterMs: 1 };
        pending.push(latest);
      }
      const shouldRun = pending.length > 0;
      const review = target ? { kind: "placement" as const, topicUid: target.metadata.uid, candidateVersion: candidateVersion(target) } : { kind: "domains" as const };
      const batch = pending.slice(0, policy.batchSize);
      const summaries = new Map(await Promise.all(batch.map(async t => [t.metadata.uid, await readSummary(context.resources, t)] as const)));
      const duplicates = new Set<string>();
      // Historical roots may still share a name. Count only this batch's names in one index query.
      if (roots.metadata.continue && batch.length) {
        const values = [...new Set(batch.map(topicName))];
        const counts = await context.resources.countByIndex(TOPIC_TYPE, { namespace: initial.metadata.namespace, name: "weaveRootName", values });
        for (const name of values) if ((counts[name] ?? 0) > 1) duplicates.add(name);
      } else {
        const seen = new Set<string>();
        for (const root of roots.items) {
          const name = topicName(root);
          if (seen.has(name)) duplicates.add(name);
          seen.add(name);
        }
      }
      const paths = new Map(await Promise.all(batch.filter(t => !isDomainTopic(t)).map(async t => [t.metadata.uid, await topicPath(context, t)] as const)));
      const page = candidatePage(batch, policy.batchSize, t => summaries.get(t.metadata.uid), duplicates, paths);
      const at = new Date().toISOString();
      const owner = await patchStatus(context.resources, initial, { nextAt: new Date(Date.now() + policy.intervalMs).toISOString(),
        ...(shouldRun ? { lastRunAt: at, review } : {}) });
      if (shouldRun) {
        if (target) context.logger.info("Weave selected Topic for placement review", { attributes: {
          topicUid: target.metadata.uid, priority: candidate!.priority, since: candidate!.since, commentCount: candidate!.comments?.count ?? 0 } });
        const fresh = await releasePreviousSession(context, execution, owner);
        const instruction = review.kind === "placement"
          ? "Read the supplied Topic with read_node and consider its comments. Review the current placement of that Topic. Compare suitable existing parents in /topics using its current responsibilities and any placement evidence. Move only this Topic when a better parent fits. Otherwise confirm that it should stay."
          : "The number of domains exceeds the soft target. Compare existing domain Topics in /topics and group domains with durable shared responsibilities. Compare relevant domains outside this batch. Confirm independent domains that should stay.";
        const completed = await runInput(context, execution, fresh, "weave",
          { customType: "aide.topic-directory", details: { scope: review.kind, topicUids: page.items.map(t => t.uid) },
            content: instruction + "\n" + JSON.stringify({ review: review.kind, rootCount: roots.items.length, rootCountExact: !roots.metadata.continue,
              maxRoots: policy.maxRoots, ...(target && { priority: candidate!.priority, since: candidate!.since, comments: candidate!.comments }), pendingCount: pending.length, candidates: page.items }) });
        if (!completed) context.logger.warn("Weave batch interrupted; unreviewed candidates remain pending", {
          attributes: { offered: page.items.length } });
      }
      return { requeueAfterMs: target && aboveTarget ? pressureInterval : policy.intervalMs };
    },
  });
}
