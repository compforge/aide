import { join } from "node:path";
import { UsageStore, usageCall, usageRoles, type UsageRole } from "../../plugins/personal/observation/usage-store.ts";
import { UsageGroup } from "../../plugins/personal/observation/usage.ts";
import { EvidenceGap, readSession, sessionFiles, type Selection, type Response } from "./native.ts";
import { distribution, inputStages } from "./receipts.ts";

function group<T>(map: Map<string, T>, key: string, make: () => T) {
  const value = map.get(key) ?? make();
  map.set(key, value);
  return value;
}

class Role {
  usage = new UsageGroup();
  origins = new Map<string, UsageGroup>();
  models = new Map<string, UsageGroup>();
  tools = new Map<string, { proposed: number; succeeded: number; failed: number }>();
  failures = new Map<string, Map<string, number>>();
  decisions = new Map<string, number>();
  stops = new Map<string, number>();
  durations: number[] = [];
  afterRoute = new UsageGroup();
  splitFailures = new Map<string, number>();
  rounds = 0;
  matched = 0;
  malformed = 0;
  gaps: { session: string; reason: string }[] = [];
  examples = new Map<string, { session: string; modelEntry: string; resultEntry?: string }>();
  expensive: { session: string; modelEntry: string; tokens: number }[] = [];

  add(session: string, response: Response) {
    const { call, stop, tools, durationMs } = response;
    this.matched++;
    this.stops.set(stop, (this.stops.get(stop) ?? 0) + 1);
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) this.durations.push(durationMs);
    if (tools.length) this.rounds++;
    const ref = { session, modelEntry: call.id };
    if (call.tokens) {
      const tokens = Object.values(call.tokens).reduce((sum, n) => sum + n, 0);
      this.expensive.push({ ...ref, tokens });
      this.expensive.sort((a, b) => b.tokens - a.tokens);
      this.expensive.length = Math.min(3, this.expensive.length);
    }
    if (response.afterRoute) {
      this.afterRoute.add(session, call);
      this.examples.set("stopAfterRoute", { ...ref, resultEntry: response.afterRoute });
    }
    if (stop === "error" || stop === "aborted" || stop === "length") this.examples.set(stop, ref);
    for (const tool of tools) {
      const counts = group(this.tools, tool.name, () => ({ proposed: 0, succeeded: 0, failed: 0 }));
      counts.proposed++;
      if (tool.failed === false) counts.succeeded++;
      else if (tool.failed === true) {
        counts.failed++;
        const kind = tool.failure ?? "other";
        if (tool.splitSource && kind === "invalidSpec") {
          this.splitFailures.set(tool.splitSource, (this.splitFailures.get(tool.splitSource) ?? 0) + 1);
        }
        const failures = group(this.failures, tool.name, () => new Map<string, number>());
        failures.set(kind, (failures.get(kind) ?? 0) + 1);
        this.examples.set("failed:" + tool.name + ":" + kind, { ...ref, resultEntry: tool.result });
      } else this.examples.set("unknown:" + tool.name, ref);
      for (const action of tool.decisions ?? []) {
        this.decisions.set(action, (this.decisions.get(action) ?? 0) + 1);
        this.examples.set(action, { ...ref, resultEntry: tool.result });
      }
    }
  }

  result(role: UsageRole) {
    const breakdown = (map: Map<string, UsageGroup>) => Object.fromEntries([...map].map(([key, value]) => [key, value.result()]));
    const tools = [...this.tools].map(([name, t]) => ({ name, ...t, unknown: t.proposed - t.failed - t.succeeded,
      failures: Object.fromEntries(this.failures.get(name) ?? []) }))
      .sort((a, b) => b.failed - a.failed || b.proposed - a.proposed);
    return { role, usage: this.usage.result(), models: breakdown(this.models), origins: breakdown(this.origins),
      matched: this.matched, durationMs: distribution(this.durations), stops: Object.fromEntries(this.stops),
      rounds: this.rounds, tools, decisions: Object.fromEntries(this.decisions),
      splitSpecFailures: role === "chief" ? { sourceVersions: this.splitFailures.size,
        repeatedVersions: [...this.splitFailures.values()].filter(n => n > 1).length,
        maxAttempts: [...this.splitFailures.values()].reduce((max, n) => Math.max(max, n), 0) } : undefined,
      stopAfterRoute: role === "route" ? this.afterRoute.result() : undefined,
      examples: Object.fromEntries(this.examples), expensive: this.expensive, malformed: this.malformed, gaps: this.gaps };
  }
}

export interface Options {
  home: string;
  sessions: string;
  since: number;
  until: number;
  role?: UsageRole;
}

export async function analyze({ home, sessions, since, until, role }: Options) {
  const roles = new Map<UsageRole, Role>();
  for (const name of usageRoles) if (name === role || (!role && name !== "gate")) roles.set(name, new Role());
  const selected = new Map<string, Selection>();
  const store = new UsageStore(join(home, "usage.sqlite"), true);
  try {
    // UsageStore takes inclusive bounds. Adjacent reports partition the same recorded calls.
    for (const row of store.calls(since, until - 1, { role })) {
      const call = usageCall(row);
      const stats = roles.get(row.role) ?? new Role();
      roles.set(row.role, stats);
      stats.usage.add(row.session, call);
      group(stats.models, call.provider + "/" + call.model, () => new UsageGroup()).add(row.session, call);
      if (row.role === "chief") group(stats.origins, call.origin ?? "unknown", () => new UsageGroup()).add(row.session, call);
      if (call.auxiliary) continue;
      const selection = group(selected, row.session, () => ({ role: row.role, session: row.session, calls: new Map() }));
      if (selection.role !== row.role) throw new Error("Conflicting roles for the same Pi session");
      selection.calls.set(call.id, call);
    }
  } finally { store.close(); }

  const files = await sessionFiles(sessions);
  for (const [session, selection] of selected) {
    const stats = roles.get(selection.role)!;
    const path = files.get(session);
    if (!path) {
      stats.gaps.push({ session, reason: path === null ? "ambiguous file" : "missing file" });
      continue;
    }
    let native;
    try { native = await readSession(path, selection, until); }
    catch (error) {
      if (!(error instanceof EvidenceGap) && !(error instanceof Error && "code" in error)) throw error;
      stats.gaps.push({ session, reason: error instanceof EvidenceGap ? error.message : "unreadable session" });
      continue;
    }
    stats.malformed += native.malformed;
    for (const response of native.responses.values()) stats.add(session, response);
    const missing = selection.calls.size - native.responses.size;
    if (missing) stats.gaps.push({ session, reason: missing + " unmatched model entries" });
  }
  return { since: new Date(since).toISOString(), until: new Date(until).toISOString(),
    roles: [...roles].map(([name, stats]) => stats.result(name)),
    stages: inputStages(join(home, "resources.sqlite"), since, until, role) };
}

export type Report = Awaited<ReturnType<typeof analyze>>;
