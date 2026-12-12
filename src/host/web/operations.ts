import { GateParticipantChanged } from "../../../plugins/personal/topic/participants.ts";
import { ResourceAlreadyExists } from "@compforge/aide-plugin";
import { CommentTargetSchema, CommentPurpose } from "../../../plugins/personal/node/comment.ts";
import { AddressRefSchema } from "../../../plugins/personal/address/model.ts";
import { ChannelSettings, ChannelSettingsChangeSchema, ChannelSettingsError } from "../../channel/settings.ts";
import { webAddress } from "../../channel/address.ts";
import { SUMMARY_CHARS } from "../../../plugins/personal/context.ts";
import { PersonRefSchema, PersonSchema } from "../../../plugins/personal/person/model.ts";
import { CHANNELS, bindChannelInput } from "../../channel/definition.ts";
import { z } from "zod";
import type { Logger } from "pino";
import type { WebService } from "../../api/service.ts";
import { validInputResult } from "../approval/answer.ts";
import { IncomingSchema, webTopicLocator } from "../../channel/message.ts";
import { GATE_TOPIC_ID } from "../../../plugins/personal/topic/model.ts";
import { topicView } from "../../channel/view.ts";
import { usageRoles } from "../../../plugins/personal/observation/usage-store.ts";
import { inputObservation, ObservationQuery } from "../../api/observation.ts";
import { outputSession } from "../../api/outputs.ts";
import { PushedInputSchema, acceptPushedInput } from "../../../plugins/personal/source/push.ts";
import type { WebRequest, WebResult } from "../../protocol/web.ts";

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
const ApprovalResponseSchema = z.object({
  messageId: z.string().min(1),
  result: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("hook_trust"), outcome: z.enum(["trusted", "skipped"]) }),
    z.object({ kind: z.literal("permission"), outcome: z.literal("selected"), optionId: z.string() }),
    z.object({ kind: z.literal("cancelled"), reason: z.literal("user") }),
  ]),
});


function reply(status: number, value: unknown): WebResult { return { status, value }; }

/** @spec Only the Host can accept input, change resources, settle approvals or open native sessions.
 * @link docs/channel/web.md#进程边界
 */
export function webOperations(aide: WebService, log: Logger, settings?: ChannelSettings) {
  const receive = bindChannelInput(CHANNELS.web, (input) => aide.receive(input));
  return async (request: WebRequest): Promise<WebResult> => {
    try {
      if (request.path === "/channels/config") {
        if (!settings) { return reply(503, { error: "此运行实例未提供配置编辑能力。" }); }
        await aide.start();
        if (request.method === "POST") {
          const change = ChannelSettingsChangeSchema.parse(request.data);
          if (change.operation === "default") {
            try { await aide.validateDefaultAddress(change.address); }
            catch (error) { throw new ChannelSettingsError(400, error instanceof Error ? error.message : "Invalid default Address"); }
          }
          settings.change(change);
        }
        return reply(200, { ...settings.snapshot(), defaultAddress: aide.defaultAddress() });
      }
      if (request.method === "POST" && request.path === "/comments") {
        const { target, text, purpose } = z.object({ target: CommentTargetSchema, purpose: CommentPurpose.optional(), text: z.string().trim().min(1).max(2000) }).strict().parse(request.data);
        const key = z.string().min(1).max(128).parse(request.key);
        await aide.start();
        try {
          const result = await aide.comment(target, text, key, purpose);
          return reply(result ? 200 : 404, result ?? { error: "评论对象已不存在。" });
        } catch (error) {
          if (error instanceof ResourceAlreadyExists) return reply(409, { error: "这次提交已被用于另一条评论。" });
          throw error;
        }
      }
      if (request.method === "POST" && request.path === "/gate/messages") {
        const { id, text, mentionUid } = IncomingSchema.pick({ id: true, text: true }).extend({ mentionUid: z.string().min(1).max(250).optional() }).strict().parse(request.data);
        const observation = mentionUid ? { gateMentionUid: mentionUid } : undefined;
        return reply(200, await receive({ id, text, observation, topicId: GATE_TOPIC_ID, source: webAddress(GATE_TOPIC_ID) }));
      }
      if (request.method === "POST" && request.path === "/addresses/muted") {
        const value = z.object({ address: AddressRefSchema, muted: z.boolean(), expected: z.boolean() }).strict().parse(request.data);
        await aide.start();
        aide.addresses.setMuted(value.address, value.muted, value.expected);
        log.info({ addressUid: value.address.uid, muted: value.muted }, "Address speaking policy changed by user");
        return reply(200, aide.addresses.view(value.address));
      }
      if (request.method === "POST" && request.path === "/addresses/summary") {
        const value = z.object({ address: AddressRefSchema, text: z.string().max(16000), version: z.string() }).strict().parse(request.data);
        await aide.start();
        await aide.addresses.summarize(value.address, value.text, value.version);
        log.info({ addressUid: value.address.uid }, "Address understanding updated by user");
        return reply(200, aide.addresses.view(value.address));
      }
      if (request.method === "GET" && request.path === "/topics/process") {
        const query = z.object({ topicId: z.string().min(1).max(200), topicUid: z.string().min(1).max(250),
          executionId: z.string().min(1).max(250) }).strict().parse(request.data);
        await aide.start();
        if (aide.topics.resource(query.topicId)?.metadata.uid !== query.topicUid) {
          return reply(404, { error: "Topic 已删除或被替换，请重新打开。" });
        }
        const started = performance.now();
        const value = topicView(aide, query.topicId, undefined, { executionId: query.executionId });
        if (!value.blocks.some(block => block.group_id === query.executionId) && value.meta.activity?.id !== query.executionId) {
          return reply(404, { error: "执行记录已回收或不属于当前对话。" });
        }
        log.debug({ topicId: query.topicId, executionId: query.executionId, queryMs: Math.round(performance.now() - started) }, "Web process queried");
        return reply(200, value);
      }
      if (request.method === "POST" && request.path === "/inputs") {
        const parsed = PushedInputSchema.safeParse(request.data);
        if (!parsed.success) {
          return reply(400, { error: "Invalid pushed Input", fields: parsed.error.issues.map(issue => issue.path.join(".")) });
        }
        if (parsed.data.codexHost && !request.localBearer) {
          return reply(403, { error: "Authenticated Codex Input requires local bearer access" });
        }
        await aide.start();
        const receipt = await acceptPushedInput(aide.topics, aide.persons, parsed.data);
        log.info({ inputId: receipt.inputId, producer: parsed.data.producer }, "Pushed Input acknowledged");
        return reply(200, receipt);
      }
      if (request.method === "POST" && request.path === "/persons/edit") {
        const input = z.object({ id: z.string().min(1), uid: z.string().min(1), version: z.string().min(1), spec: PersonSchema, summary: z.string().max(SUMMARY_CHARS).optional() }).strict().parse(request.data);
        await aide.start();
        try { return reply(200, await aide.persons.edit(input.id, input.uid, input.version, input.spec, input.summary)); }
        catch (error) {
          if (String(error).includes("version conflict")) { return reply(409, { error: "人物资料已更新。请重新加载并合并修改；当前编辑内容已保留。" }); }
          if (String(error).includes("identity") || String(error).includes("identities")) { return reply(409, { error: "身份已绑定其他人物，或与 Me 标记冲突。请检查身份配置。" }); }
          throw error;
        }
      }
      if (request.method === "POST" && request.path === "/topics/people") {
        const input = z.object({ id: z.string(), uid: z.string(), version: z.string(), people: z.array(PersonRefSchema).max(1000) }).strict().parse(request.data);
        await aide.start();
        const topic = aide.topics.resource(input.id);
        if (!topic || topic.metadata.uid !== input.uid || topic.metadata.resourceVersion !== input.version) { return reply(409, { error: "Topic changed; reload before editing participants" }); }
        await aide.topics.setPeople(input.id, input.uid, input.version, input.people);
        log.info({ topicUid: input.uid, people: input.people.map(p => p.uid) }, "Topic disclosure participants updated by Me");
        return reply(200, { updated: true });
      }
      if (request.method === "POST" && request.path === "/persons/merge") {
        const input = MergePersonSchema.parse(request.data);
        await aide.start();
        const attributes = { sourceId: input.source.id, sourceUid: input.source.uid, targetId: input.target.id, targetUid: input.target.uid };
        try {
          const merged = await aide.persons.merge(input.source, input.target, input.summary);
          log.info(attributes, "Persons merged; source deletion requested");
          return reply(200, merged);
        } catch (error) {
          log.warn({ ...attributes, err: error }, "Person merge failed");
          if (/version conflict|incarnation changed|Unknown Person|not found/.test(String(error))) {
            return reply(409, { error: "人物资料已更新或删除。请取消并重新加载，再核对合并内容。" });
          }
          if (String(error).includes("into itself")) { return reply(400, { error: "不能将人物合并到自己。" }); }
          if (/identity|identities/.test(String(error)) && !(error instanceof z.ZodError)) {
            return reply(409, { error: "人物身份已变化，请重新加载后核对。" });
          }
          throw error;
        }
      }
      if (request.method === "POST" && request.path === "/approvals") {
        const { messageId, result } = ApprovalResponseSchema.parse(request.data);
        const core = aide.runtime;
        const pending = core?.executions.approval(messageId);
        if (!core || !pending || pending.status !== "pending") {
          return reply(409, { error: "This approval is no longer pending" });
        }
        if (!validInputResult(pending.request, result)) {
          return reply(400, { error: "Answer does not match the pending approval" });
        }
        // @spec Only an explicit, validated native approval response settles its pending request.
        const completed = core.executions.resolveApproval(messageId, result);
        log.info({ messageId, kind: result.kind, completed: completed }, "Native approval response");
        return reply(completed ? 200 : 409, { completed: completed });
      } else if (request.method === "POST" && request.path === "/messages") {
        const input = WebMessageSchema.parse(request.data);
        const topicId = webTopicLocator.locate(input).selector.id;
        return reply(200, await receive({ ...input, topicId, source: webAddress(topicId) }));
      } else if (request.method === "POST" && request.path === "/topics/review") {
        const { topicId, enabled } = TopicReviewSchema.parse(request.data);
        if (!aide.topics.get(topicId)) {
          return reply(404, { error: "会话不存在。" });
        }
        return reply(200, await aide.setTopicReview(topicId, enabled));
      } else if (request.method === "POST" && request.path === "/topics/delete") {
        const { topicId, revision, uid } = DeleteTopicSchema.parse(request.data);
        const result = await aide.deleteTopic(topicId, revision, uid);
        if (result.deleted) { return reply(200, result); }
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
        return reply(result.reason === "missing" ? 404 : 409, { error: errors[result.reason] });
      } else if (request.method === "POST" && request.path === "/work/delete") {
        const { id, topicId, revision } = DeleteWorkSchema.parse(request.data);
        const work = aide.works(topicId).find((item) => item.id === id);
        if (!work) { return reply(404, { error: "该工作已删除或不属于当前会话。" }); }
        if (work.revision !== revision) {
          return reply(409, { error: "工作已更新，请刷新后重新确认删除。" });
        }
        // @spec Web deletion uses the same scoped, revision-checked lifecycle as Chief's Work tools.
        await aide.work(topicId).delete(id, revision);
        return reply(200, { deleted: true });
      } else if (request.method === "POST" && request.path === "/events") {
        return reply(200, { matched: await aide.event(EventSchema.parse(request.data)) });
      }

      if (request.method === "GET" && request.path === "/usage/session") {
        const store = aide.usageStore;
        if (!store) return reply(503, { error: "Usage 数据库不可用。" });
        const query = z.object({ id: z.string().min(1).max(250), role: z.enum(usageRoles) }).strict().parse(request.data);
        if (!store.hasSession(query.role, query.id) || !aide.readSession) return reply(404, { error: "Session 不可用。" });
        const view = await aide.readSession({ harness: query.role, sessionId: query.id }, query.role);
        return { status: 200, value: view, format: "html" };
      }
      if (request.method === "GET" && request.path === "/outputs/session") {
        const query = z.object({ id: z.string().min(1).max(200), uid: z.string().min(1).max(250) }).strict().parse(request.data);
        await aide.start();
        const view = await outputSession(aide, query.id, query.uid);
        if (!view) return reply(404, { error: "Output 或生成它的 Session 不可用。" });
        return { status: 200, value: view, format: "html" };
      }
      if (request.method === "GET" && (request.path === "/inputs/job" || request.path === "/inputs/session")) {
        const query = ObservationQuery.parse(request.data);
        await aide.start();
        const view = await inputObservation(aide, request.path, query);
        if (!view) return reply(404, { error: "Input 或关联的 Session 不可用。" });
        return { status: 200, value: view, format: query.format,
          filename: query.download ? (request.path.endsWith("job") ? "job." : "session.") + query.format : undefined };
      }
      return reply(404, { error: "Unknown operation" });
    } catch (error) {
      if (request.path.startsWith("/addresses/") && error instanceof Error && (error.name === "ResourceVersionConflict" || error.name === "TEST_OPERATION_FAILED" || error.message.includes("version conflict"))) {
        return reply(409, { error: request.path === "/addresses/muted" ? "禁言设置已更新，请重新加载后再修改。" : "地址认识已更新，请重新加载并合并修改；当前编辑内容已保留。" });
      }

      if (error instanceof GateParticipantChanged) return reply(409, { error: error.message });
      if (error instanceof ChannelSettingsError) return reply(error.status, { error: error.message });
      log.error({ err: error, path: request.path }, "Web operation failed");
      return reply(error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500,
        { error: "Request failed; check the Aide log" });
    }
  };
}
