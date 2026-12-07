import { byId, newId } from "../shared/dom.ts";
import { request, errorMessage } from "../shared/http.ts";

import { renderComments, submitComment, type Comments } from "../shared/comments.ts";
import type { GateWorkItem } from "../../../plugins/personal/topic/global-browse.ts";

export function mountWorkInput(signal: AbortSignal, refresh: () => void) {
  const dialog = byId<HTMLDialogElement>("ongoing-supplement");
  const text = byId<HTMLTextAreaElement>("ongoing-supplement-text");
  const cancel = byId<HTMLButtonElement>("ongoing-supplement-cancel");
  const submit = byId<HTMLButtonElement>("ongoing-supplement-submit");
  const submitNotice = byId("ongoing-supplement-notice");
  const resultNotice = byId("ongoing-supplement-result");
  const history = byId("ongoing-comments-list");
  const label = byId("work-input-label");
  let selected: GateWorkItem | undefined, sending = false, openVersion = 0;
  let draft: { text: string; key: string } | undefined;

  cancel.addEventListener("click", () => dialog.close(), { signal });
  dialog.addEventListener("cancel", event => { if (sending) event.preventDefault(); }, { signal });
  byId<HTMLFormElement>("ongoing-supplement-form").addEventListener("submit", async event => {
    event.preventDefault();
    const content = text.value.trim();
    if (!content) {
      submitNotice.textContent = "请输入内容。";
      text.focus();
      return;
    }
    if (sending || !selected || (selected.kind === "ongoing" && selected.status !== "open")) return;
    if (!draft || draft.text !== content) draft = { text: content, key: newId() };
    sending = submit.disabled = cancel.disabled = text.readOnly = true;
    submitNotice.textContent = "正在提交…";
    try {
      const routine = selected.kind === "routine";
      if (routine) await request("/gate/messages", {
        method: "POST", signal, headers: { "content-type": "application/json", "idempotency-key": draft.key },
        body: JSON.stringify({ id: draft.key, text: `@Gate 调整 Routine ${selected.id}\n${content}` }),
      });
      else await submitComment({ kind: "Ongoing", id: selected.id, uid: selected.uid }, content, draft.key, signal);
      if (signal.aborted) return;
      dialog.close();
      resultNotice.textContent = routine ? "调整请求已提交，进展见 Gate 对话。" : "评论已提交给 Aide。";
      refresh();
    } catch (error) {
      if (!signal.aborted) submitNotice.textContent = errorMessage(error);
    } finally {
      sending = submit.disabled = cancel.disabled = text.readOnly = false;
    }
  }, { signal });

  return async function openWorkInput(item: GateWorkItem) {
    selected = item;
    const version = ++openVersion;
    const routine = item.kind === "routine";
    const readOnly = item.kind === "ongoing" && item.status !== "open";
    byId("ongoing-supplement-heading").textContent = routine ? "调整全局安排" : "评论";
    label.textContent = routine ? "希望如何调整" : "给 Aide 的反馈";
    label.hidden = text.hidden = submit.hidden = readOnly;
    text.disabled = readOnly;
    history.hidden = routine;
    history.replaceChildren();
    cancel.textContent = readOnly ? "关闭" : "取消";
    text.maxLength = 32000 - (routine ? `@Gate 调整 Routine ${item.id}\n`.length : 0);
    draft = undefined;
    text.value = submitNotice.textContent = resultNotice.textContent = "";
    byId("ongoing-supplement-title").textContent = item.title;
    dialog.showModal();
    if (item.kind !== "ongoing") return;
    const params = new URLSearchParams({ kind: "Ongoing", id: item.id, uid: item.uid });
    try {
      const comments = await request<Comments>("/comments?" + params, { signal });
      if (version === openVersion && dialog.open) renderComments(history, comments);
    } catch (error) {
      if (!signal.aborted && version === openVersion && dialog.open) submitNotice.textContent = errorMessage(error);
    }
  };
}
