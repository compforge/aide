import { z } from "zod";
import { externalDirectory, externalDetails } from "../../plugins/personal/node/external.ts";
import type { TopicStore } from "../../plugins/personal/topic/store.ts";

const path = z.string().startsWith("/").max(4096).default("/topics");
const details = z.boolean().optional();
const after = z.string().min(1).optional();
const followLinks = z.boolean().optional();
const walk = { path, after, followLinks, depth: z.number().int().min(0).max(16).optional(),
  limit: z.number().int().min(1).max(100).optional() };
export const FSQuerySchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("ls"), path, after, details, sort: z.literal("updatedAt").optional() }),
  z.strictObject({ op: z.literal("stat"), path, followLinks }),
  z.strictObject({ op: z.literal("tree"), ...walk }),
  z.strictObject({ op: z.literal("find"), ...walk, details, name: z.string().max(500).optional(), kind: z.string().max(100).optional(),
    entryType: z.enum(["file", "directory", "symlink"]).optional() }),
  z.strictObject({ op: z.literal("rg"), ...walk, kind: z.string().min(1).max(100).optional(), query: z.string().min(1).max(200).refine(text => !!text.trim()) }),
  z.strictObject({ op: z.literal("read"), path, details, offset: z.number().int().nonnegative().optional(), expectedVersion: z.string().optional() }),
]);

export function queryFS(topics: TopicStore, q: z.infer<typeof FSQuerySchema>) {
  const fs = externalDirectory(topics);
  switch (q.op) {
    case "ls":
    case "find": return topics.resources.storage.transaction(() => {
      const page = q.op === "ls" ? fs.ls(q.path, q.after, q.sort ?? "name") : fs.find(q.path, q);
      if (!q.details) return page;
      return { ...page, items: page.items.map(item => item.ref
        ? { ...item, details: externalDetails(topics, fs, item.ref, false) } : item) };
    });
    case "stat": return fs.stat(q.path, q.followLinks);
    case "tree": return fs.tree(q.path, q);
    case "rg": return fs.rg(q.path, q.query, q);
    case "read": return topics.resources.storage.transaction(() => {
      const page = fs.read(q.path, q.offset, q.expectedVersion);
      if (!q.details || q.offset) return page;
      return { ...page, details: externalDetails(topics, fs, page.ref, true) };
    });
  }
}
