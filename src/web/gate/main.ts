import { commentButton } from "../shared/comments.ts";
import "./style.css";
import { mountMentions } from "./mentions.ts";
import { mountGateList } from "./list.ts";
import type { GateWorkItem } from "../../../plugins/personal/topic/global-browse.ts";
import { commentCard, noteCard, workCard } from "./cards.ts";
import { mountWorkInput } from "./work-input.ts";
import type { Note } from "../../../plugins/personal/note/model.ts";
import type { Approval } from "../../api/types.ts";
import { byId, element } from "../shared/dom.ts";
import { request, errorMessage } from "../shared/http.ts";
import { updateMarkdown } from "../shared/markdown.ts";
import { renderNoteClassification } from "../shared/note-classification.ts";
import { createDialogue } from "../topics/dialogue.ts";
import { mountComposer } from "../topics/composer.ts";
import { createApprovals } from "../topics/approvals.ts";
import { mountTopicTabs } from "../topics/tabs.ts";

const lifetime = new AbortController(), signal = lifetime.signal;
let timer: ReturnType<typeof setInterval> | undefined;
let ready = false, polling = false;
const topicId = "gate", query = "?topicId=" + topicId;
const comments = mountGateList("comments", signal, commentCard);
const notes = mountGateList("notes", signal, noteCard);
const work = mountGateList<GateWorkItem>("work", signal, item => workCard(item, openWorkInput));
const openWorkInput = mountWorkInput(signal, () => void work.refresh());
function refreshList() {
  if (tabs.current() === "tab-comments") void comments.refresh();
  if (tabs.current() === "tab-notes") void notes.refresh();
  if (tabs.current() === "tab-work") void work.refresh();
}
const tabs = mountTopicTabs(true, signal, () => {
  dialogue.pause();
  if (tabs.isDialogue()) dialogue.show();
  else refreshList();
});
const dialogue = createDialogue(topicId, signal, () => ready && timer !== undefined && tabs.isDialogue() && !document.hidden);
const approvals = createApprovals(poll, signal);
mountComposer(topicId, poll, signal, "/gate/messages", mountMentions(signal));

async function poll() {
  if (polling || signal.aborted || document.hidden) return;
  polling = true;
  try {
    if (!ready) {
      await request("/gate/state", { signal });
      if (signal.aborted) return;
      ready = true;
      byId<HTMLTextAreaElement>("input").disabled = false;
      byId<HTMLButtonElement>("send").disabled = false;
      byId("notice").textContent = "Enter 发送 · Shift + Enter 换行";
      if (tabs.isDialogue()) dialogue.show();
    }
    refreshList();
    const pending = await request<Approval[]>("/approvals" + query, { signal });
    if (signal.aborted) return;
    approvals.render(pending); byId("poll-notice").textContent = "";
  } catch (error) { if (!signal.aborted) byId("poll-notice").textContent = errorMessage(error) + " 正在重试。"; }
  finally { polling = false; }
}
async function evidence() {
  const params = new URL(location.href).searchParams;
  const noteId = params.get("note"), kind = params.get("evidence");
  if (!noteId && !kind) return;
  const panel = byId<HTMLDetailsElement>("evidence"), body = byId("evidence-body");
  panel.hidden = false; panel.open = true; body.textContent = "加载引用…";
  try {
    if (kind) {
      const query = new URLSearchParams({ kind, uid: params.get("uid") ?? "", version: params.get("version") ?? "" });
      const source = await request<{ title: string; text: string; changed: boolean }>("/gate/evidence?" + query, { signal });
      updateMarkdown(body, source.text);
      body.prepend(element("h3", source.title), element("p", source.changed ? "引用后有更新，以下为当前内容。" : kind));
      return;
    }
    const note = await request<Note>("/gate/note?id=" + encodeURIComponent(noteId!), { signal });
    if (signal.aborted) return;
    updateMarkdown(body, note.text); body.prepend(element("h3", (note.nameMissing ? "[未命名] " : "") + (note.name ?? "未命名笔记"))); renderNoteClassification(body, note);
    body.append(commentButton("Note", note, note.name ?? "笔记"));
  } catch (error) { if (!signal.aborted) body.textContent = errorMessage(error); }
}
function start() {
  if (timer !== undefined) return;
  timer = setInterval(() => void poll(), 5000); void poll();
  if (ready && tabs.isDialogue()) dialogue.show();
}
window.addEventListener("pagehide", event => {
  clearInterval(timer); timer = undefined; dialogue.pause();
  if (!event.persisted) lifetime.abort();
});
window.addEventListener("pageshow", event => { if (event.persisted) start(); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) dialogue.pause();
  else { void poll(); if (ready && tabs.isDialogue()) dialogue.show(); }
}, { signal });
start(); void evidence();
