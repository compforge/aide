import type { Logger } from "pino";
import { Type, type Static } from "typebox";
import { INPUT_TYPE } from "../input/model.ts";
import { notes } from "../note/query.ts";
import { statusPatch } from "../status.ts";
import { candidateVersion } from "../weave/candidates.ts";
import { separationCoolingDown } from "../weave/config.ts";
import { decisionTopic, type WeaveDecision, type WeaveResource } from "../weave/model.ts";
import type { Store } from "../work/store.ts";
import { isDomainTopic } from "./boundary.ts";
import { isPrimaryTopic, TOPIC_TYPE, changedTree, type TopicResource, type TopicSpec, type TopicStatus } from "./model.ts";
import { ParentRationaleSchema } from "./ref.ts";
import { knowledgeReleased } from "./retention.ts";
import { understandingVersion } from "./tree.ts";

const reviewed = { uid: Type.String(), version: Type.String() };
const parameters = Type.Object({ ...reviewed, child: Type.Optional(Type.Object(reviewed)),
  reason: Type.String({ minLength: 1, maxLength: 2000 }) }, { additionalProperties: false });

/** @spec Weave may dissolve a reviewed domain. Organize may dissolve only a descendant of its current domain.
 * @why A concurrent child, delivery, knowledge change or failed deletion must also prevent promotion of the sole child.
 * @link docs/personal/topic.md#撤销分组
 * @case tests/weave.test.ts
 */
export function dissolveTopicTool(store: Store, active: () => TopicResource | WeaveResource, log?: Logger) {
  const r = store.resources;
  const version = (topic: TopicResource) => understandingVersion(topic, notes(r, topic.metadata.uid));
  return {
    name: "dissolve_topic", label: "Dissolve a redundant Topic",
    description: "Remove a redundant grouping with no primary source binding or outstanding responsibilities. Supply uid and version from read_node (contentVersion) for Weave or read_topic (understandingVersion) for Chief. Include child with its uid and version exactly when there is one child. It moves up one level. Explain why the group adds no value and why the new placement fits. Knowledge requires current Chief release.",
    parameters,
    async execute(_id: string, args: Static<typeof parameters>) {
      const reason = ParentRationaleSchema.parse(args.reason);
      const { decisions, ...result } = r.storage.transaction(() => {
        const actor = active();
        const executionId = actor.status.execution?.id;
        const live = r.find<unknown, { execution?: { id: string } | null }>(actor, actor.metadata.name);
        if (!executionId || !live || live.metadata.deletionTimestamp || live.metadata.uid !== actor.metadata.uid
          || live.status.execution?.id !== executionId || live.metadata.resourceVersion !== actor.metadata.resourceVersion)
          throw new Error("Topic dissolution requires the current execution");
        const topic = r.storage.getByUid<TopicSpec, TopicStatus>(r.scope, TOPIC_TYPE, args.uid);
        if (!topic?.status.move || topic.metadata.deletionTimestamp || topic.spec.default || isPrimaryTopic(topic) || topic.spec.address)
          throw new Error("Gate, Default, sources and unavailable Topics cannot be dissolved");
        const parentRef = topic.status.move.parentRef;
        const weave = actor.kind === "Weave";
        if (weave) {
          const review = (actor as WeaveResource).status.review;
          if (!isDomainTopic(topic) || !review || separationCoolingDown(topic)
            || review.kind === "placement" && (review.topicUid !== args.uid || review.candidateVersion !== candidateVersion(topic)))
            throw new Error("Weave can only dissolve a reviewed domain");
        } else {
          let owner = store.topics.byRef(parentRef);
          while (owner?.status.move && !isDomainTopic(owner)) owner = store.topics.byRef(owner.status.move.parentRef);
          if (!owner || !isDomainTopic(owner) || owner.metadata.uid !== actor.metadata.uid)
            throw new Error("Organize can only dissolve a descendant of its own domain");
        }
        if (topic.status.lastError || topic.status.execution || version(topic) !== args.version)
          throw new Error("Topic busy, unresolved or changed; read again");
        if (r.page(INPUT_TYPE, { matchIndex: { name: "businessTopic", value: args.uid }, limit: 1 }).items.length)
          throw new Error("File remaining business Inputs before dissolution");
        if (!knowledgeReleased(topic, r)) throw new Error("Chief must release current Topic knowledge before dissolution");
        const children = r.page<TopicSpec, TopicStatus>(TOPIC_TYPE, { matchIndex: { name: "parent", value: args.uid }, limit: 2 }).items;
        const child = children[0];
        if (children.length > 1 || child?.metadata.uid !== args.child?.uid || child?.metadata.deletionTimestamp
          || child && version(child) !== args.child?.version) throw new Error("Review the sole child or regroup children first");
        const at = new Date().toISOString();
        if (child) {
          r.replace(TOPIC_TYPE, child.metadata.name, child.spec, statusPatch(child, {
            move: { parentRef, reason }, organization: { at, reason, actorUid: actor.metadata.uid, fromUid: args.uid,
              reviewedVersion: args.child!.version, ...(!weave && { executionId, toUid: parentRef.uid }) },
            ...(weave && changedTree(child.status, at)),
          }));
        }
        // Standard deletion validation sees the new parent and still vetoes pending deliveries, Batches and Work.
        r.requestDeletion(TOPIC_TYPE, topic.metadata.name, new Date(), "v1", { uid: args.uid, resourceVersion: topic.metadata.resourceVersion });
        const decisions: WeaveDecision[] = [];
        if (weave) {
          decisions.push({ action: "dissolve", topic: decisionTopic(topic) });
          const parent = child && store.topics.byRef(parentRef);
          if (child && parent) decisions.push({ action: "move", topic: decisionTopic(child), parent: decisionTopic(parent) });
        }
        return { state: "deletion_requested", uid: args.uid, childUid: child?.metadata.uid, parentUid: parentRef.uid, actorUid: actor.metadata.uid, executionId, decisions };
      });
      log?.info({ ...result, reason }, "Topic group dissolved");
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: decisions.length ? { weaveDecisions: decisions } : {} };
    },
  };
}
