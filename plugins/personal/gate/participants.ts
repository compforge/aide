import { isGateTopic, isProcessingRoot } from "../topic/boundary.ts";
import type { TopicStore } from "../topic/store.ts";
import { TOPIC_TYPE, type TopicSpec, type TopicStatus, type TopicResource } from "../topic/model.ts";
import { INPUT_TYPE, type InputSpec, type InputStatus } from "../input/model.ts";

export interface GateParticipant { uid: string; id: string; name: string }

export class GateParticipantChanged extends Error {}

/** Resolve the picker after message deduplication; never retarget an old selection by name. */
export function selectedParticipant(store: TopicStore, uid: unknown, text: string) {
  const topic = typeof uid === "string" && store.resources.list<TopicSpec, TopicStatus>(TOPIC_TYPE, { matchIndex: { name: "uid", value: uid } })[0];
  if (topic && !topic.metadata.deletionTimestamp && isProcessingRoot(topic)) {
    const name = isGateTopic(topic) ? "Gate" : topic.spec.name || topic.spec.id;
    const prefix = "@" + name, message = text.trimStart();
    if (message === prefix || (message.startsWith(prefix) && /^[\s，,:：]/u.test(message.slice(prefix.length)))) return name;
  }
  return undefined;
}

export function gateParticipants(store: TopicStore, gate: TopicResource): GateParticipant[] {
  const invitations = store.resources.page<InputSpec, InputStatus>(INPUT_TYPE, { limit: 10, direction: "desc",
    matchIndex: { name: "gateInvitations", value: gate.metadata.uid } });
  const recent = invitations.items.map(i => i.status.topic?.uid);
  const roots = store.resources.list<TopicSpec, TopicStatus>(TOPIC_TYPE, { matchIndex: { name: "root", value: "root" } });
  const rank = (uid: string) => recent.includes(uid) ? recent.indexOf(uid) : recent.length;
  const chiefs = roots.map(({ spec, metadata }) => ({ uid: metadata.uid, id: spec.id, name: spec.name || spec.id }));
  chiefs.sort((a, b) => rank(a.uid) - rank(b.uid) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return [{ uid: gate.metadata.uid, id: gate.spec.id, name: "Gate" }, ...chiefs];
}
