import { z } from "zod";
import { InputSpecSchema } from "../input/definition.ts";
import { inputIdentity } from "../input/identity.ts";
import type { InputReceipt } from "../input/model.ts";
import type { TopicStore } from "../topic/store.ts";
import { LOCAL_ME, personRef } from "../person/model.ts";
import type { Persons } from "../person/service.ts";
import { SOURCES } from "./definition.ts";

const label = z.string().trim().min(1).max(200);
export const PushedInputSchema = InputSpecSchema.pick({ text: true, relation: true, attention: true, topicKey: true, topicName: true }).extend({
  producer: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
  id: label,
  sender: label.optional(),
  receiver: label.optional(),
  codexHost: z.strictObject({
    installationId: z.uuid(), os: z.string().regex(/^[a-z0-9_-]{1,24}$/),
    hostname: z.string().regex(/^[a-zA-Z0-9._-]{1,253}$/).optional(),
    ip: z.union([z.ipv4(), z.ipv6()]).optional(),
  }).refine(host => !!(host.hostname || host.ip), "Expected a hostname or IP").optional(),
}).strict().refine(input => !input.codexHost || (input.producer === "codex" && (
  (input.sender === "me" && input.receiver === "codex" && input.relation === "sent") ||
  (input.sender === "codex" && input.receiver === "me" && input.relation === "received")
)), { path: ["codexHost"], message: "Expected a directional Codex conversation" });

/** @spec A pushed observation has a producer-scoped identity independent of message text and Topic grouping.
 * @spec Authenticated Codex observations bind the existing Me and the installation identity. Hostnames are display evidence.
 * @case tests/pushed-input.test.ts
 * @link docs/channel/web.md#外部推送-input
 */
export async function acceptPushedInput(topics: TopicStore, persons: Persons, input: z.infer<typeof PushedInputSchema>): Promise<InputReceipt> {
  const { producer, id, text, relation, attention, topicKey, topicName, ...participants } = input;
  const inputKey = `push:${producer}:${id}`;
  const inputId = inputIdentity({ inputKey })!.name;
  const previous = topics.inputStore.receipt(inputId);
  if (previous) return { inputId, at: previous.at };
  let sender, receiver;
  if (input.codexHost) {
    const host = input.codexHost;
    const me = await persons.findIdentity(LOCAL_ME);
    if (!me) throw new Error("Local Me identity unavailable");
    const codex = await persons.observe({ provider: "codex", scope: "installation", id: host.installationId },
      `codex-${host.os}-${host.hostname ?? host.ip}`.slice(0, 200));
    [sender, receiver] = relation === "sent" ? [personRef(me), personRef(codex)] : [personRef(codex), personRef(me)];
  }
  const resource = await topics.submit(inputId, {
    inputKey, origin: "source", originId: SOURCES.push.id, text, relation: relation ?? "observed", attention, topicKey, topicName,
    sender, receiver, observation: { producer, id, ...participants },
  });
  return { inputId: resource.metadata.name, at: resource.metadata.creationTimestamp };
}
