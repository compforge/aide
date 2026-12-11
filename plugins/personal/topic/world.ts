import { confirmCuratedNotes, type NoteConfirmation } from "../note/confirm.ts";
import { resourceRef } from "../input/state.ts";
import { isRootTopic } from "./boundary.ts";
import type { MailSender } from "../stream/sender.ts";
import { Addresses } from "../address/service.ts";
import { addressReadTools } from "../address/tools.ts";
import { domainNoteFilter } from "../node/directory.ts";
import { readNote } from "../note/service.ts";
import { topicTools } from "../chief/agent/topic-tools.ts";
import { Background as TopicBackground } from "../chief/agent/background.ts";
import { upsertTopicNote } from "./state.ts";
import { say } from "../output/action.ts";
import type { Logger } from "pino";
import type { Manager } from "../../../src/host/plugin/manager.ts";
import { WorkService } from "../work/service.ts";
import type { Store } from "../work/store.ts";
import { INPUT_ORIGINS, type ChiefInputTask } from "../chief/agent/input-tools.ts";
import { chiefTools } from "../chief/agent/chief-tools.ts";
import type { ConnectorClient } from "@compforge/aide-plugin";
import type { Persons } from "../person/service.ts";
import { readChiefInput } from "../execution/agent/read-input.ts";
import type { TopicPolicy } from "./config.ts";
import type { TopicResource } from "./model.ts";
import type { World } from "../execution/world.ts";
import { domainWorld } from "./domain-world.ts";
import { rootWorld } from "./root-world.ts";

export interface TopicWorldDependencies {
  store: Store; plugins: Manager; log: Logger; persons: Persons;
  connectors: ConnectorClient; mailSender: MailSender; policy: TopicPolicy;
}

/** @spec The Topic's tree position selects its knowledge, instructions and capabilities before Chief starts.
 * @link docs/personal/world.md
 */
export function topicWorld(topic: TopicResource, sessionId: string | undefined, active: () => TopicResource,
  dependencies: TopicWorldDependencies, currentTask: () => ChiefInputTask | undefined): World {
  const { store, plugins, log, persons, mailSender, connectors, policy } = dependencies;
  if (isRootTopic(topic)) return rootWorld(topic, sessionId, active, store, plugins, log, persons, mailSender);
  const topicId = topic.spec.id;
  const inputOrigin = () => currentTask()?.origin ?? "chief";
  const confirm = async (input: NoteConfirmation) => {
    const c = active();
    const result = await confirmCuratedNotes(plugins.resourceClient("personal"), c, c.status.execution!.id, input);
    log.info({ topicId, inputId: input.inputId, noteResults: result.noteResults, reviewPersonUids: result.reviewPersonUids }, "Chief confirmed reviewed Notes");
    return result;
  };
  const tools = chiefTools(connectors, async (id, input) => {
    const c = active();
    const receipt = await say(plugins.executionVerbs(c.status.execution!.id, { topicId }), { ...input,
      ...(input.purpose === "question" ? { inputIds: (currentTask()?.inputs ?? []).map(i => i.id) } : {}), idempotencyKey: id });
    if (receipt.state !== "success") throw new Error(receipt.state === "failure" ? receipt.error ?? "Output failed" : receipt.state);
    return receipt;
  }, (id, offset) => {
    const c = active();
    return readChiefInput(store, c, id, offset, policy.maxChars);
  }, confirm, notes => mailSender.cite(active().status.execution!.id, notes));
  const visibleNote = domainNoteFilter(store, topic);
  return domainWorld({
    owner: resourceRef(topic), sessionId, persons, visibleNote, work: new WorkService(store, topicId, log),
    tools: [
      ...tools,
      ...addressReadTools(new Addresses(store.resources.storage.home), active, ref => store.topics.outputStore.deliveryCapability(ref), visibleNote)
        .map(tool => ({ ...tool, inputOrigins: INPUT_ORIGINS })),
      ...topicTools(store, active, log, inputOrigin),
    ],
    background: () => new TopicBackground(store, active()),
    readNote: id => readNote(store.client, id, domainNoteFilter(store, active())),
    topicNote: async (input, callId) => {
      const c = active();
      const result = await upsertTopicNote(plugins.resourceClient("personal"), c, c.status.execution!.id, input, callId, policy.maxChars, inputOrigin());
      log.info({ topicId, targetTopicId: input.topicId, noteId: result.noteId, version: result.version,
        sensitivity: result.sensitivity, visibility: result.visibility }, "Topic Note updated");
      return result;
    },
    beforeWorkMutation: () => { active(); },
  });
}
