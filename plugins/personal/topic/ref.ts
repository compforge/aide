import { z } from "zod";
export const ResourceRefSchema = z.object({ apiVersion: z.literal("aide.dev/v1alpha5"), kind: z.literal("Topic"),
  namespace: z.literal("v1"), name: z.string().min(1), uid: z.string().min(1) }).strict();

export const ParentRationaleSchema = z.string().trim().min(1).max(2000);

export const OrganizationSchema = z.object({ at: z.string().datetime(), reason: z.string().min(1).max(2000), actorUid: z.string(), executionId: z.string().min(1).optional(),
  reviewedVersion: z.string().optional(), fromUid: z.string().optional(), toUid: z.string().optional() }).strict();
export type Organization = z.infer<typeof OrganizationSchema>;

/** One current filing decision per object at this Topic. Dispatch acknowledges that particular evidence. */
const FindingSchema = z.object({
  id: z.string(), uid: z.string(), ownerUid: z.string(), fingerprint: z.string(),
  reason: z.string().trim().min(1).max(2000), evidenceId: z.string(), target: z.string().max(200).optional(),
  dispatchedAt: z.iso.datetime().optional(),
}).strict();
// Topic review timing belongs to the node. Other materials use the Secretary appointment.
export const PlacementSchema = z.discriminatedUnion("kind", [
  FindingSchema.extend({ kind: z.literal("Topic") }),
  FindingSchema.extend({ kind: z.enum(["Note", "Input", "Task", "Routine", "Ongoing"]), dueAt: z.iso.datetime() }),
]);
export type Placement = z.infer<typeof PlacementSchema>;
export const placementInputId = (fingerprint: string) => `organize-placement-${fingerprint}`;
