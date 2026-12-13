import type { PullRequestSnapshot } from "@compforge/aide-plugin";
import type { TopicLocator } from "../../topic/locator.ts";

/**
 * @spec Pull requests in one Forge repository share a Topic; PR baselines retain their full identities.
 * @why Repository context accumulates across merges while different repositories and Forges remain distinct.
 * @case tests/pull-request-source.test.ts
 * @link docs/connector/forge.md#pullrequestsource快照与-input
 */
export const repositoryTopics = {
  locate: ({ forge, path }) => ({ selector: { kind: "key" as const, key: `forge:${JSON.stringify([forge.name, path])}` }, name: path }),
} satisfies TopicLocator<PullRequestSnapshot["repository"]>;

/** @spec A repository is located by its immutable source key even if Me renames or moves its Topic.
 * @case tests/gate.test.ts
 */
export function repositoryFromTopicKey(key?: string) {
  if (!key?.startsWith("forge:")) return;
  let parts: unknown;
  try { parts = JSON.parse(key.slice("forge:".length)); }
  catch { return; }
  if (!Array.isArray(parts) || parts.length !== 2) return;
  const [forge, path] = parts;
  if (typeof forge === "string" && forge && typeof path === "string" && path) return { forge, path };
}
