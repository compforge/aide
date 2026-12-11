import type { ResourceRef } from "@compforge/aide-plugin";
import { digest } from "../identity.ts";
import { GATE_TOPIC_ID, TOPIC_TYPE } from "./model.ts";

type TopicTreeNode = { status: Pick<import("./model.ts").TopicStatus, "move"> };
export const isRootTopicRef = (ref: ResourceRef | undefined): boolean => !!ref && ref.apiVersion === TOPIC_TYPE.apiVersion
  && ref.kind === TOPIC_TYPE.kind && ref.namespace === "v1" && ref.name === digest(GATE_TOPIC_ID);
/** @spec The root Chief serves Gate, the unique parentless Topic. Each direct child is a domain Topic served by its domain Chief.
 * @link docs/personal/topic.md
 */
export const isRootTopic = (topic: TopicTreeNode | undefined): boolean => !!topic && !topic.status.move?.parentRef;
export const isDomainTopic = (topic: TopicTreeNode): boolean => isRootTopicRef(topic.status.move?.parentRef);
export const isProcessingRoot = (topic: TopicTreeNode): boolean => isRootTopic(topic) || isDomainTopic(topic);
