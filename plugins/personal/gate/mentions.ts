import type { RoutingContext } from "../route/delivery.ts";
import { commitStatus } from "../status.ts";
import { INPUT_TYPE } from "../input/model.ts";
import { resourceRef, type Input } from "../input/state.ts";
import { TOPIC_TYPE, type TopicResource } from "../topic/model.ts";
import { externalActivity } from "../topic/activity.ts";
import { gateHandoff } from "./input.ts";

/** @spec An unambiguous leading @root addresses that Chief without a Gate model call.
 * Ambiguous names, multiple addressees and ordinary language stay with Gate.
 * @link docs/personal/gate.md
 */
export async function routeGateMention(context: RoutingContext, input: Input, gate: TopicResource) {
  const selected = input.spec.originId === "web" && input.spec.observation?.gateMentionUid;
  const selectedName = input.spec.observation?.gateMentionName;
  const text = input.spec.text.trimStart();
  const match = /^@([^\s，,:：]+)(?=[\s，,:：]|$)/u.exec(text);
  if ((!match && !selected) || selected === gate.metadata.uid || (!selected && match?.[1]?.toLowerCase() === "gate")) return false;
  const prefix = selected && typeof selectedName === "string" ? "@" + selectedName : match?.[0];
  if (!prefix || !text.startsWith(prefix)) return false;
  if (/(?:^|[\s，,:：])@\S/u.test(text.slice(prefix.length))) {
    context.logger.info("Gate coordinates multiple addressees", { attributes: { inputId: input.metadata.name } });
    return false;
  }
  const name = prefix.slice(1).toLowerCase();
  const roots = await context.resources.list<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE,
    { matchIndex: { name: "root", value: "root" } });
  const matches = roots.filter(r => selected ? r.metadata.uid === selected : [r.spec.id, r.spec.name, r.metadata.uid].some(s => s?.toLowerCase() === name));
  if (matches.length !== 1) {
    context.logger.info("Gate mention needs routing", { attributes: { inputId: input.metadata.name, candidates: matches.length } });
    return false;
  }
  const topic = matches[0]!, draft = gateHandoff(input, gate, topic);
  const at = draft.status.route.completedAt, owner = resourceRef(gate);
  await commitStatus(context.resources, [
    { operation: "patchStatus", resource: topic, patch: externalActivity(topic, at) },
    { operation: "patchStatus", resource: gate, patch: externalActivity(gate, at) },
    { operation: "patchStatus", resource: input, patch: { topic: owner, assess: { topic: owner, completedAt: at },
      route: { completedAt: at, result: { topics: [owner], reason: `Gate direct mention: ${topic.metadata.uid}` } } } },
    { operation: "create", type: INPUT_TYPE, name: draft.id, spec: draft.spec, status: draft.status },
  ]);
  context.logger.info("Gate mention forwarded", { attributes: { sourceInputId: input.metadata.name, topicUid: topic.metadata.uid, inputId: draft.id, addressing: selected ? "selection" : "text" } });
  return true;
}
