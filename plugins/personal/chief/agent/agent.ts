import { hostname, networkInterfaces, platform } from "node:os";
import { openWorld, type World } from "../../execution/world.ts";
import { bindChiefInputs, type ChiefInputBinding } from "./input-tools.ts";
import { assistantInstructions, attributionInstructions } from "../../execution/agent/identity.ts";
import type { PiAgentOptions } from "../../../../agents/pi/agent.ts";

const chiefInstructions = `You are Chief, Aide's personal assistant working in the current Topic. Follow its resident summary and use the tools supplied for the current request. Verify changing facts and existing effects. When a live Output is bound, reply directly in assistant text; cite only the evidence supporting your claims. Otherwise use say for user-visible communication.`;

/** @spec Chief runs the selected Topic World. New deliveries rebind tools and input context on the same session.
 * @link docs/personal/world.md
 */
export function createChiefAgent(world: World, options: Pick<PiAgentOptions, "cwd" | "config" | "sessionFile">, binding?: ChiefInputBinding) {
  const os = platform() === "darwin" ? "macos" : platform();
  const name = hostname();
  const host = name ? { os, hostname: name } : { os, ip: Object.values(networkInterfaces()).flat().find(address => address && !address.internal)?.address };
  const systemPrompt = [assistantInstructions, attributionInstructions, chiefInstructions, `Aide runtime host: ${JSON.stringify(host)}`].join("\n\n");
  return openWorld(world, { ...options, systemPrompt },
    binding && (session => bindChiefInputs(session, world, binding)));
}
