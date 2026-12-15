import { workloadSignals } from "./workload.ts";
import { commentPressure, readCommentFields, recentDiscussions, type Comment, type CommentPressure } from "../node/comment.ts";
import { resourceRef } from "../input/state.ts";
import { fsChildNameIndex } from "@compforge/aide-plugin";
import { compactSegment, fsAlias } from "../../../src/resource/fs-alias.ts";
import { ensureDefaultTopic } from "../topic/default.ts";
import { isDomainTopic } from "../topic/boundary.ts";
import { readSummary } from "../note/summary.ts";
import { patchStatus } from "../status.ts";
import { candidateVersion, candidatePage, lastPlacementReview, placementReviewDueAt, selectPlacement } from "./candidates.ts";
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
/** @spec Resolve only candidate ancestry. Match the Weave directory's visible Topic siblings and virtual entries.
 * @link docs/personal/fs.md#名称与身份
 * @case tests/weave.test.ts
 */
async function candidatePaths(context: PluginContext, batch: TopicResource[]) {
  const paths = new Map<string, string>();
  if (!batch.length) return paths;
  const chains = await Promise.all(batch.map(async topic => {
    const chain = [topic], seen = new Set<string>();
    while (!isDomainTopic(topic)) {
      if (seen.has(topic.metadata.uid)) throw new Error("Topic parent cycle");
      seen.add(topic.metadata.uid);
      const ref = topic.status.move?.parentRef;
      const parent = ref && await context.resources.get<TopicSpec, TopicStatus>(ref);
      if (!parent || parent.metadata.uid !== ref.uid) throw new Error("Topic path changed");
      chain.push(parent);
      topic = parent;
    }
    return chain.reverse();
  }));
  const key = (t: TopicResource, name: string) => fsChildNameIndex(t.status.move!.parentRef, name).value;
  const values = chains.flat().flatMap(t => [key(t, topicName(t)), key(t, fsAlias(topicName(t), t.metadata.uid))]);
  const count = (name: string) => context.resources.countByIndex(TOPIC_TYPE, { namespace: batch[0]!.metadata.namespace, name, values });
  const [names, aliases] = await Promise.all([count("aide.fs.childName"), count("aide.fs.alias")]);
  for (const chain of chains) {
    const segments = chain.map((t, i) => {
      const parent = chain[i - 1];
      return compactSegment(topicName(t), resourceRef(t), (name, alias) => {
        if (parent && (name === "notes" || (name === "README.md" && parent.status.summaryRevision))) return true;
        const k = key(t, name);
        return alias ? !!names[k] || (aliases[k] ?? 0) > 1 : (names[k] ?? 0) > 1;
      });
    });
    paths.set(chain.at(-1)!.metadata.uid, "/topics/" + segments.join("/"));
  }
  return paths;
}
export function registerWeave(context: PluginContext) {
  const policy = weavePolicy(context.instance.config.weave);
  if (!policy.enabled) return;
  // Review comments live outside the Topic index. Rotate bounded live pages so recently
  // reviewed old edges cannot hide later ones. Restarting at the first page is safe.
  let placementCursor = "", domainCursor = "";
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
      const domains = await context.resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, {
        limit: policy.maxDomains + 1, matchIndex: { name: "weaveRoot", value: "root" } });
      const aboveTarget = domains.items.length > policy.maxDomains;
      const now = Date.now();
      const remaining = Date.parse(initial.status.nextAt ?? "") - now;
      const pressureInterval = Math.min(30_000, policy.intervalMs);
      const cooldown = Date.parse(initial.status.lastRunAt ?? "") + pressureInterval - now;
      if (remaining > 0 && (!aboveTarget || cooldown > 0)) return { requeueAfterMs: aboveTarget ? Math.min(remaining, cooldown) : remaining };

      // Placement checks use the regular slot. Domain pressure can also use an earlier wake.
      const topics = new Map<string, TopicResource>();
      const bursts = new Map<string, string>();
      const pressures = new Map<string, CommentPressure>();
      const reviews = new Map<string, Comment>();
      if (!(remaining > 0)) {
        const due = await context.resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { limit: policy.batchSize,
          matchIndex: { name: "weavePlacementDue", value: "topic" }, consistency: "live", continue: placementCursor });
        placementCursor = due.metadata.continue;
        for (const t of due.items) {
          if (Date.parse(placementReviewDueAt(t)!) > now) {
            placementCursor = "";
            break;
          }
          // The Topic validator pins Default to Gate. No agent decision or receipt is needed.
          if (!t.spec.default) topics.set(t.metadata.uid, t);
        }
        for (const [uid, signal] of await workloadSignals(context.resources, now)) {
          const t = topics.get(uid) ?? await context.resources.get<TopicSpec, TopicStatus>(signal.ref);
          if (!t?.status.move || t.metadata.uid !== uid || t.spec.default || isDomainTopic(t)) continue;
          topics.set(uid, t);
          bursts.set(uid, signal.since);
        }
        const discussions = await recentDiscussions(context.resources, "Topic", now);
        const recent = new Map(discussions.map(thread => [thread.metadata.owner!.uid, thread.status.items]));
        for (const thread of discussions) {
          const ref = thread.metadata.owner!;
          if (topics.has(ref.uid)) continue;
          const t = await context.resources.get<TopicSpec, TopicStatus>(ref);
          if (t?.status.move && !t.spec.default && t.metadata.uid === ref.uid) topics.set(ref.uid, t);
        }
        for (const [uid, t] of topics) {
          const items = recent.get(uid) ?? (await readCommentFields(context.resources, uid)).comments ?? [];
          const lastReview = lastPlacementReview(t, items, now);
          if (lastReview) reviews.set(uid, lastReview);
          const since = t.status.move!.since;
          const feedback = items.filter(c => (!since || c.at >= since)
            && !(c.author.kind === "agent" && c.author.role === WEAVE_TYPE.kind));
          const pressure = commentPressure(feedback, lastReview?.at, "move", now);
          if (pressure) pressures.set(uid, pressure);
        }
      }
      const candidate = selectPlacement([...topics.values()], now, policy.reviewIntervalMs, pressures, reviews, bursts);
      let target = candidate && candidate.priority !== "low" ? candidate.topic : undefined;
      const pending: TopicResource[] = [];
      if (aboveTarget && (!target || initial.status.review?.kind === "placement")) {
        const page = !domains.metadata.continue && domains.items.length <= 40 ? domains
          : await context.resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, {
            limit: 40, matchIndex: { name: "weaveRoot", value: "root" }, consistency: "live", continue: domainCursor });
        domainCursor = page.metadata.continue;
        const changed: TopicResource[] = [];
        const overdue: TopicResource[] = [];
        for (const topic of page.items) {
          if (separationCoolingDown(topic, now)) continue;
          const uid = topic.metadata.uid;
          const last = topics.has(uid) ? reviews.get(uid)
            : lastPlacementReview(topic, (await readCommentFields(context.resources, uid)).comments ?? [], now);
          if (!last) pending.push(topic);
          else if (last.targetVersion !== candidateVersion(topic)) changed.push(topic);
          else if (Date.parse(last.at) + policy.reviewIntervalMs <= now) overdue.push(topic);
        }
        pending.push(...changed, ...overdue);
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
      // A source-only installation may never have needed a routing fallback.
      if (shouldRun && aboveTarget) {
        try { await ensureDefaultTopic(context.resources); }
        catch (error) {
          if (!String(error).includes("Resource capacity exhausted")) throw error;
          context.logger.warn("Weave continuing without Default at resource capacity", {
            attributes: { weaveUid: initial.metadata.uid, error: String(error) } });
        }
      }
      const batch = pending.slice(0, policy.batchSize);
      const summaries = new Map(await Promise.all(batch.map(async t => [t.metadata.uid, await readSummary(context.resources, t)] as const)));
      const paths = await candidatePaths(context, batch);
      const page = candidatePage(batch, policy.batchSize, t => summaries.get(t.metadata.uid), paths);
      const at = new Date().toISOString();
      // Extra domain scans must not keep pushing the regular placement scan into the future.
      const nextAt = remaining > 0 ? initial.status.nextAt! : new Date(now + policy.intervalMs).toISOString();
      const owner = await patchStatus(context.resources, initial, { nextAt,
        ...(shouldRun ? { lastRunAt: at, review } : {}) });
      if (shouldRun) {
        if (target) context.logger.info("Weave selected Topic for placement review", { attributes: {
          topicUid: target.metadata.uid, workload: !!candidate!.workload, priority: candidate!.priority, since: candidate!.since, commentCount: candidate!.comments?.count ?? 0 } });
        const fresh = await releasePreviousSession(context, execution, owner);
        const instruction = review.kind === "placement"
          ? "Read the selected Topic and its comments with read_node. Compare its current subject and responsibilities with related Topics in /topics, including peers under Gate. Check a redundant domain for dissolution. Keep it, move it directly under another domain, promote it to a domain, or group it with related Topics from other domains under a new common domain. Confirm an unchanged placement with keep_domain."
          : "The number of domains exceeds the soft target. Compare subjects across /topics, including domains outside this batch. Group related domains first. Consider Default if available for independent subjects needing little attention, or dissolve a redundant domain. Confirm independent domains that should stay.";
        const completed = await runInput(context, execution, fresh, "weave",
          { customType: "aide.topic-directory", details: { scope: review.kind, topicUids: page.items.map(t => t.uid) },
            content: instruction + "\n" + JSON.stringify({ review: review.kind, domainCount: domains.items.length, domainCountExact: !domains.metadata.continue,
              maxDomains: policy.maxDomains, ...(target && { ...(candidate!.workload && { trigger: "workload" }), priority: candidate!.priority, since: candidate!.since, comments: candidate!.comments }), pendingCount: pending.length, candidates: page.items }) });
        if (!completed) context.logger.warn("Weave batch interrupted; unreviewed candidates remain pending", {
          attributes: { offered: page.items.length } });
      }
      const untilScan = Math.max(1, Date.parse(nextAt) - Date.now());
      return { requeueAfterMs: target && aboveTarget ? Math.min(pressureInterval, untilScan) : untilScan };
    },
  });
}
