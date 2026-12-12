import type { AddressSpec, AddressStatus } from "../../plugins/personal/address/model.ts";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../../plugins/personal/input/model.ts";
import { isChannelAddress, larkEndpoint } from "../channel/address.ts";
import { deliveryEndpoint } from "../../plugins/personal/address/locator.ts";
import { mailProcess } from "../channel/mail.ts";
import { commentsFor } from "../../plugins/personal/node/comment.ts";
import { mailView } from "../../plugins/personal/stream/writer.ts";
import type { ResourceRef, Resource } from "@compforge/aide-plugin";
import type { WebService, WebQueries } from "./service.ts";
import { browseOutputs, outputFacets, type OutputBrowseQuery } from "../../plugins/personal/output/browse.ts";
import { outputPreview, outputWaitLabels } from "../../plugins/personal/output/view.ts";
import { outputPrinter } from "../../plugins/personal/output/printer.ts";
import type { Output } from "../../plugins/personal/output/model.ts";

type OutputQueries = Pick<WebQueries, "topics" | "addresses" | "canShareOutput">;

/** Resolve exact retained identities; a replacement resource must never inherit an old Output link. */
function reference(aide: OutputQueries, ref: ResourceRef) {
  const current = aide.topics.resources.storage.read(aide.topics.resources.key(ref, ref.name, ref.namespace))?.object as Resource<Record<string, unknown>, unknown> | undefined;
  const available = !!current && current.metadata.uid === ref.uid && !current.metadata.deletionTimestamp;
  const spec = available ? current.spec : undefined;
  const label = spec && [spec.name, spec.title, spec.id].find(v => typeof v === "string");
  let href: string | undefined;
  if (available) {
    if (ref.kind === "Topic" && typeof spec?.id === "string") href = '/?' + new URLSearchParams({ topic: spec.id });
    if (ref.kind === "Person") href = '/people?' + new URLSearchParams({ person: ref.name, uid: ref.uid! });
    if (ref.kind === "Address") href = '/addresses?' + new URLSearchParams({ name: ref.name, uid: ref.uid! });
  }
  return { ref, label: typeof label === "string" ? label : ref.name, available, href };
}
function summary(aide: OutputQueries, output: Output, content = mailView(aide.topics.outputStore, output, true)) {
  const { metadata, spec, status } = output;
  const wait = ["pending", "sending"].includes(status.phase) ? status.deliveryWait : undefined;
  return { id: metadata.name, uid: metadata.uid, at: metadata.creationTimestamp, preview: outputPreview(content.text) || outputPrinter.summarize(output),
    topic: reference(aide, spec.topic), receivers: [...(spec.receivers ?? [])].map(ref => reference(aide, ref)),
    deliveredVia: status.phase === "delivered" && status.delivery && isChannelAddress(status.delivery.target) ? status.delivery.target.channelId : undefined,
    address: reference(aide, spec.target), actualAddress: status.delivery && reference(aide, status.delivery.address),
    phase: status.phase, approval: status.approval?.decision ?? "pending" as const,
    wait: wait && { ...wait, label: outputWaitLabels[wait.reason] }, attempts: status.attempts, preparationAttempts: status.preparationAttempts, lastError: status.lastError,
    deliveredAt: status.deliveredAt };
}
export function outputList(aide: OutputQueries, query: OutputBrowseQuery) {
  const result = browseOutputs(aide.topics.outputStore, query);
  return { ...result, items: result.items.map(output => summary(aide, output)) };
}
export function outputFilters(aide: OutputQueries) {
  const facets = outputFacets(aide.topics.outputStore);
  const options = (refs: ResourceRef[]) => [...new Map(refs.map(ref => [ref.uid!, reference(aide, ref)])).values()]
    .map(item => ({ value: item.ref.uid!, label: `${item.label}${item.available ? "" : "（已删除或不可用）"}` }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
  return { topics: options(facets.topics), receivers: options(facets.receivers), addresses: options(facets.addresses) };
}
/** Use only the pinned reply's provider link. A related Input may belong to a different conversation. */
function originalMessageLink(aide: OutputQueries, spec: Output["spec"], endpoint: NonNullable<ReturnType<typeof larkEndpoint>>) {
  const resources = aide.topics.inputStore.resources;
  const messageId = spec.replyToMessageId ?? spec.replyTo?.messageId;
  const inputs = spec.replyTo ? [[spec.replyTo.input.name, spec.replyTo.input.uid] as const] : Object.entries(spec.inputUids ?? {});
  if (!messageId) return;
  for (const [name, uid] of inputs) {
    const input = resources.storage.getByUid<InputSpec, InputStatus>(resources.scope, INPUT_TYPE, uid);
    if (!input || input.metadata.name !== name || input.metadata.deletionTimestamp || input.spec.source?.uid !== spec.target.uid) continue;
    const evidence = input.spec.observation;
    const msg = evidence?.message as { id?: string; chatId?: string; threadId?: string; url?: string; deleted?: boolean } | undefined;
    if (evidence?.provider !== "lark" || evidence.accountId !== endpoint.appId || msg?.id !== messageId
      || msg.chatId !== endpoint.receiveId || msg.deleted || typeof msg.url !== "string") continue;
    const link = URL.parse(msg.url);
    if (!link || link.username || link.password || !["https://applink.feishu.cn", "https://applink.larksuite.com"].includes(link.origin)) continue;
    const p = link.searchParams;
    const positioned = link.pathname === "/client/chat/open" && p.get("openChatId") === msg.chatId && p.has("position");
    const thread = link.pathname === "/client/thread/open" && !!msg.threadId && p.get("openchatid") === msg.chatId
      && p.get("openthreadid") === msg.threadId && p.has("thread_position");
    if (positioned || thread || (link.pathname === "/client/message/link/open" && p.get("token")))
      return link.href;
  }
}

function conversationAction(aide: OutputQueries, output: Output, complete: boolean) {
  const { spec, status } = output;
  if (status.phase !== "failed" && status.phase !== "uncertain") return;
  if (status.delivery && status.delivery.address.uid !== spec.target.uid) return;
  const resources = aide.addresses.resources;
  const address = resources.storage.getByUid<AddressSpec, AddressStatus>(resources.scope, spec.target, spec.target.uid);
  if (!address || address.metadata.name !== spec.target.name || address.metadata.deletionTimestamp || address.status.retiring) return;
  // Every group locator has the same chat ID. Links use the original observation's app, never a guessed sending route.
  const endpoints = address.spec.type === "group" ? [...address.spec.locators] : [deliveryEndpoint(address)];
  const endpoint = larkEndpoint(endpoints[0]!);
  if (!endpoint) return;
  const verify = status.phase === "uncertain" || !!status.delivery?.confirmedSeq || !!status.receipt;
  if (!verify && (!complete || status.approval?.decision !== "allowed" || !aide.canShareOutput(output))) return;

  const message = endpoints.map(value => larkEndpoint(value)).map(chat => chat && originalMessageLink(aide, spec, chat)).find(Boolean);
  if (message) return { url: message, place: "原消息", verify };
  const person = endpoint.receiveIdType === "open_id";
  if (!(person ? /^ou_[a-zA-Z0-9_-]+$/ : /^oc_[a-zA-Z0-9_-]+$/).test(endpoint.receiveId)) return;
  const params = new URLSearchParams({ [person ? "openId" : "openChatId"]: endpoint.receiveId });
  const place = address.spec.type === "direct" || person ? "私聊" : address.spec.type === "group" ? "群聊" : "会话";
  return { url: "https://applink.feishu.cn/client/chat/open?" + params, place, verify };
}

/**
 * @spec Original intent and actual delivery remain separate; current state is not a historical attempt log.
 * @link docs/personal/output.md#web-查询
 */
export function outputDetail(aide: OutputQueries, id: string, uid?: string) {
  const store = aide.topics.outputStore;
  const output = store.storage.read(store.key(id))?.object as Output | undefined;
  if (!output || output.metadata.deletionTimestamp || (uid !== undefined && uid !== output.metadata.uid)) return;
  const { spec, status } = output;
  const raw = mailView(store, output), actual = status.delivery?.stream.uid === spec.stream.uid ? raw : mailView(store, output, true);
  const comments = commentsFor(aide.topics.resources, output.metadata.uid);
  return { ...summary(aide, output, actual), comments, conversationAction: conversationAction(aide, output, raw.phase === "completed" && !!raw.text.trim()), text: raw.text, think: raw.think, process: mailProcess(raw), stream: { ref: spec.stream, ...raw }, target: spec.target, approvalDetail: status.approval,
    delivery: status.delivery && { ...status.delivery, text: actual.text, think: actual.think, process: mailProcess(actual), streamStatus: actual, receivers: [...status.delivery.receivers].map(ref => reference(aide, ref)) },
    receipt: status.receipt, work: spec.work && reference(aide, spec.work), purpose: spec.purpose, producer: spec.producer ? reference(aide, spec.producer) : spec.executionId || spec.createdBy ? reference(aide, spec.topic) : undefined, executionId: spec.executionId,
    createdBy: spec.createdBy, references: raw.references, notes: raw.references.filter(r => r.kind === "Note"), inputs: (spec.inputIds ?? []).map(id => {
      const uid = spec.inputUids?.[id], store = aide.topics.inputStore;
      const input = store.storage.read(store.key(id))?.object;
      const available = !!uid && input?.metadata.uid === uid && !input.metadata.deletionTimestamp;
      return { id, uid, available, href: available ? '/inputs?' + new URLSearchParams({ input: id, uid }) : undefined };
    }) };
}
export async function outputSession(aide: WebService, id: string, uid: string) {
  const store = aide.topics.outputStore;
  const output = store.storage.read(store.key(id))?.object as Output | undefined;
  if (!output || output.metadata.uid !== uid || output.metadata.deletionTimestamp || !output.spec.createdBy || !aide.readSession) return;
  const agent = output.spec.createdBy.agent, view = await aide.readSession(agent);
  if (view.session.id !== agent.sessionId) throw new Error("Session identity mismatch");
  return view;
}
