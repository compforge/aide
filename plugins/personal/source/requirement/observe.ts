import { workInputClassification } from "../../disclosure.ts";
import { patchStatus } from "../../status.ts";
import { InputAttention } from "../../input/model.ts";
import type { TopicLocator } from "../../topic/locator.ts";
import { type ConnectorClient, type PluginContext, type RequirementAccount, type RequirementIdentity, type RequirementSummary, type Resource } from "@compforge/aide-plugin";
import { bindSourceInput, type SourceInput } from "../input.ts";
import { isDeepStrictEqual } from "node:util";
import { requirementAddress } from "../../../../connectors/requirements/address.ts";
import { Persons } from "../../person/service.ts";
import type { Me } from "../../person/model.ts";
import { observeRequirementPeople } from "../../person/requirements.ts";
import { relationToPerson } from "../../person/relation.ts";
import { SOURCES } from "../definition.ts";
import { type Watch } from "./config.ts";
import { INPUT_TYPE } from "../../input/model.ts";
import { digest } from "../../identity.ts";
import { SOURCE_TYPE } from "./definition.ts";
import type { RequirementSourceStatus, TrackedRequirement } from "./state.ts";
export { SOURCE_TYPE } from "./definition.ts";
export type { RequirementSourceStatus } from "./state.ts";
type Context = Pick<PluginContext, "resources" | "logger">;
type Source = Resource<Watch, RequirementSourceStatus>;
const keyOf = (item: RequirementIdentity) => JSON.stringify([item.category, item.id]);
const identityOf = ({ source, category, id }: RequirementIdentity): RequirementIdentity => ({ source, category, id });
const finished = (item: RequirementSummary) => item.state === "completed" || item.state === "closed";
const iso = (n: number) => new Date(n).toISOString();
const detailIntervalMs = 30 * 60_000;
const continuationMs = 1_000;

function nextDetailCheck(key: string, after: number): string {
  // A stable slot keeps entries onboarded together from polling together.
  const slot = Number.parseInt(digest(key).slice(0, 8), 16) % detailIntervalMs;
  const delay = (slot - after % detailIntervalMs + detailIntervalMs) % detailIntervalMs;
  return iso(after + (delay || detailIntervalMs));
}

function discoveryDueAt(status: RequirementSourceStatus, intervalMs: number): number {
  return status.scan || !status.scannedThrough ? 0 : Date.parse(status.scannedThrough) + intervalMs;
}

function commentDueAt(entry: TrackedRequirement, intervalMs: number): number {
  return entry.window || entry.retiring ? 0 : Date.parse(entry.commentsThrough) + intervalMs;
}

function nextPollDelay(status: RequirementSourceStatus, intervalMs: number, now: number): number {
  if (status.error) return intervalMs;
  let due = status.pending ? 0 : discoveryDueAt(status, intervalMs);
  for (const entry of Object.values(status.tracked ?? {})) {
    due = Math.min(due, commentDueAt(entry, intervalMs));
    if (!entry.retiring) due = Math.min(due, entry.nextDetailCheckAt ? Date.parse(entry.nextDetailCheckAt) : 0);
  }
  return Math.max(continuationMs, due - now);
}

/**
 * @spec Freeze each page and Input plan before publishing. Only persisted Inputs advance observation state.
 * @spec A monotonic observation sequence preserves repeated A-B-A-B transitions; retries reuse the frozen plan.
 * @spec Comments have their own cadence and windows. Discovery and detail checks do not advance their watermark.
 * @spec A list entry triggers a detail refresh. Absence from the assignee filter is checked by a staggered detail audit.
 * @case tests/requirement-source.test.ts
 * @link docs/connector/requirements.md
 */
class RequirementObservation implements TopicLocator<RequirementIdentity> {
  locate(_identity: RequirementIdentity) { return { selector: { kind: "key" as const, key: this.resource.spec.topicKey } }; }
  private readonly persons: Persons;
  private account!: RequirementAccount;
  private me: Me = { identities: [] };
  private readonly providerCalls = { list: 0, getFromList: 0, getForAudit: 0, comments: 0 };
  private readonly now: string;
  constructor(private readonly context: Context, private resource: Source, private readonly connectors: ConnectorClient, private readonly clock: () => number) {
    this.now = iso(clock());
    this.persons = new Persons(context.resources, { identities: [] });
  }
  private get tracked() { return this.resource.status.tracked ?? {}; }
  private async save(patch: Partial<RequirementSourceStatus>) {
    const latest = await this.context.resources.get<Watch, RequirementSourceStatus>({ ...SOURCE_TYPE, ...this.resource.metadata });
    if (!latest || latest.metadata.deletionTimestamp || latest.metadata.uid !== this.resource.metadata.uid || !isDeepStrictEqual(latest.spec, this.resource.spec)) throw new Error("Requirement Source changed during observation");
    this.resource = await patchStatus(this.context.resources, latest, patch);
  }
  private async setEntry(key: string, entry?: TrackedRequirement) {
    const tracked = { ...this.tracked };
    if (entry) tracked[key] = entry; else delete tracked[key];
    await this.save({ tracked });
  }
  private async deliver() {
    const plan = this.resource.status.pending;
    if (!plan) return;
    if (!await this.context.resources.get({ ...INPUT_TYPE, namespace: "v1", name: plan.name })) {
      await bindSourceInput(SOURCES.requirements, this.resource, this.context.resources)(plan.name, plan.spec);
    }
    await this.save({ tracked: { ...this.tracked, [plan.key]: plan.entry }, pending: null });
  }
  private async publish(key: string, entry: TrackedRequirement, spec: SourceInput) {
    const sequence = (this.resource.status.sequence ?? 0) + 1;
    const name = digest([this.resource.metadata.uid, this.account.scope, sequence]);
    await this.save({ sequence, pending: { name, spec: { ...workInputClassification(this.resource.spec), ...spec, text: spec.text.slice(0, 32_000) || "需求评论（无文本）" }, key, entry } });
    await this.deliver();
  }
  private relation(author?: string, recipients: readonly string[] = []) {
    const identity = (id: string) => ({ provider: this.account.provider, scope: this.account.scope, id });
    const observer = this.me.identities.find((i) => i.provider === this.account.provider && i.scope === this.account.scope && this.resource.spec.userKeys.includes(i.id));
    return relationToPerson(this.me, { ...(author ? { author: identity(author) } : {}), recipients: recipients.map(identity), observer });
  }
  private base(identity: RequirementIdentity): SourceInput {
    return { topicKey: this.locate(identity).selector.key, source: requirementAddress(identity, this.account.scope), text: "", attention: InputAttention.Normal };
  }
  private async refreshDetail(identity: RequirementIdentity, listFingerprint?: string) {
    const key = keyOf(identity), previous = this.tracked[key];
    this.providerCalls[listFingerprint ? "getFromList" : "getForAudit"]++;
    const item = await this.connectors.requirements.get(identity);
    const observedAt = this.clock();
    if (!previous && finished(item)) return;
    const assigned = item.assignees?.some((p) => this.resource.spec.userKeys.includes(p.key));
    if (!previous && assigned === false) return;
    const fingerprint = digest([item.title, item.state, item.assignees, item.description]);
    const retiring = finished(item) || assigned === false;
    const entry: TrackedRequirement = { ...(previous ?? { identity: identityOf(item), baselineAt: iso(observedAt), commentsThrough: iso(observedAt), recent: {} }),
      fingerprint, retiring, nextDetailCheckAt: nextDetailCheck(key, observedAt),
      ...(retiring && { retireAfter: iso(observedAt) }), ...(listFingerprint && { listFingerprint }) };
    if (previous?.fingerprint === fingerprint && previous.retiring === retiring) {
      await this.setEntry(key, entry);
      return;
    }
    await observeRequirementPeople(this.persons, this.account, item.assignees ?? []);
    const relation = this.relation();
    await this.publish(key, entry, { ...this.base(item), ...(relation ? { relation } : {}), addressObservation: { name: item.title.trim() || `${item.category} #${item.id}` }, text: `需求 ${item.id}：${item.title}\n状态：${item.state}`,
      observation: { kind: previous ? "requirement.changed" : "requirement.discovered", requirement: item, ...(previous ? { previousFingerprint: previous.fingerprint } : {}) } });
  }
  private async discover() {
    let scan = this.resource.status.scan;
    if (!scan) {
      scan = { ...(this.resource.status.scannedThrough ? { start: iso(Date.parse(this.resource.status.scannedThrough) - 60_000) } : {}), end: this.now };
      await this.save({ scan });
    }
    if (!scan.page) {
      try {
        this.providerCalls.list++;
        const page = await this.connectors.requirements.list(this.resource.spec.source, { assigneeUserKeys: this.resource.spec.userKeys,
          updatedAfter: scan.start, updatedBefore: scan.end, cursor: scan.cursor });
        scan = { ...scan, page };
      } catch (error) {
        // Provider query sessions can expire across restarts. Replay the fixed window without advancing it.
        if (scan.cursor) await this.save({ scan: { ...(scan.start ? { start: scan.start } : {}), end: scan.end } });
        throw error;
      }
      await this.save({ scan });
    }
    for (const item of scan.page!.items) {
      const entry = this.tracked[keyOf(item)];
      if (entry?.retiring || (!entry && finished(item))) continue;
      const assigneeKeys = item.assignees?.map(user => user.key).sort();
      const listFingerprint = digest([item.updatedAt, item.title, item.state, assigneeKeys]);
      if (entry?.listFingerprint !== listFingerprint) await this.refreshDetail(item, listFingerprint);
    }
    if (scan.page!.nextCursor) {
      if (scan.page!.nextCursor === scan.cursor) throw new Error("Requirement pagination did not advance");
      await this.save({ scan: { ...(scan.start ? { start: scan.start } : {}), end: scan.end, cursor: scan.page!.nextCursor } });
    } else await this.save({ scannedThrough: scan.end, scan: null });
  }
  private async comments(key: string) {
    let entry = this.tracked[key]!;
    if (!entry.window) {
      entry = { ...entry, window: { start: iso(Date.parse(entry.commentsThrough) - 60_000), end: entry.retireAfter ?? this.now } };
      await this.setEntry(key, entry);
    }
    let window = entry.window!;
    if (!window.page) {
      this.providerCalls.comments++;
      const page = await this.connectors.requirements.comments(entry.identity, { start: window.start, end: window.end, cursor: window.cursor });
      window = { ...window, page }; entry = { ...entry, window }; await this.setEntry(key, entry);
    }
    for (const comment of window.page!.items) {
      entry = this.tracked[key]!;
      // First discovery establishes a baseline; overlap only deduplicates later observations.
      if (Date.parse(comment.createdAt) < Date.parse(window.start) || Date.parse(comment.createdAt) > Date.parse(window.end)) continue;
      const fingerprint = digest([comment.text, comment.updatedAt]);
      if (entry.recent[comment.id]?.fingerprint === fingerprint) continue;
      const next = { ...entry, recent: { ...entry.recent, [comment.id]: { fingerprint, at: comment.createdAt } } };
      if (comment.ownOutput || Date.parse(comment.createdAt) < Date.parse(entry.baselineAt)) {
        await this.setEntry(key, next); continue;
      }
      const people = await observeRequirementPeople(this.persons, this.account, [...(comment.author ? [comment.author] : []), ...comment.mentions ?? []]);
      const relation = this.relation(comment.author?.key, comment.mentions?.map((p) => p.key));
      await this.publish(key, next, { ...this.base(entry.identity), text: comment.text,
        ...(comment.author ? { sender: people.get(comment.author.key) } : {}), ...(relation ? { relation } : {}),
        observation: { kind: "requirement.comment", requirement: entry.identity, comment } });
    }
    entry = this.tracked[key]!;
    if (window.page!.nextCursor) {
      if (window.page!.nextCursor === window.cursor) throw new Error("Comment pagination did not advance");
      await this.setEntry(key, { ...entry, window: { start: window.start, end: window.end, cursor: window.page!.nextCursor } });
    } else if (entry.retiring && Date.parse(window.end) >= Date.parse(entry.retireAfter ?? window.end)) await this.setEntry(key);
    else {
      const { window: _, ...rest } = entry;
      await this.setEntry(key, { ...rest, commentsThrough: window.end,
        recent: Object.fromEntries(Object.entries(entry.recent).filter(([, value]) => Date.parse(value.at) >= Date.parse(window.end) - 60_000)) });
    }
  }
  async run() {
    await this.deliver();
    this.account = await this.connectors.requirements.identity(this.resource.spec.source);
    this.me = { identities: this.resource.spec.me ? [{ provider: this.account.provider, scope: this.account.scope, id: this.resource.spec.me.userKey }] : [] };
    if (this.resource.status.scope !== this.account.scope) await this.save({ scope: this.account.scope, tracked: {}, scan: null, scannedThrough: null });
    const now = Date.parse(this.now);
    const failures: string[] = [];
    if (discoveryDueAt(this.resource.status, this.resource.spec.intervalMs) <= now) {
      try { await this.discover(); }
      catch (error) { if (this.resource.status.pending) throw error; failures.push(String(error)); }
    }
    // Seed existing checkpoints without relisting history or issuing a burst of detail calls on upgrade.
    const tracked = this.tracked;
    const unscheduled = Object.entries(tracked).filter(([, entry]) => !entry.retiring && !entry.nextDetailCheckAt);
    if (unscheduled.length) {
      await this.save({ tracked: { ...tracked, ...Object.fromEntries(unscheduled.map(([key, entry]) =>
        [key, { ...entry, nextDetailCheckAt: nextDetailCheck(key, now) }])) } });
    }
    for (const [key, entry] of Object.entries(this.tracked)) {
      if (!entry.retiring && entry.nextDetailCheckAt && Date.parse(entry.nextDetailCheckAt) <= now) {
        try { await this.refreshDetail(entry.identity); }
        catch (error) {
          if (this.resource.status.pending) throw error;
          failures.push(key + " details: " + String(error));
        }
      }
      if (commentDueAt(this.tracked[key]!, this.resource.spec.intervalMs) <= now) {
        try { await this.comments(key); }
        catch (error) {
          if (this.resource.status.pending) throw error;
          failures.push(key + " comments: " + String(error));
        }
      }
    }
    if (failures.length) throw new Error(`Requirement observation incomplete: ${failures.join("; ")}`);
    await this.save({ lastObservedAt: this.now, error: null });
    this.context.logger.info("Requirement observation completed", { attributes: { watchId: this.resource.spec.id, tracked: Object.keys(this.tracked).length,
      scanPending: Boolean(this.resource.status.scan), ...this.providerCalls } });
  }
}
export async function observeRequirements(context: Context, resource: Source, connectors: ConnectorClient, clock: () => number = Date.now): Promise<void> {
  await new RequirementObservation(context, resource, connectors, clock).run();
}
export function registerSources(context: PluginContext): void {
  const watches = (context.instance.config.watches ?? []) as Watch[];
  if (!watches.length) return;
  context.controllers.register<Watch, RequirementSourceStatus>({ resourceType: SOURCE_TYPE,
    sources: [{ type: "resource", sourceId: "configured-requirements", async start(source) {
      for (const watch of watches) await source.emit({ name: digest(watch), spec: watch });
    } }],
    async reconcile(execution, resource) {
      if (resource.metadata.deletionTimestamp) return;
      const configured = watches.find((item) => item.id === resource.spec.id);
      if (!configured || !isDeepStrictEqual(configured, resource.spec)) return;
      try { await observeRequirements(context, resource, execution.verbs.connectors({ timeoutMs: 60_000 })); }
      catch (error) {
        context.logger.error("Requirement observation failed; checkpoint retained", { error, attributes: { watchId: resource.spec.id } });
        const current = await context.resources.get<Watch, RequirementSourceStatus>({ ...SOURCE_TYPE, ...resource.metadata });
        if (current) await patchStatus(context.resources, current, { error: error instanceof Error ? error.message : String(error) });
      }
      const latest = await context.resources.get<Watch, RequirementSourceStatus>({ ...SOURCE_TYPE, ...resource.metadata });
      if (latest) return { requeueAfterMs: nextPollDelay(latest.status, resource.spec.intervalMs, Date.now()) };
    },
  });
}
