import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { ResourceRefSchema } from "../topic/ref.ts";

const MoveDetailsSchema = z.object({
  since: z.iso.datetime().optional(), reason: z.string().trim().min(1).max(2000).optional(),
});
export type MoveDetails = z.infer<typeof MoveDetailsSchema>;
export const MoveSchema = MoveDetailsSchema.extend({ parentRef: ResourceRefSchema }).strict();
export type Move = MoveDetails & { parentRef: import("@compforge/aide-plugin").ResourceOwnerReference };

/** Only the current attachment contributes to content versions and directory views. */
export function attachment({ since, reason, parentRef }: Move): Move {
  return { ...(since && { since }), ...(reason && { reason }), parentRef };
}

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
  const parentRef = previous ? move?.parentRef : current.spec.parentRef;
  if (!previous && move && !isDeepStrictEqual(move.parentRef, parentRef)) throw new Error("Initial move must match parentRef");
  if (!parentRef) {
    if (current.kind !== "Topic") throw new Error("A movable resource requires a parent");
    return current.status;
  }
  // Distinguish A → B → A even when both writes fall within one clock tick.
  const since = old?.parentRef.uid === parentRef.uid ? old.since ?? at
    : old?.since && old.since >= at ? new Date(Date.parse(old.since) + 1).toISOString() : at;
  const details = old && old.parentRef.uid !== parentRef.uid ? move?.reason && { reason: move.reason } : move;
  return { ...current.status, move: { ...details, parentRef, since } };
}
