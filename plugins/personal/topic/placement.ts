import type { Store } from "../work/store.ts";
import { digest } from "../identity.ts";
import { INPUT_TYPE, isInternalInput, type InputSpec, type InputStatus } from "../input/model.ts";
import { NOTE_TYPE, noteVersion, type NoteSpec, type NoteStatus } from "../note/model.ts";
import { ONGOING_TYPE, type OngoingSpec, type OngoingStatus } from "../ongoing/model.ts";
import { DELEGATED_WORK_TYPES, type WorkResource } from "../work/resources.ts";
import { readTopicInScope } from "./scope.ts";
import type { TopicResource } from "./model.ts";
import { commitStatus } from "../status.ts";
import { placementInputId, type Placement } from "./ref.ts";

type Request = Pick<Placement, "kind" | "id" | "evidenceId" | "reason" | "target">;

/** @spec A repeated curation finding is keyed by the object's current owner and its supporting evidence.
 * @link docs/personal/secretary.md#材料归属复核
 */
export async function requestPlacement(store: Store, actor: TopicResource, args: Request) {
  const input = store.resources.find<InputSpec, InputStatus>(INPUT_TYPE, args.evidenceId);
  const note = input ? undefined : store.resources.find<NoteSpec, NoteStatus>(NOTE_TYPE, args.evidenceId);
  const evidenceTopic = input && !isInternalInput(input.spec) ? input.status.topic : note?.status.move!.parentRef.kind === "Topic" ? note.status.move!.parentRef : undefined;
  if (!evidenceTopic || input?.metadata.deletionTimestamp || note?.metadata.deletionTimestamp || note?.status.retired
    || !await readTopicInScope(store.client, actor, evidenceTopic.uid)) throw new Error("Cite a business Input or retained Topic Note in this domain");

  const resolve = async () => {
    if (args.kind === "Topic") {
      const topic = await readTopicInScope(store.client, actor, args.id);
      if (topic) return { resource: topic, anchor: topic.metadata.uid, owner: topic.status.move?.parentRef.uid };
    } else if (args.kind === "Note") {
      const item = store.resources.find<NoteSpec, NoteStatus>(NOTE_TYPE, args.id);
      if (!item?.status.retired && item?.status.move?.parentRef.kind === "Topic") return { resource: item, anchor: item.status.move!.parentRef.uid, owner: item.status.move!.parentRef.uid };
    } else if (args.kind === "Ongoing") {
      const item = store.resources.find<OngoingSpec, OngoingStatus>(ONGOING_TYPE, args.id);
      if (item) return { resource: item, anchor: item.status.move!.parentRef.uid, owner: item.status.move!.parentRef.uid };
    } else {
      const type = args.kind === "Input" ? INPUT_TYPE : DELEGATED_WORK_TYPES.find(t => t.kind === args.kind)!;
      const item = store.resources.find<Partial<WorkResource["spec"]>, InputStatus & Pick<WorkResource["status"], "move">>(type, args.id);
      const owner = args.kind === "Input" ? item?.status.topic : item?.status.move?.parentRef;
      if (item && owner) return { resource: item, anchor: owner.uid, owner: owner.uid };
    }
  };
  const object = await resolve();
  const anchor = object && await readTopicInScope(store.client, actor, object.anchor);
  if (!actor.status.execution || !object?.owner || object.resource.metadata.deletionTimestamp || !anchor) throw new Error("Placement object outside this domain");
  const uid = object.resource.metadata.uid;
  const fingerprint = digest([uid, object.owner, args.evidenceId, note ? noteVersion(note) : input!.metadata.uid]);
  const previous = anchor.status.placements?.[uid];
  if (previous?.fingerprint === fingerprint) return previous;
  // A late repeat of older evidence must not displace a newer request.
  const delivered = store.resources.find<InputSpec, InputStatus>(INPUT_TYPE, placementInputId(fingerprint));
  if (delivered?.spec.origin === "aide:organize" && delivered.spec.observation?.trigger === "placement_review") {
    const facts = delivered.spec.observation.facts as Placement;
    return { ...facts, dispatchedAt: delivered.metadata.creationTimestamp };
  }
  const at = new Date().toISOString();
  const finding = { ...args, uid, ownerUid: object.owner, fingerprint };
  const placement: Placement = args.kind === "Topic" ? { ...finding, kind: args.kind } : { ...finding, kind: args.kind, dueAt: at };
  await commitStatus(store.client, [
    ...(actor.metadata.uid === anchor.metadata.uid ? [] : [{ operation: "patchStatus" as const, resource: actor, patch: {} }]),
    { operation: "patchStatus", resource: anchor, patch: { placements: { ...anchor.status.placements, [uid]: placement },
      ...(args.kind === "Topic" && { move: { ...anchor.status.move!, request: args.reason, requestAt: at } }) } },
  ]);
  return placement;
}
