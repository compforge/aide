import { digest } from "../identity.ts";
import type { OngoingResource } from "../ongoing/model.ts";
import type { WorkResource } from "./resources.ts";
import { workPhase } from "./status.ts";

/** @spec A report or outcome can change without a new generation. Only business evidence versions a Work citation. */
export function delegatedCitation(r: WorkResource) {
  const s = r.status;
  const version = digest([r.spec, workPhase(r), s.lastReport, s.completion, s.lastOccurrence, s.waiting, s.recovery, s.recoveryNotice, s.nextTriggerAt]);
  return { kind: r.kind === "Task" ? "Task" as const : "Routine" as const, uid: r.metadata.uid, version };
}
export function ongoingCitation(r: OngoingResource) {
  return { kind: "Ongoing" as const, uid: r.metadata.uid, version: digest([r.spec, r.status.progress, r.status.closure, r.status.nextCheckAt]) };
}
