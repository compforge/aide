import type { Logger } from "pino";
import type { ChannelSettings } from "../channel/settings.ts";
import type { WebService, WebQueries } from "./service.ts";
import { webOperations } from "../host/web/operations.ts";
import { webServer } from "./server.ts";

/** In-process composition for embedders and channel contract tests. */
export function httpChannel(aide: WebService, log: Logger, settings?: ChannelSettings, fsToken?: string) {
  const queries: WebQueries = {
    topics: aide.topics, persons: aide.persons, addresses: aide.addresses, usageStore: aide.usageStore,
    inputDefinition: input => aide.inputDefinition(input), invocations: () => aide.invocations(),
    defaultAddress: () => aide.defaultAddress(), health: () => aide.health(), outputs: () => aide.outputs(),
    work: id => aide.work(id), canShareOutput: output => aide.canShareOutput(output),
    subscribe: listener => aide.subscribe(listener),
    approvals: () => aide.runtime.executions.approvals().map(item => item.request).filter(item => item.status === "pending"),
  };
  return webServer(queries, log, webOperations(aide, log, settings), fsToken, () => aide.start());
}
