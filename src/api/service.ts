import type { ChannelService } from "../channel/service.ts";
import type { Dialogue } from "../channel/view.ts";
import type { Approval } from "./types.ts";
import type { Incoming } from "../channel/message.ts";

/** Product-specific sidebar and external event input supplied by application composition. */
export interface WebService extends ChannelService {
  health(): { status: "ok" | "unavailable"; unavailablePlugins: string[] };
  canShareOutput(output: import("../../plugins/personal/output/model.ts").Output): boolean;
  defaultAddress(): import("../../plugins/personal/address/model.ts").AddressRef;
  validateDefaultAddress(ref: import("../../plugins/personal/address/model.ts").AddressRef): Promise<void>;
  readonly usageStore?: import("../../plugins/personal/observation/usage-store.ts").UsageStore;
  readSession?: import("../../plugins/personal/observation/session.ts").ReadSession;
  readonly addresses: import("../../plugins/personal/address/service.ts").Addresses;
  readonly persons: import("../../plugins/personal/person/service.ts").Persons;
  start(): Promise<void>;
  deleteTopic(topicId: string, revision: number, uid: string): Promise<import("../../plugins/personal/topic/model.ts").TopicDeletion>;
  setTopicReview(topicId: string, enabled: boolean): Promise<import("../../plugins/personal/topic/review.ts").TopicReview>;
  works(topicId?: string): readonly { id: string; topicId: string; revision: number; kind: "task" | "routine" }[];
  event(input: Omit<Incoming, "channelId" | "source"> & { name: string }): Promise<number>;
  comment(target: import("../../plugins/personal/node/comment.ts").CommentTarget, text: string, key: string, purpose?: "move" | "summary"): Promise<{ commentId: string } | undefined>;
  work(topicId: string): Pick<import("../../plugins/personal/work/service.ts").WorkService, "delete" | "listItems">;
}

/** Only committed data and local live projections participate in page reads. */
export interface WebQueries extends Dialogue, Pick<WebService, "health" | "defaultAddress" | "canShareOutput" | "usageStore" | "outputs"> {
  readonly persons: Pick<WebService["persons"], "read" | "notes" | "marks">;
  readonly addresses: Pick<WebService["addresses"], "view" | "recent" | "resources">;
  work(topicId: string): Pick<ReturnType<WebService["work"]>, "listItems">;
  approvals(): Approval[];
  subscribe(listener: (uids?: readonly string[]) => void): () => void;
}
