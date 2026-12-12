import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { Aide } from "../src/app.ts";
import { parseUIModel } from "@compforge/agentue/ui";
import { processLink } from "../src/channel/process-link.ts";
import { mailReader } from "./stream-fixture.ts";
import { topicView } from "../src/channel/view.ts";
import { fakeOptions } from "./fake-harness.ts";
import { fixtureMe } from "./address-fixture.ts";
import { preparedIntake } from "../plugins/personal/secretary/intake.ts";
import { recentInvitations } from "../plugins/personal/input/invitations.ts";
import { followGateHandoff } from "../plugins/personal/input/handoff-notice.ts";
import type { PluginContext } from "@compforge/aide-plugin";
import { appendGateInput } from "../plugins/personal/input/handoff.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
import { deliver } from "../plugins/personal/route/delivery.ts";
import { larkAddress, webAddress } from "../src/channel/address.ts";
import { topicHistory } from "../plugins/personal/topic/history.ts";

const log = pino({ level: "silent" });

test("Lark keeps each chat Topic and reply address, including Me’s direct messages", async t => {
  const home = mkdtempSync(join(tmpdir(), "aide-gate-dm-"));
  const options = fakeOptions({ async chief(_prompt, topicId) {
    return "reply to " + topicId;
  }, async execute() { throw new Error("No Work"); } }, home, [], home, "cli_test");
  options.config.channels.test = { ...options.config.channels.test!, me: { openId: "ou_me" } };
  const aide = new Aide(home, options, log);
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const send = async (id: string, sender: string, chatType: "p2p" | "group") => {
    const receipt = await aide.receive({ id, channelId: "lark", topicKey: "chat-" + id, text: id,
      source: larkAddress("cli_test", "oc_" + id), addressObservation: { type: chatType === "p2p" ? "direct" : "group" },
      observation: { provider: "lark", accountId: "cli_test", chatType, sender: { id: sender, type: "user" }, mentions: ["ou_aide"] } });
    await aide.settled(); return aide.topics.inputStore.get(receipt.inputId)!;
  };
  const dm = await send("private", "ou_me", "p2p");
  const group = await send("group", "ou_me", "group"), other = await send("other", "ou_peer", "p2p");
  for (const [id, input] of [["private", dm], ["group", group], ["other", other]] as const) {
    assert.equal(input.spec.topicKey, "chat-" + id);
    const topic = aide.topics.byKey(input.spec.topicKey)!;
    assert.equal(input.status.initialTopic?.uid, topic.metadata.uid);
    assert.equal(input.status.topic?.uid, topic.metadata.uid);
  }
  assert.equal(aide.topics.inputs("gate").length, 0);
  const privateTopic = aide.topics.byKey("chat-private")!;
  const link = processLink(aide.topics, aide.addresses, ref => aide.privateMeAddress(ref), "https://aide.example.com");
  const outputs = aide.outputs();
  assert.equal(outputs.length, 3);
  const privateOutput = outputs.find(o => o.topicId === privateTopic.spec.id)!;
  assert.deepEqual(privateOutput.target, larkAddress("cli_test", "oc_private"));
  for (const output of outputs) {
    const url = await link({ id: output.id, target: aide.addresses.endpoint(output.target), stream: mailReader("completed", 1) });
    if (output === privateOutput) {
      assert(url); assert.equal(new URL(url).pathname, "/");
      assert.equal(new URL(url).searchParams.get("topic"), privateTopic.spec.id);
      assert.equal(new URL(url).searchParams.get("process"), output.executionId);
      assert.equal(new URL(url).searchParams.get("processTopicUid"), dm.status.topic!.uid);
    } else assert.equal(url, undefined, "Groups and other people's DMs never link to private Web process");
  }
  assert.equal(await processLink(aide.topics, aide.addresses, ref => aide.privateMeAddress(ref))({ id: privateOutput.id, target: privateOutput.target, stream: mailReader("completed", 1) }), undefined);

});

test("Gate forwards each user Input once per root and domain replies return to its original conversation", async t => {
  const home = mkdtempSync(join(tmpdir(), "aide-handoff-"));
  const aide = new Aide(home, fakeOptions({ async execute() { throw new Error("No inference"); } }, home, [], home, "cli_test"), log);
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const resources = aide.personal.store.client, context = { resources, logger: { info() {} } };
  const me = await fixtureMe(aide);
  const domain = await aide.topics.ensure("domain"), foreign = await aide.topics.ensure("foreign");
  const gate = aide.topics.resource("gate")!;
  await resources.patchStatus(gate, { execution: { id: "gate-execution", startedAt: new Date().toISOString() } });
  const source = await aide.topics.submit("dm", { origin: "channel", originId: "lark", relation: "sent", observation: { chatType: "p2p" },
    source: larkAddress("cli_test", "oc_me"), sender: me, replyToMessageId: "om_request", text: "Investigate the domain" });
  await deliver(context, source, [gate.metadata], "Gate coordinates this request");
  const forward = async (inputId: string, text: string, continueFrom?: string) => appendGateInput(aide.personal.store, aide.topics.resource("gate")!, { inputId, topicUid: domain.metadata.uid, text, continueFrom });
  await resources.patchStatus(domain, { lastInputAt: new Date(0).toISOString() });
  const { inputId } = await forward("dm", "Investigate this domain");
  assert.equal((await forward("dm", "Investigate this domain")).inputId, inputId);
  assert.equal(aide.topics.resource("domain")!.status.lastInputAt, aide.topics.inputStore.get(inputId)!.metadata.creationTimestamp);
  const invited = aide.topics.inputStore.get(inputId)!;
  assert.equal(invited.spec.origin, "aide:handoff");
  assert.equal(invited.spec.attention, "immediate");
  assert.equal(invited.spec.text, source.spec.text);
  assert.equal(invited.spec.observation?.gateContext, "Investigate this domain");
  assert.equal(invited.spec.handoff?.requestId, inputId);
  assert.match(topicView(aide, "gate", undefined, { summaries: true }).blocks.find(b => b.id === "input:dm")!.invitations![0]!.label, /已邀请/);
  assert.equal(aide.topics.inputStore.get(inputId)!.status.topic?.uid, domain.metadata.uid);
  await resources.patchStatus(domain, { execution: { id: "chief-execution", startedAt: new Date().toISOString() } });
  await resources.patchStatus(foreign, { execution: { id: "foreign-execution", startedAt: new Date().toISOString() } });
  await resources.patchStatus(aide.topics.inputStore.get(inputId)!, { assess: { topic: resourceRef(domain), executionId: "chief-execution", startedAt: new Date().toISOString() } });
  await assert.rejects(forward(inputId, "forward again"), /original user Input/);
  await assert.rejects(aide.topics.say("foreign", undefined, "foreign reply", "foreign-execution", { respondToInputId: inputId }), /not attached/);
  await aide.topics.say("domain", inputId, "Verified result", "chief-execution", { respondToInputId: inputId, idempotencyKey: "answer" });
  const output = aide.topics.outputStore.list()[0]!;
  assert.equal(output.spec.target.uid, source.spec.source!.uid);
  assert.equal(output.spec.replyToMessageId, "om_request");
  assert.deepEqual([...output.spec.receivers!].map(p => p.uid), [me.uid]);
  assert.equal(output.spec.conversation?.uid, gate.metadata.uid);
  assert.equal(topicHistory(aide.topics, gate, [gate]).outputs.length, 1);
  const next = await aide.topics.submit("followup", { origin: "channel", originId: "web", topicId: "gate", source: webAddress("gate"), sender: me, text: "Also check the new event" });
  await deliver(context, next, [gate.metadata], "Gate coordinates this request");
  const followup = await forward("followup", next.spec.text, inputId);
  assert.equal(followup.requestId, inputId);
  assert.notEqual(followup.inputId, inputId);
  assert.equal(recentInvitations(aide.personal.store, gate)[0]?.inputId, followup.inputId);
  await assert.rejects(async () => appendGateInput(aide.personal.store, aide.topics.resource("gate")!, {
    inputId: "followup", topicUid: foreign.metadata.uid, continueFrom: inputId }), /same Gate and domain Topic/);
  const monitor = { ...context, instance: { config: { topic: {} } } } as unknown as PluginContext;
  const pending = aide.topics.inputStore.get(followup.inputId)!;
  const later = Date.now() + 130_000;
  await followGateHandoff(monitor, invited, later);
  assert.equal(aide.topics.inputStore.get(inputId)!.status.gateNotice, undefined, "older message defers to its supplement");
  await followGateHandoff(monitor, pending, later);
  await followGateHandoff(monitor, pending, later);
  const notices = aide.outputs().filter(o => o.text.includes("尚未收到 Chief"));
  assert.equal(notices.length, 1);
  assert.equal(aide.topics.outputStore.get(notices[0]!.id)!.spec.target.uid, next.spec.source!.uid);
  assert.equal(aide.topics.inputStore.get(followup.inputId)!.status.gateNotice, "waiting");
  const lateReply = await aide.topics.say("domain", followup.inputId, "New reply", "chief-execution", { respondToInputId: followup.inputId });
  const lateOutput = aide.topics.outputStore.get(lateReply.outputId)!;
  assert.equal(lateOutput.spec.target.uid, next.spec.source!.uid, "the latest followup selects its current direct channel");
  assert.equal(lateOutput.spec.conversation?.uid, gate.metadata.uid);
  // @spec Gate history must serialize pending user Inputs and domain replies without requiring retained delegated Inputs.
  const history = topicView(aide, "gate", undefined, { summaries: true });
  assert.doesNotThrow(() => parseUIModel(history));
  assert.equal(history.blocks.find(block => block.id === "input:followup")!.group_id, "followup");
  assert.equal(history.blocks.find(block => block.id === `message:${lateReply.outputId}`)!.group_id, "chief-execution");
  assert.ok(history.blocks.find(block => block.id === `message:${lateReply.outputId}`)!.speaker);
  aide.topics.inputStore.storage.remove(aide.topics.inputStore.key(followup.inputId));
  assert.equal((await forward("followup", "Retry the same request")).inputId, followup.inputId);
  assert.equal(aide.topics.inputStore.get(followup.inputId), undefined);
  const originalInvocations = aide.invocations.bind(aide), originalView = aide.runtime.executions.view.bind(aide.runtime.executions);
  const queries: string[][] = [];
  aide.invocations = () => [{ invocationId: "domain-turn", pluginInstanceId: "personal", executionId: "chief-execution", verb: "harness", phase: "running", harnessName: "chief", topicId: "domain", resourceRef: resourceRef(domain) },
    { invocationId: "domain-previous", pluginInstanceId: "personal", executionId: "chief-execution", verb: "harness", phase: "failed", harnessName: "chief", topicId: "domain", resourceRef: resourceRef(domain) },
    { invocationId: "foreign-turn", pluginInstanceId: "personal", executionId: "foreign-execution", verb: "harness", phase: "running", harnessName: "chief", topicId: "foreign", resourceRef: resourceRef(foreign) }];
  aide.runtime.executions.view = ids => { queries.push([...ids]); return originalView(ids); };
  try {
    const transcript = topicView(aide, "gate", undefined, { summaries: true, process: false });
    assert.equal(queries.length, 0, "Main transcript never reads runtime process detail");
    assert(transcript.blocks.some(b => b.type === "message" && b.group_id === "chief-execution" && !b.lazy), "Foreign live replies keep streaming in Gate");
    const process = topicView(aide, "gate", undefined, { executionId: "chief-execution" });
    assert.deepEqual(queries, [["domain-turn", "domain-previous"]]);
    assert.deepEqual(process.blocks.filter(b => b.type === "execution").map(b => b.id), ["execution:domain-turn", "execution:domain-previous"]);
    assert.deepEqual(process.blocks.filter(b => b.type === "execution").map(b => b.status), ["running", "failed"], "Each invocation keeps its own phase");
    assert.equal(topicView(aide, "gate", undefined, { executionId: "foreign-execution" }).blocks.length, 0);
  } finally { aide.invocations = originalInvocations; aide.runtime.executions.view = originalView; }


});

test("exact @root skips Gate inference, leaves the original message and reply in Gate; @Gate uses Gate", async t => {
  const home = mkdtempSync(join(tmpdir(), "aide-gate-mention-"));
  let gateCalls = 0, chiefCalls = 0;
  const aide = new Aide(home, fakeOptions({ async chief(_prompt, topicId) {
    if (topicId === "gate") { gateCalls++; return "Gate reply"; }
    chiefCalls++; return "Domain reply";
  }, async execute() { throw new Error("No Work"); } }, home), log);
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const as = await aide.topics.ensure("as");
  const ask = (id: string, text: string) => aide.receive({ id, text, channelId: "web", topicId: "gate", source: webAddress("gate") });
  const first = await ask("version", "@as 看看 git 版本");
  await aide.settled();
  assert.equal(gateCalls, 0);
  assert.equal(chiefCalls, 1);
  const original = aide.topics.inputStore.get(first.inputId)!;
  assert.equal(original.status.initialTopic?.uid, aide.topics.resource("gate")!.metadata.uid);
  assert.equal(original.status.topic?.uid, as.metadata.uid);
  assert.equal(original.status.assess?.topic?.uid, as.metadata.uid);
  assert.ok(original.status.assess?.completedAt);
  assert.deepEqual(aide.topics.inputStore.query("gateSource", original.metadata.uid).map(i => i.metadata.uid), [original.metadata.uid]);
  await assert.rejects(aide.personal.store.client.patchStatus(original, { initialTopic: original.status.topic }), /Initial Topic is immutable/);
  await ask("gate-question", "@Gate 还有哪件事？");
  await aide.settled();
  assert.equal(gateCalls, 1);
});

test("pending Gate supplements reach Chief in one admission while a separate request waits", async t => {
  const home = mkdtempSync(join(tmpdir(), "aide-gate-intake-"));
  const aide = new Aide(home, fakeOptions({ async execute() { throw new Error("No inference"); } }, home), log);
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const domain = await aide.topics.ensure("as"), gate = aide.topics.resource("gate")!;
  const resources = aide.personal.store.client, context = { resources, logger: { info() {} } };
  await resources.patchStatus(gate, { execution: { id: "gate-turn", startedAt: new Date().toISOString() } });
  const invite = async (id: string, text: string, continueFrom?: string) => {
    const input = await aide.topics.submit(id, { origin: "channel", originId: "web", topicId: "gate", source: webAddress("gate"), text });
    await deliver(context, input, [gate.metadata], "Gate coordinates this request");
    return appendGateInput(aide.personal.store, aide.topics.resource("gate")!, {
      inputId: input.metadata.name, topicUid: domain.metadata.uid, continueFrom });
  };
  const first = await invite("clone", "Clone repo");
  const second = await invite("dir", "Use checkout", first.inputId);
  await invite("other", "Check last night's job");
  const intake = await preparedIntake(resources, domain);
  assert.deepEqual(intake.inputs.map(i => i.metadata.name), [first.inputId, second.inputId]);
  const monitor = { ...context, instance: { config: {} } } as unknown as PluginContext;
  const last = aide.topics.inputStore.get(second.inputId)!;
  await resources.patchStatus(last, { assess: { ...last.status.assess, lastError: "handoff rejected", errorAt: new Date().toISOString(), retryable: false } });
  await followGateHandoff(monitor, last);
  await followGateHandoff(monitor, last);
  assert.equal(aide.topics.inputStore.get(second.inputId)!.status.gateNotice, "failed");
  assert.equal(aide.outputs().filter(o => o.text.includes("交办遇到异常")).length, 1);
});
