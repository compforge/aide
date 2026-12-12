import { join } from "node:path";
import type { Logger } from "pino";
import { ResourceStorage } from "../host/resource/storage.ts";
import { createResourceClient } from "../host/plugin/resource/client.ts";
import { inputDefinition } from "../channel/input-definition.ts";
import { assertChannelDelivery } from "../channel/address.ts";
import { UsageStore } from "../../plugins/personal/observation/usage-store.ts";
import definitions from "../../plugins/personal/definitions.ts";
import { PersonDefinition } from "../../plugins/personal/person/definition.ts";
import { Persons } from "../../plugins/personal/person/service.ts";
import { Addresses } from "../../plugins/personal/address/service.ts";
import { InputStore } from "../../plugins/personal/input/store.ts";
import { OutputStore } from "../../plugins/personal/output/store.ts";
import { OutputDisclosure } from "../../plugins/personal/output/approval.ts";
import { outputView } from "../../plugins/personal/output/view.ts";
import { TopicStore } from "../../plugins/personal/topic/store.ts";
import { Store } from "../../plugins/personal/work/store.ts";
import { WorkService } from "../../plugins/personal/work/service.ts";
import type { WebConfig } from "../protocol/web.ts";
import type { WebQueries } from "./service.ts";

export function openQueries(config: WebConfig, log: Logger, live: Pick<WebQueries,
  "approvals" | "health" | "invocations" | "defaultAddress" | "subscribe">): WebQueries {
  const { home, marks } = config;
  const storage = ResourceStorage.openReader(home);
  storage.register("personal", [...definitions, PersonDefinition]);
  if (!storage.ready) throw new Error("Host resource indexes are not ready");
  const inputs = new InputStore(home);
  const outputs = new OutputStore(home, target => assertChannelDelivery(target, config.larkApps));
  const resources = inputs.resources;
  const client = createResourceClient(resources);
  const topics = new TopicStore(resources, client, inputs, outputs);
  const work = new Store(resources, client, topics);
  const addresses = new Addresses(home);
  const disclosure = new OutputDisclosure(outputs, marks);
  let usageStore: UsageStore | undefined;
  if (config.usage) {
    try { usageStore = new UsageStore(join(home, "usage.sqlite"), true); }
    catch (err) { log.warn({ err }, "Web usage database unavailable"); }
  }
  return {
    ...live, topics, addresses, usageStore, inputDefinition, persons: new Persons(client, marks),
    work: id => new WorkService(work, id, log),
    canShareOutput: output => disclosure.permitsContent(output, addresses.audience(output.spec.target)),
    outputs: () => outputs.list().map(output => outputView(output, outputs.streams))
      .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)),
  };
}
