import { dissolveTopicTool } from "../../topic/dissolve.ts";
import { commentLength } from "../../node/comment-text.ts";
import { commentTool, directoryTools } from "../../node/tools.ts";
import { noteFields } from "../../execution/agent/context-tools.ts";
import { identityBackground } from "../../execution/agent/identity.ts";
import type { Persons } from "../../person/service.ts";
import { Type, type Static } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PiSessionFactory } from "../../../../src/host/harness/pi/adapter.ts";
import type { PiConfig } from "../../../../src/host/harness/pi/config.ts";
import type { ExecutionScope } from "../../../../src/protocol/verbs.ts";
import type { Manager } from "../../../../src/host/plugin/manager.ts";
import type { Store } from "../../work/store.ts";
import { createWeaveAgent } from "./agent.ts";
import { WEAVE_TYPE, type WeaveStatus } from "../model.ts";
import type { TopicDecision } from "../../topic/organization.ts";
import { groupTopics, keepDomain } from "../service.ts";
const keepParameters = Type.Object({ uid: Type.String(), reviewVersion: Type.String(), reason: Type.Optional(Type.String({ minLength: 1, maxLength: commentLength, description: "Briefly explain why the current placement still fits." })) });
const result = ({ decisions, ...value }: { decisions: TopicDecision[] }) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }], details: { topicDecisions: decisions },
});
export function weaveSession(scope: ExecutionScope, config: PiConfig, store: Store, plugins: Manager, maxChars: number, persons?: Persons, log?: import("pino").Logger): PiSessionFactory {
  const ref = scope.resourceRef;
  if (scope.pluginInstanceId !== "personal" || ref?.kind !== "Weave" || !ref.uid) throw new Error("Weave requires its resource scope");
  return async options => {
    const active = () => {
      const resource = store.resources.get<Record<string, never>, WeaveStatus>(WEAVE_TYPE, ref.name, ref.namespace);
      if (resource.metadata.uid !== ref.uid || resource.metadata.deletionTimestamp || !resource.status.execution) throw new Error("Weave execution is not active");
      plugins.executionVerbs(resource.status.execution.id, {});
      return resource;
    };
    const tools: ToolDefinition[] = [
      commentTool(store, active, "weave"),
      dissolveTopicTool(store, active, log),
      ...directoryTools(store, "weave", () => { active(); }),
      { name: "keep_domain", label: "Keep current Topic placement", description: "Confirm a reviewed candidate should remain under its current parent. Supply its activation reviewVersion. This records a shared move comment. Give a concise reason when useful and omit private evidence.",
        parameters: keepParameters,
        async execute(_id, raw) { const args = raw as Static<typeof keepParameters>;
          return result(keepDomain(store.resources, active, args.uid, args.reviewVersion, args.reason)); } },
      { name: "group_topics", label: "Group topics", description: "Move Topics directly under an existing domain (domain=true), use null to promote to independent domains, or omit parent to group Topics under a new domain. Default may only be an existing parent for independent low-volume Topics. During placement review, move only the selected Topic unless creating a new domain with it and peers from distinct domains. Leave deeper placement to the receiving Chief. For an unchanged domain parent, revise only the edge reason. For a new parent use a short shared subject as its name. Put scope and examples in the summary, preserving long-lived connections, attribution, disagreements and confirmation state. Work retains progress; grouping retains a bounded combined Note window. Do not copy temporary facts into summary. Existing parents keep their own understanding for Chief to synthesize. Running agents may finish; data ownership stays unchanged.",
        parameters: Type.Object({ topics: Type.Array(Type.Object({ uid: Type.String(), version: Type.String(),
          reason: Type.String({ minLength: 1, maxLength: 2000, description: "Why this child belongs under the proposed parent today" }) }), { minItems: 1, maxItems: 8 }),
          parent: Type.Optional(Type.Union([Type.Object({ uid: Type.String(), version: Type.String() }), Type.Null()])),
          people: noteFields.people, name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), summary: Type.Optional(Type.String({ minLength: 1, maxLength: 16000, description: `Soft character budget: ${maxChars}` })) }),
        async execute(_id, args) { return result(await groupTopics(plugins.resourceClient("personal"), active(), args, maxChars)); } },
    ];
    return createWeaveAgent({ ...options, config, scope: `weave:${ref.uid}`, tools, background: identityBackground(persons) });
  };
}
