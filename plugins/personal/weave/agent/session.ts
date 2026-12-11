import { directoryTools } from "../../node/tools.ts";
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
import { groupTopics, keepDomain } from "../service.ts";
const keepParameters = Type.Object({ uid: Type.String(), reviewVersion: Type.String(), reason: Type.String({ minLength: 1, maxLength: 2000 }) });
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} });
export function weaveSession(scope: ExecutionScope, config: PiConfig, store: Store, plugins: Manager, maxChars: number, persons?: Persons): PiSessionFactory {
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
      ...directoryTools(store, "weave", () => { active(); }),
      { name: "keep_domain", label: "Keep independent domain", description: "Confirm one considered candidate should keep its own Chief. Supply its activation reviewVersion and the reason.",
        parameters: keepParameters,
        async execute(_id, raw) { const args = raw as Static<typeof keepParameters>;
          return result(await keepDomain(plugins.resourceClient("personal"), active(), args.uid, args.reviewVersion, args.reason)); } },
      { name: "group_topics", label: "Group topics", description: "Attach 1-8 domains to an existing parent, or create a new parent for 2-8 domains. For a new parent provide name and summary preserving long-lived connections, attribution, disagreements and confirmation state. Work retains progress; grouping retains a bounded combined Note window. Do not copy temporary facts into summary. Existing parents keep their own understanding for Chief to synthesize. Running agents may finish; data ownership stays unchanged.",
        parameters: Type.Object({ reason: Type.String({ minLength: 1, maxLength: 2000 }), topics: Type.Array(Type.Object({ uid: Type.String(), version: Type.String(),
          parentRationale: Type.Optional(Type.String({ minLength: 1, maxLength: 2000, description: "Why this child belongs under the proposed parent today" })) }), { minItems: 1, maxItems: 8 }),
          parent: Type.Optional(Type.Object({ uid: Type.String(), version: Type.String() })),
          people: noteFields.people, name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), summary: Type.Optional(Type.String({ minLength: 1, maxLength: 16000, description: `Soft character budget: ${maxChars}` })) }),
        async execute(_id, args) { return result(await groupTopics(plugins.resourceClient("personal"), active(), args, maxChars)); } },
    ];
    return createWeaveAgent({ ...options, config, scope: `weave:${ref.uid}`, tools, background: identityBackground(persons) });
  };
}
