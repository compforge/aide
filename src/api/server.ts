import { gateParticipants } from "../../plugins/personal/topic/participants.ts";
import { INPUT_ORIGINS } from "../../plugins/personal/input/model.ts";
import { CommentKind, commentsFor, CommentTargetSchema } from "../../plugins/personal/node/comment.ts";
import { commentTarget } from "../../plugins/personal/node/targets.ts";
import { browseGateComments, browseGateNotes, browseGateWork } from "../../plugins/personal/topic/global-browse.ts";
import { AddressRefSchema } from "../../plugins/personal/address/model.ts";
import { browseAddressNotes } from "../../plugins/personal/address/notes.ts";
import { browseAddresses } from "../../plugins/personal/address/browse.ts";
import { ResourceExpired, ResourceContinueInvalid } from "@compforge/aide-plugin";
import { createWebAssets } from "./assets.ts";
import { visibleOutput } from "../channel/output.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import type { Logger } from "pino";
import type { WebQueries } from "./service.ts";
import { browseTopics } from "../../plugins/personal/topic/browse.ts";
import { browseTopicChildren } from "../../plugins/personal/topic/children.ts";
import { NOTE_TYPE, NoteNatureSchema, noteView, type NoteSpec, type NoteStatus } from "../../plugins/personal/note/model.ts";
import { GATE_TOPIC_ID, DEFAULT_TOPIC_ID } from "../../plugins/personal/topic/model.ts";
import { browsePersonNotes } from "../../plugins/personal/person/notes.ts";
import { browsePersons } from "../../plugins/personal/person/browse.ts";
import { topicSummary, topicRecent, browseTopicNotes } from "./topic.ts";
import { topicView } from "../channel/view.ts";
import { historyCursor } from "../../plugins/personal/topic/history.ts";
import { topicStreams } from "./stream.ts";
import { renderHTML } from "@compforge/agent-observation";
import { usageRoles } from "../../plugins/personal/observation/usage-store.ts";
import { usageReport, sessionCalls } from "../../plugins/personal/observation/usage.ts";
import { outputList, outputFilters, outputDetail } from "./outputs.ts";
import { hasLocalBearer } from "./access.ts";
import { FSQuerySchema, queryFS } from "./fs.ts";
import { FSQueryError } from "../host/resource/fs-error.ts";
import { inputList, inputFilters, inputDetail } from "./inputs.ts";
import { commands, hostQueries, type WebRequest, type WebResult } from "../protocol/web.ts";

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
const InputListSchema = PageSchema.extend({
  q: z.string().trim().max(200).optional(), origin: z.enum(INPUT_ORIGINS).optional(),
  originId: z.string().max(200).optional(), connector: z.string().max(200).optional(), sourceUid: z.string().max(200).optional(),
  state: z.enum(["pending", "completed", "failed"]).optional(), errors: z.enum(["true", "false"]).transform(v => v === "true").optional(),
}).strict();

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

export function webServer(aide: WebQueries, log: Logger, call: (request: WebRequest) => Promise<WebResult>, fsToken?: string, prepare?: () => Promise<void>) {
  const assets = createWebAssets();
  const streamTopic = topicStreams(aide, log);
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
      if (request.method === "GET" && url.pathname === "/live") {
        json(response, 200, { status: "ok" }); return;
      }
      const command = request.method === "POST" && commands.find(path => path === url.pathname);
      const query = request.method === "GET" ? hostQueries.find(path => path === url.pathname) : undefined;
      if (command || query) {
        const result = await call(command
          ? { method: "POST", path: command, data: await body(request), key: request.headers["idempotency-key"] as string | undefined,
              localBearer: hasLocalBearer(fsToken, request.socket.remoteAddress, request.headers.authorization) }
          : { method: "GET", path: query!, data: Object.fromEntries(url.searchParams) });
        response.setHeader("cache-control", "no-store");
        if (result.filename) response.setHeader("content-disposition", `attachment; filename="${result.filename}"`);
        if (result.format === "html") {
          response.writeHead(result.status, { "content-type": "text/html; charset=utf-8",
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
          response.end(renderHTML(result.value as Parameters<typeof renderHTML>[0]));
        } else json(response, result.status, result.value);
        return;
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
      if (prepare && url.pathname !== "/health" && url.pathname !== "/stream") await prepare();
      if (request.method === "GET" && url.pathname === "/gate/participants") {
        json(response, 200, gateParticipants(aide.topics, aide.topics.resource(GATE_TOPIC_ID)!)); return;
      }
      if (request.method === "GET" && url.pathname === "/gate/state") {
        const gate = aide.topics.resource(GATE_TOPIC_ID)!;
        json(response, 200, { topicId: gate.spec.id, uid: gate.metadata.uid }); return;
      }
      if (request.method === "GET" && url.pathname === "/gate/notes") {
        const query = GateNoteListSchema.parse(Object.fromEntries(url.searchParams));
        const started = performance.now();
        listJson(response, browseGateNotes(aide.topics.resources.storage, query), "gate-notes", started); return;
      }
      if (request.method === "GET" && url.pathname === "/gate/comments") {
        const query = PageSchema.extend({ kind: CommentKind.optional() }).strict().parse(Object.fromEntries(url.searchParams));
        const started = performance.now();
        listJson(response, browseGateComments(aide.topics.resources.storage, query), "gate-comments", started); return;
      }
      if (request.method === "GET" && url.pathname === "/gate/work") {
        const query = GateWorkListSchema.parse(Object.fromEntries(url.searchParams));
        const started = performance.now();
        listJson(response, browseGateWork(aide.topics.resources.storage, query), "gate-work", started); return;
      }
      if (request.method === "GET" && url.pathname === "/gate/ongoings") {
        const query = PageSchema.strict().parse(Object.fromEntries(url.searchParams));
        const started = performance.now();
        const page = browseGateWork(aide.topics.resources.storage, { ...query, kind: "ongoing" });
        const items = page.items.filter(item => item.kind === "ongoing").map(({ uid, id, title, question, progress, checkAt, topicId, topicName }) =>
          ({ uid, id, title, question: question ?? null, progress: progress ?? null, checkAt: checkAt ?? null, topicId, topicName }));
        listJson(response, { ...page, items }, "gate-ongoings", started); return;
      }
      if (request.method === "GET" && url.pathname === "/comments") {
        const target = CommentTargetSchema.parse(Object.fromEntries(url.searchParams));
        const resources = aide.topics.resources;
        const owner = commentTarget(resources, target);
        json(response, owner ? 200 : 404, owner ? commentsFor(resources, owner.uid) : { error: "评论对象已不存在。" });
        return;
      }
      if (request.method === "GET" && url.pathname === "/gate/note") {
        const { id } = z.object({ id: z.string().min(1).max(250) }).strict().parse(Object.fromEntries(url.searchParams));
        const resources = aide.topics.resources;
        const note = resources.find<NoteSpec, NoteStatus>(NOTE_TYPE, id)
          ?? resources.page<NoteSpec, NoteStatus>(NOTE_TYPE, { limit: 1, matchIndex: { name: "uid", value: id } }).items[0];
        if (!note || note.metadata.deletionTimestamp) { json(response, 404, { error: "Note 已不存在。" }); return; }
        json(response, 200, noteView(note)); return;
      }
      if (request.method === "GET" && url.pathname === "/health") {
        const health = aide.health();
        json(response, health.status === "ok" ? 200 : 503, { ...health, revision: process.env.AIDE_REVISION ?? "development" }); return;
      }
      if (request.method === "GET" && url.pathname === "/stream") {
        const topicId = url.searchParams.get("topicId");
        if (!topicId || topicId.length > 200) { json(response, 400, { error: "topicId is required (max 200 characters)" }); return; }
        streamTopic(response, topicId); return;
      }
      if (url.pathname.startsWith("/addresses/")) {
        try {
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
        } catch (error) {
          if (error instanceof ResourceExpired) { json(response, 410, { error: "记录已更新，请刷新后继续浏览。" }); return; }
          if (error instanceof ResourceContinueInvalid) { json(response, 400, { error: "分页位置无效，请刷新记录。" }); return; }
          throw error;
        }
      }
      if (request.method === "GET" && url.pathname === "/topics/message") {
        const query = z.object({ topicId: z.string().min(1).max(200), topicUid: z.string().min(1).max(250),
          id: z.string().min(1).max(250), uid: z.string().min(1).max(250) }).strict().parse(Object.fromEntries(url.searchParams));
        const started = performance.now();
        const value = aide.topics.resources.storage.transaction(() => {
          if (aide.topics.resource(query.topicId)?.metadata.uid !== query.topicUid) return;
          return topicView(aide, query.topicId, undefined, { message: query, process: false });
        });
        if (!value) {
          json(response, 404, { error: "Topic 已删除或被替换，请重新打开。" }); return;
        }
        if (!value.blocks.some(block => block.id === query.id)) {
          json(response, 404, { error: "消息已回收或不再属于当前 Topic。" }); return;
        }
        log.debug({ topicId: query.topicId, messageId: query.id, queryMs: Math.round(performance.now() - started) }, "Web message detail queried");
        response.setHeader("cache-control", "no-store");
        json(response, 200, value); return;
      }
      if (request.method === "GET" && url.pathname === "/topics/notes") {
        const query = PageSchema.extend({ topicId: z.string().min(1).max(200), pageSize: PageSchema.shape.pageSize.default(5) }).strict().parse(Object.fromEntries(url.searchParams));
        const started = performance.now();
        listJson(response, browseTopicNotes(aide.topics, query.topicId, query), "topic-notes", started); return;
      }
      if (request.method === "GET" && ["/topics/summary", "/topics/recent", "/topics/history"].includes(url.pathname)) {
        const query = z.object({ topicId: z.string().min(1).max(200), before: z.string().max(2000).optional() }).strict().parse(Object.fromEntries(url.searchParams));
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
        const started = performance.now(), value = browseTopicChildren(aide.topics, topicId, query);
        if (!value) { json(response, 404, { error: "主题尚未创建或已删除。" }); return; }
        listJson(response, value, `topics/${topicId}/children`, started); return;
      }
      if (request.method === "GET" && url.pathname === "/topics") {
        const query = TopicListSchema.parse(Object.fromEntries(url.searchParams));
        const started = performance.now();
        listJson(response, browseTopics(aide.topics, query), "topics", started); return;
      }
      if (request.method === "GET" && url.pathname === "/outputs/list") {
        const query = OutputListSchema.parse(Object.fromEntries(url.searchParams));
        const started = performance.now();
        listJson(response, outputList(aide, query), "outputs", started); return;
      }
      if (request.method === "GET" && url.pathname === "/outputs/filters") {
        json(response, 200, outputFilters(aide)); return;
      }
      if (request.method === "GET" && url.pathname === "/outputs/detail") {
        const query = OutputDetailSchema.parse(Object.fromEntries(url.searchParams));
        const detail = outputDetail(aide, query.id, query.uid);
        json(response, detail ? 200 : 404, detail ?? { error: "Output 已回收或不存在。" }); return;
      }
      if (request.method === "GET" && ["/usage/report", "/usage/calls"].includes(url.pathname)) {
        const store = aide.usageStore;
        if (!store) { json(response, 503, { error: "Usage 数据库不可用。" }); return; }
        response.setHeader("cache-control", "no-store");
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
      if (request.method === "POST" && url.pathname === "/fs/query") {
        if (!hasLocalBearer(fsToken, request.socket.remoteAddress, request.headers.authorization)) {
          json(response, 403, { error: "FS access denied" }); return;
        }
        const q = FSQuerySchema.safeParse(await body(request));
        if (!q.success) { json(response, 400, { error: "Invalid FS query", fields: q.error.issues.map(issue => issue.path.join(".")) }); return; }
        const started = performance.now();
        try {
          const result = queryFS(aide.topics, q.data);
          const queryMs = Math.round(performance.now() - started);
          const attributes = { op: q.data.op, queryMs, scanned: "scanned" in result ? result.scanned : undefined,
            returned: "items" in result ? result.items.length : undefined };
          if (queryMs >= 500) log.warn(attributes, "Slow Web FS query"); else log.debug(attributes, "Web FS queried");
          json(response, 200, result);
        } catch (error) {
          log.debug({ op: q.data.op, queryMs: Math.round(performance.now() - started),
            code: error instanceof FSQueryError ? error.code : "error" }, "Web FS query failed");
          if (error instanceof URIError) json(response, 400, { error: "Invalid FS path encoding" });
          else if (error instanceof FSQueryError) json(response, { invalid: 400, unavailable: 404, changed: 409 }[error.code], { error: error.message });
          else throw error;
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/inputs/list") {
        const query = InputListSchema.parse(Object.fromEntries(url.searchParams));
        const started = performance.now();
        listJson(response, inputList(aide, query), "inputs", started); return;
      }
      if (request.method === "GET" && url.pathname === "/inputs/filters") {
        const started = performance.now(), result = inputFilters(aide);
        log.debug({ query: "input-filters", durationMs: Math.round(performance.now() - started) }, "Web filters queried");
        json(response, 200, result); return;
      }
      if (request.method === "GET" && url.pathname === "/inputs/detail") {
        const query = z.object({ id: z.string().min(1).max(200), uid: z.string().min(1).max(250).optional() }).strict().parse(Object.fromEntries(url.searchParams));
        const detail = inputDetail(aide, query.id, query.uid);
        json(response, detail ? 200 : 404, detail ?? { error: "Input 已回收或不存在。" }); return;
      }
      if (request.method === "GET" && url.pathname === "/persons") {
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
          const started = performance.now(), page = browsePersonNotes(aide.topics.resources, query.id, query.uid, query);
          if (!page) { json(response, 404, { error: "人物不存在或已被替换。" }); return; }
          listJson(response, page, "person-notes", started); return;
        }
        const query = z.object({ id: z.string().min(1), uid: z.string().min(1), continue: z.string().optional() }).strict().parse(Object.fromEntries(url.searchParams));
        try { json(response, 200, await aide.persons.notes(query.id, query.uid, query.continue)); }
        catch (error) {
          if (String(error).includes("Unknown Person")) { json(response, 404, { error: "人物不存在。" }); return; }
          if (error instanceof ResourceExpired) { json(response, 410, { error: "记录已更新，请刷新后继续浏览。" }); return; }
          if (error instanceof ResourceContinueInvalid) { json(response, 400, { error: "分页位置无效，请刷新记录。" }); return; }
          throw error;
        }
        return;
      }
      // Native permissions and Hook trust are independent of topic messages.
      if (request.method === "GET" && url.pathname === "/approvals") {
        json(response, 200, aide.approvals());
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
      log.error({ err: error, path: request.url }, "Channel request failed");
      json(response, error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500,
        { error: "Request failed; check the Aide log" });
    }
  });
}
