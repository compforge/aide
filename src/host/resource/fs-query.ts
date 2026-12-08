import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { matchesGlob } from "node:path";
import type { ResourceOwnerReference } from "@compforge/aide-plugin";

export type EntryType = "directory" | "file" | "symlink";
export interface DirectoryEntry {
  name: string;
  segment: string;
  entryType: EntryType;
  ref?: ResourceOwnerReference;
  ownerRef?: ResourceOwnerReference;
  virtualPath?: string;
  // The original ls projection remains available to existing callers.
  kind: string;
  uid?: string;
  target?: ResourceOwnerReference;
  targetEntryType?: "file" | "directory";
}

export interface WalkOptions {
  depth?: number;
  limit?: number;
  after?: string;
  followLinks?: boolean;
}
export interface FindOptions extends WalkOptions {
  name?: string;
  kind?: string;
  entryType?: EntryType;
}

export type FSQuery =
  | { operation: "tree" }
  | { operation: "find"; name?: string; kind?: string; entryType?: EntryType }
  | { operation: "rg"; text: string };

interface Frame { segment: string; identity: string; after: string | null }
type Row = { key: string; item?: DirectoryEntry };
export type DirectoryPage = { rows: Row[]; more: boolean };
interface WalkSource {
  stat(path: string): DirectoryEntry;
  page(path: string, after: string, limit: number): DirectoryPage;
  text(entry: DirectoryEntry): string | undefined;
}

// A cursor may include the storage key of a role-filtered row. Keep the traversal
// position opaque, bind it to its query and view, and expire it on Host restart.
const cursorKey = randomBytes(32);
export function encodeCursor(position: string | Frame[], binding: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", cursorKey, iv);
  cipher.setAAD(Buffer.from(binding));
  const body = Buffer.concat([cipher.update(JSON.stringify(position)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}
export function decodeCursor<T extends string | Frame[]>(token: string, binding: string): T {
  try {
    const data = Buffer.from(token, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", cursorKey, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(binding));
    decipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString());
  } catch { throw new Error("Invalid or expired FS cursor; restart the query"); }
}

export function entryId(item: DirectoryEntry) { return item.ownerRef ? JSON.stringify([item.ownerRef.uid, item.virtualPath]) : item.ref?.uid ?? "/" + item.segment; }
function expandable(item: DirectoryEntry, follow: boolean) {
  return item.entryType === "directory" || (follow && item.entryType === "symlink" && item.targetEntryType === "directory");
}
function childPath(parent: string, segment: string) { return parent.endsWith("/") ? parent + segment : parent + "/" + segment; }

/** @spec Traverse one visible subtree depth-first. Budget counts inspected entries including hidden rows and misses.
 * Stored positions are live keysets. An active ancestor must still resolve inside the caller's view on resume.
 * @link docs/plugin/resource.md#resource-fs
 * @case tests/resource-fs.test.ts
 */
export function walk(source: WalkSource, scope: string, path: string, query: FSQuery, options: WalkOptions) {
  const { depth = query.operation === "tree" ? 2 : 8, limit = 20, followLinks = false, after } = options;
  if (!Number.isInteger(depth) || depth < 0 || depth > 16 || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error("FS depth must be 0..16 and limit 1..100");
  if (query.operation === "rg" && !query.text.trim()) throw new Error("FS text query must be nonempty");
  const root = source.stat(path);
  const binding = JSON.stringify([scope, path, entryId(root), root.entryType, query, depth, followLinks]);
  const frames = after ? decodeCursor<Frame[]>(after, binding) : [];
  const pages = new Map<Frame, DirectoryPage>();
  const items: Array<DirectoryEntry & { path: string; depth: number; excerpt?: string }> = [];
  let scanned = 0;
  function visit(item: DirectoryEntry, location: string, level: number) {
    let excerpt: string | undefined;
    if (query.operation === "find") {
      if ((query.kind && item.ref?.kind !== query.kind) || (query.entryType && item.entryType !== query.entryType)
        || (query.name && !matchesGlob(item.name.toLowerCase(), query.name.toLowerCase()))) return;
    } else if (query.operation === "rg") {
      if ((!item.ref && !(item.ownerRef && item.entryType === "file")) || (item.entryType === "symlink" && !followLinks)) return;
      const text = source.text(item);
      const index = text?.toLowerCase().indexOf(query.text.toLowerCase()) ?? -1;
      if (index < 0) return;
      excerpt = text!.slice(Math.max(0, index - 64), index + query.text.length + 96);
    }
    items.push({ ...item, path: location, depth: level, ...(excerpt === undefined ? {} : { excerpt }) });
  }
  if (!after) {
    scanned++;
    visit(root, path, 0);
    if (depth && expandable(root, followLinks)) frames.push({ segment: "", identity: entryId(root), after: "" });
  }
  const paths = [path];
  for (let i = 1; i < frames.length; i++) {
    const location = childPath(paths[i - 1]!, frames[i]!.segment);
    const current = source.stat(location);
    if (entryId(current) !== frames[i]!.identity || !expandable(current, followLinks))
      throw new Error("FS subtree changed; restart the query");
    paths.push(location);
  }
  while (frames.length && scanned < limit) {
    const frame = frames.at(-1)!;
    const location = paths.at(-1)!;
    if (frame.after === null) { frames.pop(); paths.pop(); continue; }
    let page = pages.get(frame);
    if (!page?.rows.length) {
      page = source.page(location, frame.after, Math.min(20, limit - scanned));
      pages.set(frame, page);
    }
    const row = page.rows.shift();
    if (!row) { frames.pop(); paths.pop(); continue; }
    frame.after = page.rows.length || page.more ? row.key : null;
    scanned++;
    if (!row.item) continue;
    const child = childPath(location, row.item.segment);
    visit(row.item, child, frames.length);
    const identity = entryId(row.item);
    if (frames.length < depth && expandable(row.item, followLinks)
      && !frames.some(parent => parent.identity === identity)) {
      frames.push({ segment: row.item.segment, identity, after: "" });
      paths.push(child);
    }
  }
  while (frames.length && frames.at(-1)!.after === null) frames.pop();
  return { items, scanned, next: frames.length ? encodeCursor(frames, binding) : null };
}
