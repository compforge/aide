import type { ResourceRef } from "@compforge/aide-plugin";
import type { AddressRef } from "../address/model.ts";
import type { PersonRef } from "../person/model.ts";
import type { TopicResource } from "../topic/model.ts";
import { digest } from "../identity.ts";
import { resourceRef } from "./state.ts";
import type { InputSpec, InputStatus } from "./model.ts";
import type { InputStore } from "./store.ts";

export type CommentTarget = { kind: "Output" | "Ongoing"; id: string; uid: string };
export type CommentContact = { source: AddressRef; sender?: PersonRef };
export const commentIndex = (target: Pick<CommentTarget, "kind" | "uid">) => JSON.stringify([target.kind, target.uid]);
export const commentInputId = (target: Pick<CommentTarget, "kind" | "uid">, key: string) => digest(["web-comment", target.kind, target.uid, key]);

/** @spec Comment provenance pins the subject UID. The Input travels from Me's private Web address to the subject's existing processing flow.
 * @link docs/personal/input.md#评论
 */
export function commentDraft(topic: TopicResource, target: ResourceRef & { uid: string }, text: string, contact: CommentContact, at: string) {
  const ref = resourceRef(topic);
  const spec: InputSpec = { ...contact, origin: "comment", originId: "web", originRef: target, relation: "sent", topicId: topic.spec.id, text };
  const status: InputStatus = { topic: ref, route: { completedAt: at, result: { topics: [ref], reason: "Me commented on " + target.kind } } };
  return { spec, status };
}

export function commentsFor(inputs: InputStore, target: CommentTarget) {
  return inputs.query("commentTarget", commentIndex(target))
    .filter(input => input.spec.originRef?.name === target.id)
    .map(input => ({ inputId: input.metadata.name, uid: input.metadata.uid, text: input.spec.text, at: input.metadata.creationTimestamp }))
    .sort((a, b) => a.at.localeCompare(b.at) || a.inputId.localeCompare(b.inputId));
}
