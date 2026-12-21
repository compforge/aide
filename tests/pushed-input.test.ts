import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_ME } from "../plugins/personal/person/model.ts";
import { inputPreview } from "../plugins/personal/input/prompt.ts";
import { test } from "node:test";
import pino from "pino";
import { Aide } from "../src/app.ts";
import { httpChannel } from "../src/api/index.ts";
import type { InputReceipt } from "../plugins/personal/input/model.ts";
import { InputAttention } from "../plugins/personal/input/model.ts";
import { fakeOptions } from "./fake-harness.ts";

test("authenticated products share a workspace Topic and deduplicate messages per product", async t => {
  const home = mkdtempSync(join(tmpdir(), "aide-push-"));
  const log = pino({ level: "silent" });
  const aide = new Aide(home, fakeOptions({ execute: async () => "done" }, home), log);
  const server = httpChannel(aide, log, undefined, "local-owner");
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await aide.close();
    rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const post = (data: unknown, authorization = "") => fetch(`http://127.0.0.1:${address.port}/inputs`, {
    method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify(data),
  });
  const auth = "Bearer local-owner";
  const submit = async (data: unknown) => {
    const response = await post(data, auth);
    assert.equal(response.status, 200);
    return await response.json() as InputReceipt;
  };
  const prompt = { id: "msg-001", sender: "me", receiver: "codex", text: "保留换行\n和缩进",
    topicKey: "workspace:project-42", topicName: "project" };
  assert.equal((await post(prompt)).status, 403);
  assert.equal((await post(prompt, "Bearer wrong")).status, 403);
  for (const invalid of [
    { receiver: "me" }, { sender: "dsh" }, { receiver: undefined }, { sender: undefined },
    { receiver: "invalid:name" }, { receiver: "Codex" }, { text: "" }, { origin: "channel" }, { sessionId: "local" },
    { producer: "test" }, { agentHost: {} }, { codexHost: {} }, { relation: "received" }, { attention: "immediate" },
  ]) assert.equal((await post({ ...prompt, ...invalid }, auth)).status, 400);

  const [first, retry] = await Promise.all([submit(prompt), submit(prompt)]);
  assert.deepEqual(first, retry);
  assert.deepEqual(await submit({ ...prompt, text: "duplicate delivery" }), first);
  const reply = await submit({ ...prompt, id: "msg-002", sender: "codex", receiver: "me", text: "已完成" });
  const next = await submit({ ...prompt, id: "msg-003" });
  const other = await submit({ ...prompt, receiver: "dsh" });
  const another = await submit({ ...prompt, receiver: "other-harness" });
  assert.equal(new Set([first, reply, next, other, another].map(r => r.inputId)).size, 5);
  const secondWorkspace = await submit({ ...prompt, sender: "dsh", receiver: "me", id: "msg-002",
    topicKey: "workspace:project-43", topicName: "other" });
  await aide.settled();

  const get = (receipt: InputReceipt) => aide.topics.inputStore.get(receipt.inputId)!;
  const sent = get(first);
  const received = get(reply);
  const me = await aide.persons.findIdentity(LOCAL_ME);
  assert.ok(me && sent.spec.receiver);
  assert.equal(sent.spec.sender?.uid, me.metadata.uid);
  assert.equal((await aide.persons.read(sent.spec.receiver.name)).spec.name, "codex");
  assert.deepEqual(received.spec.sender, sent.spec.receiver);
  assert.deepEqual(received.spec.receiver, sent.spec.sender);
  assert.equal(sent.spec.text, prompt.text);
  assert.deepEqual(sent.spec.observation, { id: prompt.id, sender: "me", receiver: "codex" });
  assert.equal(sent.spec.relation, "sent");
  assert.equal(received.spec.relation, "received");
  assert.match(inputPreview(sent), /me → codex/);
  assert.match(inputPreview(received), /codex → me/);
  assert.match(inputPreview(get(another)), /me → other-harness/);
  const topic = sent.status.topic;
  assert.ok(topic?.uid);
  assert.equal(aide.topics.byRef(topic)?.spec.topicKey, prompt.topicKey);
  for (const receipt of [first, next, reply, other, another]) {
    const input = get(receipt);
    assert.equal(input.status.topic?.uid, topic.uid);
    assert.equal(input.spec.origin, "source");
    assert.equal(input.spec.originId, "personal.push");
    assert.equal(input.spec.attention, InputAttention.Deferred);
  }
  const dsh = get(other).spec.receiver;
  assert.ok(dsh && dsh.uid !== sent.spec.receiver.uid);
  assert.equal((await aide.persons.read(dsh.name)).spec.name, "dsh");
  assert.deepEqual(get(secondWorkspace).spec.sender, dsh);
  assert.notEqual(get(secondWorkspace).status.topic?.uid, topic.uid);
});
