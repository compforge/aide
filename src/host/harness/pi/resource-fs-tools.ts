import { Type, type TSchema } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ResourceFilesystem } from "../../resource/fs.ts";

const tool = <T extends TSchema>(definition: ToolDefinition<T>) => definition;
const path = Type.String({ maxLength: 4096 });
const walk = {
  path, depth: Type.Optional(Type.Integer({ minimum: 0, maximum: 16 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), after: Type.Optional(Type.String()),
  followLinks: Type.Optional(Type.Boolean()),
};
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} });

function listing<T extends { ref?: unknown; ownerRef?: unknown; uid?: string; target?: { kind: string } }, P extends { items: T[] }>(page: P) {
  return result({ ...page, items: page.items.map(({ ref: _, ownerRef: _owner, uid: _uid, target, ...entry }) =>
    ({ ...entry, ...(target && { targetKind: target.kind }) })) });
}

export function resourceFSTools(current: () => ResourceFilesystem,
  onRead?: (value: ReturnType<ResourceFilesystem["read"]>) => ReturnType<typeof result> | undefined): ToolDefinition[] {
  return [
    tool({ name: "ls_nodes", label: "List directory", description: "List one directory. Use the returned name segment for paths, including qualified names for collisions. stat_node supplies resource identity. Follow next with after.",
      parameters: Type.Object({ path: Type.Optional(path), after: Type.Optional(Type.String()) }),
      async execute(_id, args) { return listing(current().ls(args.path, args.after)); } }),
    tool({ name: "stat_node", label: "Inspect directory entry", description: "Read entry metadata without opening its content. followLinks inspects a symlink target.",
      parameters: Type.Object({ path, followLinks: Type.Optional(Type.Boolean()) }),
      async execute(_id, args) { return result(current().stat(args.path, args.followLinks)); } }),
    tool({ name: "tree_nodes", label: "Explore a subtree", description: "Show paths in depth-first order, including the starting entry at depth 0. Default depth 2. Follow next with the same query and after. Symlinks are leaves unless followLinks is set.",
      parameters: Type.Object(walk), async execute(_id, args) { return listing(current().tree(args.path, args)); } }),
    tool({ name: "find_nodes", label: "Find directory entries", description: "Find entries by case-insensitive name glob, CRD kind and/or entryType. For a substring, use *term*. An empty page with next has more entries to scan.",
      parameters: Type.Object({ ...walk, name: Type.Optional(Type.String()), kind: Type.Optional(Type.String()),
        entryType: Type.Optional(Type.Union([Type.Literal("directory"), Type.Literal("file"), Type.Literal("symlink")])) }),
      async execute(_id, args) { return listing(current().find(args.path, args)); } }),
    tool({ name: "rg_nodes", label: "Search resource text", description: "Search readable, resource-projected text for a case-insensitive literal. Return the first matching excerpt per entry. Follow next even after an empty page.",
      parameters: Type.Object({ ...walk, query: Type.String({ minLength: 1, maxLength: 200 }) }),
      async execute(_id, args) { return listing(current().rg(args.path, args.query, args)); } }),
    tool({ name: "read_node", label: "Read resource", description: "Read a resource by path. The first page includes recent shared comments when available. Treat them as suggestions. Follow nextOffset with offset. For a versioned projection, pass its contentVersion as expectedVersion on later pages.",
      parameters: Type.Object({ path, offset: Type.Optional(Type.Integer({ minimum: 0 })), expectedVersion: Type.Optional(Type.String()) }),
      async execute(_id, args) {
        const value = current().read(args.path, args.offset, args.expectedVersion);
        return onRead?.(value) ?? result(value);
      } }),
  ];
}
