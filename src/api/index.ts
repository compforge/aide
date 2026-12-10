import { workEvidence } from "../../plugins/personal/work/evidence.ts";
import { noteVersion } from "../../plugins/personal/note/model.ts";
import { gateParticipants, GateParticipantChanged } from "../../plugins/personal/topic/participants.ts";
import { INPUT_ORIGINS } from "../../plugins/personal/input/model.ts";
import { ResourceAlreadyExists } from "@compforge/aide-plugin";
import { commentsFor } from "../../plugins/personal/input/comment.ts";
import { OngoingInputUnavailable } from "../../plugins/personal/work/service.ts";
import { browseGateNotes, browseGateWork } from "../../plugins/personal/topic/global-browse.ts";
import { AddressRefSchema } from "../../plugins/personal/address/model.ts";
import { browseAddressNotes } from "../../plugins/personal/address/notes.ts";
import { browseAddresses } from "../../plugins/personal/address/browse.ts";
import { ResourceExpired, ResourceContinueInvalid } from "@compforge/aide-plugin";
import { ChannelSettings, ChannelSettingsChangeSchema, ChannelSettingsError } from "../channel/settings.ts";
import { createWebAssets } from "./assets.ts";
import { visibleOutput } from "../channel/output.ts";
import { webAddress } from "../channel/address.ts";
import { SUMMARY_CHARS } from "../../plugins/personal/context.ts";
import { PersonRefSchema, PersonSchema } from "../../plugins/personal/person/model.ts";
import { CHANNELS, bindChannelInput } from "../channel/definition.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import type { Logger } from "pino";
import type { WebService } from "./service.ts";
import { validInputResult } from "../host/approval/answer.ts";
import { IncomingSchema, webTopicLocator } from "../channel/message.ts";
import { browseTopics } from "../../plugins/personal/topic/browse.ts";
import { browseTopicChildren } from "../../plugins/personal/topic/children.ts";
import { NOTE_TYPE, NoteNatureSchema, noteView, type NoteSpec, type NoteStatus } from "../../plugins/personal/note/model.ts";
import { GATE_TOPIC_ID, DEFAULT_TOPIC_ID } from "../../plugins/personal/topic/model.ts";
import { browsePersonNotes } from "../../plugins/personal/person/notes.ts";
import { browsePersons } from "../../plugins/personal/person/browse.ts";
import { topicSummary, topicRecent, browseTopicNotes } from "./topic.ts";
import { topicView } from "../channel/view.ts";
import { historyCursor } from "../../plugins/personal/topic/history.ts";
import { streamTopic } from "./stream.ts";
import { renderHTML } from "@compforge/agent-observation";
import { usageRoles } from "../../plugins/personal/observation/usage-store.ts";
import { usageReport, sessionCalls } from "../../plugins/personal/observation/usage.ts";
import { inputObservation, ObservationQuery } from "./observation.ts";
import { outputList, outputFilters, outputDetail, outputSession } from "./outputs.ts";
import { hasLocalBearer } from "./access.ts";
import { FSQuerySchema, queryFS } from "./fs.ts";
import { FSQueryError } from "../host/resource/fs-error.ts";
import { PushedInputSchema, acceptPushedInput } from "../../plugins/personal/source/push.ts";
import { inputList, inputFilters, inputDetail } from "./inputs.ts";

/** @spec Web callers submit message content and a Topic choice; adapter observations and reply coordinates are server-owned.
 * @case tests/web-progress.test.ts
 */
const WebMessageSchema = IncomingSchema.pick({ id: true, text: true }).extend({ topicId: z.string().min(1) });

const EventSchema = IncomingSchema.omit({ text: true, channelId: true, source: true }).extend({
  name: z.string().min(1).max(200), text: z.string().max(32_000),
});

const TopicReviewSchema = z.object({ topicId: z.string().min(1) }).extend({ enabled: z.boolean() }).strict();

const DeleteTopicSchema = z.object({ topicId: z.string().min(1), uid: z.string().min(1), revision: z.number().int().positive() }).strict();

const DeleteWorkSchema = z.object({ id: z.string().min(1), topicId: z.string().min(1) }).extend({
  revision: z.number().int().positive(),
}).strict();

const PersonVersionSchema = z.object({ id: z.string().min(1), uid: z.string().min(1), version: z.string().min(1) }).strict();
const MergePersonSchema = z.object({ source: PersonVersionSchema, target: PersonVersionSchema, summary: z.string().max(SUMMARY_CHARS) }).strict();
const PageSchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).optional(), pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
const GateNoteListSchema = PageSchema.extend({ nature: NoteNatureSchema.or(z.literal("unclassified")).optional() }).strict();
const GateWorkListSchema = PageSchema.extend({ kind: z.enum(["ongoing", "task", "routine"]).optional(), state: z.enum(["active", "ended", "all"]).optional() }).strict();
const TopicListSchema = PageSchema.extend({ parentId: z.string().trim().max(200).optional(), q: z.string().trim().max(200).optional(), selectedId: z.string().min(1).max(200).optional() }).strict();
const AddressListSchema = PageSchema.extend({ selectedUid: z.string().min(1).max(250).optional() }).strict();
const PersonListSchema = PageSchema.extend({ q: z.string().trim().max(200).optional(), name: z.string().max(200).optional(),
  excludeUid: z.string().min(1).max(250).optional(), selectedId: z.string().min(1).max(200).optional() }).strict();
const OutputListSchema = PageSchema.extend({
  q: z.string().trim().max(200).optional(), topicUid: z.string().min(1).max(250).optional(),
  receiverUid: z.string().min(1).max(250).optional(), addressUid: z.string().min(1).max(250).optional(),
  phase: z.enum(["pending", "sending", "delivered", "failed", "uncertain", "cancelled"]).optional(),
  approval: z.enum(["pending", "allowed", "denied"]).optional(),
  from: z.string().datetime().transform(v => new Date(v).toISOString()).optional(), to: z.string().datetime().transform(v => new Date(v).toISOString()).optional(),
}).strict().refine(q => !q.from || !q.to || q.from <= q.to, "Start must precede end");
const OutputDetailSchema = z.object({ id: z.string().min(1).max(200), uid: z.string().min(1).max(250).optional() }).strict();
const CommentTargetSchema = z.object({ kind: z.enum(["Output", "Ongoing"]), id: z.string().min(1).max(250), uid: z.string().min(1).max(300) }).strict();
const InputListSchema = PageSchema.extend({
  q: z.string().trim().max(200).optional(), origin: z.enum(INPUT_ORIGINS).optional(),
  originId: z.string().max(200).optional(), connector: z.string().max(200).optional(), sourceUid: z.string().max(200).optional(),
  state: z.enum(["pending", "completed", "failed"]).optional(), errors: z.enum(["true", "false"]).transform(v => v === "true").optional(),
}).strict();

const ApprovalResponseSchema = z.object({
  messageId: z.string().min(1),
  result: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("hook_trust"), outcome: z.enum(["trusted", "skipped"]) }),
    z.object({ kind: z.literal("permission"), outcome: z.literal("selected"), optionId: z.string() }),
    z.object({ kind: z.literal("cancelled"), reason: z.literal("user") }),
  ]),
});

async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 128 * 1024) throw new Error("Request body exceeds 128 KiB");
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

/** Local channel bridge: accept messages/events and let adapters poll the durable outgoing log. */
export function httpChannel(aide: WebService, log: Logger, settings?: ChannelSettings, fsToken?: string) {
  const receive = bindChannelInput(CHANNELS.web, (input) => aide.receive(input));
  const assets = createWebAssets();
  function listJson(response: ServerResponse, value: { items: unknown[]; total: number; page: number; pageSize: number }, query: string, started: number) {
    const queryMs = Math.round(performance.now() - started), payload = JSON.stringify(value);
    const attributes = { query, queryMs, responseBytes: Buffer.byteLength(payload), total: value.total, page: value.page, pageSize: value.pageSize, returned: value.items.length };
    if (queryMs >= 500) log.warn(attributes, "Slow Web list query"); else log.debug(attributes, "Web list queried");
    response.writeHead(200, { "content-type": "application/json; charset=utf-8" }); response.end(payload);
  }
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      // Browsers can be directed to a local agent by unrelated websites.
      if (request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) {
        json(response, 403, { error: "Cross-origin requests are not allowed" }); return;
      }
      if (request.method === "POST" && request.headers["content-type"]?.split(";", 1)[0]?.trim() !== "application/json") {
        json(response, 415, { error: "Content-Type must be application/json" }); return;
      }
      if (request.method === "GET" && url.pathname === "/" && !url.searchParams.get("topic")) {
        const selected = aide.topics.resource(DEFAULT_TOPIC_ID);
        if (selected) {
          url.searchParams.set("topic", selected.spec.id);
          response.writeHead(302, { location: url.pathname + url.search, "cache-control": "no-store" });
          response.end(); return;
        }
      }
      const asset = request.method === "GET" ? await assets(url.pathname) : undefined;
      if (request.method === "GET" && asset) {
        response.writeHead(200, {
          "content-type": typeof asset.content === "string" ? `${asset.type}; charset=utf-8` : asset.type, "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        });
        response.end(asset.content); return;
      }
      if (url.pathname === "/channels/config" && (request.method === "GET" || request.method === "POST")) {
        if (!settings) { json(response, 503, { error: "此运行实例未提供配置编辑能力。" }); return; }
        await aide.start();
        if (request.method === "POST") {
          const change = ChannelSettingsChangeSchema.parse(await body(request));
          if (change.operation === "default") {
            try { await aide.validateDefaultAddress(change.address); }
            catch (error) { throw new ChannelSettingsError(400, error instanceof Error ? error.message : "Invalid default Address"); }
          }
          settings.change(change);
        }
        json(response, 200, { ...settings.snapshot(), defaultAddress: aide.defaultAddress() });
        return;
      }
      if (request.method === "GET" && url.pathname === "/gate/participants") {
        await aide.start();
        json(response, 200, gateParticipants(aide.topics, await aide.topics.ensure(GATE_TOPIC_ID))); return;
      }
      if (request.method === "GET" && url.pathname === "/gate/state") {
        await aide.start();
        const gate = await aide.topics.ensure(GATE_TOPIC_ID);
        json(response, 200, { topicId: gate.spec.id, uid: gate.metadata.uid }); return;
      }
      if (request.method === "GET" && url.pathname === "/gate/notes") {
        const query = GateNoteListSchema.parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const started = performance.now();
        listJson(response, browseGateNotes(aide.topics.resources.storage, query), "gate-notes", started); return;
      }
      if (request.method === "GET" && url.pathname === "/gate/work") {
        const query = GateWorkListSchema.parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const started = performance.now();
        listJson(response, browseGateWork(aide.topics.resources.storage, query), "gate-work", started); return;
      }
      if (request.method === "GET" && url.pathname === "/gate/ongoings") {
        const query = PageSchema.strict().parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const started = performance.now();
        const page = browseGateWork(aide.topics.resources.storage, { ...query, kind: "ongoing" });
        const items = page.items.filter(item => item.kind === "ongoing").map(({ uid, id, title, question, progress, checkAt, topicId, topicName }) =>
          ({ uid, id, title, question: question ?? null, progress: progress ?? null, checkAt: checkAt ?? null, topicId, topicName }));
        listJson(response, { ...page, items }, "gate-ongoings", started); return;
      }
      if (request.method === "GET" && url.pathname === "/comments") {
        const target = CommentTargetSchema.parse(Object.fromEntries(url.searchParams));
        await aide.start();
        json(response, 200, commentsFor(aide.topics.inputStore, target));
        return;
      }
      if (request.method === "POST" && url.pathname === "/comments") {
        const { target, text } = z.object({ target: CommentTargetSchema, text: z.string().trim().min(1).max(32_000) }).strict().parse(await body(request));
        const key = z.string().min(1).max(128).parse(request.headers["idempotency-key"]);
        await aide.start();
        try {
          const result = await aide.comment(target, text, key);
          json(response, result ? 200 : 404, result ?? { error: "评论对象已不存在。" });
        } catch (error) {
          if (error instanceof ResourceAlreadyExists) json(response, 409, { error: "这次提交已被用于另一条评论。" });
          else if (error instanceof OngoingInputUnavailable)
            json(response, error.reason === "closed" ? 409 : 404, { error: error.reason === "closed" ? "该事项已关闭。" : "评论对象已不存在。" });
          else throw error;
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/gate/note") {
        const { id } = z.object({ id: z.string().min(1).max(250) }).strict().parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const resources = aide.topics.resources;
        const note = resources.find<NoteSpec, NoteStatus>(NOTE_TYPE, id)
          ?? resources.page<NoteSpec, NoteStatus>(NOTE_TYPE, { limit: 1, matchIndex: { name: "uid", value: id } }).items[0];
        if (!note || note.metadata.deletionTimestamp) { json(response, 404, { error: "Note 已不存在。" }); return; }
        json(response, 200, noteView(note)); return;
      }
      if (request.method === "POST" && url.pathname === "/gate/messages") {
        const { id, text, mentionUid } = IncomingSchema.pick({ id: true, text: true }).extend({ mentionUid: z.string().min(1).max(250).optional() }).strict().parse(await body(request));
        const observation = mentionUid ? { gateMentionUid: mentionUid } : undefined;
        json(response, 200, await receive({ id, text, observation, topicId: GATE_TOPIC_ID, source: webAddress(GATE_TOPIC_ID) })); return;
      }
      if (request.method === "GET" && url.pathname === "/health") {
        const health = aide.health();
        json(response, health.status === "ok" ? 200 : 503, { ...health, revision: process.env.AIDE_REVISION ?? "development" }); return;
      }
      if (request.method === "GET" && url.pathname === "/stream") {
        const topicId = url.searchParams.get("topicId");
        if (!topicId || topicId.length > 200) { json(response, 400, { error: "topicId is required (max 200 characters)" }); return; }
        streamTopic(response, aide, topicId, log); return;
      }
      if (url.pathname.startsWith("/addresses/")) {
        try {
          await aide.start();
          if (request.method === "GET" && url.pathname === "/addresses/list") {
            const query = AddressListSchema.parse(Object.fromEntries(url.searchParams));
            const started = performance.now();
            listJson(response, browseAddresses(aide.addresses.resources.storage, aide.defaultAddress(), query), "addresses", started); return;
          }
          if (request.method === "GET" && url.pathname === "/addresses/notes" && (url.searchParams.has("page") || url.searchParams.has("pageSize"))) {
            const query = PageSchema.extend({ name: z.string().min(1), uid: z.string().min(1), pageSize: PageSchema.shape.pageSize.default(5) }).strict().parse(Object.fromEntries(url.searchParams));
            const started = performance.now(), page = browseAddressNotes(aide.addresses.resources, query.name, query.uid, query);
            if (!page) { json(response, 404, { error: "地址不存在或已被替换。" }); return; }
            listJson(response, page, "address-notes", started); return;
          }
          if (request.method === "GET" && ["/addresses/detail", "/addresses/notes"].includes(url.pathname)) {
            const query = z.object({ name: z.string().min(1), uid: z.string().min(1), continue: z.string().optional() }).strict().parse(Object.fromEntries(url.searchParams));
            const ref = AddressRefSchema.parse({ apiVersion: "aide.dev/v1alpha1", kind: "Address", namespace: "v1", name: query.name, uid: query.uid });
            json(response, 200, url.pathname.endsWith("/notes") ? await aide.addresses.recent(ref, query.continue) : aide.addresses.view(ref)); return;
          }
          if (request.method === "POST" && url.pathname === "/addresses/muted") {
            const value = z.object({ address: AddressRefSchema, muted: z.boolean(), expected: z.boolean() }).strict().parse(await body(request));
            aide.addresses.setMuted(value.address, value.muted, value.expected);
            log.info({ addressUid: value.address.uid, muted: value.muted }, "Address speaking policy changed by user");
            json(response, 200, aide.addresses.view(value.address)); return;
          }
          if (request.method === "POST" && url.pathname === "/addresses/summary") {
            const value = z.object({ address: AddressRefSchema, text: z.string().max(16000), version: z.string() }).strict().parse(await body(request));
            await aide.addresses.summarize(value.address, value.text, value.version);
            log.info({ addressUid: value.address.uid }, "Address understanding updated by user");
            json(response, 200, aide.addresses.view(value.address)); return;
          }
        } catch (error) {
          if (error instanceof ResourceExpired) { json(response, 410, { error: "记录已更新，请刷新后继续浏览。" }); return; }
          if (error instanceof ResourceContinueInvalid) { json(response, 400, { error: "分页位置无效，请刷新记录。" }); return; }
          if (error instanceof Error && (error.name === "ResourceVersionConflict" || error.name === "TEST_OPERATION_FAILED" || error.message.includes("version conflict"))) {
            json(response, 409, { error: url.pathname === "/addresses/muted" ? "禁言设置已更新，请重新加载后再修改。" : "地址认识已更新，请重新加载并合并修改；当前编辑内容已保留。" }); return;
          }
          throw error;
        }
      }
      if (request.method === "GET" && url.pathname === "/topics/process") {
        const query = z.object({ topicId: z.string().min(1).max(200), topicUid: z.string().min(1).max(250),
          executionId: z.string().min(1).max(250) }).strict().parse(Object.fromEntries(url.searchParams));
        await aide.start();
        if (aide.topics.resource(query.topicId)?.metadata.uid !== query.topicUid) {
          json(response, 404, { error: "Topic 已删除或被替换，请重新打开。" }); return;
        }
        const started = performance.now();
        const value = topicView(aide, query.topicId, undefined, { executionId: query.executionId });
        if (!value.blocks.some(block => block.group_id === query.executionId) && value.meta.activity?.id !== query.executionId) {
          json(response, 404, { error: "执行记录已回收或不属于当前对话。" }); return;
        }
        log.debug({ topicId: query.topicId, executionId: query.executionId, queryMs: Math.round(performance.now() - started) }, "Web process queried");
        response.setHeader("cache-control", "no-store"); json(response, 200, value); return;
      }
      if (request.method === "GET" && url.pathname === "/topics/message") {
        const query = z.object({ topicId: z.string().min(1).max(200), topicUid: z.string().min(1).max(250),
          id: z.string().min(1).max(250), uid: z.string().min(1).max(250) }).strict().parse(Object.fromEntries(url.searchParams));
        await aide.start();
        if (aide.topics.resource(query.topicId)?.metadata.uid !== query.topicUid) {
          json(response, 404, { error: "Topic 已删除或被替换，请重新打开。" }); return;
        }
        const started = performance.now(), value = topicView(aide, query.topicId, undefined, { message: query, process: false });
        if (!value.blocks.some(block => block.id === query.id)) {
          json(response, 404, { error: "消息已回收或不再属于当前 Topic。" }); return;
        }
        log.debug({ topicId: query.topicId, messageId: query.id, queryMs: Math.round(performance.now() - started) }, "Web message detail queried");
        response.setHeader("cache-control", "no-store");
        json(response, 200, value); return;
      }
      if (request.method === "GET" && url.pathname === "/topics/notes") {
        const query = PageSchema.extend({ topicId: z.string().min(1).max(200), pageSize: PageSchema.shape.pageSize.default(5) }).strict().parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const started = performance.now();
        listJson(response, browseTopicNotes(aide.topics, query.topicId, query), "topic-notes", started); return;
      }
      if (request.method === "GET" && ["/topics/summary", "/topics/recent", "/topics/history"].includes(url.pathname)) {
        const query = z.object({ topicId: z.string().min(1).max(200), before: z.string().max(2000).optional() }).strict().parse(Object.fromEntries(url.searchParams));
        await aide.start();
        if (query.before) {
          try { if (historyCursor(query.before).topic !== aide.topics.resource(query.topicId)?.metadata.uid) throw new Error("Topic changed"); }
          catch { json(response, 400, { error: "对话分页位置无效，请重新打开主题。" }); return; }
        }
        const started = performance.now();
        const value = url.pathname.endsWith("/summary") ? topicSummary(aide.topics, query.topicId)
          : url.pathname.endsWith("/recent") ? topicRecent(aide.topics, query.topicId) : topicView(aide, query.topicId, query.before, { summaries: true, process: false });
        log.debug({ query: url.pathname, topicId: query.topicId, queryMs: Math.round(performance.now() - started) }, "Web topic panel queried");
        json(response, 200, value); return;
      }
      const childrenRoute = /^\/topics\/([^/]+)\/children$/.exec(url.pathname);
      if (request.method === "GET" && childrenRoute) {
        let topicId: string;
        try { topicId = decodeURIComponent(childrenRoute[1]!); }
        catch { json(response, 400, { error: "Invalid Topic ID encoding" }); return; }
        z.string().min(1).max(200).parse(topicId);
        const query = PageSchema.strict().parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const started = performance.now(), value = browseTopicChildren(aide.topics, topicId, query);
        if (!value) { json(response, 404, { error: "主题尚未创建或已删除。" }); return; }
        listJson(response, value, `topics/${topicId}/children`, started); return;
      }
      if (request.method === "GET" && url.pathname === "/topics") {
        const query = TopicListSchema.parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const started = performance.now();
        listJson(response, browseTopics(aide.topics, query), "topics", started); return;
      }
      if (request.method === "GET" && url.pathname === "/outputs/list") {
        const query = OutputListSchema.parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const started = performance.now();
        listJson(response, outputList(aide, query), "outputs", started); return;
      }
      if (request.method === "GET" && url.pathname === "/outputs/filters") {
        await aide.start();
        json(response, 200, outputFilters(aide)); return;
      }
      if (request.method === "GET" && url.pathname === "/outputs/detail") {
        const query = OutputDetailSchema.parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const detail = outputDetail(aide, query.id, query.uid);
        json(response, detail ? 200 : 404, detail ?? { error: "Output 已回收或不存在。" }); return;
      }
      if (request.method === "GET" && ["/usage/report", "/usage/session", "/usage/calls"].includes(url.pathname)) {
        const store = aide.usageStore;
        if (!store) { json(response, 503, { error: "Usage 数据库不可用。" }); return; }
        response.setHeader("cache-control", "no-store");
        if (url.pathname !== "/usage/session") {
          const filters = z.object({ window: z.enum(["24h", "7d"]).default("24h"), role: z.enum(usageRoles).optional(),
            provider: z.string().max(200).optional(), model: z.string().max(250).optional() }).strict();
          const params = Object.fromEntries(url.searchParams);
          if (url.pathname === "/usage/calls") {
            const q = filters.extend({ id: z.string().min(1).max(250), role: z.enum(usageRoles), page: z.coerce.number().int().positive().default(1) }).parse(params);
            const result = sessionCalls(store, q.id, q, q.page);
            json(response,result ? 200 : 404,result ?? { error: "Session 不可用。" }); return;
          }
          json(response, 200, usageReport(store, filters.parse(params))); return;
        }
        const query = z.object({ id: z.string().min(1).max(250), role: z.enum(usageRoles) }).strict().parse(Object.fromEntries(url.searchParams));
        if (!store.hasSession(query.role, query.id) || !aide.readSession) { json(response, 404, { error: "Session 不可用。" }); return; }
        const view = await aide.readSession({ harness: query.role, sessionId: query.id }, query.role);
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
        response.end(renderHTML(view)); return;
      }
      if (request.method === "GET" && url.pathname === "/outputs/session") {
        const query = OutputDetailSchema.extend({ uid: z.string().min(1).max(250) }).parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const view = await outputSession(aide, query.id, query.uid);
        if (!view) { json(response, 404, { error: "Output 或生成它的 Session 不可用。" }); return; }
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
        response.end(renderHTML(view)); return;
      }
      if (request.method === "POST" && url.pathname === "/fs/query") {
        if (!hasLocalBearer(fsToken, request.socket.remoteAddress, request.headers.authorization)) {
          json(response, 403, { error: "FS access denied" }); return;
        }
        const q = FSQuerySchema.safeParse(await body(request));
        if (!q.success) { json(response, 400, { error: "Invalid FS query", fields: q.error.issues.map(issue => issue.path.join(".")) }); return; }
        await aide.start();
        try { json(response, 200, queryFS(aide.topics, q.data)); }
        catch (error) {
          if (error instanceof URIError) json(response, 400, { error: "Invalid FS path encoding" });
          else if (error instanceof FSQueryError) json(response, { invalid: 400, unavailable: 404, changed: 409 }[error.code], { error: error.message });
          else throw error;
        }
        return;
      }
      if (request.method === "POST" && url.pathname === "/inputs") {
        const parsed = PushedInputSchema.safeParse(await body(request));
        if (!parsed.success) {
          json(response, 400, { error: "Invalid pushed Input", fields: parsed.error.issues.map(issue => issue.path.join(".")) });
          return;
        }
        if (parsed.data.codexHost && !hasLocalBearer(fsToken, request.socket.remoteAddress, request.headers.authorization)) {
          json(response, 403, { error: "Authenticated Codex Input requires local bearer access" }); return;
        }
        await aide.start();
        const receipt = await acceptPushedInput(aide.topics, aide.persons, parsed.data);
        log.info({ inputId: receipt.inputId, producer: parsed.data.producer }, "Pushed Input acknowledged");
        json(response, 200, receipt); return;
      }
      if (request.method === "GET" && url.pathname === "/inputs/list") {
        const query = InputListSchema.parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const started = performance.now();
        listJson(response, inputList(aide, query), "inputs", started); return;
      }
      if (request.method === "GET" && url.pathname === "/inputs/filters") {
        await aide.start();
        const started = performance.now(), result = inputFilters(aide);
        log.debug({ query: "input-filters", durationMs: Math.round(performance.now() - started) }, "Web filters queried");
        json(response, 200, result); return;
      }
      if (request.method === "GET" && (url.pathname === "/inputs/job" || url.pathname === "/inputs/session")) {
        const query = ObservationQuery.parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const view = await inputObservation(aide, url.pathname, query);
        if (!view) { json(response, 404, { error: "Input 或关联的 Session 不可用。" }); return; }
        response.setHeader("cache-control", "no-store");
        if (query.download) response.setHeader("content-disposition", `attachment; filename="${url.pathname.endsWith("job") ? "job" : "session"}.${query.format}"`);
        if (query.format === "html") {
          const html = renderHTML(view);
          response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
          response.end(html);
        } else json(response, 200, view);
        return;
      }
      if (request.method === "GET" && url.pathname === "/inputs/detail") {
        const query = z.object({ id: z.string().min(1).max(200), uid: z.string().min(1).max(250).optional() }).strict().parse(Object.fromEntries(url.searchParams));
        await aide.start();
        const detail = inputDetail(aide, query.id, query.uid);
        json(response, detail ? 200 : 404, detail ?? { error: "Input 已回收或不存在。" }); return;
      }
      if (request.method === "GET" && url.pathname === "/persons") {
        await aide.start();
        const id = url.searchParams.get("id");
        if (id) {
          try { json(response, 200, await aide.persons.read(id, url.searchParams.get("uid") ?? undefined)); }
          catch (error) { if (!String(error).includes("Unknown Person")) throw error; json(response, 404, { error: "人物不存在。" }); }
        } else {
          const query = PersonListSchema.parse(Object.fromEntries(url.searchParams));
          const started = performance.now();
          listJson(response, browsePersons(aide.topics.resources.storage, aide.persons.marks, query), "persons", started);
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/persons/notes") {
        if (url.searchParams.has("page") || url.searchParams.has("pageSize")) {
          const query = PageSchema.extend({ id: z.string().min(1), uid: z.string().min(1), pageSize: PageSchema.shape.pageSize.default(5) }).strict().parse(Object.fromEntries(url.searchParams));
          await aide.start();
          const started = performance.now(), page = browsePersonNotes(aide.topics.resources, query.id, query.uid, query);
          if (!page) { json(response, 404, { error: "人物不存在或已被替换。" }); return; }
          listJson(response, page, "person-notes", started); return;
        }
        const query = z.object({ id: z.string().min(1), uid: z.string().min(1), continue: z.string().optional() }).strict().parse(Object.fromEntries(url.searchParams));
        await aide.start();
        try { json(response, 200, await aide.persons.notes(query.id, query.uid, query.continue)); }
        catch (error) {
          if (String(error).includes("Unknown Person")) { json(response, 404, { error: "人物不存在。" }); return; }
          if (error instanceof ResourceExpired) { json(response, 410, { error: "记录已更新，请刷新后继续浏览。" }); return; }
          if (error instanceof ResourceContinueInvalid) { json(response, 400, { error: "分页位置无效，请刷新记录。" }); return; }
          throw error;
        }
        return;
      }
      if (request.method === "POST" && url.pathname === "/persons/edit") {
        const input = z.object({ id: z.string().min(1), uid: z.string().min(1), version: z.string().min(1), spec: PersonSchema, summary: z.string().max(SUMMARY_CHARS).optional() }).strict().parse(await body(request));
        await aide.start();
        try { json(response, 200, await aide.persons.edit(input.id, input.uid, input.version, input.spec, input.summary)); }
        catch (error) {
          if (String(error).includes("version conflict")) { json(response, 409, { error: "人物资料已更新。请重新加载并合并修改；当前编辑内容已保留。" }); return; }
          if (String(error).includes("identity") || String(error).includes("identities")) { json(response, 409, { error: "身份已绑定其他人物，或与 Me 标记冲突。请检查身份配置。" }); return; }
          throw error;
        }
        return;
      }
      if (request.method === "POST" && url.pathname === "/topics/people") {
        const input = z.object({ id: z.string(), uid: z.string(), version: z.string(), people: z.array(PersonRefSchema).max(1000) }).strict().parse(await body(request));
        await aide.start();
        const topic = aide.topics.resource(input.id);
        if (!topic || topic.metadata.uid !== input.uid || topic.metadata.resourceVersion !== input.version) { json(response, 409, { error: "Topic changed; reload before editing participants" }); return; }
        await aide.topics.setPeople(input.id, input.uid, input.version, input.people);
        log.info({ topicUid: input.uid, people: input.people.map(p => p.uid) }, "Topic disclosure participants updated by Me");
        json(response, 200, { updated: true }); return;
      }
      if (request.method === "POST" && url.pathname === "/persons/merge") {
        const input = MergePersonSchema.parse(await body(request));
        await aide.start();
        const attributes = { sourceId: input.source.id, sourceUid: input.source.uid, targetId: input.target.id, targetUid: input.target.uid };
        try {
          const merged = await aide.persons.merge(input.source, input.target, input.summary);
          log.info(attributes, "Persons merged; source deletion requested");
          json(response, 200, merged);
        } catch (error) {
          log.warn({ ...attributes, err: error }, "Person merge failed");
          if (/version conflict|incarnation changed|Unknown Person|not found/.test(String(error))) {
            json(response, 409, { error: "人物资料已更新或删除。请取消并重新加载，再核对合并内容。" }); return;
          }
          if (String(error).includes("into itself")) { json(response, 400, { error: "不能将人物合并到自己。" }); return; }
          if (/identity|identities/.test(String(error)) && !(error instanceof z.ZodError)) {
            json(response, 409, { error: "人物身份已变化，请重新加载后核对。" }); return;
          }
          throw error;
        }
        return;
      }
      // Native permissions and Hook trust are independent of topic messages.
      if (request.method === "GET" && url.pathname === "/approvals") {
        json(response, 200, aide.runtime.executions.approvals()
          .map((item) => item.request).filter((item) => item.status === "pending"));
      } else if (request.method === "POST" && url.pathname === "/approvals") {
        const { messageId, result } = ApprovalResponseSchema.parse(await body(request));
        const core = aide.runtime;
        const pending = core?.executions.approval(messageId);
        if (!core || !pending || pending.status !== "pending") {
          json(response, 409, { error: "This approval is no longer pending" }); return;
        }
        if (!validInputResult(pending.request, result)) {
          json(response, 400, { error: "Answer does not match the pending approval" }); return;
        }
        // @spec Only an explicit, validated native approval response settles its pending request.
        const completed = core.executions.resolveApproval(messageId, result);
        log.info({ messageId, kind: result.kind, completed: completed }, "Native approval response");
        json(response, completed ? 200 : 409, { completed: completed });
      } else if (request.method === "POST" && url.pathname === "/messages") {
        const input = WebMessageSchema.parse(await body(request));
        const topicId = webTopicLocator.locate(input).selector.id;
        json(response, 200, await receive({ ...input, topicId, source: webAddress(topicId) }));
      } else if (request.method === "POST" && url.pathname === "/topics/review") {
        const { topicId, enabled } = TopicReviewSchema.parse(await body(request));
        if (!aide.topics.get(topicId)) {
          json(response, 404, { error: "会话不存在。" }); return;
        }
        json(response, 200, await aide.setTopicReview(topicId, enabled));
      } else if (request.method === "POST" && url.pathname === "/topics/delete") {
        const { topicId, revision, uid } = DeleteTopicSchema.parse(await body(request));
        const result = await aide.deleteTopic(topicId, revision, uid);
        if (result.deleted) { json(response, 200, result); return; }
        const errors = {
          missing: "该主题已删除或不存在。",
          changed: "主题已更新，请刷新后重新确认删除。",
          busy: "主题还有待处理输入、执行或正在整理，请处理完成后再删除。",
          work: "主题还有事项或安排，请先删除这些工作。",
          default: "默认主题不能删除。",
          gate: "Gate 入口不能删除。",
          children: "主题还有子主题，请先处理子主题。",
          knowledge: "该主题仍有知识，需先确认可释放当前版本。",
        };
        log.info({ topicId, revision, reason: result.reason }, "Topic deletion rejected");
        json(response, result.reason === "missing" ? 404 : 409, { error: errors[result.reason] });
      } else if (request.method === "POST" && url.pathname === "/work/delete") {
        const { id, topicId, revision } = DeleteWorkSchema.parse(await body(request));
        const work = aide.works(topicId).find((item) => item.id === id);
        if (!work) { json(response, 404, { error: "该工作已删除或不属于当前会话。" }); return; }
        if (work.revision !== revision) {
          json(response, 409, { error: "工作已更新，请刷新后重新确认删除。" }); return;
        }
        // @spec Web deletion uses the same scoped, revision-checked lifecycle as Chief's Work tools.
        await aide.work(topicId).delete(id, revision);
        json(response, 200, { deleted: true });
      } else if (request.method === "POST" && url.pathname === "/events") {
        json(response, 200, { matched: await aide.event(EventSchema.parse(await body(request))) });
      } else if (request.method === "GET" && ["/messages", "/work"].includes(url.pathname)) {
        const topicId = url.searchParams.get("topicId");
        if (!topicId) { json(response, 400, { error: "topicId is required" }); return; }
        if (url.pathname === "/work") {
          const started = performance.now();
          const works = aide.work(topicId).listItems({ scope: "topic", includeClosed: true });
          const queryMs = Math.round(performance.now() - started);
          const attributes = { query: "work", topicId, queryMs, returned: works.length };
          if (queryMs >= 500) log.warn(attributes, "Slow Web Work query"); else log.debug(attributes, "Web Work queried");
          json(response, 200, works);
        } else {
          const topic = aide.topics.resource(topicId);
          const messages = aide.outputs().filter((item) => topic && visibleOutput(item, topic));
          const after = url.searchParams.get("after");
          const index = after ? messages.findIndex((item) => item.id === after) : -1;
          if (after && index < 0) { json(response, 400, { error: "Unknown message cursor" }); return; }
          json(response, 200, messages.slice(index + 1));
        }
      } else {
        json(response, 404, { error: "Unknown route" });
      }
    } catch (error) {
      if (error instanceof GateParticipantChanged) { json(response, 409, { error: error.message }); return; }
      if (error instanceof ChannelSettingsError) { json(response, error.status, { error: error.message }); return; }
      log.error({ err: error, path: request.url }, "Channel request failed");
      json(response, error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500,
        { error: "Request failed; check the Aide log" });
    }
  });
}
