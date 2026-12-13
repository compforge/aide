import { createHash } from "node:crypto";

/** @spec Aliases identify one incarnation under its current parent. Exact display names remain valid.
 * @link docs/plugin/resource.md#resource-fs
 * @case tests/resource-fs.test.ts
 */
export function shortLabel(name: string) {
  const chars = Array.from(name);
  return chars.length > 36 ? chars.slice(0, 24).join("").trimEnd() + "…" : name;
}

export function fsAlias(name: string, uid: string) {
  const suffix = createHash("sha256").update(uid).digest("hex").slice(0, 8);
  return shortLabel(name) + "@" + suffix;
}
