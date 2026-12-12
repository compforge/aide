import type { ResourceReader } from "@compforge/aide-plugin";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";

export const activityWindowMs = 24 * 3600_000;

/** @spec A burst is a reason to compare responsibilities, never permission to split.
 * @why Only the eighth newest arrival matters. A move or a later keep receipt consumes the signal.
 * @link docs/personal/weave.md#扫描与触发
 * @case tests/weave.test.ts
 */
export async function workloadSignals(resources: ResourceReader, now: number) {
  const page = await resources.page<InputSpec, InputStatus>(INPUT_TYPE, {
    matchIndex: { name: "weaveActivity", value: "business" }, limit: 32, direction: "desc" });
  const counts = new Map<string, number>();
  const signals = new Map<string, { ref: NonNullable<InputStatus["topic"]>; since: string }>();
  for (const input of page.items) {
    const at = input.metadata.creationTimestamp;
    if (Date.parse(at) < now - activityWindowMs) break;
    const ref = input.status.topic!;
    const count = (counts.get(ref.uid) ?? 0) + 1;
    counts.set(ref.uid, count);
    if (count === 8) signals.set(ref.uid, { ref, since: at });
  }
  return signals;
}
