import { inWorkWindow } from "../../topic/activity.ts";
import { confirmCuratedNotes, type NoteConfirmation } from "../../note/confirm.ts";
import { bindInputDelivery, recordDelivery } from "../delivery.ts";
import { readOngoing } from "../../ongoing/service.ts";
import { BATCH_TYPE, type BatchSpec, type BatchStatus } from "../../batch/model.ts";
import { chiefPreviews } from "../inputs.ts";
import { resourceRef } from "../../input/state.ts";
import { rootContext } from "../../gate/world.ts";
import { isGateTopic, isProcessingRoot } from "../../topic/boundary.ts";
import type { MailSender } from "../../stream/sender.ts";
import { Addresses } from "../../address/service.ts";
import { addressReadTools } from "../../address/tools.ts";
import { SummaryOwnerSchema } from "../../input/review.ts";
import { readNote } from "../../note/service.ts";
import { topicTools } from "./topic-tools.ts";
import { inputPreview } from "../../input/prompt.ts";
import { Background as TopicBackground } from "./background.ts";
import type { PiConfig } from "../../../../src/host/harness/pi/config.ts";
import { upsertTopicNote } from "../../topic/state.ts";
import { say } from "../../output/action.ts";
import type { ExecutionScope } from "../../../../src/protocol/verbs.ts";
import type { TopicSpec, TopicStatus } from "../../topic/model.ts";
import type { Logger } from "pino";
import type { Manager } from "../../../../src/host/plugin/manager.ts";
import { WorkService } from "../../work/service.ts";
import type { Store } from "../../work/store.ts";
import { TOPIC_TYPE } from "../../topic/model.ts";
import { INPUT_ORIGINS, type ChiefInputBinding } from "./input-tools.ts";
import { chiefTools } from "./chief-tools.ts";
import { createChiefAgent } from "./agent.ts";
import type { PiSessionFactory } from "../../../../src/host/harness/pi/adapter.ts";
import type { ConnectorClient } from "@compforge/aide-plugin";
import type { Persons } from "../../person/service.ts";

import { readChiefInput } from "../../execution/agent/read-input.ts";
import type { TopicPolicy } from "../../topic/config.ts";

/** Host binds the resource scope and capabilities; Runner only requests the Chief Harness. */
export function chiefSession(scope: ExecutionScope, config: PiConfig, dependencies: {
  store: Store; plugins: Manager; log: Logger; persons: Persons;
  connectors: ConnectorClient; mailSender: MailSender; policy: TopicPolicy;
}): PiSessionFactory {
  const { store, plugins, log, persons, connectors, mailSender, policy } = dependencies;
  const ref = scope.resourceRef;
  if (scope.pluginInstanceId !== "personal" || ref?.kind !== TOPIC_TYPE.kind || ref.apiVersion !== TOPIC_TYPE.apiVersion || !ref.uid) throw new Error("Chief requires a Topic resource scope");
  return async (options) => {
    const initial = store.resources.get<TopicSpec, TopicStatus>(TOPIC_TYPE, ref.name, ref.namespace);
    if (!isProcessingRoot(initial) || initial.metadata.uid !== ref.uid || initial.metadata.deletionTimestamp) throw new Error("Chief Topic is missing or replaced");
    const topicId = initial.spec.id;
    const active = () => {
      const c = store.topics.resource(topicId);
      if (!c || c.metadata.deletionTimestamp || !isProcessingRoot(c) || c.metadata.uid !== initial.metadata.uid || !c.status.execution) throw new Error("Chief execution is not active");
      plugins.executionVerbs(c.status.execution.id, { topicId });
      return c;
    };
    const owner = resourceRef(initial);
    const confirm = async (input: NoteConfirmation) => {
      const c = active();
      const result = await confirmCuratedNotes(plugins.resourceClient("personal"), c, c.status.execution!.id, input);
      log.info({ topicId, inputId: input.inputId, noteResults: result.noteResults }, "Chief confirmed reviewed Notes");
      return result;
    };
    let taskInputs: import("./input-tools.ts").ChiefInputTask["inputs"] = [];
    const tools = chiefTools(connectors, async (id, input) => {
      const c = active();
      const receipt = await say(plugins.executionVerbs(c.status.execution!.id, { topicId }), { ...input,
        ...(input.purpose === "question" ? { inputIds: taskInputs.map(i => i.id) } : {}), idempotencyKey: id });
      if (receipt.state !== "success") throw new Error(receipt.state === "failure" ? receipt.error ?? "Output failed" : receipt.state);
      return receipt;
    }, (id, offset) => {
      const c = active();
      return readChiefInput(store, c, id, offset, policy.maxChars);
    }, confirm, notes => mailSender.cite(active().status.execution!.id, notes));
    let inputOrigin: import("../../input/model.ts").InputOrigin = "chief";
    const observedConfig: PiConfig = { ...config,
      observeEntry(scope, sessionId, entry, origin) {
        config.observeEntry?.(scope, sessionId, entry, origin);
        let promptTokens: number | null;
        if (entry.type === "compaction" || entry.type === "branch_summary") promptTokens = null;
        else if (entry.type === "message" && entry.message.role === "assistant") {
          const u = entry.message.usage;
          const measured = u.input + u.cacheRead + u.cacheWrite;
          promptTokens = Number.isSafeInteger(measured) && measured > 0 ? measured : null;
        } else return;
        const current = store.topics.resource(topicId);
        if (!current || current.metadata.uid !== ref.uid || current.status.agent?.sessionId !== sessionId
          || (!current.status.agent.stowInputId && (current.status.agent.promptTokens ?? null) === promptTokens)) return;
        const stowSince = promptTokens !== null && promptTokens > policy.stowPromptTokens
          ? (current.status.agent.stowInputId ? undefined : current.status.agent.stowSince) ?? new Date().toISOString() : null;
        store.resources.patchStatus(TOPIC_TYPE, current.metadata.name, { agent: { promptTokens, stowSince, stowInputId: null } },
          { expectedUid: current.metadata.uid, expectedResourceVersion: current.metadata.resourceVersion });
      },
    };
    const inputBinding: ChiefInputBinding = {
      onUsageError: err => log.warn({ err, topicId }, "Chief usage origin unavailable"),
      read: deliveryId => {
        const c = active(), execution = c.status.execution!;
        const inputs = store.topics.inputStore.query("deliveryExecution", execution.id)
          .filter(i => (i.status.assess?.deliveryId ?? execution.id) === (deliveryId ?? execution.id));
        return { executionId: execution.id, origin: inputs[0]?.spec.origin ?? execution.inputOrigin ?? "chief",
          inputs: [...inputs.map(i => ({
            id: i.metadata.name,
            ongoingUid: typeof i.spec.observation?.ongoingUid === "string" ? i.spec.observation.ongoingUid : undefined,
            summaryOwnerUid: i.spec.origin === "aide:summary" ? SummaryOwnerSchema.parse(i.spec.observation?.summaryOwner).uid : undefined,
            origin: i.spec.origin, text: inputPreview(i, Math.floor(policy.contextChars / 8)),
          })), ...store.resources.list<BatchSpec, BatchStatus>(BATCH_TYPE, { matchIndex: { name: "deliveryExecution", value: execution.id } }).filter(batch =>
            (batch.status.assess?.deliveryId ?? execution.id) === (deliveryId ?? execution.id)).flatMap(batch => {
            const members = store.topics.inputStore.query("batch", batch.metadata.uid);
            return chiefPreviews(members, Math.floor(policy.contextChars / 8)).map(item => ({
              id: item.inputId,
              origin: members[0]!.spec.origin, text: item.description,
            }));
          }) ] };
      },
      ongoingUid: async id => (await readOngoing(store.client, active(), id)).metadata.uid,
      noteSummaryOwner: async id => (await readNote(store.client, id)).summaryOf?.uid,
      changed: (task, tools) => {
        inputOrigin = task.origin;
        taskInputs = task.inputs;
        log.info({ topicId, executionId: task.executionId, inputOrigin: task.origin,
        inputIds: task.inputs.map(i => i.id), tools, toolCount: tools.length }, "Chief Input tools selected");
      },
    };
    const session = await createChiefAgent(isGateTopic(initial)
      ? { ...options, owner, config, inputBinding, root: rootContext(active, store, plugins, log, persons, mailSender) }
      : {
        ...options, owner, config: observedConfig, inputBinding, persons, work: new WorkService(store, topicId, log),
        tools: [
          ...tools,
          ...addressReadTools(new Addresses(store.resources.storage.home), active, ref => store.topics.outputStore.deliveryCapability(ref))
            .map(tool => ({ ...tool, inputOrigins: INPUT_ORIGINS })),
          ...topicTools(store, active, log, () => inputOrigin),
        ],
        background: () => new TopicBackground(store, active(), topicId),
        readNote: id => readNote(plugins.resourceClient("personal"), id),
        topicNote: async (input, callId) => {
          const c = active();
          const result = await upsertTopicNote(plugins.resourceClient("personal"), c, c.status.execution!.id, input, callId, policy.maxChars, inputOrigin);
          log.info({ topicId, targetTopicId: input.topicId, noteId: result.noteId, version: result.version,
            sensitivity: result.sensitivity, visibility: result.visibility }, "Topic Note updated");
          return result;
        },
        beforeWorkMutation: () => { active(); },
      });
    session.subscribe(event => {
      if (event.type === "entry_appended" && event.entry.type === "compaction" && event.entry.fromHook) {
        log.info({ topicId, sessionId: session.sessionId, entryId: event.entry.id, tokensBefore: event.entry.tokensBefore },
          "Chief session compaction checkpoint appended");
      }
    });
    bindInputDelivery(session, active, plugins.resourceClient("personal"), log, async (executionId, deliveryId) => {
      mailSender.finish(executionId);
      const inputs = store.topics.inputStore.query("deliveryExecution", executionId).filter(i => i.status.assess?.deliveryId === deliveryId);
      await mailSender.begin(topicId, executionId, inputs.map(i => i.metadata.name), deliveryId);
    });
    return Object.assign(session, { async handlePrompt() {
      const topic = active(), execution = topic.status.execution!;
      if (execution.inputOrigin !== "aide:stow") return false;
      const resources = plugins.resourceClient("personal");
      const [input] = store.topics.inputStore.query("deliveryExecution", execution.id);
      if (input?.spec.origin !== "aide:stow") throw new Error("Stow requires its admitted Input");
      const current = active();
      const eligible = inWorkWindow(current)
        && input.spec.observation?.sessionId === session.sessionId && current.status.agent?.sessionId === session.sessionId
        && current.status.agent.stowInputId === input.metadata.name
        && (current.status.agent.promptTokens ?? 0) > policy.stowPromptTokens;
      if (!await recordDelivery(resources, current, execution.id, execution.id)) return true;
      if (!eligible) {
        log.info({ topicId, sessionId: session.sessionId, inputId: input.metadata.name }, "Skipped superseded Chief Stow");
        return true;
      }
      session.sessionManager.appendCustomEntry("aide.usage-origin", { origin: "aide:stow" });
      const result = await session.compact("Preserve open questions, decisions and relevant Input, Work and Note IDs for retrieval.");
      log.info({ topicId, sessionId: session.sessionId, inputId: input.metadata.name, promptTokens: input.spec.observation?.promptTokens,
        tokensAfter: result.estimatedTokensAfter }, "Chief Stow compacted session");
      return true;
    } });
  };
}
