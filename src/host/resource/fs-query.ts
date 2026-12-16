import { FSQueryError } from "./fs-error.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { matchesGlob } from "node:path";
import type { ResourceOwnerReference } from "@compforge/aide-plugin";

export type EntryType = "directory" | "file" | "symlink";
export interface DirectoryEntry {
  name: string;
  segment: string;
  entryType: EntryType;
  updatedAt?: string;
  ref?: ResourceOwnerReference;
  ownerRef?: ResourceOwnerReference;
  virtualPath?: string;
  // The original ls projection remains available to existing callers.
  kind: string;
  uid?: string;
  target?: ResourceOwnerReference;
  targetPath?: string;
  targetEntryType?: "file" | "directory";
}

export interface WalkOptions {
  depth?: number;
  limit?: number;
  after?: string;
  followLinks?: boolean;
}
export interface SearchOptions extends WalkOptions {
  glob?: string[];
}
export interface FindOptions extends SearchOptions {
  name?: string;
  entryType?: EntryType;
}

export type FSQuery =
  | { operation: "tree" }
  | { operation: "find"; name?: string; glob?: string[]; entryType?: EntryType }
  | { operation: "rg"; text: string; glob?: string[] };

interface Frame { segment: string; identity: string; after: string | null }
type Row = { key: string; orderKey?: string; item?: DirectoryEntry };
export type DirectoryPage = { rows: Row[]; more: boolean };
interface WalkSource {
  stat(path: string): DirectoryEntry;
  page(path: string, after: string, limit: number, select: (entry: DirectoryEntry) => boolean): DirectoryPage;
  text(entry: DirectoryEntry, location: string): string | undefined;
}

export function entryId(item: DirectoryEntry) { return item.ownerRef ? JSON.stringify([item.ownerRef.uid, item.virtualPath]) : item.ref?.uid ?? "/" + item.segment; }
function expandable(item: DirectoryEntry, follow: boolean) {
  return item.entryType === "directory" || (follow && item.entryType === "symlink" && item.targetEntryType === "directory");
}
export function childPath(parent: string, segment: string) { return parent.endsWith("/") ? parent + segment : parent + "/" + segment; }

// A slash inside a display name is one literal character, not a path boundary for glob wildcards.
function globName(value: string) { return value.toLowerCase().replaceAll("/", "\0"); }

// Basename globs use full display names. Paths use the same escaped segments as ls.
function pathFilter(globs: string[]) {
  const include = globs.filter(g => !g.startsWith("!"));
  const exclude = globs.filter(g => g.startsWith("!")).map(g => g.slice(1));
  const matches = (item: DirectoryEntry, relative: string, patterns: string[]) =>
    patterns.some(g => g.includes("/") ? matchesGlob(relative.toLowerCase(), g.toLowerCase()) : matchesGlob(globName(item.name), globName(g)));
  return {
    excluded: (item: DirectoryEntry, relative: string) => matches(item, relative, exclude),
    included: (item: DirectoryEntry, relative: string) => !include.length || matches(item, relative, include),
  };
}

/** @spec Search limits count matches. Bound a transaction separately by catalog rows and file reads.
 * Stored positions are live keysets. An active ancestor must still resolve inside the caller's view on resume.
 * @link docs/plugin/resource.md#resource-fs
 * @case tests/resource-fs.test.ts
 */
export function walk(source: WalkSource, scope: string, path: string, query: FSQuery, options: WalkOptions) {
  const { depth = query.operation === "tree" ? 2 : 8, limit = 20, followLinks = false, after } = options;
  if (!Number.isInteger(depth) || depth < 0 || depth > 16 || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error("FS depth must be 0..16 and limit 1..100");
  if (query.operation === "rg" && !query.text.trim()) throw new Error("FS text query must be nonempty");
  const filter = pathFilter(query.operation === "tree" ? [] : query.glob ?? []);
  const pattern = query.operation === "find" && query.name ? globName(query.name) : undefined;
  const needle = query.operation === "rg" ? query.text.toLowerCase() : undefined;
  const scanLimit = query.operation === "tree" ? limit : 1024;
  const prefix = path.endsWith("/") ? path.length : path.length + 1;
  const descend = (item: DirectoryEntry) => expandable(item, followLinks);
  function matches(item: DirectoryEntry, relative: string) {
    if (query.operation === "find" && ((query.entryType && item.entryType !== query.entryType)
      || (pattern && !matchesGlob(globName(item.name), pattern)))) return false;
    if (query.operation === "rg" && item.entryType !== "file"
      && !(followLinks && item.entryType === "symlink" && item.targetEntryType === "file")) return false;
    return filter.included(item, relative);
  }
  const root = source.stat(path);
  const binding = JSON.stringify([scope, path, entryId(root), root.entryType, query, depth, followLinks]);
  const frames = after ? decodeCursor<Frame[]>(after, binding) : [];
  const pages = new Map<Frame, DirectoryPage>();
  const items: Array<DirectoryEntry & { path: string; depth: number; excerpt?: string }> = [];
  let scanned = 0, opened = 0;
  function visit(item: DirectoryEntry, location: string, level: number) {
    let excerpt: string | undefined;
    if (!matches(item, location.slice(prefix))) return;
    if (needle) {
      opened++;
      const text = source.text(item, location);
      const index = text?.toLowerCase().indexOf(needle) ?? -1;
      if (index < 0) return;
      excerpt = text!.slice(Math.max(0, index - 64), index + needle.length + 96);
    }
    items.push({ ...item, path: location, depth: level, ...(excerpt === undefined ? {} : { excerpt }) });
  }
  if (!after) {
    scanned++;
    if (filter.excluded(root, "")) return { items, scanned, next: null };
    visit(root, path, 0);
    if (depth && descend(root)) frames.push({ segment: "", identity: entryId(root), after: "" });
  }
  const paths = [path];
  for (let i = 1; i < frames.length; i++) {
    const location = childPath(paths[i - 1]!, frames[i]!.segment);
    const current = source.stat(location);
    if (entryId(current) !== frames[i]!.identity || !descend(current))
      throw new FSQueryError("changed", "FS subtree changed; restart the query");
    paths.push(location);
  }
  while (frames.length && scanned < scanLimit && opened < 100 && items.length < limit) {
    const frame = frames.at(-1)!;
    const location = paths.at(-1)!;
    if (frame.after === null) { frames.pop(); paths.pop(); continue; }
    let page = pages.get(frame);
    if (!page?.rows.length) {
      page = source.page(location, frame.after, Math.min(100, scanLimit - scanned), item => {
        const relative = childPath(location, item.segment).slice(prefix);
        return !filter.excluded(item, relative) && (descend(item) || matches(item, relative));
      });
      pages.set(frame, page);
    }
    const row = page.rows.shift();
    if (!row) { frames.pop(); paths.pop(); continue; }
    frame.after = page.rows.length || page.more ? row.key : null;
    scanned++;
    if (!row.item) continue;
    const child = childPath(location, row.item.segment);
    if (filter.excluded(row.item, child.slice(prefix))) continue;
    visit(row.item, child, frames.length);
    const identity = entryId(row.item);
    if (frames.length < depth && descend(row.item)
      && !frames.some(parent => parent.identity === identity)) {
      frames.push({ segment: row.item.segment, identity, after: "" });
      paths.push(child);
    }
  }
  while (frames.length && frames.at(-1)!.after === null) frames.pop();
  return { items, scanned, next: frames.length ? encodeCursor(frames, binding) : null };
}
