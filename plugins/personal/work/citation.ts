import { digest } from "../identity.ts";
import type { OngoingResource } from "../ongoing/model.ts";
import type { WorkResource } from "./resources.ts";
import { workPhase } from "./status.ts";

/** @spec A report or outcome can change without a new generation. Only business evidence versions a Work citation. */
export function delegatedCitation(r: WorkResource) {
  const s = r.status;
  const { title, instruction, sourceUid, parentRef, ...rest } = r.spec;
  const current = r.status.move?.parentRef ?? parentRef;
  const spec = parentRef ? { ...r.spec, parentRef: current } : { title, instruction, sourceUid, parentRef: current, ...rest };
  const version = digest([spec, workPhase(r), s.lastReport, s.completion, s.lastOccurrence, s.waiting, s.recovery, s.recoveryNotice, s.nextTriggerAt]);
  return { kind: r.kind === "Task" ? "Task" as const : "Routine" as const, uid: r.metadata.uid, version };
}
export function ongoingCitation(r: OngoingResource) {
  const { parentRef, ...rest } = r.spec;
  const spec = { parentRef: r.status.move?.parentRef ?? parentRef, ...rest };
  return { kind: "Ongoing" as const, uid: r.metadata.uid, version: digest([spec, r.status.progress, r.status.closure, r.status.nextCheckAt]) };
}
