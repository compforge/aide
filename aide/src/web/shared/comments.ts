import type { CommentTarget, commentsFor } from "../../../plugins/personal/input/comment.ts";
import { element } from "./dom.ts";
import { request } from "./http.ts";

export type Comments = ReturnType<typeof commentsFor>;

export function submitComment(target: CommentTarget, text: string, key: string, signal?: AbortSignal) {
  return request<{ inputId: string }>("/comments", {
    method: "POST", signal, headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ target, text }),
  });
}

export function renderComments(list: HTMLElement, comments: Comments) {
  list.replaceChildren(...comments.map(comment => {
    const row = element("article");
    const link = element("a", new Date(comment.at).toLocaleString());
    link.href = "/inputs?" + new URLSearchParams({ input: comment.inputId, uid: comment.uid });
    link.title = "查看评论的处理记录";
    row.append(link, element("p", comment.text));
    return row;
  }));
}
