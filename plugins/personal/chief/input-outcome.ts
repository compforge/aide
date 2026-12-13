import type { Input } from "../input/state.ts";
import type { TopicResource, TopicStatus } from "../topic/model.ts";
import { domainChange, reviewEvidence } from "../input/review.ts";
import { completeChiefWork } from "./workload.ts";

/** @spec Completion facts commit with the Input receipt, without a second Secretary acknowledgement.
 * @case tests/topic-secretary.test.ts
 */
export function inputOutcome(input: Input, owner: TopicResource, at: string): Partial<TopicStatus> {
  if (input.spec.origin === "aide:stow") return {};
  const local = input.spec.originRef?.uid === owner.metadata.uid;
  const evidence = local ? reviewEvidence(input.spec) : undefined;
  const change = local ? domainChange(input.spec) : undefined;
  return { chiefWorkload: completeChiefWork(owner, at, input.spec.origin === "aide:curate" || input.spec.origin === "aide:summary", evidence),
    ...(change && { notifiedWeaveRevision: Math.max(owner.status.notifiedWeaveRevision ?? 0, change.weaveRevision) }),
  };
}
