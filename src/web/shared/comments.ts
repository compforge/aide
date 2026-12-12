import type { CommentTarget, commentsFor } from "../../../plugins/personal/node/comment.ts";
import { element, newId } from "./dom.ts";
import { request, errorMessage } from "./http.ts";

export type Comments = ReturnType<typeof commentsFor>;

export function submitComment(target: CommentTarget, text: string, key: string, signal?: AbortSignal) {
  return request<{ commentId: string }>("/comments", {
    method: "POST", signal, headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ target, text }),
  });
}

export function renderComments(list: HTMLElement, comments: Comments) {
  list.replaceChildren(...comments.map(comment => {
    const row = element("article");
    const author = comment.author.kind === "agent" ? comment.author.role : comment.author.kind === "person" ? "Me" : "历史建议";
    const meta = [author, comment.purpose, new Date(comment.at).toLocaleString()].filter(Boolean).join(" · ");
    row.append(element("small", meta), element("p", comment.text));
    return row;
  }));
}

export function commentButton(kind: CommentTarget["kind"], target: { id: string; uid: string }, title: string) {
  const button = element("button", "评论", "node-comment");
  button.type = "button";
  button.setAttribute("aria-label", "评论 " + title);
  button.onclick = () => openComments({ kind, id: target.id, uid: target.uid }, title);
  return button;
}

// The dialog lives outside the polling panels so a refresh cannot replace a draft or retarget it.
function openComments(target: CommentTarget, title: string) {
  const dialog = element("dialog", undefined, "node-comments");
  dialog.setAttribute("aria-label", "评论 " + title);
  const list = element("div"), text = element("textarea"), notice = element("p");
  const cancel = element("button", "关闭"), submit = element("button", "发表评论");
  const form = element("form"), actions = element("div");
  const controller = new AbortController(), signal = controller.signal;
  let draft: { key: string; text: string } | undefined;
  list.className = "comment-history";
  notice.setAttribute("role", "status");
  text.rows = 4; text.maxLength = 2000; text.required = true;
  text.setAttribute("aria-label", "评论内容");
  cancel.type = "button"; cancel.onclick = () => dialog.close();
  dialog.onclose = () => { controller.abort(); dialog.remove(); };
  dialog.oncancel = e => { if (text.readOnly) e.preventDefault(); };
  actions.append(cancel, submit);
  form.append(element("h2", title), list, element("small", "评论对节点参与者可见，供后续处理时参考。需要办理请单独交办。"), text, notice, actions);
  dialog.append(form);
  document.body.append(dialog);
  dialog.showModal();
  async function refresh() {
    try {
      const comments = await request<Comments>("/comments?" + new URLSearchParams(target), { signal });
      renderComments(list, comments);
      list.scrollTop = list.scrollHeight;
    } catch (error) {
      if (!signal.aborted) list.textContent = errorMessage(error);
    }
  }
  submit.disabled = true;
  void refresh().then(() => { submit.disabled = false; });
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const content = text.value.trim();
    if (!content) { notice.textContent = "请输入评论。"; text.focus(); return; }
    if (draft?.text !== content) draft = { text: content, key: newId() };
    text.readOnly = submit.disabled = cancel.disabled = true;
    notice.textContent = "正在保存…";
    try {
      await submitComment(target, content, draft.key, signal);
      draft = undefined;
      text.value = "";
      notice.textContent = "评论已保存。";
      await refresh();
    } catch (error) {
      if (!signal.aborted) notice.textContent = errorMessage(error);
    } finally {
      text.readOnly = submit.disabled = cancel.disabled = false;
    }
  };
}
