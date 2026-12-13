import { isGateInput } from "../input/conversation.ts";
import type { PluginContext, ReconcileContext, Watch } from "@compforge/aide-plugin";
import { INPUT_TYPE } from "../input/model.ts";
import { pendingInputs, resourceRef } from "../input/state.ts";
import { ROUTE_NAME, ROUTE_TYPE, ROUTE_HARNESS, type RouteResource } from "./model.ts";
import { defaultDestination, routeByRules } from "./rules.ts";
import { deliver, routed, type RoutingInput } from "./delivery.ts";
import { finalizeExecution, runInput } from "../execution/loop.ts";
import { nextInput, retryDelay, submitPending } from "../execution/input.ts";
import { inputPreview } from "../input/prompt.ts";
import { routePolicy } from "./config.ts";
const request = () => [{ name: ROUTE_NAME, namespace: "v1" as const }];
function watches(): Watch[] {
  return [{ resourceType: INPUT_TYPE, handler: { create: async () => request(), delete: async () => [],
    update: async ({ oldObject, newObject }) => JSON.stringify((oldObject as RoutingInput).status.route) !== JSON.stringify((newObject as RoutingInput).status.route) ? request() : [] } },
    { resourceType: ROUTE_TYPE, handler: { create: async () => [], delete: async () => [], update: async ({ oldObject, newObject }) =>
      (oldObject as RouteResource).status.execution?.id !== (newObject as RouteResource).status.execution?.id ? request() : [] } }];
}
export function registerRoute(context: PluginContext): void {
  context.controllers.register({ resourceType: ROUTE_TYPE, maxConcurrency: 1,
    sources: [{ type: "resource", sourceId: "global", async start(source) { await source.emit({ name: ROUTE_NAME, spec: {} }); } }], watches: watches(),
    reconcile: (execution, route: Readonly<RouteResource>) => reconcileRoute(context, route, execution) });
  context.controllers.register({ resourceType: ROUTE_TYPE, name: "agent", maxConcurrency: 1, watches: watches(),
    reconcile: (execution, route: Readonly<RouteResource>) => reconcileRouteAgent(context, execution, route) });
}
/** Deterministic rules remain available while the persistent Route agent is busy. */
export async function reconcileRoute(context: PluginContext, route: Readonly<RouteResource>, execution?: ReconcileContext) {
  if (route.metadata.deletionTimestamp) return;
  let failed = false;
  for (const input of await pendingInputs(context.resources, resourceRef(route))) {
    if (input.metadata.deletionTimestamp) continue;
    try {
      const terminal = input.status.route?.lastError && input.status.route.retryable === false;
      if (terminal && input.spec.topicKey) {
        await deliver(context, input, [await defaultDestination(context, input)], "Primary Topic after unresolved source routing");
      } else if (terminal && input.status.initialTopic && isGateInput(input)) {
        await deliver(context, input, [input.status.initialTopic], "Gate follows up after terminal routing failure");
      } else if (!input.status.route?.executionId) await routeByRules(context, input);
    } catch (error) { failed = true; context.logger.error("Rule routing failed; Input retained", { attributes: { inputId: input.metadata.name, error: String(error) } }); }
  }
  return (execution ? await submitPending(context, execution, route) : undefined) ?? (failed ? { requeueAfterMs: 30_000 } : undefined);
}
export async function reconcileRouteAgent(context: PluginContext, execution: ReconcileContext, route: Readonly<RouteResource>) {
  if (route.metadata.deletionTimestamp) return;
  if (route.status.execution) { await finalizeExecution(context, route, route.status.execution.id); return { requeueAfterMs: 1 }; }
  const input = await nextInput(context.resources, route);
  if (!input) return retryDelay(context.resources, route);
  if (routed(input)) return;
  if (await routeByRules(context, input)) return { requeueAfterMs: 1 };
  const instructions = input.spec.topicKey
    ? "Read this input with read_input and select only from its sourceCandidates, including nested Topics. Use fallback for shared or unclear matters."
    : "Use the current candidate Topic context; find_nodes and rg_nodes on /topics discover other candidates.";
  const prompt = `Route this input. ${instructions} Use route_input to commit its destination. Earlier context may be stale.\n${JSON.stringify({ inputId: input.metadata.name })}\n${inputPreview(input, routePolicy(context.instance.config.route).contextChars)}\nUse read_input for complete evidence.${isGateInput(input) ? " This is Me in Gate. For a follow-up, read this Input to see recent invitations and Chief replies. Use destination 'fallback' for changes to the Aide Topic tree (including finding a repository Topic to move, grouping, promotion and follow-ups), even if a domain is named. Also keep global requests such as a cross-domain daily briefing with Gate. Otherwise choose the responsible domain." : ""}`;
  await runInput(context, execution.withContext({ inputId: input.metadata.name }), route, ROUTE_HARNESS, prompt, input.metadata.name);
  return { requeueAfterMs: 1 };
}
