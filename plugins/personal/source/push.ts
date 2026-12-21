import { z } from "zod";
import { InputSpecSchema } from "../input/definition.ts";
import { inputIdentity } from "../input/identity.ts";
import { InputAttention, type InputReceipt } from "../input/model.ts";
import type { TopicStore } from "../topic/store.ts";
import { LOCAL_ME, personRef } from "../person/model.ts";
import type { Persons } from "../person/service.ts";
import { SOURCES } from "./definition.ts";

const participant = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
export const PushedInputSchema = InputSpecSchema.pick({ text: true, topicKey: true, topicName: true }).extend({
  id: z.string().trim().min(1).max(200),
  sender: participant,
  receiver: participant,
}).strict().refine(({ sender, receiver }) => (sender === "me") !== (receiver === "me"),
  { message: "Expected a conversation between me and one agent product" });

/** @spec Each product has one Person across machines and a separate message ID namespace across workspaces.
 * @case tests/pushed-input.test.ts
 * @link docs/channel/web.md#外部推送-input
 */
export async function acceptPushedInput(topics: TopicStore, persons: Persons, input: z.infer<typeof PushedInputSchema>): Promise<InputReceipt> {
  const { id, text, topicKey, topicName, sender, receiver } = input;
  const sent = sender === "me";
  const product = sent ? receiver : sender;
  const inputKey = `push:${product}:${id}`;
  const inputId = inputIdentity({ inputKey })!.name;
  const previous = topics.inputStore.receipt(inputId);
  if (previous) return { inputId, at: previous.at };

  const me = await persons.findIdentity(LOCAL_ME);
  if (!me) throw new Error("Local Me identity unavailable");
  const agent = await persons.observe({ provider: "agent", scope: "product", id: product });
  const resource = await topics.submit(inputId, {
    inputKey, origin: "source", originId: SOURCES.push.id, text, topicKey, topicName,
    relation: sent ? "sent" : "received", attention: InputAttention.Deferred,
    sender: personRef(sent ? me : agent), receiver: personRef(sent ? agent : me),
    observation: { id, sender, receiver },
  });
  return { inputId: resource.metadata.name, at: resource.metadata.creationTimestamp };
}
