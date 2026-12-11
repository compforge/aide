import { moveStatusForWrite } from "../node/move.ts";
import { WorkNode, noteDirectories } from "../node/model.ts";
import { validateSummary } from "../note/summary.ts";
import { guardContext } from "../context-write.ts";
import { guardWork } from "../topic/work-guard.ts";
import type { ResourceDefinition } from "@compforge/aide-plugin";
import { WorkSpecSchema, TriggerSchema, validateTrigger } from "../work/model.ts";
import { RoutineStatusSchema } from "../work/agent-status.ts";
import { ROUTINE_TYPE, type RoutineSpec, type RoutineStatus } from "./model.ts";
export const RoutineDefinition: ResourceDefinition<RoutineSpec, RoutineStatus> = {
  fs: { directories: noteDirectories, open: r => new WorkNode(r) },
  retention: { releasedAt: () => undefined, references: () => [] },
  indexes: { liveTopic: r => r.metadata.deletionTimestamp ? [] : [r.status.move!.parentRef.uid], active: r => r.status.execution ? [r.status.move!.parentRef.uid] : [], topic: r => [r.status.move!.parentRef.uid], maintenance: r => !r.metadata.deletionTimestamp ? [r.status.move!.parentRef.uid] : [] },
  type: ROUTINE_TYPE, statusForWrite: moveStatusForWrite, indexVersion: 3, schema: { spec: WorkSpecSchema.extend({ trigger: TriggerSchema }), status: RoutineStatusSchema },
  validator: { create: (r, c) => { validateSummary(r, c); guardWork(r, c); validateTrigger("routine", r.spec.trigger, new Date()); }, update: (p, r, c) => { guardContext(p, r, c); guardWork(r, c, p); validateTrigger("routine", r.spec.trigger, new Date()); } },
};
