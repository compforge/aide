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
import { inputAttention, InputAttention } from "../plugins/personal/input/model.ts";
import { fakeOptions } from "./fake-harness.ts";

test("pushed messages retain direction, share a Topic by opaque key and survive producer retries", async t => {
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
  const submit = async (data: unknown, authorization?: string) => {
    const response = await post(data, authorization);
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
  assert.equal(fact.spec.sender, undefined);
  assert.equal(fact.spec.receiver, undefined);
  assert.equal(fact.spec.origin, "source");
  assert.equal(fact.spec.originId, "personal.push");
  assert.equal(fact.spec.relation, "sent");
  assert.deepEqual(fact.spec.observation, { producer: "codex", id: message.id, sender: "me", receiver: "codex" });
  const topic = fact.status.topic;
  assert.ok(topic?.uid);
  assert.equal(aide.topics.byRef(topic)?.spec.topicKey, message.topicKey);
  for (const receipt of [next, reply]) assert.equal(aide.topics.inputStore.get(receipt.inputId)?.status.topic?.uid, topic.uid);
  assert.equal(aide.topics.inputStore.get(reply.inputId)?.spec.relation, "received");

  const auth = "Bearer local-owner";
  const codexHost = { installationId: "f882bd7e-d21b-497d-9233-260353667e12", os: "macos", hostname: "work-mac" };
  const prompt = { ...message, id: "identified-question", codexHost };
  assert.equal((await post(prompt)).status, 403);
  assert.equal((await post(prompt, "Bearer wrong")).status, 403);
  assert.equal((await post({ ...prompt, relation: "received" }, auth)).status, 400);
  assert.equal((await post({ ...prompt, producer: "other" }, auth)).status, 400);
  const [question, replay] = await Promise.all([submit(prompt, auth), submit(prompt, auth)]);
  assert.deepEqual(question, replay);
  const sent = aide.topics.inputStore.get(question.inputId)!;
  const me = await aide.persons.findIdentity(LOCAL_ME);
  assert.ok(me && sent.spec.receiver);
  assert.equal(sent.spec.sender?.uid, me.metadata.uid);
  assert.equal((await aide.persons.read(sent.spec.receiver.name)).spec.name, "codex-macos-work-mac");
  assert.match(inputPreview(sent), /Me → Codex.*work-mac/);
  const answer = await submit({ ...prompt, id: "identified-answer", sender: "codex", receiver: "me", relation: "received",
    codexHost: { ...codexHost, hostname: "renamed-mac" } }, auth);
  const received = aide.topics.inputStore.get(answer.inputId)!;
  assert.deepEqual(received.spec.sender, sent.spec.receiver);
  assert.deepEqual(received.spec.receiver, sent.spec.sender);
  assert.match(inputPreview(received), /Codex → Me.*renamed-mac/);
  assert.deepEqual(sent.spec.observation?.codexHost, codexHost);
  const second = await submit({ ...prompt, id: "devbox-question",
    codexHost: { installationId: "9b9be17a-a403-463a-bfae-4acbdde0ea38", os: "linux", ip: "192.0.2.1" } }, auth);
  const linux = aide.topics.inputStore.get(second.inputId)!.spec;
  assert.deepEqual(linux.sender, sent.spec.sender);
  assert.notEqual(linux.receiver?.uid, sent.spec.receiver.uid);
  assert.equal((await aide.persons.read(linux.receiver!.name)).spec.name, "codex-linux-192.0.2.1");
});
