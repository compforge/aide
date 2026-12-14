import { isTopicNameConflict } from "../topic/names.ts";
import { isGateInput } from "../input/conversation.ts";
import { isRootTopic, isDomainTopic, isProcessingRoot } from "../topic/boundary.ts";
import { externalActivity, externalInput } from "../topic/activity.ts";
import { assignInput } from "../input/assignment.ts";
import { commitStatus } from "../status.ts";
import type { AgentCall } from "../observation/reference.ts";
import type { PluginContext, Resource, ResourceCommit } from "@compforge/aide-plugin";
import { TOPIC_TYPE, initialTopicName, type TopicSpec, type TopicStatus } from "../topic/model.ts";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";
import { resourceRef } from "../input/state.ts";
import type { Destination } from "./model.ts";

export type RoutingContext = Pick<PluginContext, "resources"> & { logger: Pick<PluginContext["logger"], "info"> };
export type RoutingInput = Readonly<Resource<InputSpec, InputStatus>>;
export const routed = (input: RoutingInput) => !!input.status.route?.completedAt;
/** @spec A routing decision and the global assessment are one atomic fact. Repeated decisions never reopen a consumer. */
export async function deliver(context: RoutingContext, original: RoutingInput, destinations: Destination[], reason: string, completedBy?: AgentCall, agentDecision = false) {
  let inferNames = true;
  for (let n = 0; ; n++) {
    const input = await context.resources.get<InputSpec, InputStatus>({ ...INPUT_TYPE, ...original.metadata });
    if (!input || input.metadata.uid !== original.metadata.uid || input.metadata.deletionTimestamp) throw new Error("Input no longer exists");
    if (agentDecision && input.status.route?.executionId !== original.status.route?.executionId)
      throw new Error("Input has not been admitted to this Route execution");
    if (routed(input)) return input.status.route?.result?.topics[0];
    if (destinations.length !== 1) throw new Error("Route needs exactly one Topic destination");
    const topics = await Promise.all([...new Map(destinations.map(d => [d.uid, d])).values()].map(async d => {
      const c = await context.resources.get<TopicSpec, TopicStatus>({ ...TOPIC_TYPE, namespace: "v1", ...d });
      if (!c || c.metadata.uid !== d.uid || c.metadata.deletionTimestamp ||
        (agentDecision && !input.spec.topicKey && !isDomainTopic(c) && !(isRootTopic(c) && isGateInput(input))))
        throw new Error(`Topic no longer exists: ${d.uid}`);
      if (agentDecision && input.spec.topicKey && c.spec.topicKey !== input.spec.topicKey)
        throw new Error(`Topic is outside this Input's routing candidates: ${d.uid}`);
      return c;
    }));
    const at = new Date().toISOString();
    const assess = input.status.assess ?? {};
    const touched = [...topics];
    for (let c = topics[0]!; c.status.move?.parentRef && !isProcessingRoot(c);) {
      const parent = await context.resources.get<TopicSpec, TopicStatus>(c.status.move!.parentRef);
      if (!parent || parent.metadata.deletionTimestamp || touched.some(t => t.metadata.uid === parent.metadata.uid)) throw new Error("Topic path unavailable");
      touched.push(parent); c = parent;
    }
    try {
      await commitStatus(context.resources, [
        ...touched.map((c): ResourceCommit => {
          const patch = externalInput(input.spec) ? externalActivity(c, input.metadata.creationTimestamp) : {};
          // Keep every ancestor in the version-checked commit even if its activity is already newer.
          if (!inferNames || c.spec.name) return { operation: "patchStatus", resource: c, patch };
          return { operation: "replace", resource: c, spec: { ...c.spec, name: initialTopicName(input.spec.text) }, status: { ...c.status, ...patch } };
        }),
        { operation: "patchStatus", resource: input, patch: { initialTopic: input.status.initialTopic ?? resourceRef(topics[0]!), topic: resourceRef(topics[0]!), assess, route: { ...input.status.route, ...(completedBy ? { completedBy } : {}), completedAt: at,
          result: { topics: topics.map(resourceRef), reason } } } },
      ]);
      context.logger.info("Input routed", { attributes: { inputId: input.metadata.name, initialTopicUid: input.status.initialTopic?.uid ?? topics[0]!.metadata.uid, topicUids: topics.map(c => c.metadata.uid), reason } });
      const routedInput = await context.resources.get<InputSpec, InputStatus>(resourceRef(input));
      if (routedInput) await assignInput(context as Pick<PluginContext, "resources" | "logger">, routedInput);
      return resourceRef(topics[0]!);
    } catch (e) {
      if (inferNames && isTopicNameConflict(e)) { inferNames = false; continue; }
      if (n >= 8 || !/version conflict/.test(String(e))) throw e;
    }
  }
}
