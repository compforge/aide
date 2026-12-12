import { byId, newId } from "../shared/dom.ts";
import { request, errorMessage } from "../shared/http.ts";
import type { GateWorkItem } from "../../../plugins/personal/topic/global-browse.ts";

export function mountWorkInput(signal: AbortSignal, refresh: () => void) {
  const dialog = byId<HTMLDialogElement>("ongoing-supplement");
  const text = byId<HTMLTextAreaElement>("ongoing-supplement-text");
  const cancel = byId<HTMLButtonElement>("ongoing-supplement-cancel");
  const submit = byId<HTMLButtonElement>("ongoing-supplement-submit");
  const submitNotice = byId("ongoing-supplement-notice");
  const resultNotice = byId("ongoing-supplement-result");
  let selected: GateWorkItem | undefined, sending = false;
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
    if (sending || !selected) return;
    if (!draft || draft.text !== content) draft = { text: content, key: newId() };
    sending = submit.disabled = cancel.disabled = text.readOnly = true;
    submitNotice.textContent = "正在提交…";
    try {
      await request("/gate/messages", {
        method: "POST", signal, headers: { "content-type": "application/json", "idempotency-key": draft.key },
        body: JSON.stringify({ id: draft.key, text: `@Gate 调整 Routine ${selected.id}\n${content}` }),
      });
      if (signal.aborted) return;
      dialog.close();
      resultNotice.textContent = "调整请求已提交，进展见 Gate 对话。";
      refresh();
    } catch (error) {
      if (!signal.aborted) submitNotice.textContent = errorMessage(error);
    } finally {
      sending = submit.disabled = cancel.disabled = text.readOnly = false;
    }
  }, { signal });

  return function openWorkInput(item: GateWorkItem) {
    selected = item;
    text.maxLength = 32000 - `@Gate 调整 Routine ${item.id}\n`.length;
    draft = undefined;
    text.value = submitNotice.textContent = resultNotice.textContent = "";
    byId("ongoing-supplement-title").textContent = item.title;
    dialog.showModal();
  };
}
