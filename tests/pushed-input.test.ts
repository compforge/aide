import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import pino from "pino";
import { Aide } from "../src/app.ts";
import { httpChannel } from "../src/api/index.ts";
import type { InputReceipt } from "../plugins/personal/input/model.ts";
import { inputAttention, InputAttention } from "../plugins/personal/input/model.ts";
import { fakeOptions } from "./fake-harness.ts";

test("pushed messages retain direction, share a Topic by opaque key and survive producer retries", async t => {
  const home = mkdtempSync(join(tmpdir(), "aide-push-"));
  const log = pino({ level: "silent" });
  const aide = new Aide(home, fakeOptions({ execute: async () => "done" }, home), log);
  const server = httpChannel(aide, log);
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await aide.close();
    rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const post = (data: unknown) => fetch(`http://127.0.0.1:${address.port}/inputs`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
  });
  const submit = async (data: unknown) => {
    const response = await post(data);
    assert.equal(response.status, 200);
    return await response.json() as InputReceipt;
  };
  const message = { producer: "codex", id: "msg-001", sender: "me", receiver: "codex", relation: "sent",
    text: "保留换行\n和缩进", topicKey: "project-42", topicName: "aide", attention: "deferred" };
  const [first, retry] = await Promise.all([submit(message), submit(message)]);
  assert.deepEqual(first, retry);
  assert.deepEqual(await submit({ ...message, text: "duplicate delivery" }), first);
  const reply = await submit({ ...message, id: "msg-002", sender: "codex", receiver: "me", relation: "received", text: "已完成" });
  const next = await submit({ ...message, id: "msg-003" });
  assert.equal(new Set([first.inputId, reply.inputId, next.inputId]).size, 3);
  assert.equal((await post({ ...message, origin: "channel" })).status, 400);
  assert.equal((await post({ ...message, text: "" })).status, 400);
  assert.equal((await post({ ...message, sessionId: "local" })).status, 400);
  assert.equal((await post({ ...message, attention: "defer" })).status, 400);
  const other = await submit({ producer: "another-source", id: message.id, text: "独立观察" });
  assert.notEqual(other.inputId, first.inputId);
  assert.equal(aide.topics.inputStore.get(other.inputId)?.spec.relation, "observed");
  assert.equal(inputAttention(aide.topics.inputStore.get(other.inputId)!.spec), InputAttention.Normal);
  await aide.settled();
  const fact = aide.topics.inputStore.get(first.inputId)!;
  assert.equal(fact.spec.attention, InputAttention.Deferred);
  assert.equal(aide.topics.inputStore.get(reply.inputId)?.spec.attention, InputAttention.Deferred);
  assert.equal(fact.spec.text, message.text);
  assert.equal(fact.spec.origin, "source");
  assert.equal(fact.spec.originId, "personal.push");
  assert.equal(fact.spec.relation, "sent");
  assert.deepEqual(fact.spec.observation, { producer: "codex", id: message.id, sender: "me", receiver: "codex" });
  const topic = fact.status.topic;
  assert.ok(topic?.uid);
  assert.equal(aide.topics.byRef(topic)?.spec.topicKey, message.topicKey);
  for (const receipt of [next, reply]) assert.equal(aide.topics.inputStore.get(receipt.inputId)?.status.topic?.uid, topic.uid);
  assert.equal(aide.topics.inputStore.get(reply.inputId)?.spec.relation, "received");
});
