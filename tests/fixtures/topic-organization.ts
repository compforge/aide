import type { ResourceClient } from "@compforge/aide-plugin";
import { digest } from "../../plugins/personal/identity.ts";
import { TOPIC_TYPE, type TopicResource } from "../../plugins/personal/topic/model.ts";
import { resourceRef } from "../../plugins/personal/input/state.ts";
import { readNotes } from "../../plugins/personal/note/query.ts";
import { understandingVersion } from "../../plugins/personal/topic/tree.ts";
import { WEAVE_TYPE, type WeaveResource } from "../../plugins/personal/weave/model.ts";
import { groupTopics } from "../../plugins/personal/weave/service.ts";

async function byUid(resources: ResourceClient, uid: string) {
  const result = await resources.page<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE, { limit: 1, matchIndex: { name: "uid", value: uid } });
  return result.items[0]!;
}
export async function createChildTopic(resources: ResourceClient, root: TopicResource, args: { parentUid?: string; name: string; reason: string }, id: string) {
  const owner = args.parentUid ? await byUid(resources, args.parentUid) : root;
  return resources.create<TopicResource["spec"], TopicResource["status"]>(TOPIC_TYPE, { name: digest(id),
    spec: { id, name: args.name, parentRef: resourceRef(owner) }, status: { receipts: [], move: { parentRef: resourceRef(owner), reason: args.reason } } });
}
export async function moveTopic(resources: ResourceClient, _root: TopicResource, args: { uid: string; parentUid: string | null; reason: string }) {
  const ref = { ...WEAVE_TYPE, name: "global", namespace: "v1" as const };
  const weave = await resources.get<WeaveResource["spec"], WeaveResource["status"]>(ref) ?? await resources.create(WEAVE_TYPE, { name: ref.name, spec: {}, status: {} });
  const version = async (uid: string) => ({ uid, version: understandingVersion(await byUid(resources, uid), await readNotes(resources, uid, "subject")) });
  await groupTopics(resources, weave, { topics: [{ ...await version(args.uid), reason: args.reason }],
    parent: args.parentUid ? await version(args.parentUid) : null }, 4000);
  return byUid(resources, args.uid);
}
