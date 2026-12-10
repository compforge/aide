import { z } from "zod";
import { InputSpecSchema } from "../input/definition.ts";
import { inputIdentity } from "../input/identity.ts";
import type { InputReceipt } from "../input/model.ts";
import type { TopicStore } from "../topic/store.ts";
import { SOURCES } from "./definition.ts";

const label = z.string().trim().min(1).max(200);
export const PushedInputSchema = InputSpecSchema.pick({ text: true, relation: true, attention: true, topicKey: true, topicName: true }).extend({
  producer: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
  id: label,
  sender: label.optional(),
  receiver: label.optional(),
}).strict();

/** @spec A pushed observation has a producer-scoped identity independent of message text and Topic grouping.
 * @case tests/pushed-input.test.ts
 * @link docs/channel/web.md#外部推送-input
 */
export async function acceptPushedInput(topics: TopicStore, input: z.infer<typeof PushedInputSchema>): Promise<InputReceipt> {
  const { producer, id, text, relation, attention, topicKey, topicName, ...participants } = input;
  const inputKey = `push:${producer}:${id}`;
  const resource = await topics.submit(inputIdentity({ inputKey })!.name, {
    inputKey, origin: "source", originId: SOURCES.push.id, text, relation: relation ?? "observed", attention, topicKey, topicName,
    observation: { producer, id, ...participants },
  });
  return { inputId: resource.metadata.name, at: resource.metadata.creationTimestamp };
}
