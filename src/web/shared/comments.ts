import { commentLength, commentPreview } from "../../../plugins/personal/node/comment-text.ts";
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

export function commentMeta(comment: Pick<Comments[number], "author" | "purpose" | "at">) {
  const meta = element("div", undefined, "comment-meta");
  const author = comment.author.kind === "agent" ? comment.author.role : comment.author.kind === "person" ? "我" : "历史建议";
  meta.append(element("strong", author));
  if (comment.purpose) meta.append(element("span", comment.purpose === "move" ? "归属建议" : "摘要建议"));
  const time = element("time", new Date(comment.at).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" }));
  time.dateTime = comment.at;
  meta.append(time);
  return meta;
}

export function renderComments(list: HTMLElement, comments: Comments) {
  if (!comments.length) {
    list.replaceChildren(element("p", "还没有评论，写下第一条建议吧。", "muted"));
    return;
  }
  list.replaceChildren(...comments.slice().reverse().map(comment => {
    const row = element("article");
    const preview = commentPreview(comment.text);
    row.append(commentMeta(comment));
    if (preview === comment.text) row.append(element("p", comment.text));
    else {
      const full = element("details");
      full.append(element("summary", "展开全文"), element("p", comment.text));
      const excerpt = element("p", preview);
      full.ontoggle = () => {
        excerpt.hidden = full.open;
        full.querySelector("summary")!.textContent = full.open ? "收起全文" : "展开全文";
      };
      row.append(excerpt, full);
    }
    return row;
  }));
}

export function bindCommentCounter(text: HTMLTextAreaElement, counter: HTMLElement) {
  function update() {
    const length = Array.from(text.value.trim()).length;
    counter.textContent = `${length} / ${commentLength}`;
    counter.classList.toggle("over-limit", length > commentLength);
    text.setCustomValidity(length > commentLength ? `评论最多 ${commentLength} 字，请精简后再提交。` : "");
  }
  text.oninput = update;
  update();
  return update;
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
  const form = element("form"), actions = element("div", undefined, "comment-actions");
  const count = element("span", "评论"), heading = element("div", undefined, "comment-heading");
  const counter = element("span", undefined, "comment-counter");
  const updateCount = bindCommentCounter(text, counter);
  const controller = new AbortController(), signal = controller.signal;
  let draft: { key: string; text: string } | undefined;
  list.className = "comment-history";
  notice.setAttribute("role", "status");
  text.rows = 3; text.required = true;
  text.placeholder = "写下建议、纠正或补充…";
  text.setAttribute("aria-label", "评论内容");
  cancel.type = "button"; cancel.onclick = () => dialog.close();
  dialog.onclose = () => { controller.abort(); dialog.remove(); };
  dialog.oncancel = e => { if (text.readOnly) e.preventDefault(); };
  heading.append(count, cancel);
  actions.append(counter, submit);
  list.textContent = "正在加载评论…";
  form.append(heading, element("h2", title), list, element("small", "节点参与者可见。需要办理的事项请单独交办。"), text, notice, actions);
  dialog.append(form);
  document.body.append(dialog);
  dialog.showModal();
  async function refresh() {
    try {
      const comments = await request<Comments>("/comments?" + new URLSearchParams(target), { signal });
      renderComments(list, comments);
      count.textContent = `评论 (${comments.length})`;
      list.scrollTop = 0;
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
      updateCount();
      notice.textContent = "评论已保存。";
      await refresh();
    } catch (error) {
      if (!signal.aborted) notice.textContent = errorMessage(error);
    } finally {
      text.readOnly = submit.disabled = cancel.disabled = false;
    }
  };
}
