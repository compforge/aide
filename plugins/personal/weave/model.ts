import { topicName, type TopicResource } from "../topic/model.ts";
import { ParentRationaleSchema } from "../topic/ref.ts";
import { PersonRefSchema } from "../person/model.ts";
import type { Resource } from "@compforge/aide-plugin";
import { z } from "zod";
import type { LoopStatus } from "../execution/loop.ts";
export const WEAVE_TYPE = { apiVersion: "aide.dev/v1alpha2", kind: "Weave" } as const;
export const WEAVE_NAME = "global";
const topicVersion = z.object({ uid: z.string(), version: z.string() }).strict();
export const GroupSchema = z.object({
  topics: z.array(topicVersion.extend({ reason: ParentRationaleSchema })).min(1).max(8), parent: topicVersion.nullable().optional(),
  people: z.array(PersonRefSchema).optional(), name: z.string().min(1).max(200).optional(), summary: z.string().min(1).max(16000).optional(),
}).strict().superRefine((group, ctx) => {
  if (group.parent === undefined && (group.topics.length < 2 || !group.name || !group.summary))
    ctx.addIssue({ code: "custom", message: "A new parent requires 2-8 Topics, name and summary" });
  if (group.parent !== undefined && (group.name || group.summary || group.people))
    ctx.addIssue({ code: "custom", message: "An existing parent retains its own name and understanding" });
});
export const WeaveReviewScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("domains") }).strict(),
  z.object({ kind: z.literal("placement"), topicUid: z.string(), candidateVersion: z.string().optional() }).strict(),
]);
export interface WeaveStatus extends LoopStatus {
  nextAt?: string;
  lastRunAt?: string;
  review?: z.infer<typeof WeaveReviewScopeSchema>;
}
export type WeaveResource = Resource<Record<string, never>, WeaveStatus>;

const decisionTopicSchema = z.object({ id: z.string(), name: z.string() });
export const WeaveDecisionsSchema = z.array(z.discriminatedUnion("action", [
  z.object({ action: z.enum(["move", "promote", "group"]), topic: decisionTopicSchema, parent: decisionTopicSchema }),
  z.object({ action: z.literal("keep"), topic: decisionTopicSchema }),
  z.object({ action: z.literal("dissolve"), topic: decisionTopicSchema }),
])).max(8);
export type WeaveDecision = z.infer<typeof WeaveDecisionsSchema>[number];

export const decisionTopic = (topic: TopicResource) => ({ id: topic.spec.id, name: topicName(topic) });
