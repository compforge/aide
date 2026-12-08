import { directoryTools } from "../../node/tools.ts";
import { snapshotResult } from "../../messages.ts";
import { isDomainTopic } from "../../topic/boundary.ts";
import { noteFields } from "../../execution/agent/context-tools.ts";
import { summaryText, summaryReference } from "../../note/summary.ts";
import { notes } from "../../note/query.ts";
import { topicPersons } from "../../topic/persons.ts";
import { weaveCandidates, searchRootTopics } from "../candidates.ts";
import { identityBackground } from "../../execution/agent/identity.ts";
import type { Persons } from "../../person/service.ts";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PiSessionFactory } from "../../../../src/host/harness/pi/adapter.ts";
import type { PiConfig } from "../../../../src/host/harness/pi/config.ts";
import type { ExecutionScope } from "../../../../src/protocol/verbs.ts";
import type { Manager } from "../../../../src/host/plugin/manager.ts";
import type { Store } from "../../work/store.ts";
import { createWeaveAgent } from "./agent.ts";
import { WEAVE_TYPE, type WeaveStatus } from "../model.ts";
import { groupTopics } from "../service.ts";
import { TOPIC_TYPE, type TopicSpec, type TopicStatus } from "../../topic/model.ts";
import { understandingVersion } from "../../topic/tree.ts";
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} });
export function weaveSession(scope: ExecutionScope, config: PiConfig, store: Store, plugins: Manager, maxChars: number, batchSize: number, persons?: Persons): PiSessionFactory {
  const ref = scope.resourceRef;
  if (scope.pluginInstanceId !== "personal" || ref?.kind !== "Weave" || !ref.uid) throw new Error("Weave requires its resource scope");
  return async options => {
    const active = () => {
      const resource = store.resources.get<Record<string, never>, WeaveStatus>(WEAVE_TYPE, ref.name, ref.namespace);
      if (resource.metadata.uid !== ref.uid || resource.metadata.deletionTimestamp || !resource.status.execution) throw new Error("Weave execution is not active");
      plugins.executionVerbs(resource.status.execution.id, {});
      return resource;
    };
    const roots = () => {
      active();
      return weaveCandidates(store.resources.list<TopicSpec, TopicStatus>(TOPIC_TYPE, { matchIndex: { name: "root", value: "root" } }));
    };
    const tools: ToolDefinition[] = [
      ...directoryTools(store, "weave", () => { active(); }),
      { name: "list_topics", label: "List domain Topics", description: "Search all available domains, including previously reviewed domains and domains with children. rootCount is the full catalog; matchingRootCount is this search. Read bounded pages with Persons associated with recent Notes; shared people are a contextual clue, never an automatic merge criterion. Read each proposed domain with read_topic to obtain its current grouping version. Do not expand the entire catalog.",
        parameters: Type.Object({ offset: Type.Optional(Type.Integer({ minimum: 0 })), query: Type.Optional(Type.String()) }),
        async execute(_id, { offset = 0, query }) {
          return result(searchRootTopics(roots(), query, offset, batchSize, topic => topicPersons(store, topic), topic => summaryText(store.resources, topic), topic => summaryReference(store.resources, topic)));
        } },
      { name: "read_topic", label: "Read domain Topic", description: "Read full domain understanding in bounded text pages. version pins the understanding used by group_topics.",
        parameters: Type.Object({ uid: Type.String(), offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
        async execute(_id, { uid, offset = 0 }) {
          active();
          const t = store.resources.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { limit: 1, matchIndex: { name: "uid", value: uid } }).items[0];
          if (!t || t.metadata.deletionTimestamp || !isDomainTopic(t) || t.spec.default) throw new Error("Domain Topic unavailable");
          const text = JSON.stringify({ name: t.spec.name, persons: topicPersons(store, t), summary: summaryText(store.resources, t), summaryUid: summaryReference(store.resources, t)?.uid, summaryNote: summaryReference(store.resources, t), recent: notes(store.resources, t.metadata.uid, "subject"), organization: t.status.organization });
          const version = understandingVersion(t, notes(store.resources, t.metadata.uid, "subject"));
          return snapshotResult({ kind: "topic", uid, version }, { uid, version, text: text.slice(offset, offset + 8000), nextOffset: offset + 8000 < text.length ? offset + 8000 : null });
        } },
      { name: "group_topics", label: "Group topics", description: "Attach 1-8 domains to an existing parent, or create a new parent for 2-8 domains. For a new parent provide name and summary preserving long-lived connections, attribution, disagreements and confirmation state. Work retains progress; grouping retains a bounded combined Note window. Do not copy temporary facts into summary. Existing parents keep their own understanding for Chief to synthesize. Running agents may finish; data ownership stays unchanged.",
        parameters: Type.Object({ topics: Type.Array(Type.Object({ uid: Type.String(), version: Type.String() }), { minItems: 1, maxItems: 8 }),
          parent: Type.Optional(Type.Object({ uid: Type.String(), version: Type.String() })),
          people: noteFields.people, name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), summary: Type.Optional(Type.String({ minLength: 1, maxLength: 16000, description: `Soft character budget: ${maxChars}` })) }),
        async execute(_id, args) { return result(await groupTopics(plugins.resourceClient("personal"), active(), args, maxChars)); } },
    ];
    return createWeaveAgent({ ...options, config, scope: `weave:${ref.uid}`, tools, background: identityBackground(persons) });
  };
}
