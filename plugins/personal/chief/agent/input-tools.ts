import { getCurrentTools, getToolStateChanges, toToolDeclaration } from "@earendil-works/pi-ai";
import type { World, SelectWorldTools } from "../../execution/world.ts";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { projectChiefHistory } from "./history.ts";
import type { TSchema } from "typebox";
import { BUSINESS_INPUT_ORIGINS, INPUT_ORIGINS, isInternalInput, type InputOrigin } from "../../input/model.ts";
export { INPUT_ORIGINS, BUSINESS_INPUT_ORIGINS };
export interface ChiefToolDefinition<T extends TSchema = TSchema> extends ToolDefinition<T> { inputOrigins: readonly InputOrigin[] }
export interface ChiefInputTask {
  executionId: string;
  origin: InputOrigin;
  inputs: { id: string; directory?: string; ongoingUid?: string; summaryOwnerUid?: string; origin: InputOrigin; text: string }[];
}
export interface ChiefInputBinding {
  read(deliveryId?: string): ChiefInputTask;
  ongoingUid?(id: string): Promise<string | undefined>;
  noteSummaryOwner?(id: string): Promise<string | undefined>;
  onProjection?(executionId: string, results: number, charsSaved: number): void;
  onUsageError?(error: unknown): void;
  changed(task: ChiefInputTask, tools: string[]): void;
}
const instructions: Record<InputOrigin, string> = {
  comment: "Use read_input for the full feedback and its original context. Apply relevant corrections and retain lasting preferences when appropriate. If a reply is useful, reply privately with say(respondToInputId).",
  channel: "Decide from the message and its context whether a reply or action is needed. Follow the resident Topic summary. Answer, delegate or schedule through the tools available here.",
  source: "Assess the observed business facts within existing authority. Update relevant Work with progress. Save evidenced facts or reusable procedures in Notes when worth retaining. Observation is not new authorization. Leave tree organization and durable summary maintenance to their own Inputs.",
  chief: "Handle the recorded business decision within its existing authorization. Update the responsible Work and retain useful knowledge in Notes as needed. Leave tree organization and durable summary maintenance to their own Inputs.",
  "aide:handoff": "Handle the request forwarded by Gate within the original user authorization. You are speaking in the Gate conversation. For supplements read the original delegated request by requestId as needed, verify existing effects and continue the same action once. Read all admitted supplements before acting. Perform the combined request once, directly or through existing Work. Use say(respondToInputId) to ask questions and return the verified result or concrete failure to Me in the original conversation.",
  "aide:followup": "Read the specified Ongoing, related Inputs, Work results and replies from Me. If the matter closed, finish silently. An updated check time does not invalidate the open question. When evidence establishes closure, upsert_work with the outcome and basis. The next check defaults to one hour after delivery. Record progress and set a different checkAt when appropriate. Finish a question update before using ask_me. When a consequential fact is missing, ask Me privately with ask_me, then await the reply.",
  "aide:stow": "Session maintenance is handled directly by the runtime.",
  "aide:summary": "Review only the named owner. Read the whole current summary and relevant Notes. Lead with one self-contained sentence about the subject and its relevance to Me. For longer summaries use short Markdown sections for distinct concerns. Give each part a specific short name. Place the source and date near consequential claims when known, separating reports, inferences and verified outcomes. What should someone encountering this owner on a different matter already understand? Preserve valid insights from other domains at the scope the evidence supports. Give readers enough context to recognize what applies, what they may need to ask, and when new evidence calls for a different interpretation. Include conditions, exceptions or uncertainty where they matter. Leave case history in the supporting Notes. Check any generalization against the actual outcome and narrow or remove claims the evidence no longer supports. Preserve disclosure, attribution and explicit corrections. Re-read on version conflict.",
  "aide:curate": "Review recent business Inputs and this domain session, including user corrections and completed outcomes. Create ordinary Notes for missing durable knowledge, update existing Notes, and retire superseded material. Review Task, Routine and Ongoing using current evidence and existing authority. Identify missing or changed responsibilities, look up existing Work before creating any, and use append_input for material related to existing Work. Confirm the destination before retiring a redundant source Note or winding down superseded Work. Read the changed ordinary Notes, related Notes, source Inputs, Work and existing summaries. Correct partial or outdated claims. Classify retained draft Notes that lack nature. Verify any outstanding responsibility against current Work before acting on it. Use split_note for mixed material. For duplicate Notes, update the existing destination before pruning or retiring the source. Use confirm_curated_notes to confirm the final noteId and version of every ordinary Note reviewed or written, including merge destinations. When a grouping loses its purpose, check its complete knowledge. Use release_topic only after confirming it is dispensable or preserved elsewhere. For changed lasting understanding of a person, use comment_node with their UID, purpose summary and the supporting Note UID. For misplaced material, leave a move comment on it with the reason and suggested destination. For a stable source such as a group chat, compare the Topic's established responsibility with recent Inputs and session decisions. Comment on the whole Topic when its continuing business has shifted. File isolated discussions individually. Use versions returned by fresh reads or writes. If a version changed, reread and correct rejected entries, or omit unresolved Notes to defer them explicitly.",
  "aide:organize": "File each Input by its event and movable Work by its complete responsibility. Read an ordinary Note in full and place it intact: starting from a Topic that covers its entire scope, descend while one child still covers all its information. Stop at the deepest such Topic. A Note spanning sibling scopes belongs intact at their nearest common parent. Later, if the Note outgrows its content budget, curation can consider splitting it and filing each resulting Note by the same rule. When one source repeatedly covers distinct subjects that deserve separate knowledge, reuse matching children or use split_topic once per new subject. Check past Inputs and Notes first. Volume or a one-off tangent alone is insufficient. Keep shared or unclear material on the primary. File matching Inputs, Notes and movable Work on the children. Future Inputs with the same key are classified by their summaries. To merge redundant branches, consolidate material before dissolving the redundant non-primary. Use move_topic for Topic moves inside this domain. For domain_change, inspect the current tree after a transfer. Read incomingTopicUids and their move reasons. Compare each arrival with existing branches and choose the deepest parent covering the whole subtree. After departures, check remaining groupings, Notes and Work for misplaced material. Keep valid placements. Stay within this domain. For groupings in material_distribution, review empty or single-child groupings, long quiet branches and redundant summaries. Compare the parent and child responsibilities. Keep meaningful groups even when quiet. Only dissolve_topic within this domain after filing all business material and confirming no independent purpose remains. Read the group and sole child with read_topic first. Leave domain dissolution to Weave. For multiple_summaries, read all referenced Summary parts and place each intact at its deepest suitable Topic. Preserve Summary role unless the material belongs in an ordinary Note. Keep a part in place if no better owner exists. For material_distribution, use the counts to choose where to inspect the underlying evidence. Repeated low-information Inputs may justify few Notes or one Work. Correctly filed material can stay as it is. Check move suggestions in the comments returned with each node against its current evidence and placement. Use comment_node with purpose move on a Topic to suggest a different domain. Preserve evidence and disclosure.",
};
// Bundled tools have no Personal metadata upstream; their capabilities are declared at this assembly boundary.
const bundled: { name: string; inputOrigins: readonly InputOrigin[] }[] = [
  ...["read", "grep", "find", "ls"].map(name => ({ name, inputOrigins: INPUT_ORIGINS })),
  ...["bash", "edit", "write"].map(name => ({ name, inputOrigins: BUSINESS_INPUT_ORIGINS })),
];
export function toolsForInput(tools: readonly { name: string; inputOrigins: readonly InputOrigin[] }[], origin: InputOrigin): string[] {
  return tools.filter(tool => tool.inputOrigins.includes(origin)).map(tool => tool.name);
}
/**
 * @spec Each provider request exposes only tools declared for its current Input origin; selection never unions task capabilities.
 * @spec A native delivery selects its own origin and materials, including all members of a sealed Batch.
 * @why A smaller tool list focuses the model on the current task; execution checks also reject stale or unavailable calls.
 * @link docs/personal/chief.md
 */
export function bindChiefInputs(session: AgentSession, world: World, binding: ChiefInputBinding): SelectWorldTools {
  const extensions = bundled.filter(tool => session.getActiveToolNames().includes(tool.name));
  const beforeTool = session.agent.beforeToolCall;
  let current: ChiefInputTask | undefined;
  let names: string[] = [];
  let allowed: Set<string> | undefined;
  let deliveryId: string | undefined;
  let projectedExecution: string | undefined;
  let usageTag: string | undefined;
  const begin: SelectWorldTools = (activation, id) => {
    if (id && (!current || !id.startsWith(current.executionId + ":"))) return;
    const task = binding.read(id);
    if (id && !task.inputs.length) return;
    deliveryId = id;
    allowed ??= new Set(session.getActiveToolNames());
    current = task;
    const catalog = activation ? world.toolsFor(activation) : world.io.tools;
    const tools = catalog.filter(tool => !tool.inputOrigins || tool.inputOrigins.includes(task.origin));
    names = [...tools.map(tool => tool.name), ...toolsForInput(extensions, task.origin)].filter(name => allowed!.has(name));
    session.setActiveToolsByName(names);
    binding.changed(current, names);
  };
  const prepareRequest = session.agent.prepareRequest;
  session.agent.prepareRequest = (request, signal) => {
    const tag = current && JSON.stringify([current.executionId, current.origin]);
    if (current && usageTag !== tag) {
      try {
        const origin = isInternalInput(current) ? current.origin : "business";
        session.sessionManager.appendCustomEntry("aide.usage-origin", { origin });
        usageTag = tag;
      } catch (error) { binding.onUsageError?.(error); }
    }
    return prepareRequest?.(request, signal);
  };
  // Native request projection rebuilds history; keep task instructions in the replaceable context projection.
  const transform = session.agent.transformContext;
  session.agent.transformContext = async (messages, signal) => {
    const native = transform ? await transform(messages, signal) : messages;
    if (!current) throw new Error("Chief Input task is not selected");
    const { history, results, charsSaved } = projectChiefHistory(native, current.executionId);
    if (results && projectedExecution !== current.executionId) {
      projectedExecution = current.executionId;
      binding.onProjection?.(current.executionId, results, charsSaved);
    }
    const at = history.findIndex(message => message.role !== "system");
    const prefix = at < 0 ? history.length : at;
    // Pi declares tools before it emits queued messages. A direct delivery may switch origin
    // after that declaration; align this request with the callable loadout at the same boundary.
    const changes = deliveryId && getToolStateChanges(getCurrentTools(history), session.agent.state.tools.map(toToolDeclaration));
    const loadout = changes && (changes.toolsAdded.length || changes.toolsRemoved.length)
      ? [{ role: "system" as const, content: "", timestamp: 0, ...changes }] : [];
    return [...history.slice(0, prefix), {
      role: "custom" as const, customType: "aide.chief-task", display: false, timestamp: 0,
      content: `Current Input origin: ${current.origin}\n${instructions[current.origin]}\nAdmitted inputs for this task: ${JSON.stringify(current.inputs.slice(0, 10).map(({ id, text, directory }) => ({ inputId: id, text, directory })))}\nOther origins are background evidence only.`,
    }, ...history.slice(prefix), ...loadout];
  };
  session.agent.beforeToolCall = async (context, signal) => {
    const live = binding.read(deliveryId);
    if (!current || live.executionId !== current.executionId || !names.includes(context.toolCall.name))
      return { block: true, reason: "Tool is unavailable for the current Chief Input task" };
    if (current.origin === "aide:summary" && ["upsert_note", "prune_note", "split_note", "retire_note"].includes(context.toolCall.name)) {
      const args = context.args as { noteId?: string; summaryOf?: { uid?: string } };
      const uid = args.noteId ? await binding.noteSummaryOwner?.(args.noteId) : args.summaryOf?.uid;
      const selected = current.inputs.find(i => i.summaryOwnerUid === uid);
      if (!uid || !selected || !live.inputs.some(i => i.id === selected.id && i.summaryOwnerUid === uid))
        return { block: true, reason: "Only the admitted Summary owner may be edited" };
    }
    if (["upsert_work", "ask_me"].includes(context.toolCall.name) && current.origin === "aide:followup") {
      const args = context.args as { kind?: string; workId?: string };
      const id = (args.kind === "ongoing" || context.toolCall.name === "ask_me") && args.workId;
      const uid = id && await binding.ongoingUid?.(id);
      if (!uid || !current.inputs.some(i => i.ongoingUid === uid && live.inputs.some(l => l.id === i.id)))
        return { block: true, reason: "Use only the Ongoing referenced by the admitted followup" };
    }
    if (context.toolCall.name === "upsert_work" && current.origin === "aide:curate") {
      const args = context.args as { workId?: string; sourceId?: string; inputId?: string };
      if (!args.workId && !args.sourceId && !args.inputId)
        return { block: true, reason: "Identify the source Note, Work or business Input for the new responsibility" };
    }
    return beforeTool?.(context, signal);
  };
  return begin;
}
