import { iconFor } from "@compforge/aide-plugin";
import { CHANNELS, type ChannelDefinition } from "./definition.ts";
import { SOURCES } from "../../plugins/personal/source/definition.ts";
import type { SourceDefinition } from "../../plugins/personal/source/input.ts";
import type { InputSpec } from "../../plugins/personal/input/model.ts";

const inputDefinitions = new Map<string, ChannelDefinition | SourceDefinition>([
  ...Object.values(CHANNELS).map((definition) => [`channel:${definition.id}`, definition] as const),
  ...Object.values(SOURCES).map((definition) => [`source:${definition.id}`, definition] as const),
]);
export function inputDefinition(origin: Pick<InputSpec, "origin" | "originId">) {
  if (["aide:curate", "aide:followup", "aide:organize", "aide:summary", "aide:stow"].includes(origin.origin)) return { id: origin.origin, label: ({ "aide:curate": "梳理", "aide:followup": "跟进", "aide:organize": "组织", "aide:summary": "摘要复核", "aide:stow": "收工整理" } as Record<string, string>)[origin.origin]!, icon: iconFor("harness:chief") };
  if (origin.origin === "aide:handoff") return { id: origin.originId, label: "Gate 请求", icon: iconFor("harness:chief") };
  if (origin.origin === "chief" && origin.originId === "personal.chief") return { id: origin.originId, label: "Chief 请求", icon: iconFor("harness:chief") };
  const definition = inputDefinitions.get(`${origin.origin}:${origin.originId}`);
  if (!definition) throw new Error(`Unknown input definition: ${origin.origin}:${origin.originId}`);
  return definition;
}
