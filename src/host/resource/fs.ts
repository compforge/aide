import { fsUidSegment, type FSReadContext, type ResourceClient, type ResourceNamespace, type ResourceOwnerReference } from "@compforge/aide-plugin";
import type { ResourceStorage } from "./storage.ts";

const missing = () => new Error("Node is unavailable in this directory");
const pageSize = 20;
export interface FSEntry { ref: ResourceOwnerReference; name: string; parent: string }
interface FSAccess {
  cwd?: ResourceOwnerReference;
  namespace?: ResourceNamespace;
  catalog?(name: string): boolean;
  visible?(entry: FSEntry, fs: ResourceFilesystem): boolean;
  readable?(entry: FSEntry): boolean;
  writer?: { client: ResourceClient; authorize(entry: FSEntry, command: unknown): void };
}
type Location = string | FSEntry;
type Match = { name: string } | { uid: string };
type Listed = { name: string; kind: string; segment: string; uid?: string; target?: ResourceOwnerReference };

/** @spec FS is an optional access projection over one plugin's CRD store. Directory reads
 * use derived entries; opening a resource dispatches to its own declaration.
 * @link docs/plugin/resource.md#resource-fs
 * @case tests/resource-fs.test.ts
 */
export class ResourceFilesystem {
  constructor(private storage: ResourceStorage, private scope: string, private context: FSReadContext, private access: FSAccess = {}) {}

  private catalogs() {
    return this.storage.fsDefinitions(this.scope).filter(d => d.fs?.catalog && (this.access.catalog?.(d.fs.catalog) ?? true));
  }

  private rows(where: string, args: string[], limit: number) {
    const definitions = this.storage.fsDefinitions(this.scope);
    if (!definitions.length) return [];
    const types = definitions.flatMap(({ type }) => [type.apiVersion, type.kind]);
    const placeholders = definitions.map(() => "(?,?)").join(",");
    const rows = this.storage.db.prepare(`SELECT r.key,r.uid,r.data->>'$.object.kind' AS kind,
      r.data->>'$.object.apiVersion' AS apiVersion,r.data->>'$.object.metadata.name' AS id,n.value AS label,p.value AS parent
      FROM resource_indexes e JOIN resources r ON r.key=e.source
      JOIN resource_indexes n ON n.source=r.key AND n.name='aide.fs.name'
      JOIN resource_indexes p ON p.source=r.key AND p.name='aide.fs.parent'
      WHERE r.scope=? AND r.data->>'$.object.metadata.namespace'=? AND (r.data->>'$.object.apiVersion',r.data->>'$.object.kind') IN (VALUES ${placeholders})
        AND ${where} ORDER BY r.key LIMIT ?`)
      .all(this.scope, this.access.namespace ?? "v1", ...types, ...args, limit);
    return rows.map(row => ({ key: String(row.key), entry: {
      name: String(row.label), parent: String(row.parent), ref: { apiVersion: String(row.apiVersion), kind: String(row.kind),
        namespace: this.access.namespace ?? "v1", name: String(row.id), uid: String(row.uid) },
    } }));
  }

  entry(uid: string): FSEntry | undefined {
    return this.rows("e.name='aide.fs.parent' AND r.uid=?", [uid], 1)[0]?.entry;
  }

  contains(entry: FSEntry, rootUid: string) {
    const seen = new Set<string>();
    let current: FSEntry | undefined = entry;
    while (current && !seen.has(current.ref.uid)) {
      if (current.ref.uid === rootUid) return true;
      seen.add(current.ref.uid);
      current = current.parent.startsWith("@") ? this.entry(current.parent.slice(1)) : undefined;
    }
    return false;
  }

  linkParents(entry: FSEntry) {
    const rows = this.storage.db.prepare(`SELECT i.value FROM resource_indexes i JOIN resources r ON r.key=i.source
      WHERE r.scope=? AND r.uid=? AND i.name='aide.fs.link'`).all(this.scope, entry.ref.uid);
    return rows.map(row => String(row.value).slice(1));
  }

  private visible(entry: FSEntry) { return this.access.visible?.(entry, this) ?? true; }

  private children(parent: string, after: string, match?: Match) {
    let where = "e.name IN ('aide.fs.parent','aide.fs.link') AND e.value=? AND r.key>?";
    const args = [parent, after];
    if (match && "uid" in match) { where += " AND r.uid=?"; args.push(match.uid); }
    if (match && "name" in match) { where += " AND n.value=?"; args.push(match.name); }
    return this.rows(where, args, pageSize + 1);
  }

  private lookup(parent: string, segment: string) {
    const match = segment.startsWith("@") ? { uid: decodeURIComponent(segment.slice(1)) } : { name: decodeURIComponent(segment) };
    let found: FSEntry | undefined, after = "";
    for (;;) {
      const page = this.children(parent, after, match);
      for (const { entry } of page.slice(0, pageSize)) {
        if (!this.visible(entry)) continue;
        if (found) throw new Error("Ambiguous entry name; use its @uid segment");
        found = entry;
      }
      if (page.length <= pageSize) break;
      after = page[pageSize - 1]!.key;
    }
    if (!found) throw missing();
    return found;
  }

  private resolve(path: string): Location {
    let at: Location = "/";
    if (!path.startsWith("/") && this.access.cwd) {
      const cwd = this.entry(this.access.cwd.uid);
      if (!cwd || !this.visible(cwd)) throw missing();
      at = cwd;
    }
    for (const segment of path.split("/").filter(Boolean)) {
      if (segment === ".") continue;
      if (at === "/") {
        const catalog = this.catalogs().find(d => d.fs!.catalog === segment);
        if (!catalog) throw missing();
        at = "/" + segment;
        if (catalog.fs!.mountRoot) {
          const roots = this.children(at, "");
          if (roots.length !== 1 || !this.visible(roots[0]!.entry)) throw missing();
          at = roots[0]!.entry;
        }
      } else at = this.lookup(typeof at === "string" ? at : "@" + at.ref.uid, segment);
    }
    return at;
  }

  ls(path = ".", after = "") {
    return this.storage.transaction(() => {
      const at = this.resolve(path);
      if (at === "/") {
        const names = [...new Set(this.catalogs().map(d => d.fs!.catalog!))].sort();
        return { items: names.map((name): Listed => ({ name, kind: "Directory", segment: name })), next: null };
      }
      const parent = typeof at === "string" ? at : "@" + at.ref.uid;
      const rows = this.children(parent, after);
      const items = rows.slice(0, pageSize).filter(({ entry }) => this.visible(entry)).map(({ entry }): Listed => ({
        name: entry.name, kind: entry.parent === parent ? entry.ref.kind : "Symlink", uid: entry.ref.uid,
        segment: fsUidSegment(entry.ref.uid), ...(entry.parent === parent ? {} : { target: entry.ref }),
      }));
      return { items, next: rows.length > pageSize ? rows[pageSize - 1]!.key : null };
    });
  }

  private open(path: string) {
    const entry = this.resolve(path);
    if (typeof entry === "string") throw new Error("Use ls to read a catalog");
    if (this.access.readable && !this.access.readable(entry)) throw missing();
    const resource = this.storage.getByUid(this.scope, entry.ref, entry.ref.uid);
    const node = resource && this.storage.definition(this.scope, entry.ref).fs?.open(resource);
    if (!node || !resource || resource.metadata.deletionTimestamp) throw missing();
    return { entry, node, resource };
  }

  read(path: string, offset = 0) {
    return this.storage.transaction(() => {
      const { entry, node, resource } = this.open(path);
      const value = node.read(this.context);
      const text = typeof value === "string" ? value : JSON.stringify(value);
      if (text === undefined) throw new Error("FS read must return text or a JSON value");
      return { ref: entry.ref, parentRef: node.parentRef, name: node.name, resourceVersion: resource.metadata.resourceVersion,
        text: text.slice(offset, offset + 8000), nextOffset: offset + 8000 < text.length ? offset + 8000 : null };
    });
  }

  /** Called by a trusted domain writer with the live execution and version expected by this kind. */
  write(path: string, command: unknown) {
    const writer = this.access.writer;
    if (!writer) throw new Error("No FS writer bound to this view");
    const { node } = this.storage.transaction(() => {
      const opened = this.open(path);
      writer.authorize(opened.entry, command);
      return opened;
    });
    if (!node.write) throw new Error("This resource has no FS write operation");
    return node.write(writer.client, command);
  }
}
