import type { ResourceReader } from "@compforge/aide-plugin";
import { INPUT_TYPE, isInternalInput, InputAttention, deliveryFinished, deliveryRetryDue, type InputSpec, type InputStatus } from "../input/model.ts";
import { inputExpired } from "../input/retention.ts";
import type { Input } from "../input/state.ts";
import type { TopicResource } from "../topic/model.ts";
import { isProcessingRoot, isDomainTopic } from "../topic/boundary.ts";

/** Prepared queue order is shared by initial admission and in-flight delivery. */
export async function preparedInputs(resources: ResourceReader, owner: Readonly<TopicResource>, limit = 10, businessOnly = false, retryDelayMs = 60_000, allowInternal?: (input: Input) => boolean) {
  if (!isProcessingRoot(owner)) return [];
  const domain = isDomainTopic(owner);
  const result: Input[] = [];
  for (const attention of [InputAttention.Immediate, InputAttention.High, InputAttention.Normal]) {
    const matchIndex = { name: "assessReadyArrival", value: JSON.stringify([owner.metadata.uid, attention]) };
    let cursor = "";
    do {
      const page = await resources.page<InputSpec, InputStatus>(INPUT_TYPE, { namespace: owner.metadata.namespace, matchIndex, continue: cursor, limit: 10 });
      for (const input of page.items) {
        if (!deliveryRetryDue(input.status.assess, retryDelayMs) || input.metadata.deletionTimestamp || input.status.batchId || inputExpired(input) || deliveryFinished(input.status.assess)
          || input.status.assess?.executionId || result.some(i => i.metadata.uid === input.metadata.uid)) continue;
        const internal = isInternalInput(input.spec);
        if (businessOnly && internal && !allowInternal?.(input)) continue;
        if (internal) return result.length ? result : [input];
        if (result.length && result[0]!.spec.origin !== input.spec.origin) return result;
        const request = result[0]?.spec.handoff?.requestId;
        if (result.length && domain && (!request || request !== input.spec.handoff?.requestId)) return result;
        result.push(input);
        if (result.length >= limit || (domain && !input.spec.handoff?.requestId)) return result;
      }
      cursor = page.metadata.continue;
    } while (cursor);
    if (attention === InputAttention.Immediate && result.length) break;
  }
  return result;
}
