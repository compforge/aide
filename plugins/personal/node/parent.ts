import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

export const ParentSchema = z.object({
  since: z.iso.datetime().optional(), reason: z.string().trim().min(1).max(2000).optional(),
}).strict();
export type Parent = z.infer<typeof ParentSchema>;

/** @spec Upgrade only facts recorded for this edge. An unknown historical start stays unknown.
 * @link docs/personal/topic.md
 */
type Fields = Record<string, unknown>;
type Previous = { spec: { parentRef?: { uid: string } }; status: { parent?: Parent; organization?: { at?: string } } };

export function parentFields(legacy: "parentRationale" | "subject" | "status.topic" | "topic") {
  return (rawSpec: Fields, rawStatus: Fields, write?: { previous?: Previous; at: string }) => {
    const spec = { ...rawSpec }, status = { ...rawStatus };
    if (legacy === "parentRationale") {
      if (spec.parentRationale && !status.parent) status.parent = { reason: spec.parentRationale };
      delete spec.parentRationale;
    } else {
      const source = legacy === "status.topic" ? status : spec;
      const field = legacy === "subject" ? "subject" : "topic";
      spec.parentRef ??= source[field];
      delete source[field];
    }
    if (write && spec.parentRef) {
      const current = status.parent as Parent | undefined;
      const previous = write.previous;
      const parentUid = (spec.parentRef as { uid: string }).uid;
      if (previous?.spec.parentRef?.uid === parentUid) {
        const since = previous.status.parent?.since;
        const reason = current?.reason ?? previous.status.parent?.reason;
        if (since || reason) status.parent = { ...(reason && { reason }), ...(since && { since }) };
        else delete status.parent;
      } else {
        const receipt = status.organization as { at?: string; reason?: string; toUid?: string; to?: { uid: string } } | undefined;
        const submitted = receipt && (receipt.toUid === parentUid || receipt.to?.uid === parentUid)
          && !isDeepStrictEqual(receipt, previous?.status.organization);
        const reason = submitted ? receipt.reason : current?.reason !== previous?.status.parent?.reason ? current?.reason : undefined;
        status.parent = { since: write.at, ...(reason && { reason }) };
      }
    }
    return { spec, status };
  };
}
