import { ResourceAlreadyExists } from "@compforge/aide-plugin";
import { commentDraft, commentInputId, type CommentContact, type CommentTarget } from "../input/comment.ts";
import { resourceRef } from "../input/state.ts";
import { externalActivity } from "../topic/activity.ts";
import { GATE_TOPIC_ID, TOPIC_TYPE } from "../topic/model.ts";
import type { TopicStore } from "../topic/store.ts";
import { mailView } from "../stream/writer.ts";

/** @spec Output comments retain the body the user saw as evidence and reach their Topic's Chief. */
export function appendOutputComment(topics: TopicStore, target: CommentTarget, text: string, key: string, contact: CommentContact) {
  const inputs = topics.inputStore;
  return inputs.storage.transaction(() => {
    const output = topics.outputStore.get(target.id);
    if (!output || output.metadata.uid !== target.uid || output.metadata.deletionTimestamp) return;
    const ref = resourceRef(output);
    const inputId = commentInputId(target, key);
    const previous = inputs.get(inputId);
    if (previous && (previous.spec.originRef?.uid !== ref.uid || previous.spec.text !== text))
      throw new ResourceAlreadyExists("This comment key was already used for different feedback");
    if (previous || inputs.receipt(inputId)) return { inputId };

    const topic = topics.byRef(output.spec.topic) ?? topics.resource(GATE_TOPIC_ID);
    if (!topic) throw new Error("No Topic available to receive Output feedback");
    const { spec, status } = commentDraft(topic, ref, text, contact, new Date().toISOString());
    spec.observation = { outputText: mailView(topics.outputStore, output).text, ...(output.spec.work && { work: output.spec.work }) };
    const input = inputs.submit(topic.spec.id, inputId, spec, { ...status, assess: {} });
    topics.resources.patchStatus(TOPIC_TYPE, topic.metadata.name, externalActivity(topic, input.metadata.creationTimestamp));
    return { inputId };
  });
}
