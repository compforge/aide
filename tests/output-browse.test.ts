import { composeMail, replacementMail } from "../plugins/personal/stream/writer.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { Aide } from "../src/app.ts";
import { fakeOptions } from "./fake-harness.ts";
import { httpChannel } from "../src/api/index.ts";
import { browseOutputs, outputFacets } from "../plugins/personal/output/browse.ts";
import { outputList, outputDetail, outputFilters, outputSession } from "../src/api/outputs.ts";
import { resourceRef } from "../plugins/personal/input/state.ts";
import { TOPIC_TYPE } from "../plugins/personal/topic/model.ts";
import { personRef, personRefs, PERSON_TYPE, type PersonResource } from "../plugins/personal/person/model.ts";
import { addressRefs, addressRef } from "../plugins/personal/address/model.ts";
import { NOTE_TYPE, noteVersion, type NoteResource } from "../plugins/personal/note/model.ts";
import { DeliveryError } from "@compforge/aide-connector";
import { OutputDelivery } from "../plugins/personal/output/delivery.ts";
import { larkAddress, larkPersonAddress, webAddress } from "../src/channel/address.ts";
import { addressFor } from "./address-fixture.ts";
import type { OutputListView } from "../src/api/types.ts";

const log = pino({ level: "silent" });
async function setup(t: TestContext, larkAppId?: string, prompts: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), "aide-output-browse-"));
  const aide = new Aide(home, fakeOptions({ async chief() { return "ok"; }, async execute() { throw new Error("No Work expected"); } }, home, prompts, home, larkAppId), log);
  t.after(async () => { await aide.close(); rmSync(home, { recursive: true, force: true }); });
  const topic = await aide.topics.ensure("a", webAddress("a"), "主题 A");
  const store = aide.topics.outputStore;
  const spec = { topic: { ...resourceRef(topic), uid: topic.metadata.uid }, topicId: "a", target: webAddress("a") };
  const create = (id: string, text = `正文 ${id} needle 中文 %_`) => composeMail(store, "test", id, { ...spec, content: { kind: "text", text: text } });
  return { home, aide, topic, store, spec, create };
}

test("Manual Lark handoff follows the pinned destination and current disclosure without recording a send", async t => {
  const { aide, topic, store, spec } = await setup(t, "sender");
  const client = aide.addresses.client;
  const person = async (name: string) => personRef(await client.create(PERSON_TYPE, { name,
    spec: { name, identities: [], clearance: "L1" }, status: { updatedAt: new Date().toISOString(), updatedBy: "user" } }) as PersonResource);
  const recipient = await person("recipient"), outsider = await person("outsider");
  const endpoint = larkAddress("sender", "oc_group");
  const group = addressRef(aide.addresses.observe(endpoint, [recipient], { type: "group", muted: true }));
  const dm = addressRef(aide.addresses.observe(larkPersonAddress("observer", "ou_recipient"), [recipient], { type: "direct", muted: false }));
  const note = await client.create(NOTE_TYPE, { name: "fact", spec: { nature: "semantic", parentRef: resourceRef(topic),
    text: "结论", people: personRefs([recipient]), addresses: addressRefs([]), sensitivity: "L1", visibility: "people" },
    status: { updatedAt: new Date().toISOString() } }) as NoteResource;
  const content = { kind: "text" as const, text: "结论[ref_0]", notes: [{ uid: note.metadata.uid, version: noteVersion(note) }] };
  const blockedDelivery = new OutputDelivery(store, () => assert.fail("A blocked automatic route must never open transport"), log);
  const create = async (id: string, url: string, target = group) => {
    const message = { id, chatId: "oc_group", url, threadId: "omt_thread" };
    const input = aide.topics.inputStore.submit("a", id, { origin: "source", originId: "lark", source: group, text: "问题",
      observation: { provider: "lark", accountId: "sender", message } });
    composeMail(store, "test", id, { ...spec, target, content, replyToMessageId: id,
      replyTo: { input: resourceRef(input), key: id, messageId: id } });
    assert.equal(outputDetail(aide, id)!.conversationAction, undefined, "active delivery stays automatic");
    await blockedDelivery.reconcile(id);
    const result = store.get(id)!;
    assert.equal(result.status.phase, "failed"); assert.equal(result.status.attempts, 0);
    assert.equal(result.status.approval?.decision, "allowed"); assert.equal(result.status.delivery, undefined);
    return outputDetail(aide, id)!.conversationAction;
  };
  const link = "https://applink.feishu.cn/client/chat/open?openChatId=oc_group&position=12";
  const thread = "https://applink.feishu.cn/client/thread/open?openchatid=oc_group&openthreadid=omt_thread&thread_position=2";
  assert.deepEqual(await create("reply", link), { url: link, place: "原消息", verify: false });
  assert.deepEqual(await create("thread", thread), { url: thread, place: "原消息", verify: false });
  const foreign = await create("foreign", link.replace("oc_group", "oc_elsewhere"));
  assert.deepEqual(foreign, { url: "https://applink.feishu.cn/client/chat/open?openChatId=oc_group", place: "群聊", verify: false });
  assert.deepEqual(await create("unsafe", "https://example.org/client/message/link/open?token=x"), foreign);
  assert.deepEqual(await create("other-target", link, dm),
    { url: "https://applink.feishu.cn/client/chat/open?openId=ou_recipient", place: "私聊", verify: false });
  assert.match(store.get("other-target")!.status.lastError!, /No configured/);
  const accessed = () => store.storage.db.prepare("SELECT key, accessed FROM resources ORDER BY key").all();
  const before = accessed();
  outputDetail(aide, "reply"); assert.deepEqual(accessed(), before);
  aide.addresses.setMuted(group, false, true);
  composeMail(store, "test", "forbidden", { ...spec, target: group, content });
  const delivery = new OutputDelivery(store, () => ({ replay: "idempotent", async send() {
    throw new DeliveryError({ kind: "permanent", code: "permission_denied", message: "Bot cannot send to this chat" });
  } }), log);
  await delivery.reconcile("forbidden");
  assert.equal(store.get("forbidden")!.status.attempts, 1);
  assert.deepEqual(outputDetail(aide, "forbidden")!.conversationAction, foreign);
  aide.addresses.observe(endpoint, [outsider]);
  assert.equal(outputDetail(aide, "reply")!.conversationAction, undefined, "a new participant cannot inherit clearance");
  store.uncertain("foreign", "Provider response lost");
  assert.deepEqual(outputDetail(aide, "foreign")!.conversationAction, { ...foreign, verify: true });
});

test("Output comments reach Chief with Me's feedback and the original body, once per Web submission", async t => {
  const prompts: string[] = [];
  const { aide, store, topic, create } = await setup(t, undefined, prompts);
  const output = create("reviewed", "周五上午九点开会"), other = create("other");
  store.failed("reviewed", "Provider unavailable");
  const before = store.get("reviewed")!;
  await aide.start();
  const server = httpChannel(aide, log); server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = (text: string, key = "one", uid = output.metadata.uid) => fetch(base + "/comments", {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ target: { kind: "Output", id: output.metadata.name, uid }, text }) });
  assert.equal((await post("  ")).status, 400);
  assert.equal((await post("未知目标", "stale", other.metadata.uid)).status, 404);
  const feedback = "我周五上午不约会，下次建议下午";
  const [first, retry] = await Promise.all([post(feedback), post(feedback)]);
  assert.equal(first.status, 200); assert.equal(retry.status, 200);
  const { inputId } = await first.json() as { inputId: string };
  assert.deepEqual(await retry.json(), { inputId });
  assert.equal((await post("另一条意见")).status, 409);
  await aide.settled();
  const input = aide.topics.inputStore.get(inputId)!;
  assert.equal(input.spec.origin, "comment");
  assert.equal(input.spec.originRef?.kind, "Output");
  assert.equal(input.spec.originRef?.uid, output.metadata.uid);
  assert.equal(input.spec.text, feedback);
  assert.deepEqual(aide.addresses.endpoint(input.spec.source!), webAddress("gate"));
  assert.ok(input.spec.sender); assert.equal(input.spec.relation, "sent");
  assert.equal(input.status.topic?.uid, topic.metadata.uid);
  assert.ok(input.status.assess?.completedAt, "Chief received the Input");
  assert.ok(prompts.some(prompt => prompt.includes(feedback) && prompt.includes("周五上午九点开会")));
  assert.deepEqual(outputDetail(aide, "reviewed")!.comments, [{ inputId, uid: input.metadata.uid, text: feedback, at: input.metadata.creationTimestamp }]);
  assert.deepEqual(outputDetail(aide, "other")!.comments, []);
  assert.deepEqual(store.get("reviewed"), before);
  assert.equal((await post("这次的长度合适", "two")).status, 200);
  assert.equal(outputDetail(aide, "reviewed")!.comments.length, 2);
  // The old Output survives its Topic. A new Topic with the same name must not inherit its feedback.
  const historical = composeMail(store, "test", "historical", { ...output.spec, topic: { ...output.spec.topic, uid: "retired-topic" },
    content: { kind: "text", text: "之前的回复" } });
  const fallback = await aide.comment({ kind: "Output", id: "historical", uid: historical.metadata.uid }, "这是旧主题的意见", "again");
  assert.ok(fallback);
  const oldFeedback = aide.topics.inputStore.get(fallback.inputId)!;
  assert.equal(oldFeedback.status.topic?.uid, aide.topics.resource("gate")!.metadata.uid);
  assert.equal(oldFeedback.spec.originRef?.uid, historical.metadata.uid);
});

test("Outputs filter before stable pagination and browsing never refreshes retention", async t => {
  const { aide, store, create, topic } = await setup(t);
  const outputs = Array.from({ length: 43 }, (_, i) => create(`out-${String(i).padStart(2, '0')}`));
  store.update('out-02', s => ({ ...s, phase: 'failed', lastError: 'provider unavailable' }));
  store.update('out-03', s => ({ ...s, phase: 'uncertain' }));
  store.update('out-04', s => ({ ...s, phase: 'cancelled' }));
  const accessed = () => store.storage.db.prepare('SELECT key, accessed FROM resources ORDER BY key').all();
  const before = accessed();
  const pages = [1, 2, 3].map(page => outputList(aide, { page }));
  assert.deepEqual(pages.map(p => p.items.length), [20, 20, 3]);
  assert.deepEqual(pages.flatMap(p => p.items.map(i => i.id)), [...outputs].reverse().map(o => o.metadata.name));
  assert.equal(browseOutputs(store, { phase: 'failed', pageSize: 1 }).items[0]!.metadata.name, 'out-02');
  assert.equal(browseOutputs(store, { phase: 'uncertain' }).total, 1);
  assert.equal(browseOutputs(store, { phase: 'cancelled' }).total, 1);
  assert.equal(browseOutputs(store, { approval: 'pending', q: 'NEEDLE', topicUid: topic.metadata.uid }).total, 43);
  assert.equal(browseOutputs(store, { q: '%_' }).total, 43);
  assert.equal(browseOutputs(store, { q: "' OR 1=1 --" }).total, 0);
  assert.equal(browseOutputs(store, { from: outputs[10]!.metadata.creationTimestamp, to: outputs[12]!.metadata.creationTimestamp }).total, 3);
  assert.equal(browseOutputs(store, { page: 100 }).page, 3);
  assert.equal(browseOutputs(store, { q: 'missing', page: 100 }).page, 1);
  assert.equal(outputFilters(aide).topics[0]!.label, '主题 A');
  assert.equal('text' in pages[0]!.items[0]!, false);
  assert.deepEqual(accessed(), before);
});

test("Disclosure denial and successful fallback delivery remain separate and both audiences are searchable", async t => {
  const { aide, store, home, spec } = await setup(t);
  const person = (name: string) => ({ ...PERSON_TYPE, namespace: 'v1' as const, name, uid: `person-${name}` });
  const output = composeMail(store, 'test', 'redirected', { ...spec, receivers: personRefs([person('other')]), content: { kind: "text", text: '原始私密内容' } });
  const actualAddress = addressFor(home, webAddress('me'));
  store.update('redirected', s => ({ ...s, phase: 'delivered', attempts: 1, deliveredAt: new Date().toISOString(),
    approval: { decision: 'denied', reason: '接收人不可见', checkedAt: new Date().toISOString(), fingerprint: 'test' },
    delivery: { address: actualAddress, target: webAddress('me'), stream: replacementMail(store, output, 'test', '已阻止外发'), receivers: personRefs([person('me')]) },
    receipt: { id: 'message', scope: 'web' } }));
  for (const receiverUid of ['person-other', 'person-me']) assert.equal(browseOutputs(store, { receiverUid }).total, 1);
  for (const addressUid of [output.spec.target.uid, actualAddress.uid]) assert.equal(browseOutputs(store, { addressUid }).total, 1);
  assert.equal(browseOutputs(store, { phase: 'delivered', approval: 'denied', q: '已阻止' }).total, 1);
  assert.equal(outputFacets(store).receivers.length, 2);
  assert.equal(outputFacets(store).addresses.length, 2);
  const detail = outputDetail(aide, 'redirected')!;
  assert.equal(detail.conversationAction, undefined);
  assert.equal(detail.text, '原始私密内容'); assert.equal(detail.delivery!.text, '已阻止外发');
  assert.equal(detail.approval, 'denied'); assert.equal(detail.phase, 'delivered');
  assert.equal(detail.actualAddress!.href, '/addresses?' + new URLSearchParams({ name: actualAddress.name, uid: actualAddress.uid }));
  assert.equal(detail.delivery!.receivers[0]!.ref.uid, 'person-me');
  assert.equal(JSON.parse(JSON.stringify(detail)).delivery.receivers.length, 1);
});

test("Waiting projections retain reasons; deleted and replaced identities never receive historical links", async t => {
  const { aide, store, spec, topic } = await setup(t);
  const input = aide.topics.inputStore.submit('test', 'input', { origin: 'source', originId: 'test', text: 'material' });
  const output = composeMail(store, 'test', 'waiting', { ...spec, inputIds: ['input', 'legacy'], inputUids: { input: input.metadata.uid }, content: { kind: "text", text: '等待' } });
  for (const reason of ['frequency', 'receiver-busy', 'provider'] as const) {
    store.update('waiting', s => ({ ...s, deliveryWait: { reason, until: '2030-01-01T00:00:00.000Z' } }));
    assert.equal(outputDetail(aide, 'waiting')!.wait!.reason, reason);
  }
  const detail = outputDetail(aide, 'waiting')!;
  assert.equal(detail.inputs[0]!.available, true); assert.equal(detail.inputs[1]!.href, undefined);
  // Change only the retained Output reference to an old incarnation, as a persisted historical fixture.
  const historic = { ...output, spec: { ...output.spec, topic: { ...spec.topic, uid: 'old-topic-uid' }, inputUids: { input: 'old-input-uid' } } };
  store.storage.db.prepare("UPDATE resources SET data = json_set(data, '$.object', json(?)) WHERE key = ?").run(JSON.stringify(historic), store.key('waiting'));
  const old = outputDetail(aide, 'waiting')!;
  assert.equal(old.topic.available, false); assert.equal(old.topic.href, undefined); assert.equal(old.inputs[0]!.href, undefined);
  assert.ok(aide.topics.resources.get(TOPIC_TYPE, topic.metadata.name));
  assert.equal(outputDetail(aide, 'waiting', 'wrong-uid'), undefined);
  assert.equal(outputDetail(aide, 'missing'), undefined);
  store.update('waiting', s => ({ ...s, phase: 'failed', deliveryWait: { reason: 'provider', until: '2030-01-01T00:00:00.000Z' } }));
  assert.equal(outputDetail(aide, 'waiting')!.wait, undefined, 'An obsolete wait is not displayed after a terminal result');
});

test("Outputs HTTP validates requests, links only the recorded native Session and serves the new navigation", async t => {
  const { aide, store, spec, create } = await setup(t);
  const output = composeMail(store, 'test', 'session-output', { ...spec, executionId: 'execution', createdBy: { agent: { harness: 'chief', sessionId: 'native' }, executionId: 'execution', toolCallId: 'say-call' }, content: { kind: "text", text: '<script>unsafe</script>' } });
  create('no-session');
  let reads = 0;
  aide.readSession = async agent => { reads++; assert.equal(agent.sessionId, 'native'); return { schema_version: 'agent-ledger/session@1', session: { source: 'pi', id: agent.sessionId }, nodes: [] }; };
  // Keep fixture states fixed while exercising the actual HTTP handler and database.
  aide.start = async () => {};
  const server = httpChannel(aide, log); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const get = (path: string) => fetch(base + path);
  const page = await (await get('/outputs/list?pageSize=1')).json() as OutputListView;
  assert.equal(page.total, 2); assert.equal(page.items.length, 1); assert.equal(page.pages, 2);
  for (const query of ['page=0', 'pageSize=101', 'phase=read', 'approval=bad', 'from=bad', 'from=2030-01-01T00:00:00Z&to=2020-01-01T00:00:00Z', 'unknown=x'])
    assert.equal((await get('/outputs/list?' + query)).status, 400, query);
  assert.equal((await get('/outputs/detail?id=session-output&uid=wrong')).status, 404);
  const detail = await (await get('/outputs/detail?id=session-output')).json() as import('../src/api/types.ts').OutputDetailView;
  assert.equal(detail.producer!.ref.kind, 'Topic', 'An execution without a Work producer belongs to the Topic Chief');
  assert.equal((await get('/outputs/filters')).status, 200);
  const query = new URLSearchParams({ id: output.metadata.name, uid: output.metadata.uid });
  assert.equal((await get('/outputs/session?' + query + '&sessionId=other')).status, 400);
  assert.equal((await get('/outputs/session?id=session-output&uid=wrong')).status, 404); assert.equal(reads, 0);
  assert.equal((await get('/outputs/session?' + query)).status, 200); assert.equal(reads, 1);
  assert.equal(await outputSession(aide, 'no-session', 'output:no-session'), undefined);
  aide.readSession = async () => ({ schema_version: 'agent-ledger/session@1', session: { source: 'pi', id: 'wrong' }, nodes: [] });
  await assert.rejects(() => outputSession(aide, output.metadata.name, output.metadata.uid), /identity mismatch/);
  for (const path of ['/inputs', '/?topic=a', '/people', '/addresses', '/outputs']) {
    const html = await (await get(path)).text();
    const nav = html.match(/<nav class="main-tabs".*?<\/nav>/)![0];
    assert.deepEqual([...nav.matchAll(/>(Inputs|Topics|Persons|Addresses|Outputs)<\/a>/g)].map(m => m[1]), ['Inputs', 'Topics', 'Persons', 'Addresses', 'Outputs']);
  }
  for (const path of ['/outputs.js', '/outputs.css']) assert.equal((await get(path)).status, 200);
});


test("Output preview preserves Unicode and detail reuses one projection per mail", async t => {
  const { aide, store, create } = await setup(t);
  const output = create("unicode", "字".repeat(119) + "😀尾");
  let reads = 0;
  const read = store.streams.read.bind(store.streams);
  store.streams.read = (...args) => { reads++; return read(...args); };
  const detail = outputDetail(aide, output.metadata.name)!;
  assert.equal(detail.preview, "字".repeat(119) + "😀");
  assert.equal(reads, 1);
  outputDetail(aide, output.metadata.name);
  outputList(aide, {});
  assert.equal(reads, 1, "unchanged list/detail does not replay old records");
});
