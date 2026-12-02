import type { ResourceRef } from "@compforge/aide-plugin";
import { digest } from "../identity.ts";
import { GATE_TOPIC_ID, TOPIC_TYPE, type TopicSpec } from "./model.ts";

type TopicTreeNode = { spec: Pick<TopicSpec, "parentRef"> };
export const isRootTopicRef = (ref: ResourceRef | undefined): boolean => !!ref && ref.apiVersion === TOPIC_TYPE.apiVersion
  && ref.kind === TOPIC_TYPE.kind && ref.namespace === "v1" && ref.name === digest(GATE_TOPIC_ID);
/** @spec Gate is the unique parentless Topic; its direct children own independent Chiefs and knowledge.
 * @link docs/personal/topic.md
 */
export const isRootTopic = (topic: TopicTreeNode | undefined): boolean => !!topic && !topic.spec.parentRef;
export const isDomainTopic = (topic: TopicTreeNode): boolean => isRootTopicRef(topic.spec.parentRef);
export const isProcessingRoot = (topic: TopicTreeNode): boolean => isRootTopic(topic) || isDomainTopic(topic);
