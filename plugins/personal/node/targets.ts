import type { PluginResourceStore } from "../../../src/host/plugin/resource/store.ts";
import { TOPIC_TYPE } from "../topic/model.ts";
import { PERSON_TYPE } from "../person/model.ts";
import { ADDRESS_TYPE } from "../address/model.ts";
import { INPUT_TYPE } from "../input/model.ts";
import { OUTPUT_TYPE } from "../output/model.ts";
import { NOTE_TYPE } from "../note/model.ts";
import { TASK_TYPE } from "../task/model.ts";
import { ROUTINE_TYPE } from "../routine/model.ts";
import { ONGOING_TYPE } from "../ongoing/model.ts";
import { resourceRef } from "../input/state.ts";
import type { CommentTarget } from "./comment.ts";

export const targets = { Topic: TOPIC_TYPE, Person: PERSON_TYPE, Address: ADDRESS_TYPE, Input: INPUT_TYPE,
  Output: OUTPUT_TYPE, Note: NOTE_TYPE, Task: TASK_TYPE, Routine: ROUTINE_TYPE, Ongoing: ONGOING_TYPE };

export function commentTarget(store: PluginResourceStore, target: CommentTarget) {
  const r = store.storage.getByUid<{ id?: string }, { retired?: unknown }>(store.scope, targets[target.kind], target.uid);
  if (!r || r.metadata.deletionTimestamp || r.status.retired) return;
  if (r.metadata.name !== target.id && !(r.kind === "Topic" && r.spec.id === target.id)) return;
  return resourceRef(r);
}
