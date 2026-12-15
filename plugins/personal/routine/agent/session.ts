import { commentTool } from "../../node/tools.ts";
import { commentFields } from "../../node/comment.ts";
import { delegatedCitation } from "../../work/citation.ts";
import { snapshotResult } from "../../messages.ts";
import { noteDirectory } from "../../note/directory.ts";
import { isRootTopic } from "../../topic/boundary.ts";
import { gateReadTools } from "../../topic/global-read-tools.ts";
import { Addresses } from "../../address/service.ts";
import { addressReadTools } from "../../address/tools.ts";
import { ownerSummary, summaryText, summaryReference } from "../../note/summary.ts";
import { contentVersion } from "../../context-write.ts";
import { workContextTools } from "../../work/context.ts";
import { sayTool } from "../../output/tool.ts";
import { identityBackground } from "../../execution/agent/identity.ts";
import type { Persons } from "../../person/service.ts";
import { contextPage, relatedWork } from "../../background.ts";
import { Background } from "../background.ts";
import type { Logger } from "pino";
import { Type, type TSchema } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PiConfig } from "../../../../src/host/harness/pi/config.ts";
import type { PiSessionFactory } from "../../../../src/host/harness/pi/adapter.ts";
import type { ExecutionScope } from "../../../../src/protocol/verbs.ts";
import type { Manager } from "../../../../src/host/plugin/manager.ts";
import type { Store } from "../../work/store.ts";
import { createRoutineAgent } from "./agent.ts";
import { reportWorkTool } from "../../work/agent/report.ts";
import { ROUTINE_TYPE, type RoutineSpec, type RoutineStatus } from "../model.ts";
import { inputPrinter } from "../../input/printer.ts";
import { say } from "../../output/action.ts";
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} });
const tool = <T extends TSchema>(definition: ToolDefinition<T>): ToolDefinition<T> => definition;
/** Host binds scope; the model never supplies Routine or Topic identity. */
export function routineSession(scope: ExecutionScope, config: PiConfig, store: Store, plugins: Manager, log: Logger, persons?: Persons): PiSessionFactory {
  const ref = scope.resourceRef;
  if (scope.pluginInstanceId !== "personal" || ref?.kind !== ROUTINE_TYPE.kind || ref.apiVersion !== ROUTINE_TYPE.apiVersion || !ref.uid) throw new Error("Routine requires its owning resource scope");
  return async options => {
    const current = () => {
      const routine = store.resources.get<RoutineSpec, RoutineStatus>(ROUTINE_TYPE, ref.name, ref.namespace);
      if (routine.metadata.uid !== ref.uid || routine.metadata.deletionTimestamp || !routine.status.execution) throw new Error("Routine execution is no longer active");
      plugins.executionVerbs(routine.status.execution.id, { topicId: store.topicId(routine.status.move!.parentRef), routineId: routine.metadata.name });
      return routine;
    };
    const verbs = () => { const routine = current(); return plugins.executionVerbs(routine.status.execution!.id, { topicId: store.topicId(routine.status.move!.parentRef), routineId: routine.metadata.name }); };
    const tools: ToolDefinition[] = [
      ...addressReadTools(new Addresses(store.resources.storage.home), current, ref => store.topics.outputStore.deliveryCapability(ref)),
      commentTool(store, current, "routine"),
      ...workContextTools("routine", plugins.resourceClient("personal"), current, log, store.notePolicy),
      tool({ name: "list_work", label: "List related work", description: "Page through this Topic's Task, Routine and Ongoing summaries; does not delegate or resume work.",
        parameters: Type.Object({ offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
        async execute(_id, { offset = 0 }) { return result(contextPage(relatedWork(store, store.topicId(current().status.move!.parentRef)), offset)); } }),
      tool({ name: "read_routine", label: "Read routine", description: "Read this Routine's objective, state, latest handling report, long-lived summary and Note directory. Use read_note for complete bodies.", parameters: Type.Object({}),
        async execute() { const r = current(); return snapshotResult({ kind: "routine", uid: r.metadata.uid, version: contentVersion(r) }, { ...r, ...commentFields(store.resources, r.metadata.uid), citation: delegatedCitation(r), summaryText: summaryText(store.resources, r), summaryNote: summaryReference(store.resources, r), version: contentVersion(r), notes: noteDirectory(store.resources.storage, r.metadata.uid) }); } }),
      tool({ name: "read_topic", label: "Read topic", description: "Read the owning Topic as context, not additional authority.", parameters: Type.Object({}),
        async execute() { const c = store.topics.resource(store.topicId(current().status.move!.parentRef)); return c ? snapshotResult({ kind: "topic", uid: c.metadata.uid }, { ...c.spec, uid: c.metadata.uid, ...commentFields(store.resources, c.metadata.uid), ...ownerSummary(store.resources, c), notes: noteDirectory(store.resources.storage, c.metadata.uid) }) : result(null); } }),
      tool({ name: "read_input", label: "Read input", description: "List pending assigned inputs, or page through one assigned input. Failed attempts need effect inspection.",
        parameters: Type.Object({ inputId: Type.Optional(Type.String()), offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
        async execute(_id, { inputId, offset = 0 }) {
          const routine = current(), storeInputs = store.topics.inputStore;
          if (!inputId) { const all = storeInputs.query("handlePending", routine.metadata.uid); return result({ inputs: all.slice(offset, offset + 20).map(i => ({ inputId: i.metadata.name, handling: i.status.handle![routine.metadata.uid] })), nextOffset: offset + 20 < all.length ? offset + 20 : null }); }
          const input = storeInputs.get(inputId);
          if (!input?.status.handle?.[routine.metadata.uid]) throw new Error("Input is not assigned to this Routine");
          const text = inputPrinter.describe(input);
          return result({ inputId, uid: input.metadata.uid, ...commentFields(store.resources, input.metadata.uid, offset), handling: input.status.handle[routine.metadata.uid], text: text.slice(offset, offset + 8000), nextOffset: offset + 8000 < text.length ? offset + 8000 : null });
        } }),
      sayTool((id, input) => say(verbs(), { ...input, idempotencyKey: id })),
      reportWorkTool(plugins.resourceClient("personal"), current, log),
    ];
    // A Gate Routine can consult multiple domains when carrying out its global mandate.
    if (isRootTopic(store.topics.byRef(current().status.move!.parentRef))) {
      const reads = gateReadTools(store, current), names = new Set(reads.map(t => t.name));
      tools.splice(0, tools.length, ...tools.filter(t => !names.has(t.name)), ...reads);
    }
    return createRoutineAgent({ ...options, config, owner: { ...ref, uid: ref.uid! }, tools, background: identityBackground(persons, () => new Background(store, current())) });
  };
}
