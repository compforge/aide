import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { InputStatus, ProcessingReceipt } from "../../plugins/personal/input/model.ts";
import type { UsageRole } from "../../plugins/personal/observation/usage-store.ts";

export function distribution(values: number[]) {
  values.sort((a, b) => a - b);
  const percentile = (p: number) => values[Math.ceil(values.length * p) - 1] ?? null;
  return { count: values.length, p50: percentile(0.5), p95: percentile(0.95) };
}

type Receipt = NonNullable<InputStatus["route"]> | ProcessingReceipt;

class Stage {
  started = 0;
  completed = 0;
  cancelled = 0;
  rejected = 0;
  errors = 0;
  durations: number[] = [];
  examples: { inputUid: string; session: string }[] = [];

  add(uid: string, receipt: Receipt, session: string, start: number, until: number) {
    this.started++;
    const end = Date.parse(receipt.completedAt ?? "");
    if (end >= start && end < until) {
      const disposition = receipt.result && "disposition" in receipt.result ? receipt.result.disposition : undefined;
      if (disposition === "cancelled") this.cancelled++;
      else if (disposition === "rejected") this.rejected++;
      else {
        this.completed++;
        this.durations.push(end - start);
      }
      return;
    }
    if (receipt.lastError && Date.parse(receipt.errorAt ?? "") < until) this.errors++;
    if (this.examples.length < 3) this.examples.push({ inputUid: uid, session });
  }

  result() {
    return { started: this.started, completed: this.completed, cancelled: this.cancelled, rejected: this.rejected,
      unconfirmed: this.started - this.completed - this.cancelled - this.rejected, errors: this.errors,
      durationMs: distribution(this.durations), unconfirmedExamples: this.examples };
  }
}

/** @spec Count retained Input receipts per stage, never charge a shared Session to each Input.
 * @link eval/references/observation.md
 * @case tests/trajectory-eval.test.ts
 */
export function inputStages(path: string, since: number, until: number, role?: UsageRole) {
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, { readOnly: true });
  const stages = new Map<string, Stage>();
  const observe = (uid: string, name: string, receipt?: Receipt) => {
    const agent = receipt?.agent;
    if (!receipt || !agent?.sessionId || (role && agent.harness !== role)) return;
    const start = Date.parse(receipt.startedAt ?? "");
    if (!(start >= since && start < until)) return;
    const key = agent.harness + "." + name;
    const stage = stages.get(key) ?? new Stage();
    stage.add(uid, receipt, agent.sessionId, start, until);
    stages.set(key, stage);
  };
  try {
    const query = db.prepare("SELECT uid, data->'$.object.status' AS status FROM resources WHERE scope='personal' AND kind='aide.dev/Input'");
    for (const row of query.iterate()) {
      const status: InputStatus = JSON.parse(String(row.status));
      const uid = String(row.uid);
      observe(uid, "route", status.route);
      observe(uid, "assess", status.assess);
      for (const receipt of Object.values(status.handle ?? {})) observe(uid, "handle", receipt);
    }
    return Object.fromEntries([...stages].map(([key, stage]) => [key, stage.result()]));
  } finally { db.close(); }
}
