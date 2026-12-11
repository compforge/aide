import { snapshotMessage } from "../messages.ts";
import type { Background as AgentBackground } from "../../../agents/background.ts";
import type { Store } from "../work/store.ts";
import { backgroundText, workParts } from "../background.ts";
import type { RoutineResource } from "./model.ts";

/** Current Routine background, captured before one model request. */
export class Background implements AgentBackground {
  readonly messages;
  private readonly parts: Record<string, string>;

  constructor(store: Store, resource: RoutineResource) {
    const { objective, ...topic } = workParts(store, resource);
    this.parts = { ...topic, objective };
    this.messages = [
      snapshotMessage({ kind: "topic", uid: resource.status.move!.parentRef.uid }, backgroundText(topic)),
      snapshotMessage({ kind: "routine", uid: resource.metadata.uid, version: resource.metadata.resourceVersion }, backgroundText({ objective })),
    ];
  }

  text(): string { return backgroundText(this.parts); }
}
