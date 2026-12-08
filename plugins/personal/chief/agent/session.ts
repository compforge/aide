import { domainNoteFilter, inputDirectory } from "../../node/directory.ts";
import { inWorkWindow } from "../../topic/activity.ts";
import { bindInputDelivery, recordDelivery } from "../delivery.ts";
import { readOngoing } from "../../ongoing/service.ts";
import { BATCH_TYPE, type BatchSpec, type BatchStatus } from "../../batch/model.ts";
import { chiefPreviews } from "../inputs.ts";
import { resourceRef } from "../../input/state.ts";
import { isDomainTopic, isProcessingRoot } from "../../topic/boundary.ts";
import { SummaryOwnerSchema } from "../../input/review.ts";
import { readNote } from "../../note/service.ts";
import { inputPreview } from "../../input/prompt.ts";
import type { PiConfig } from "../../../../src/host/harness/pi/config.ts";
import type { ExecutionScope } from "../../../../src/protocol/verbs.ts";
import { TOPIC_TYPE, type TopicResource, type TopicSpec, type TopicStatus } from "../../topic/model.ts";
import type { Store } from "../../work/store.ts";
import type { ChiefInputBinding, ChiefInputTask } from "./input-tools.ts";
import { createChiefAgent } from "./agent.ts";
import type { PiSessionFactory } from "../../../../src/host/harness/pi/adapter.ts";
import { topicWorld, type TopicWorldDependencies } from "../../topic/world.ts";

function observeStow(config: PiConfig, store: Store, topic: TopicResource, threshold: number): PiConfig {
  return { ...config,
    observeEntry(scope, sessionId, entry, origin) {
      config.observeEntry?.(scope, sessionId, entry, origin);
      let promptTokens: number | null;
      if (entry.type === "compaction" || entry.type === "branch_summary") promptTokens = null;
      else if (entry.type === "message" && entry.message.role === "assistant") {
        const u = entry.message.usage;
        const measured = u.input + u.cacheRead + u.cacheWrite;
        promptTokens = Number.isSafeInteger(measured) && measured > 0 ? measured : null;
      } else return;
      const current = store.topics.resource(topic.spec.id);
      if (!current || !isDomainTopic(current) || current.metadata.uid !== topic.metadata.uid || current.status.agent?.sessionId !== sessionId
        || (!current.status.agent.stowInputId && (current.status.agent.promptTokens ?? null) === promptTokens)) return;
      const stowSince = promptTokens !== null && promptTokens > threshold
        ? (current.status.agent.stowInputId ? undefined : current.status.agent.stowSince) ?? new Date().toISOString() : null;
      store.resources.patchStatus(TOPIC_TYPE, current.metadata.name, { agent: { promptTokens, stowSince, stowInputId: null } },
        { expectedUid: current.metadata.uid, expectedResourceVersion: current.metadata.resourceVersion });
    },
  };
}

/** Host binds the resource scope and capabilities; Runner only requests the Chief Harness. */
export function chiefSession(scope: ExecutionScope, config: PiConfig, dependencies: TopicWorldDependencies): PiSessionFactory {
  const { store, plugins, log, mailSender, policy } = dependencies;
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
    let task: ChiefInputTask | undefined;
    const inputBinding: ChiefInputBinding = {
      onUsageError: err => log.warn({ err, topicId }, "Chief usage origin unavailable"),
      read: deliveryId => {
        const c = active(), execution = c.status.execution!;
        const inputs = store.topics.inputStore.query("deliveryExecution", execution.id)
          .filter(i => (i.status.assess?.deliveryId ?? execution.id) === (deliveryId ?? execution.id));
        return { executionId: execution.id, origin: inputs[0]?.spec.origin ?? execution.inputOrigin ?? "chief",
          inputs: [...inputs.map(i => ({
            id: i.metadata.name, directory: inputDirectory(store, c, i.status.topic),
            ongoingUid: typeof i.spec.observation?.ongoingUid === "string" ? i.spec.observation.ongoingUid : undefined,
            summaryOwnerUid: i.spec.origin === "aide:summary" ? SummaryOwnerSchema.parse(i.spec.observation?.summaryOwner).uid : undefined,
            origin: i.spec.origin, text: inputPreview(i, Math.floor(policy.contextChars / 8)),
          })), ...store.resources.list<BatchSpec, BatchStatus>(BATCH_TYPE, { matchIndex: { name: "deliveryExecution", value: execution.id } }).filter(batch =>
            (batch.status.assess?.deliveryId ?? execution.id) === (deliveryId ?? execution.id)).flatMap(batch => {
            const members = store.topics.inputStore.query("batch", batch.metadata.uid);
            const owners = new Set(members.map(i => i.status.topic?.uid));
            const directory = owners.size === 1 ? inputDirectory(store, c, members[0]?.status.topic) : undefined;
            return chiefPreviews(members, Math.floor(policy.contextChars / 8)).map(item => ({
              id: item.inputId, directory,
              origin: members[0]!.spec.origin, text: item.description,
            }));
          }) ] };
      },
      ongoingUid: async id => (await readOngoing(store.client, active(), id)).metadata.uid,
      noteSummaryOwner: async id => {
        const owner = active();
        return (await readNote(store.client, id, isDomainTopic(owner) ? domainNoteFilter(store, owner) : undefined)).summaryOf?.uid;
      },
      changed: (selected, tools) => {
        task = selected;
        log.info({ topicId, executionId: task.executionId, inputOrigin: task.origin,
        inputIds: task.inputs.map(i => i.id), tools, toolCount: tools.length }, "Chief Input tools selected");
      },
    };
    const world = topicWorld(initial, options.sessionId, active, dependencies, () => task);
    const session = await createChiefAgent(world, { cwd: options.cwd, config: observeStow(config, store, initial, policy.stowPromptTokens) }, inputBinding);
    log.debug({ topicUid: world.owner.uid, sessionId: session.sessionId, resumed: !!world.session.sessionId,
      toolCount: world.io.tools.length }, "Chief opened Topic World");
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
