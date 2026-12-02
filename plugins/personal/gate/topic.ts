import { isGateTopic } from "../topic/boundary.ts";
import type { ResourceClient } from "@compforge/aide-plugin";
import { digest } from "../identity.ts";
import { GATE_TOPIC_ID, TOPIC_TYPE, type TopicResource, type TopicSpec, type TopicStatus } from "../topic/model.ts";

export const gateSummary = "Follow each request from Me through to a reply in this conversation. Normally leave domain actions to the responsible Chief. If a Chief has replied or asked Me a question, let the Chief continue. When no domain can take a request, handle it here. Own global responsibilities such as cross-domain daily briefings. If a delegated request lacks a reply, check the receipt and explain its progress or blocker to Me.";

/** @spec Gate is a persistent singleton conversation and global tree root; domain children keep independent ownership.
 * @link docs/personal/gate.md
 */
export async function ensureGateTopic(resources: ResourceClient): Promise<TopicResource> {
  const name = digest(GATE_TOPIC_ID), ref = { ...TOPIC_TYPE, namespace: "v1" as const, name };
  const existing = await resources.get<TopicSpec, TopicStatus>(ref);
  if (existing) {
    if (!isGateTopic(existing) || existing.metadata.deletionTimestamp) throw new Error("Reserved Gate identity is occupied");
    return existing;
  }
  try {
    return await resources.create<TopicSpec, TopicStatus>(TOPIC_TYPE, {
      name, spec: { id: GATE_TOPIC_ID, name: "Gate", review: { enabled: false } }, status: { receipts: [] },
    });
  } catch (error) {
    if (!String(error).includes("resource already exists")) throw error;
    const created = await resources.get<TopicSpec, TopicStatus>(ref);
    if (!created || !isGateTopic(created) || created.metadata.deletionTimestamp) throw error;
    return created;
  }
}
