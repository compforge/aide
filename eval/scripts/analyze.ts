import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { usageRoles } from "../../plugins/personal/observation/usage-store.ts";
import { analyze, type Report } from "./trajectory.ts";

function render(report: Report) {
  const lines = [report.since + " ≤ t < " + report.until];
  for (const row of report.roles) {
    const { usage, durationMs } = row;
    lines.push("", row.role + "  " + usage.sessions + " sessions  " + usage.calls + " model calls");
    if (!usage.sessions) continue;
    lines.push("  tokens " + usage.total + " (usage " + usage.covered + "/" + usage.calls + ", auxiliary " + usage.auxiliaryTokens + ")",
      "  native " + row.matched + "/" + usage.calls + "  duration ms p50/p95 " + (durationMs.p50 ?? "?") + "/" + (durationMs.p95 ?? "?") + " (n=" + durationMs.count + ")",
      "  stop reasons " + JSON.stringify(row.stops) + "  tool rounds " + row.rounds);
    for (const [origin, data] of Object.entries(row.origins)) lines.push("  " + origin + "  " + data.calls + " calls  " + data.total + " tokens");
    if (row.splitSpecFailures?.sourceVersions) lines.push("  split_note invalid spec " + JSON.stringify(row.splitSpecFailures));
    if (row.stopAfterRoute) lines.push("  stop after route_input  " + row.stopAfterRoute.calls + " calls  " + row.stopAfterRoute.total + " tokens");
    if (Object.keys(row.decisions).length) lines.push("  topic decisions " + JSON.stringify(row.decisions));
    lines.push("  tools (success/failed/unknown)");
    for (const t of row.tools) {
      const failures = t.failed ? "  " + JSON.stringify(t.failures) : "";
      lines.push("    " + t.name + "  " + [t.succeeded, t.failed, t.unknown].join("/") + failures);
    }
    for (const [name, ref] of Object.entries(row.examples).slice(0, 5)) lines.push("  " + name + "  " + ref.session + "/" + ref.modelEntry);
    if (row.gaps.length || row.malformed) lines.push("  gaps " + row.gaps.length + " sessions, " + row.malformed + " malformed or ambiguous records");
  }
  lines.push("", "Input stages (retained receipts)");
  if (!report.stages) lines.push("  unavailable");
  for (const [name, s] of Object.entries(report.stages ?? {})) {
    lines.push("  " + name + "  completed " + s.completed + "/" + s.started + "  unconfirmed " + s.unconfirmed +
      "  cancelled " + s.cancelled + "  rejected " + s.rejected + "  p95 " + (s.durationMs.p95 ?? "?") + " ms");
  }
  return lines.join("\n");
}

const { values } = parseArgs({ options: {
  home: { type: "string" }, sessions: { type: "string" }, hours: { type: "string", default: "24" },
  until: { type: "string" }, role: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
} });
if (values.help) {
  console.log("bun eval/scripts/analyze.ts [--home AIDE_HOME] [--sessions PI_SESSIONS] [--hours 24] [--until ISO_DATE_WITH_ZONE] [--role " + usageRoles.join("|") + "] [--json]");
} else {
  const role = usageRoles.find(r => r === values.role);
  if (values.role !== undefined && !role) throw new Error("Unknown role. Use " + usageRoles.join(", "));
  const hours = Number(values.hours);
  const until = values.until === undefined ? Date.now() : Date.parse(values.until);
  const since = until - hours * 3600000;
  if (!Number.isSafeInteger(hours) || hours <= 0 || !Number.isFinite(new Date(since).getTime()) ||
      (values.until !== undefined && !/(Z|[+-]\d\d:\d\d)$/.test(values.until))) throw new Error("Expected positive whole hours and an ISO timestamp with time zone");
  const report = await analyze({ role, since, until, home: values.home ?? process.env.AIDE_HOME ?? join(homedir(), ".aide"),
    sessions: values.sessions ?? join(homedir(), ".pi/agent/sessions") });
  console.log(values.json ? JSON.stringify(report, null, 2) : render(report));
}
