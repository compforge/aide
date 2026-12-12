import type { Me } from "../../plugins/personal/person/model.ts";
import type { AddressRef } from "../../plugins/personal/address/model.ts";
import type { Approval } from "../api/types.ts";
import type { ChannelService } from "../channel/service.ts";

// Only these operations cross the process boundary. The Host validates each payload.
export const commands = ["/channels/config", "/comments", "/gate/messages", "/addresses/muted",
  "/addresses/summary", "/inputs", "/persons/edit", "/persons/merge", "/topics/people",
  "/approvals", "/messages", "/topics/review", "/topics/delete", "/work/delete", "/events"] as const;
export const hostQueries = ["/channels/config", "/topics/process", "/inputs/job", "/inputs/session",
  "/outputs/session", "/usage/session"] as const;
export type WebRequest =
  | { method: "POST"; path: typeof commands[number]; data: unknown; key?: string; localBearer: boolean }
  | { method: "GET"; path: typeof hostQueries[number]; data: Record<string, string> };
export interface WebResult {
  status: number;
  value: unknown;
  format?: "html" | "json";
  filename?: string;
}

export type LiveInvocation = Pick<ReturnType<ChannelService["invocations"]>[number],
  "executionId" | "invocationId" | "topicId" | "inputIds" | "resourceRef" | "phase" | "harnessName">;
export interface WebSnapshot {
  active: LiveInvocation[];
  approvals: Approval[];
  health: { status: "ok" | "unavailable"; unavailablePlugins: string[] };
  defaultAddress: AddressRef;
}
export interface WebConfig {
  host: string;
  port: number;
  home: string;
  marks: Me;
  usage: boolean;
  larkApps: readonly string[];
  fsToken?: string;
}
export type ToWeb =
  | { type: "start"; config: WebConfig; snapshot: WebSnapshot }
  | { type: "runtime"; snapshot: WebSnapshot }
  | { type: "heartbeat" }
  | { type: "invalidate"; uids?: string[] }
  | { type: "result"; id: number; result: WebResult };
export type ToHost =
  | { type: "ready"; port: number }
  | { type: "request"; id: number; request: WebRequest };
