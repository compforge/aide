import { isRootTopic } from "./topic/boundary.ts";
import { validateSummary } from "./note/summary.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Resource, ResourceValidationContext } from "@compforge/aide-plugin";
import { requireTopic } from "./topic/ownership.ts";
import type { NoteStatus } from "./note/model.ts";
import type { ResourceContext } from "./context.ts";
export const contentVersion = (resource: Resource<unknown, ResourceContext>) =>
  createHash("sha256").update(JSON.stringify([resource.metadata.uid, resource.status.summaryRevision ?? "", resource.status.lastRetiredSummaryUid])).digest("hex");
/** @spec Authorization reads current execution and ancestry in the write transaction, independent of scheduling versions.
 * @case tests/notes.test.ts
 * @link docs/personal/note.md
 */
export function requireContentWriter(target: Resource<unknown, unknown>, writer: NonNullable<NoteStatus["writer"]>, context: ResourceValidationContext) {
  const actor = context.get<unknown, { execution?: { id: string } | null }>(writer.resource, writer.resource.uid);
  if (target.metadata.deletionTimestamp || !actor || actor.metadata.name !== writer.resource.name || actor.metadata.namespace !== writer.resource.namespace || actor.metadata.deletionTimestamp || actor.status.execution?.id !== writer.executionId)
    throw new Error("Content writer execution is no longer active");
  if (actor.kind !== "Topic") {
    if (actor.metadata.uid !== target.metadata.uid) throw new Error("Work may only edit its own content");
    return;
  }
  if (isRootTopic(requireTopic(writer.resource, context))) {
    if (actor.metadata.uid !== target.metadata.uid) throw new Error("Gate cannot write domain knowledge");
    return;
  }
  if (target.kind === "Person" || target.kind === "Address") return;
  let topic = target.kind === "Topic" ? requireTopic({ ...target, ...target.metadata }, context)
    : requireTopic((target.status as { move?: { parentRef: import("@compforge/aide-plugin").ResourceRef } }).move?.parentRef, context);
  const seen = new Set<string>();
  while (topic.metadata.uid !== actor.metadata.uid) {
    if (seen.has(topic.metadata.uid) || !topic.status.move?.parentRef) throw new Error("Content target is outside this Chief's Topic subtree");
    seen.add(topic.metadata.uid); topic = requireTopic(topic.status.move!.parentRef, context);
  }
}
export function guardContext(previous: Resource<unknown, ResourceContext>, current: Resource<unknown, ResourceContext>, context: ResourceValidationContext) {
  if (previous.status.summaryRevision !== current.status.summaryRevision) validateSummary(current, context, previous);
  // The Note validates content authorization; repairing its derived fingerprint needs no live historical writer.
  if (current.status.contextWriter && (!isDeepStrictEqual(previous.status.contextWriter, current.status.contextWriter)))
    requireContentWriter(current, current.status.contextWriter, context);
}
