import { z } from "zod";

export const ParentSchema = z.object({
  since: z.iso.datetime().optional(), reason: z.string().trim().min(1).max(2000).optional(),
}).strict();
export type Parent = z.infer<typeof ParentSchema>;

type NodeStatus = { parent?: Parent };
type Node<S> = { spec: { parentRef?: { uid: string } }; status: S };

/** @spec A parent edge begins on attachment. Revising its reason preserves that date.
 * @link docs/personal/topic.md
 */
export function parentStatusForWrite<S extends NodeStatus>(current: Node<S>, previous: Node<S> | undefined, at: string): S {
  const uid = current.spec.parentRef?.uid;
  if (!uid) return current.status;
  const sameParent = previous?.spec.parentRef?.uid === uid;
  const since = sameParent ? previous.status.parent?.since ?? at : at;
  return { ...current.status, parent: { ...current.status.parent, since } };
}
