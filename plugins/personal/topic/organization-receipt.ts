import { z } from "zod";
import { topicName, type TopicResource } from "./model.ts";

const topic = z.object({ id: z.string(), name: z.string() });
export const TopicDecisionsSchema = z.array(z.discriminatedUnion("action", [
  z.object({ action: z.enum(["move", "promote", "group", "split"]), topic, parent: topic }),
  z.object({ action: z.literal("keep"), topic }),
  z.object({ action: z.literal("dissolve"), topic }),
])).max(8);
export type TopicDecision = z.infer<typeof TopicDecisionsSchema>[number];

export const decisionTopic = (topic: TopicResource) => ({ id: topic.spec.id, name: topicName(topic) });
