import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { snapshotResult } from "../../messages.ts";
import { deliveredMessageId } from "../../../../agents/pi/input.ts";

type Message = AgentSession["messages"][number];
type Result = Extract<Message, { role: "toolResult" }>;

function shortResult(message: Result, text: string) {
  const { toolName, details } = message;
  const snapshot = (details as ReturnType<typeof snapshotResult>["details"] | undefined)?.details;
  if (toolName === "read_topic") {
    if (snapshot?.kind !== "topic" || !snapshot.uid) return;
    const { kind, uid, name, version } = snapshot;
    return { kind, uid, name, version };
  }
  if (!["read_note", "list_notes", "list_work", "read_work", "upsert_work"].includes(toolName)) return;
  // Older sessions and Gate pages may carry only part of the resource in the text.
  let body: Record<string, unknown>;
  try { body = JSON.parse(text); } catch { return; }
  if (!body || typeof body !== "object") return;
  if (toolName === "list_work" || toolName === "list_notes") {
    if (Array.isArray(body.items)) return { count: body.items.length, more: !!body.continue };
    return;
  }
  if (toolName === "upsert_work") {
    const { id, uid, kind, title, version, revision, status } = body;
    if (typeof id === "string" && typeof status === "string") return { id, uid, kind, title, version, revision, status };
    return;
  }
  if (!snapshot?.uid || snapshot.version === undefined) return;
  const { kind, uid, version } = snapshot;
  if (toolName === "read_note" && kind === "note") return { kind, uid, version, id: body.id, name: body.name };
  if (toolName === "read_work" && (kind === "task" || kind === "routine" || kind === "ongoing"))
    return { kind, uid, version, id: body.id, title: body.title, status: body.status };
}

function* completedExecutions(messages: Message[], executionId: string) {
  const active = messages.findIndex(m => deliveredMessageId(m) === executionId);
  if (active < 0) return;
  let previous: { id: string; start: number } | undefined;
  let last: Message | undefined;
  for (let i = 0; i <= active; i++) {
    const message = messages[i]!;
    if (message.role === "system") continue;
    const id = deliveredMessageId(message);
    if (id && (!previous || !id.startsWith(previous.id + ":"))) {
      if (previous && last?.role === "assistant" && last.stopReason === "stop" &&
          last.content.some(part => part.type === "text" && part.text.trim())) {
        yield { start: previous.start, end: i };
      }
      previous = { id, start: i + 1 };
    }
    last = message;
  }
}

/**
 * @spec Project successful tool results only between identified Chief executions ending in a normal answer.
 * @why A queued delivery can follow an assistant stop within the same execution. Keep the entire active
 * exchange and all tool call IDs intact. Derive history only from the observed snapshot, never live state.
 * @link docs/personal/chief.md#上下文与记忆
 * @case tests/pi-agent.test.ts
 */
export function projectChiefHistory(messages: Message[], executionId: string) {
  const history = messages.slice();
  let results = 0, charsSaved = 0;
  for (const { start, end } of completedExecutions(messages, executionId)) {
    for (let i = start; i < end; i++) {
      const result = messages[i]!;
      if (result.role !== "toolResult" || result.isError || result.content.length !== 1) continue;
      const part = result.content[0]!;
      if (part.type !== "text") continue;
      const summary = shortResult(result, part.text);
      if (!summary) continue;
      const text = JSON.stringify({ historical: true, ...summary });
      if (text.length >= part.text.length) continue;
      history[i] = { ...result, content: [{ type: "text", text }] };
      results++;
      charsSaved += part.text.length - text.length;
    }
  }
  return { history, results, charsSaved };
}
