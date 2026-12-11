import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ResourceRefSchema } from "../topic/ref.ts";

const MoveDetailsSchema = z.object({
  since: z.iso.datetime().optional(), reason: z.string().trim().min(1).max(2000).optional(),
  request: z.string().trim().min(1).optional(), requestAt: z.iso.datetime().optional(),
});
export type MoveDetails = z.infer<typeof MoveDetailsSchema>;
export const MoveSchema = MoveDetailsSchema.extend({ parentRef: ResourceRefSchema }).strict();
export type Move = MoveDetails & { parentRef: import("@compforge/aide-plugin").ResourceOwnerReference };

type NodeRef = { uid: string };
type Node<R extends NodeRef, S> = { kind: string; spec: { parentRef?: R }; status: S };

/** @spec spec.parentRef records the first attachment. Moving updates only the current edge and its age.
 * @link docs/personal/topic.md
 * @case tests/topic-ownership.test.ts
 */
export function moveStatusForWrite<R extends NodeRef, S extends { move?: MoveDetails & { parentRef: R } }>(
  current: Node<R, S>, previous: Node<R, S> | undefined, at: string,
): S {
  if (previous && !isDeepStrictEqual(current.spec.parentRef, previous.spec.parentRef))
    throw new Error("Initial parentRef is immutable");
  const old = previous?.status.move;
  const move = current.status.move ?? old;
  if (Boolean(move?.request) !== Boolean(move?.requestAt)) throw new Error("Move request and requestAt must be set together");
  const parentRef = previous ? move?.parentRef : current.spec.parentRef;
  if (!previous && move && !isDeepStrictEqual(move.parentRef, parentRef)) throw new Error("Initial move must match parentRef");
  if (!parentRef) {
    if (current.kind !== "Topic") throw new Error("A movable resource requires a parent");
    return current.status;
  }
  // Distinguish A → B → A even when both writes fall within one clock tick.
  const since = old?.parentRef.uid === parentRef.uid ? old.since ?? at
    : old?.since && old.since >= at ? new Date(Date.parse(old.since) + 1).toISOString() : at;
  return { ...current.status, move: { ...move, parentRef, since, ...(move?.request && old?.request === move.request && { requestAt: old.requestAt }) } };
}

/** A component may propose a move without renewing the last content writer's execution. */
export function onlyMoveRequestChanged<S extends { move?: MoveDetails }>(
  before: { spec: unknown; status: S }, after: { spec: unknown; status: S },
) {
  const old = before.status.move, next = after.status.move;
  if (!old || !next || (old.request === next.request && old.requestAt === next.requestAt)) return false;
  const { request: first, requestAt: firstAt, ...previousEdge } = old;
  const { request: second, requestAt: secondAt, ...currentEdge } = next;
  return isDeepStrictEqual(before.spec, after.spec)
    && isDeepStrictEqual({ ...before.status, move: previousEdge }, { ...after.status, move: currentEdge });
}
