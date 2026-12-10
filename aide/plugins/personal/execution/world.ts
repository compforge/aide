import { deliveredMessageId } from "../../../agents/pi/input.ts";
import type { ResourceOwnerReference } from "@compforge/aide-plugin";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ReadBackground } from "../../../agents/background.ts";
import { createPiAgent, type PiAgentOptions } from "../../../agents/pi/agent.ts";
import type { Activation, InputMessage, TimerMessage } from "../messages.ts";
import type { InputOrigin } from "../input/model.ts";

export type { Activation } from "../messages.ts";

type BundledTools = Pick<PiAgentOptions, "nativeTools" | "extensionPaths" | "extensionToolNames" | "extensionFactories">;
type WorldTool = ToolDefinition & { inputOrigins?: readonly InputOrigin[] };

type WorldIO = BundledTools & { tools: readonly WorldTool[] };

/** @spec The owner retains history; current knowledge and bound I/O are supplied on each activation.
 * @link docs/personal/world.md
 */
export interface World {
  readonly owner: ResourceOwnerReference;
  readonly session: { scope: string; sessionId?: string };
  readonly instructions: readonly string[];
  readonly readKnowledge: ReadBackground;
  /** Session registration catalog; the harness loads native tools and extensions once. */
  readonly io: WorldIO;
  toolsFor(activation: Activation): readonly WorldTool[];
}

export function resourceWorld(owner: ResourceOwnerReference, sessionId: string | undefined,
  readKnowledge: ReadBackground, io: WorldIO, instructions: readonly string[] = []): World {
  const role = owner.kind === "Topic" ? "chief" : owner.kind.toLowerCase();
  return { owner, session: { scope: `${role}:${owner.uid}`, sessionId }, instructions, readKnowledge, io,
    toolsFor(activation) {
      const origin = activation.kind === "input" ? activation.delivery.inputs[0]?.origin : undefined;
      return io.tools.filter(tool => !tool.inputOrigins || (origin && tool.inputOrigins.includes(origin)));
    },
  };
}

export type SelectWorldTools = (activation?: Activation, deliveryId?: string) => void;

type WorldRunOptions = Pick<PiAgentOptions, "cwd" | "config" | "systemPrompt" | "sessionFile">;

/** @spec Queued inputs switch capabilities when delivered. Opening a native session only registers its catalog. */
export async function openWorld(world: World, { cwd, config, systemPrompt, sessionFile }: WorldRunOptions,
  bind?: (session: AgentSession) => SelectWorldTools) {
  const { tools: catalog, ...bundled } = world.io;
  const instructions = world.instructions.length ? [systemPrompt, ...world.instructions].filter(Boolean).join("\n\n") : systemPrompt;
  const session = await createPiAgent({ cwd, config, systemPrompt: instructions, sessionFile, ...bundled, ...world.session,
    background: world.readKnowledge, tools: [...catalog] });
  const managed = new Set(catalog.map(tool => tool.name));
  let permitted: Set<string> | undefined;
  const select = bind?.(session) ?? ((activation?: Activation) => {
    if (!activation) return;
    const active = session.getActiveToolNames();
    permitted ??= new Set(active);
    const names = world.toolsFor(activation).map(tool => tool.name).filter(name => permitted!.has(name));
    const selected = [...active.filter(name => !managed.has(name)), ...names];
    if (active.length !== selected.length || selected.some(name => !active.includes(name))) session.setActiveToolsByName(selected);
  });
  const activate = (message: { customType?: string; details?: unknown }, deliveryId?: string) => {
    if (message.customType === "aide.input") {
      const delivery = message.details as Partial<InputMessage["details"]> | undefined;
      // Earlier native deliveries only carried deliveryId. Chief resolves their origin from the admission receipt.
      const activation = delivery?.deliveryId && Array.isArray(delivery.inputs) && delivery.inputs[0]?.origin
        ? { kind: "input" as const, delivery: delivery as InputMessage["details"] } : undefined;
      select(activation, deliveryId);
    } else if (message.customType === "aide.timer") {
      select({ kind: "timer", dueAt: (message.details as TimerMessage["details"]).dueAt });
    }
  };
  const prompt = session.prompt.bind(session);
  session.prompt = async (...args) => { select(); return prompt(...args); };
  const send = session.sendCustomMessage.bind(session);
  session.sendCustomMessage = async (message, settings) => {
    if (settings?.triggerTurn && !session.isStreaming) activate(message);
    return send(message, settings);
  };
  session.agent.subscribe(event => {
    if (event.type !== "message_end") return;
    const id = deliveredMessageId(event.message);
    if (!id) return;
    if (event.message.role === "custom") activate(event.message, id);
    else select(undefined, id);
  });
  return session;
}
