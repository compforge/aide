import type { Address as Endpoint } from "@compforge/aide-plugin";
import { larkEndpoint, larkThreadAddress } from "../../../src/channel/address.ts";
import type { AddressResource } from "./model.ts";

/** @spec A bot reply pins its app. A proactive group send requires one configured, observed route.
 * @case tests/address-locators.test.ts
 */
export function deliveryEndpoint(address: AddressResource, replyToMessageId?: string, replyAppId?: string,
  configured?: (value: Endpoint) => boolean): Endpoint {
  const values = [...address.spec.locators];
  let selected: Endpoint;
  if (address.spec.type === "group" && (replyAppId || values.length > 1)) {
    const routes = values.filter(value => replyAppId ? larkEndpoint(value)?.appId === replyAppId : configured?.(value));
    if (routes.length !== 1) throw new Error("No unique Lark Channel for this group");
    selected = routes[0]!;
  } else {
    // A proven direct chat_id supersedes the same app's open_id.
    selected = values.find(value => larkEndpoint(value)?.receiveIdType === "chat_id") ?? values[0]!;
  }
  const lark = larkEndpoint(selected);
  return replyToMessageId && lark?.receiveIdType === "chat_id" ? larkThreadAddress(lark.appId, lark.receiveId, replyToMessageId) : selected;
}
