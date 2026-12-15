import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import { TopicDecisionsSchema } from "../../plugins/personal/topic/organization.ts";
import type { UsageCall, UsageRole } from "../../plugins/personal/observation/usage-store.ts";

export interface Selection {
  session: string;
  role: UsageRole;
  calls: Map<string, UsageCall>;
}

export async function sessionFiles(directory: string) {
  const paths = new Map<string, string | null>();
  for (const name of await readdir(directory)) {
    if (!name.endsWith(".jsonl")) continue;
    const id = name.slice(name.lastIndexOf("_") + 1, -6);
    paths.set(id, paths.has(id) ? null : join(directory, name));
  }
  return paths;
}

export class EvidenceGap extends Error {}

export interface Tool {
  id: string;
  name: string;
  result?: string;
  failed?: boolean;
  failure?: string;
  splitSource?: string;
  tree?: { depth: number; after?: string };
  decisions?: string[];
}
// Keep raw tool content out of reports. Match stable diagnostics before grouping the rest.
function failureKind(text: string) {
  if (text.includes("spec must contain only lossless JSON values")) return "invalidSpec";
  if (text.startsWith("Validation failed for tool")) return "invalidArguments";
  if (text.includes("Invalid or expired cursor")) return "invalidCursor";
  if (text.includes("Node is unavailable in this directory")) return "nodeUnavailable";
  if (/version conflict|version changed/i.test(text)) return "versionConflict";
  return "other";
}

export interface Response {
  call: UsageCall;
  stop: string;
  durationMs?: number;
  tools: Tool[];
  afterRoute?: string;
}

/** @spec Join model responses on (session, entry). Match tool results only on the same
 * Pi branch with the requested call ID. A window ending mid-round leaves open calls.
 * @link eval/references/observation.md
 * @case tests/trajectory-eval.test.ts
 */
export async function readSession(path: string, selected: Selection, until: number) {
  const responses = new Map<string, Response>();
  const rounds = new Map<string, Tool[]>();
  const routed = new Set<string>();
  const treeDepths = new Map<string, number>();
  const size = (await stat(path)).size;
  if (!size) throw new EvidenceGap("empty file");
  const stream = createReadStream(path, { end: size - 1, highWaterMark: 512 * 1024 });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let header = false, scope = false, malformed = 0;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let entry: FileEntry;
      try { entry = JSON.parse(line); }
      catch { malformed++; continue; }
      if (!header) {
        if (entry?.type !== "session" || entry.id !== selected.session) throw new EvidenceGap("session mismatch");
        header = true;
        continue;
      }
      if (entry?.type === "session") throw new EvidenceGap("duplicate header");
      if (entry?.type === "custom" && entry.customType === "aide.agent-scope") {
        const value = (entry.data as { scope?: string } | null)?.scope;
        if (!value?.startsWith(selected.role + ":")) throw new EvidenceGap("scope mismatch");
        scope = true;
      }
      if (entry?.type !== "message") continue;
      const message = entry.message;
      if (message.role === "assistant") {
        const call = selected.calls.get(entry.id);
        if (!call) continue;
        if (responses.has(entry.id) || Date.parse(entry.timestamp) !== call.at) throw new EvidenceGap("entry mismatch");
        const tools: Tool[] = [];
        for (const part of message.content) {
          if (part.type !== "toolCall") continue;
          const tool: Tool = { id: part.id, name: part.name };
          if (selected.role === "chief" && part.name === "split_note") {
            const { noteId, version } = part.arguments ?? {};
            if (typeof noteId === "string" && typeof version === "string") tool.splitSource = JSON.stringify([noteId, version]);
          }
          if (part.name === "tree_nodes") {
            const { depth = 2, after } = part.arguments ?? {};
            if (typeof depth === "number") tool.tree = { depth, after: typeof after === "string" ? after : undefined };
          }
          tools.push(tool);
        }
        const afterRoute = message.stopReason === "stop" && !tools.length && entry.parentId && routed.has(entry.parentId)
          ? entry.parentId : undefined;
        responses.set(entry.id, { call, stop: message.stopReason, durationMs: message.durationMs, tools, afterRoute });
        if (tools.length) rounds.set(entry.id, tools);
      } else if (message.role === "toolResult" && entry.parentId && Date.parse(entry.timestamp) < until) {
        const tools = rounds.get(entry.parentId);
        if (!tools) continue;
        rounds.set(entry.id, tools);
        const matching = tools.filter(tool => tool.id === message.toolCallId && tool.name === message.toolName);
        const tool = matching[0];
        if (!tool || matching.length !== 1 || tool.result) { malformed++; continue; }
        tool.result = entry.id;
        tool.failed = message.isError;
        const text = message.content.find(part => part.type === "text")?.text ?? "";
        if (message.isError) {
          tool.failure = failureKind(text);
          // @link src/host/resource/fs-query.ts
          if (tool.failure === "invalidCursor" && tool.tree?.after) {
            const depth = treeDepths.get(tool.tree.after);
            if (depth !== undefined && depth !== tool.tree.depth) tool.failure = "cursorDepthChanged";
          }
        }
        if (message.isError !== false) continue;
        if (tool.tree) {
          try {
            const next = JSON.parse(text)?.next;
            if (typeof next === "string") treeDepths.set(next, tool.tree.depth);
          } catch { malformed++; }
        }
        if (selected.role === "route" && tool.name === "route_input") routed.add(entry.id);
        if (selected.role === "weave" || selected.role === "chief") {
          const details = message.details as { topicDecisions?: unknown; weaveDecisions?: unknown } | undefined;
          const decisions = details?.topicDecisions ?? details?.weaveDecisions;
          if (decisions === undefined) continue;
          const parsed = TopicDecisionsSchema.safeParse(decisions);
          if (parsed.success) tool.decisions = parsed.data.map(d => d.action);
          else malformed++;
        }
      }
    }
  } finally { stream.destroy(); }
  if (!scope) throw new EvidenceGap("missing role scope");
  return { responses, malformed };
}
