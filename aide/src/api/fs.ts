import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { externalDirectory } from "../../plugins/personal/node/external.ts";
import type { TopicStore } from "../../plugins/personal/topic/store.ts";

export function canQueryFS(token: string | undefined, peer: string | undefined, authorization: string | undefined) {
  if (!token || !authorization || !peer || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(peer)) return false;
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(authorization), digest(`Bearer ${token}`));
}

const path = z.string().startsWith("/").max(4096).default("/topics");
const after = z.string().min(1).optional();
const followLinks = z.boolean().optional();
const walk = { path, after, followLinks, depth: z.number().int().min(0).max(16).optional(),
  limit: z.number().int().min(1).max(100).optional() };
export const FSQuerySchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("ls"), path, after }),
  z.strictObject({ op: z.literal("stat"), path, followLinks }),
  z.strictObject({ op: z.literal("tree"), ...walk }),
  z.strictObject({ op: z.literal("find"), ...walk, name: z.string().max(500).optional(), kind: z.string().max(100).optional(),
    entryType: z.enum(["file", "directory", "symlink"]).optional() }),
  z.strictObject({ op: z.literal("rg"), ...walk, query: z.string().min(1).max(200).refine(text => !!text.trim()) }),
  z.strictObject({ op: z.literal("read"), path, offset: z.number().int().nonnegative().optional(), expectedVersion: z.string().optional() }),
]);

export function queryFS(topics: TopicStore, q: z.infer<typeof FSQuerySchema>) {
  const fs = externalDirectory(topics);
  switch (q.op) {
    case "ls": return fs.ls(q.path, q.after);
    case "stat": return fs.stat(q.path, q.followLinks);
    case "tree": return fs.tree(q.path, q);
    case "find": return fs.find(q.path, q);
    case "rg": return fs.rg(q.path, q.query, q);
    case "read": return fs.read(q.path, q.offset, q.expectedVersion);
  }
}
