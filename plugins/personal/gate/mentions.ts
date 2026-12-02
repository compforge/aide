import { deliver, type RoutingContext } from "../route/delivery.ts";
import type { Input } from "../input/state.ts";
import { TOPIC_TYPE, type TopicResource } from "../topic/model.ts";

/** @spec An unambiguous leading @root addresses that Chief without a Gate model call.
 * Gate coordinates ambiguous and multiple addressees. Ordinary messages continue to semantic Route.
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
  await deliver(context, input, [matches[0]!.metadata], "Gate direct mention");
  return true;
}
