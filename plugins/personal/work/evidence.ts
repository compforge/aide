import { workPhase } from "./status.ts";
import type { PluginResourceStore } from "../../../src/host/plugin/resource/store.ts";
import { ONGOING_TYPE, type OngoingSpec, type OngoingStatus } from "../ongoing/model.ts";
import { DELEGATED_WORK_TYPES, type WorkSpec } from "./resources.ts";
import type { WorkAgentStatus } from "./agent-status.ts";
import { delegatedCitation, ongoingCitation } from "./citation.ts";

export function workEvidence(store: PluginResourceStore, kind: string, uid: string) {
  if (kind === ONGOING_TYPE.kind) {
    const r = store.storage.getByUid<OngoingSpec, OngoingStatus>(store.scope, ONGOING_TYPE, uid);
    if (!r || r.metadata.deletionTimestamp) return;
    return { ...ONGOING_TYPE, ...ongoingCitation(r), title: r.spec.title, text: [r.status.closure ? "closed" : "open", r.status.closure?.outcome, r.status.progress, r.spec.question].filter(Boolean).join("\n\n") };
  }
  const type = DELEGATED_WORK_TYPES.find(t => t.kind === kind);
  if (!type) return;
  const r = store.storage.getByUid<WorkSpec, WorkAgentStatus>(store.scope, type, uid);
  if (!r || r.metadata.deletionTimestamp) return;
  return { ...type, ...delegatedCitation(r), title: r.spec.title, text: [...new Set([workPhase(r), r.spec.instruction, r.status.waiting?.question, r.status.lastReport?.text, r.status.completion?.text ?? r.status.lastOccurrence?.text])].filter(Boolean).join("\n\n") };
}
