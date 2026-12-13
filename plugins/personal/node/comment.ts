import { commentLength, commentPreview } from "./comment-text.ts";
import { z } from "zod";
import { ResourceAlreadyExists, type FSReadContext, type ResourceDefinition, type ResourceOwnerReference, type ResourceReader } from "@compforge/aide-plugin";
import type { PluginResourceStore } from "../../../src/host/plugin/resource/store.ts";
import { digest } from "../identity.ts";

export const COMMENTS_TYPE = { apiVersion: "aide.dev/v1alpha1", kind: "NodeComments" } as const;
export const CommentKind = z.enum(["Topic", "Person", "Address", "Note", "Input", "Output", "Task", "Routine", "Ongoing"]);
export const CommentPurpose = z.enum(["move", "summary"]);
export const CommentTargetSchema = z.object({ kind: CommentKind, id: z.string().min(1).max(1024), uid: z.string().min(1).max(300) }).strict();
export type CommentTarget = z.infer<typeof CommentTargetSchema>;
const limit = 20;
export const commentLifetime = 30 * 86_400_000;
export const CommentText = z.string().trim().min(1).refine(text => Array.from(text).length <= commentLength,
  { message: `评论最多 ${commentLength} 字，请提炼为一条建议。` });
// Persisted threads can still contain long comments from earlier versions.
const CommentSchema = z.object({
  id: z.string(), at: z.iso.datetime(), text: z.string().trim().min(1).max(2000),
  author: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("person"), uid: z.string().optional() }),
    z.object({ kind: z.literal("agent"), role: z.string(), uid: z.string(), executionId: z.string() }),
    z.object({ kind: z.literal("legacy") }),
  ]),
  purpose: CommentPurpose.optional(), targetVersion: z.string().optional(),
  evidence: z.object({ uid: z.string(), version: z.string().optional() }).optional(),
});
export type Comment = z.infer<typeof CommentSchema>;
const Status = z.object({ items: z.array(CommentSchema).max(limit) }).strict();
export type CommentStatus = z.infer<typeof Status>;
type Reader = FSReadContext["resources"];

/** @spec Comments are owned by the exact resource incarnation. They never write the target or enqueue work.
 * @link docs/personal/comment.md
 * @case tests/node-comments.test.ts
 */
export const CommentsDefinition: ResourceDefinition<{}, CommentStatus> = {
  type: COMMENTS_TYPE, indexVersion: 2, schema: { spec: z.object({}).strict(), status: Status },
  validator: { create(r) {
    if (r.metadata.name !== r.metadata.owner?.uid || !CommentKind.safeParse(r.metadata.owner.kind).success)
      throw new Error("Comment target must own its discussion");
  } },
  // A discussion must never extend the lifetime of an evictable owner.
  retention: { releasedAt: r => r.metadata.creationTimestamp, references: () => [] },
  indexes: { target: r => [r.metadata.name] },
  orderedIndexes: { recent: r => {
    const last = r.status.items.at(-1);
    if (!last || r.metadata.deletionTimestamp) return [];
    const kind = r.metadata.owner!.kind;
    const keys = ["Input", "Note", "Task", "Routine", "Ongoing", "Topic"].includes(kind) ? [kind, "materials"] : [kind];
    return keys.map(value => ({ value, order: last.at }));
  } },
};

export function retainedComments(items: Comment[], now: number) {
  return items.filter(c => Date.parse(c.at) > now - commentLifetime);
}
export function commentsFor(resources: Reader, uid: string, now = Date.now()) {
  const thread = resources.page<{}, CommentStatus>(COMMENTS_TYPE, { matchIndex: { name: "target", value: uid }, limit: 1 }).items[0];
  return thread && !thread.metadata.deletionTimestamp ? retainedComments(thread.status.items, now) : [];
}
export function discussionPreview(comments: readonly Comment[]) {
  const last = comments.at(-1);
  if (!last) return;
  return { count: comments.length, latest: {
    at: last.at, author: last.author, purpose: last.purpose, text: commentPreview(last.text),
  } };
}

/** @spec Agent detail reads share the same short preview. Web history retains the original text.
 * @link docs/personal/comment.md
 * @case tests/node-comments.test.ts
 */
function agentComments(items: Comment[]) {
  return items.map(item => {
    const text = commentPreview(item.text);
    return text === item.text ? item : { ...item, text, truncated: true };
  });
}
export function commentFields(resources: Reader, uid: string, offset = 0) {
  const comments = offset ? [] : agentComments(commentsFor(resources, uid));
  return comments.length ? { comments } : {};
}

export function commentId(uid: string, author: Comment["author"], key: string) {
  return digest([uid, author, key]);
}

export function appendComment(resources: PluginResourceStore, owner: ResourceOwnerReference, key: string,
  draft: Omit<Comment, "id" | "at">, at = new Date().toISOString()) {
  const id = commentId(owner.uid, draft.author, key);
  const text = draft.author.kind === "legacy" ? draft.text : CommentText.parse(draft.text);
  const item = CommentSchema.parse({ ...draft, text, id, at });
  return resources.storage.transaction(() => {
    const live = resources.find(owner, owner.name, owner.namespace);
    if (!live || live.metadata.uid !== owner.uid || live.metadata.deletionTimestamp || live.status.retired) return;
    const thread = resources.find<{}, CommentStatus>(COMMENTS_TYPE, owner.uid);
    const items = retainedComments(thread?.status.items ?? [], Date.now());
    const previous = items.find(c => c.id === id);
    if (previous) {
      if (JSON.stringify({ ...previous, at }) !== JSON.stringify(item))
        throw new ResourceAlreadyExists("Comment key reused for different feedback");
      return { commentId: id };
    }
    const status = { items: [...items, item].sort((a,b) => a.at.localeCompare(b.at)).slice(-limit) };
    if (thread) resources.patchStatus(COMMENTS_TYPE, owner.uid, status);
    else resources.create({ type: COMMENTS_TYPE, name: owner.uid, owner, spec: {}, status });
    return { commentId: id };
  });
}

export async function readCommentFields(reader: ResourceReader, uid: string) {
  const thread = await reader.get<{}, CommentStatus>({ ...COMMENTS_TYPE, namespace: "v1", name: uid });
  const comments = thread && !thread.metadata.deletionTimestamp ? agentComments(retainedComments(thread.status.items, Date.now())) : [];
  return comments.length ? { comments } : {};
}

export type CommentPressure = { count: number; since: string; latest: string; matching: number };

/** Processing times are role-specific estimates. Reading or writing a comment never acknowledges it. */
export function commentPressure(items: readonly Comment[], reviewedAt: string | undefined, purpose: Comment["purpose"], now: number): CommentPressure | undefined {
  const fresh = items.filter(c => (!purpose || !c.purpose || c.purpose === purpose)
    && (!reviewedAt || c.at > reviewedAt) && Date.parse(c.at) <= now && Date.parse(c.at) > now - commentLifetime);
  if (fresh.length) return { count: fresh.length, since: fresh[0]!.at, latest: fresh.at(-1)!.at,
    matching: fresh.filter(c => purpose && c.purpose === purpose).length };
}

export function concentrated(p: CommentPressure, now: number, interval: number) {
  return p.count >= 3 && now - Date.parse(p.latest) < interval;
}

export async function recentDiscussions(reader: ResourceReader, kind: string, now: number, limit = 32) {
  const page = await reader.page<{}, CommentStatus>(COMMENTS_TYPE, { matchIndex: { name: "recent", value: kind }, limit, direction: "desc" });
  return page.items.filter(r => !r.metadata.deletionTimestamp && r.metadata.owner && Date.parse(r.status.items.at(-1)!.at) > now - commentLifetime);
}
