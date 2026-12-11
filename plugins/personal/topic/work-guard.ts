import { isRootTopic } from "./boundary.ts";
import { workPhase } from "../work/status.ts";
import { isDeepStrictEqual } from "node:util";
import type { Resource, ResourceValidationContext } from "@compforge/aide-plugin";
import type { WorkAgentStatus } from "../work/agent-status.ts";
import { requireOrganization, requireTopic } from "./ownership.ts";
/** @spec Work has one UID-pinned current Topic. Running work finishes before ownership changes.
 * @link docs/personal/topic.md#归属调整与责任交接
 */
export function guardWork(current: Resource<import("../work/model.ts").WorkSpecFields, WorkAgentStatus>, context: ResourceValidationContext, previous?: Resource<import("../work/model.ts").WorkSpecFields, WorkAgentStatus>) {
  if (previous && isDeepStrictEqual(previous.status.move?.parentRef, current.status.move?.parentRef)) {
    if (previous.status.move?.reason !== current.status.move?.reason)
      requireOrganization(current.status.organization, context, [requireTopic(current.status.move?.parentRef, context)]);
    return;
  }
  const target = requireTopic(current.status.move?.parentRef, context);
  if (!previous && isRootTopic(target) && current.kind !== "Routine") throw new Error("Gate delegates Tasks to domain Chiefs; it cannot own new Work of this kind");
  if (previous) requireOrganization(current.status.organization, context, [requireTopic(previous.status.move?.parentRef, context), target]);
  if (previous && (previous.status.execution || current.status.execution || workPhase(previous) === "running" || workPhase(current) === "running"))
    throw new Error("Finish Work execution before moving Topic ownership");
}
