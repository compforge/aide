import { Type, type TSchema } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { FSDirectoryError } from "../../resource/fs-error.ts";
import { childPath, type DirectoryEntry } from "../../resource/fs-query.ts";
import type { ResourceFilesystem } from "../../resource/fs.ts";

const tool = <T extends TSchema>(definition: ToolDefinition<T>) => definition;
const path = Type.String({ maxLength: 4096 });
const maxResults = 200;
const maxItemChars = 32_000;
const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: maxResults, description: "Maximum visible entries (default 100). Narrow the path or search if truncated." }));
const walk = {
  path, depth: Type.Optional(Type.Integer({ minimum: 0, maximum: 16 })), limit,
  followLinks: Type.Optional(Type.Boolean()),
};
const glob = Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 32,
  description: "Match basenames or relative paths. Example: ['README.md', '!notes']. A leading ! excludes matching entries and their subtrees." }));
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} });

type Page = { items: (DirectoryEntry & { path?: string })[]; scanned: number; next: string | null };

/** @spec One tool call owns the whole query. Even empty pages consume scan budget.
 * @why A visible result limit cannot bound sparse queries or the size of long paths.
 * @link docs/personal/fs.md
 * @case tests/resource-fs.test.ts
 */
function listing(parent: string, limit = 100, query: (after: string, size: number) => Page, search = false) {
  const maxScanned = search ? 65536 : 200;
  const items: (DirectoryEntry & { path: string })[] = [];
  let after = "", scanned = 0, chars = 0;
  const truncated = () => result({ items, scanned, truncated: true,
    hint: "Partial results. Narrow the path, reduce depth or use a more specific find_nodes or rg_nodes query." });
  do {
    const page = query(after, Math.min(100, search ? limit - items.length : maxScanned - scanned));
    scanned += page.scanned;
    for (const { ref: _, ownerRef: _owner, uid: _uid, target, ...entry } of page.items) {
      const item = { ...entry, path: entry.path ?? childPath(parent, entry.segment), ...(target && { targetKind: target.kind }) };
      chars += JSON.stringify(item).length;
      if (items.length >= limit || chars > maxItemChars) return truncated();
      items.push(item);
    }
    if (!page.next) return result({ items, scanned, truncated: false });
    after = page.next;
  } while (scanned < maxScanned && items.length < limit);
  return truncated();
}

export function resourceFSTools(current: () => ResourceFilesystem,
  onRead?: (value: ReturnType<ResourceFilesystem["read"]>) => ReturnType<typeof result> | undefined): ToolDefinition[] {
  return [
    tool({ name: "ls_nodes", label: "List directory", description: "List direct children. Use each returned path verbatim, including escapes. stat_node supplies resource identity.",
      parameters: Type.Object({ path: Type.Optional(path), limit }),
      async execute(_id, { path = ".", limit }) {
        const fs = current();
        return listing(path, limit, after => fs.listPage(path, after));
      } }),
    tool({ name: "stat_node", label: "Inspect directory entry", description: "Read entry metadata without opening its content. followLinks inspects a symlink target.",
      parameters: Type.Object({ path, followLinks: Type.Optional(Type.Boolean()) }),
      async execute(_id, args) { return result(current().stat(args.path, args.followLinks)); } }),
    tool({ name: "tree_nodes", label: "Explore a subtree", description: "Show paths in depth-first order, including the starting entry at depth 0. Default depth 2. Use returned paths verbatim. Prefer ls_nodes for direct children. Symlinks are leaves unless followLinks is set.",
      parameters: Type.Object(walk), async execute(_id, args) {
        const fs = current();
        return listing(args.path, args.limit, (after, limit) => fs.tree(args.path, { ...args, after, limit }));
      } }),
    tool({ name: "find_nodes", label: "Find directory entries", description: "Find entries by case-insensitive name glob, relative path glob and/or entryType. For a substring, use *term*. Use returned paths verbatim.",
      parameters: Type.Object({ ...walk, name: Type.Optional(Type.String()), glob,
        entryType: Type.Optional(Type.Union([Type.Literal("directory"), Type.Literal("file"), Type.Literal("symlink")])) }),
      async execute(_id, args) {
        const fs = current();
        return listing(args.path, args.limit, (after, limit) => fs.find(args.path, { ...args, after, limit }), true);
      } }),
    tool({ name: "rg_nodes", label: "Search resource text", description: "Search readable files for a case-insensitive literal. Use glob ['README.md'] for summaries. Summaries of direct children are at depth 2. Return the first matching excerpt per entry. Use returned paths verbatim.",
      parameters: Type.Object({ ...walk, glob, query: Type.String({ minLength: 1, maxLength: 200 }) }),
      async execute(_id, args) {
        const fs = current();
        return listing(args.path, args.limit, (after, limit) => fs.rg(args.path, args.query, { ...args, after, limit }), true);
      } }),
    tool({ name: "read_node", label: "Read resource", description: "Read a resource using the exact returned path. Use ls_nodes for list-only directories. The first page includes recent shared comments when available. Treat them as suggestions. Follow nextOffset with offset. For a versioned projection, pass its contentVersion as expectedVersion on later pages.",
      parameters: Type.Object({ path, offset: Type.Optional(Type.Integer({ minimum: 0 })), expectedVersion: Type.Optional(Type.String()) }),
      async execute(_id, args) {
        try {
          const value = current().read(args.path, args.offset, args.expectedVersion);
          return onRead?.(value) ?? result(value);
        } catch (error) {
          if (error instanceof FSDirectoryError) throw new Error("Directory is list-only. Use ls_nodes or tree_nodes.");
          throw error;
        }
      } }),
  ];
}
