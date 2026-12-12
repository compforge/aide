import { attachment } from "./move.ts";
import { commentsFor } from "./comment.ts";
import type { Resource, FSNode, FSVirtualFile, FSReadContext, ResourceClient, ResourceOwnerReference } from "@compforge/aide-plugin";
import { resourceRef } from "../input/state.ts";
import { WriterResourceSchema, noteName, noteView, type NoteResource } from "../note/model.ts";
import { upsertNote, type NoteUpdate } from "../note/service.ts";
import { ownerSummary, summaryText, writeSummary, type SummaryUpdate } from "../note/summary.ts";
import { contentVersion } from "../context-write.ts";
import { topicName, type TopicResource } from "../topic/model.ts";
import type { InputOrigin } from "../input/model.ts";
import { ongoingView, type OngoingResource } from "../ongoing/model.ts";
import { upsertOngoing } from "../ongoing/service.ts";
import type { WorkResource } from "../work/resources.ts";
import { workPhase } from "../work/status.ts";
import type { PersonResource } from "../person/model.ts";
import type { AddressResource } from "../address/model.ts";
import { outputPreviewAnnotation, outputView } from "../output/view.ts";
import type { Output } from "../output/model.ts";
import { delegatedCitation } from "../work/citation.ts";

export type NodeRef = ResourceOwnerReference;

/** @spec Node identity survives a rename or a change of directory. Content writes
 * use existing domain validators; parentRef is outside every write contract.
 * @link docs/personal/topic.md#aide-fs-中的-personal-目录
 */
export abstract class Node<R extends Resource<unknown, unknown>, W, V> implements FSNode<W> {
  readonly ref: NodeRef;
  constructor(readonly resource: R, readonly parentRef: NodeRef | null, readonly name: string, readonly move?: FSNode["move"]) {
    this.ref = resourceRef(resource);
  }
  comments(ctx: FSReadContext) { return commentsFor(ctx.resources, this.ref.uid); }
  abstract read(store: FSReadContext): V;
  abstract write(client: ResourceClient, input: W): Promise<unknown>;
}

interface SummaryWrite {
  actor: TopicResource | WorkResource;
  version: string;
  update: SummaryUpdate;
}
function saveSummary(client: ResourceClient, resource: TopicResource | WorkResource, input: SummaryWrite) {
  const execution = input.actor.status.execution;
  if (!execution) throw new Error("Node summary write requires an active execution");
  return writeSummary(client, resource, input.update, {
    resource: WriterResourceSchema.parse(resourceRef(input.actor)), executionId: execution.id,
  }, input.version);
}
function summary(store: FSReadContext, resource: TopicResource | WorkResource | PersonResource | AddressResource) {
  return { ...ownerSummary(store.resources, resource), summaryVersion: contentVersion(resource) };
}

/** Personal owns the directory vocabulary and the meaning of the owner summary. */
export const noteDirectories = { notes: ["Note"] };
export const topicDirectories = { ...noteDirectories, works: [], "works/tasks": ["Task"],
  "works/routines": ["Routine"], "works/ongoings": ["Ongoing"], inputs: ["Input"] };

function summaryFiles(owner: TopicResource | WorkResource | PersonResource | AddressResource): Readonly<Record<string, FSVirtualFile>> {
  if (!owner.status.summaryRevision) return {};
  return { "README.md": { searchable: true, version: owner.status.summaryRevision, read(ctx: FSReadContext) {
    const { summary: text, summaryNotes } = ownerSummary(ctx.resources, owner);
    return { text, metadata: { summaryNotes } };
  } } };
}

export class TopicNode extends Node<TopicResource, SummaryWrite, ReturnType<typeof summary>> {
  constructor(r: TopicResource) { super(r, r.status.move?.parentRef ?? null, topicName(r), r.status.move && attachment(r.status.move)); }
  get files() { return summaryFiles(this.resource); }
  read(store: FSReadContext) { return summary(store, this.resource); }
  searchText(store: FSReadContext) { return summaryText(store.resources, this.resource); }
  write(client: ResourceClient, input: SummaryWrite) { return saveSummary(client, this.resource, input); }
}

interface NoteWrite {
  actor: TopicResource | WorkResource;
  callId: string;
  origin?: InputOrigin;
  update: Omit<NoteUpdate, "noteId" | "subject" | "version"> & { version: string };
}
export class NoteNode extends Node<NoteResource, NoteWrite, ReturnType<typeof noteView>> {
  get links() { return [...this.resource.spec.people, ...this.resource.spec.addresses]; }
  constructor(r: NoteResource) { super(r, r.status.move!.parentRef, noteName(r.spec), r.status.move); }
  read() {
    const note = noteView(this.resource);
    return { ...note, citation: { kind: "Note", uid: note.uid, version: note.version } };
  }
  searchText() { return this.resource.spec.text; }
  write(client: ResourceClient, { actor, update, callId, origin }: NoteWrite) {
    return upsertNote(client, actor, { ...update, noteId: this.ref.name }, callId, undefined, origin);
  }
}

function workContent(store: FSReadContext, resource: WorkResource) {
  return { citation: delegatedCitation(resource), title: resource.spec.title, instruction: resource.spec.instruction, phase: workPhase(resource),
    lastReport: resource.status.lastReport, ...summary(store, resource) };
}
export class WorkNode extends Node<WorkResource, SummaryWrite, ReturnType<typeof workContent>> {
  constructor(r: WorkResource) { super(r, r.status.move!.parentRef, r.spec.title, r.status.move); }
  get files() { return summaryFiles(this.resource); }
  stat() { return { phase: workPhase(this.resource) }; }
  read(store: FSReadContext) { return workContent(store, this.resource); }
  searchText(store: FSReadContext) {
    return [this.resource.spec.title, this.resource.spec.instruction, summaryText(store.resources, this.resource)].filter(Boolean).join("\n");
  }
  write(client: ResourceClient, input: SummaryWrite) { return saveSummary(client, this.resource, input); }
}

interface OngoingWrite {
  actor: TopicResource; callId: string; version: string;
  changes: { title?: string; progress?: string; question?: string | null; outcome?: string; checkAt?: string | null };
}
export class OngoingNode extends Node<OngoingResource, OngoingWrite, ReturnType<typeof ongoingView>> {
  constructor(r: OngoingResource) { super(r, r.status.move!.parentRef, r.spec.title, r.status.move); }
  read() { return ongoingView(this.resource); }
  searchText() { return [this.resource.spec.title, this.resource.spec.question, this.resource.status.progress, this.resource.status.closure?.outcome].filter(Boolean).join("\n"); }
  write(client: ResourceClient, input: OngoingWrite) {
    return upsertOngoing(client, input.actor, { ...input.changes, ongoingId: this.ref.name, uid: this.ref.uid, version: input.version }, input.callId);
  }
}

export function profileNode(r: PersonResource | AddressResource): FSNode {
  return { comments: ctx => commentsFor(ctx.resources, r.metadata.uid), name: r.spec.name, parentRef: null, files: summaryFiles(r),
    searchText: ctx => summaryText(ctx.resources, r),
    read: ctx => ({ name: r.spec.name, ...summary(ctx, r) }) };
}
export function outputNode(r: Output): FSNode {
  const stamp = r.metadata.creationTimestamp.slice(0, 16).replace("T", " ").replace(":", "-");
  const preview = r.metadata.annotations?.[outputPreviewAnnotation];
  return { comments: ctx => commentsFor(ctx.resources, r.metadata.uid), name: preview ? `${stamp} ${preview}` : r.metadata.name, parentRef: null, links: [r.spec.topic],
    searchText: ctx => outputView(r, ctx.streams).text,
    read: ctx => outputView(r, ctx.streams) };
}
