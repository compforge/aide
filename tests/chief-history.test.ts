import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { projectChiefHistory } from "../plugins/personal/chief/agent/history.ts";
import { snapshotResult } from "../plugins/personal/messages.ts";

const input = (deliveryId: string) => ({ role: "custom" as const, customType: "aide.input", display: true,
  details: { deliveryId }, content: deliveryId, timestamp: 1 });
const answer: AssistantMessage = { role: "assistant", api: "openai-completions", provider: "fixture", model: "test",
  stopReason: "stop", timestamp: 2, content: [{ type: "text", text: "Reviewed" }],
  usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
    cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 } } };
const text = "old comment ".repeat(100);
function result(toolName: string, body: unknown): ToolResultMessage {
  return { role: "toolResult", toolName, toolCallId: toolName, timestamp: 1, isError: false,
    content: [{ type: "text", text: JSON.stringify(body) }] };
}
const page = result("list_notes", { items: [{ text }], continue: "next" });

test("Chief keeps historical resource identity, page coverage and accepted Work state", () => {
  const topic = { kind: "topic", uid: "t", version: "old", name: "Archive" } as const;
  const work = { kind: "task", uid: "w", version: 3 } as const;
  const receipt = { id: "job", kind: "task", uid: "w", revision: 3, title: "Audit", status: "ready" };
  const rows = [
    { ...result("read_topic", {}), ...snapshotResult(topic, { comments: [text] }) },
    page, result("list_work", { items: [{ text }, { text }], continue: null }),
    { ...result("read_work", {}), ...snapshotResult(work, { id: "job", text }) },
    result("upsert_work", { ...receipt, instruction: text }),
  ];
  const messages = [input("old"), ...rows, answer, input("current")];
  const { history, results, charsSaved } = projectChiefHistory(messages, "current");
  assert.deepEqual(projectChiefHistory(messages, "missing").history, messages);
  assert.equal(results, rows.length);
  assert.ok(charsSaved > 5000);
  const projected = history.filter(m => m.role === "toolResult");
  assert.deepEqual(projected.map(m => m.toolCallId), rows.map(m => m.toolCallId));
  assert.deepEqual(projected.map(m => JSON.parse((m.content[0] as { text: string }).text)), [
    { historical: true, ...topic }, { historical: true, count: 1, more: true }, { historical: true, count: 2, more: false },
    { historical: true, ...work, id: "job" }, { historical: true, ...receipt },
  ]);
  assert.doesNotMatch(JSON.stringify(history), /old comment/);
  assert.match(JSON.stringify(messages), /old comment/);
});

test("Chief preserves unfinished executions, unknown results, errors and the whole active exchange", () => {
  const messages: AgentSession["messages"] = [page, input("one"), page, answer, input("one:queued"), { ...answer, stopReason: "length" },
    input("two"), page, { ...answer, stopReason: "aborted" }, input("three"), page, { ...answer, stopReason: "error" },
    input("four"), { ...page, isError: true }, result("list_notes", { unknown: text }), result("other", { items: [text] }),
    { ...page, content: [{ type: "text", text: "invalid JSON" }] }, answer, input("active"), page, answer, input("active:more"), page];
  for (const id of ["active", "missing"]) assert.deepEqual(projectChiefHistory(messages, id).history, messages);
});
