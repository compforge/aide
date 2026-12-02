import { byId, newId } from "../shared/dom.ts";
import { request, errorMessage } from "../shared/http.ts";

export function mountSupplement(signal: AbortSignal, refresh: () => void) {
  const dialog = byId<HTMLDialogElement>("ongoing-supplement");
  const text = byId<HTMLTextAreaElement>("ongoing-supplement-text");
  const cancel = byId<HTMLButtonElement>("ongoing-supplement-cancel");
  const submit = byId<HTMLButtonElement>("ongoing-supplement-submit");
  const submitNotice = byId("ongoing-supplement-notice");
  const resultNotice = byId("ongoing-supplement-result");
  let selectedId = "", sending = false;
  let selectedKind: "ongoing" | "routine" = "ongoing";
  let draft: { text: string; key: string } | undefined;

  cancel.addEventListener("click", () => dialog.close(), { signal });
  dialog.addEventListener("cancel", event => { if (sending) event.preventDefault(); }, { signal });
  byId<HTMLFormElement>("ongoing-supplement-form").addEventListener("submit", async event => {
    event.preventDefault();
    const content = text.value.trim();
    if (!content) {
      submitNotice.textContent = "请输入要补充的信息。";
      text.focus();
      return;
    }
    if (sending) return;
    if (!draft || draft.text !== content) draft = { text: content, key: newId() };
    sending = submit.disabled = cancel.disabled = text.readOnly = true;
    submitNotice.textContent = "正在提交…";
    try {
      const routine = selectedKind === "routine";
      await request(routine ? "/gate/messages" : "/gate/ongoings/supplement", {
        method: "POST", signal, headers: { "content-type": "application/json", "idempotency-key": draft.key },
        body: JSON.stringify(routine ? { id: draft.key, text: `@Gate 调整 Routine ${selectedId}\n${content}` } : { id: selectedId, text: content }),
      });
      if (signal.aborted) return;
      dialog.close();
      resultNotice.textContent = routine ? "调整请求已提交，进展见 Gate 对话。" : "已补充";
      refresh();
    } catch (error) {
      if (!signal.aborted) submitNotice.textContent = errorMessage(error);
    } finally {
      sending = submit.disabled = cancel.disabled = text.readOnly = false;
    }
  }, { signal });

  return function openSupplement(id: string, title: string, kind: "ongoing" | "routine") {
    selectedKind = kind;
    const routine = kind === "routine";
    byId("ongoing-supplement-heading").textContent = routine ? "调整全局安排" : "补充跟进信息";
    byId("work-input-label").textContent = routine ? "希望如何调整" : "进展或结论";
    text.maxLength = 32000 - (routine ? `@Gate 调整 Routine ${id}\n`.length : 0);
    selectedId = id;
    draft = undefined;
    text.value = submitNotice.textContent = resultNotice.textContent = "";
    byId("ongoing-supplement-title").textContent = title;
    dialog.showModal();
  };
}
