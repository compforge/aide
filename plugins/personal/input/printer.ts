import type { ResourcePrinter } from "@compforge/aide-plugin";
import type { Input } from "./state.ts";
import type { InputSpec, InputStatus } from "./model.ts";

/**
 * @spec Render the original Input facts without fetching context or interpreting provider-specific observations.
 * @spec Summaries are bounded single-line previews; descriptions preserve the complete text and any supplied evidence.
 * @link docs/plugin/README.md
 * @case tests/input-printer.test.ts
 */
export const inputPrinter: ResourcePrinter<InputSpec, InputStatus> = {
  describe: describeInput,
  summarize({ spec }) {
    const text = Array.from(spec.text.replace(/\s+/gu, " ").trim());
    return text.length <= 120 ? text.join("") : `${text.slice(0, 119).join("")}…`;
  },
};

export function describeInput({ metadata, spec, status }: Input, material = false, includeObservation = true): string {
  const lines = [
    `${material ? "Source input" : "Input"}: ${metadata.name}`,
    `Origin: ${spec.origin}/${spec.originId}`,
    `Received: ${metadata.creationTimestamp}`,
  ];
  if (!material && status.batchId) lines.push(`Scheduling batch UID: ${status.batchId}\nBatched at: ${status.batchAt}`);
  if (status.initialTopic && status.initialTopic.uid !== status.topic?.uid) lines.push(`First received by Topic: ${status.initialTopic.uid}`);
  if (status.topic) lines.push(`Material Topic: ${status.topic.uid}`);
  if (status.assess?.topic) lines.push(`Processing Topic: ${status.assess.topic.uid}`);
  if (spec.handoff) lines.push(`Handoff: ${JSON.stringify(spec.handoff)}\nDomain owns this request. Reply with say(respondToInputId=the delegated Input ID). Preserve original user evidence and authorization.`);
  if (includeObservation && status.assess && spec.handoff) lines.push(`Delivery receipt: ${JSON.stringify(status.assess)}`);
  if (spec.source) lines.push(`Source address: ${JSON.stringify(spec.source)}`);
  if (spec.topicName !== undefined) lines.push(`Suggested Topic name: ${spec.topicName}`);
  if (spec.topicKey !== undefined) lines.push(`Topic key: ${spec.topicKey}`);
  if (spec.topicId !== undefined) lines.push(`Explicit Topic: ${spec.topicId}`);
  if (spec.relation !== undefined) lines.push(`Relation to Person: ${spec.relation}`);
  if (spec.sensitivity !== undefined) lines.push(`Sensitivity: ${spec.sensitivity}`);
  if (spec.visibility !== undefined) lines.push(`Visibility: ${spec.visibility}`);
  if (spec.sender) lines.push(`Sender Person: ${JSON.stringify(spec.sender)}`);
  if (spec.receiver) lines.push(`Receiver Person: ${JSON.stringify(spec.receiver)}`);
  if (spec.timezone !== undefined) lines.push(`Timezone: ${spec.timezone}`);
  if (spec.originRef) lines.push(`${spec.origin === "comment" ? "Commented resource" : "Source resource"}: ${JSON.stringify(spec.originRef)}`);
  if (!includeObservation && spec.origin === "comment" && typeof spec.observation?.outputText === "string")
    lines.push(`Original Output excerpt: ${JSON.stringify(spec.observation.outputText.slice(0, 500))}`);
  lines.push(`\nText:\n${spec.text}`);
  if (!includeObservation && spec.handoff && typeof spec.observation?.gateContext === "string")
    lines.push(`Context supplied by Gate: ${spec.observation.gateContext}`);
  if (includeObservation && spec.observation !== undefined) lines.push(`\nObservation:\n${JSON.stringify(spec.observation, null, 2)}`);
  return lines.join("\n");
}
