import { ensureGateTopic } from "../../plugins/personal/topic/root.ts";
import type { Resource, ResourceClient, ResourceRef } from "@compforge/aide-plugin";
import { resourceRef } from "../../plugins/personal/input/state.ts";
import { readProcessingOwner } from "../../plugins/personal/topic/scope.ts";
import { TOPIC_TYPE } from "../../plugins/personal/topic/model.ts";
import { NOTE_TYPE, SubjectSchema, type NoteSpec } from "../../plugins/personal/note/model.ts";
import { addressRef } from "../../plugins/personal/address/model.ts";
import type { AddressResource } from "../../plugins/personal/address/model.ts";
import type { PersonRef, PersonResource } from "../../plugins/personal/person/model.ts";
type NoteSeed = { id: string; text: string; createdAt?: string; updatedAt?: string; people?: PersonRef[]; nature?: NoteSpec["nature"] };

export async function seedPersonNotes(resources: ResourceClient, person: PersonResource, entries: readonly NoteSeed[]) {
  for (const entry of entries) await resources.create(NOTE_TYPE, { name: `${person.metadata.uid}-${entry.id}`,
    spec: { parentRef: resourceRef(person), text: entry.text, nature: entry.nature ?? "semantic", people: entry.people ?? [] },
    status: { updatedAt: entry.updatedAt ?? new Date().toISOString() } });
}

export async function seedNotes(resources: ResourceClient, subject: Resource<unknown, unknown>, entries: readonly NoteSeed[]) {
  let target = subject;
  if (["Person", "Address"].includes(subject.kind)) target = await resources.get({ ...TOPIC_TYPE, namespace: "v1", name: "note-fixture" })
    ?? await resources.create(TOPIC_TYPE, { name: "note-fixture", spec: { id: "note-fixture", parentRef: resourceRef(await ensureGateTopic(resources)) }, status: {} });
  const actor = target.kind === "Topic" ? (await readProcessingOwner(resources, resourceRef(target)))! : target as Resource<unknown, { execution?: { id: string; startedAt: string } | null }>;
  const existing = actor.status.execution;
  const live = existing ? actor : await resources.patchStatus(actor, { execution: { id: "fixture", startedAt: new Date().toISOString() } });
  for (const entry of entries) await resources.create(NOTE_TYPE, { name: `${subject.metadata.uid}-${entry.id}`,
    spec: { parentRef: SubjectSchema.parse(resourceRef(target)), text: entry.text, ...(subject.kind === "Address" ? { addresses: [addressRef(subject as AddressResource)] } : {}), nature: entry.nature ?? "semantic", people: entry.people ?? (subject.kind === "Person" ? [resourceRef(subject) as PersonRef] : []) },
    status: { updatedAt: entry.updatedAt ?? new Date().toISOString(), writer: { resource: SubjectSchema.parse(resourceRef(live)), executionId: live.status.execution!.id } } });
  if (!existing) await resources.patch(live, { type: "json", value: [{ op: "remove", path: "/status/execution" }] });
}
