import { compactSegment, fsAlias, shortLabel } from "../../resource/fs-alias.ts";
import { FSDirectoryError, FSQueryError } from "./fs-error.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { childPath, entryId, walk, type DirectoryEntry, type DirectoryPage, type FindOptions, type FSQuery, type SearchOptions, type WalkOptions } from "./fs-query.ts";
import { fsChildNameIndex, fsNameSegment, type FSReadContext, type Resource, type ResourceClient, type ResourceNamespace, type ResourceOwnerReference } from "@compforge/aide-plugin";
import type { ResourceStorage } from "./storage.ts";

const missing = () => new FSQueryError("unavailable", "Node is unavailable in this directory");
const pageSize = 20;
export interface FSEntry { ref: ResourceOwnerReference; name: string; parent: string; entryType: "file" | "directory"; updatedAt: string }
interface FSAccess {
  view?: string;
  includeComments?: boolean;
  compactNames?: boolean;
  project?(resource: Resource<unknown, unknown>): {
    read(): { content: unknown; version: string };
    searchText?(): string;
  } | undefined;
  cwd?: ResourceOwnerReference;
  namespace?: ResourceNamespace;
  catalog?(name: string): boolean;
  virtual?(owner: FSEntry, path: string, type: "directory" | "file"): boolean;
  visible?(entry: FSEntry, fs: ResourceFilesystem): boolean;
  readable?(entry: FSEntry): boolean;
  writer?: { client: ResourceClient; authorize(entry: FSEntry, command: unknown): void };
}
type Location = string | FSEntry;
type Match = { name: string; alias?: boolean; resource?: Pick<ResourceOwnerReference, "apiVersion" | "kind" | "name"> };
interface Virtual { path: string; type: "directory" | "file" }
interface Resolved { at: Location; link: boolean; segment?: string; catalog?: string; virtual?: Virtual }
function describe({ at, link, catalog, virtual, segment }: Resolved): DirectoryEntry {
  if (typeof at === "string") {
    const name = at === "/" ? "/" : at.slice(1);
    return { name, segment: name, entryType: "directory", kind: "Directory" };
  }
  if (virtual) {
    const name = virtual.path.split("/").at(-1)!;
    return { name, segment: name, ownerRef: at.ref, virtualPath: virtual.path, entryType: virtual.type,
      kind: virtual.type === "file" ? "File" : "Directory" };
  }
  return { name: catalog ?? at.name, segment: catalog ?? segment ?? fsNameSegment(at.name), ref: at.ref, uid: at.ref.uid, updatedAt: at.updatedAt,
    entryType: link ? "symlink" : at.entryType, kind: link ? "Symlink" : catalog ? "Directory" : at.ref.kind,
    ...(link ? { target: at.ref, targetEntryType: at.entryType } : {}) };
}

type DirectoryOrder = { by: "name" | "updatedAt"; value: string };

/** Merge the bounded index page with virtual entries. Hidden rows also advance the encrypted cursor. */
function orderedPage(rows: DirectoryPage["rows"], after: string, order: DirectoryOrder, limit: number, more = false): DirectoryPage {
  // Match SQLite BINARY for both the indexed value and the resource key, including non-ASCII names.
  const direction = order.by === "name" ? 1 : -1;
  const binary = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  const compare = (a: { key: string; orderKey: string }, b: { key: string; orderKey: string }) =>
    direction * (binary(a.orderKey, b.orderKey) || binary(a.key, b.key));
  const cursor = { key: after, orderKey: order.value };
  const candidates = rows.map(row => ({ ...row, orderKey: row.orderKey ?? row.item?.[order.by] ?? "" }))
    .filter(row => !after || compare(row, cursor) > 0).sort(compare);
  return { rows: candidates.slice(0, limit), more: more || candidates.length > limit };
}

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

  private rows(where: string, args: string[], limit: number, sort?: DirectoryOrder["by"]) {
    const recent = sort === "updatedAt";
    const orderBy = recent ? "e.order_key DESC,e.source DESC" : sort === "name" ? "e.order_key,e.source" : "e.source";
    const definitions = this.storage.fsDefinitions(this.scope);
    if (!definitions.length) return [];
    const types = definitions.flatMap(({ type }) => [type.apiVersion, type.kind]);
    const placeholders = definitions.map(() => "(?,?)").join(",");
    // @why The ordered index already carries the catalog metadata. Reading r.data here
    // would parse a full CRD even for every name that find discards.
    const rows = this.storage.db.prepare(`SELECT r.key,r.uid,t.kind,t.api_version AS apiVersion,
      t.resource_name AS id,n.value AS label,p.value AS parent,t.order_key AS updatedAt
      FROM ${sort ? "resource_ordered_indexes" : "resource_indexes"} e CROSS JOIN resources r ON r.key=e.source
      JOIN resource_indexes n ON n.source=r.key AND n.name='aide.fs.name'
      JOIN resource_indexes p ON p.source=r.key AND p.name='aide.fs.parent'
      JOIN resource_ordered_indexes t ON t.source=r.key AND t.index_name='aide.fs.updatedAt' AND t.index_value=p.value
      WHERE t.scope=? AND t.namespace=? AND (t.api_version,t.kind) IN (VALUES ${placeholders})
        AND ${where} ORDER BY ${orderBy} LIMIT ?`)
      .all(this.scope, this.access.namespace ?? "v1", ...types, ...args, limit);
    return rows.map(row => ({ key: String(row.key), entry: {
      entryType: this.storage.definition(this.scope, { apiVersion: String(row.apiVersion), kind: String(row.kind) }).fs!.entryType ?? "directory",
      updatedAt: String(row.updatedAt), name: String(row.label), parent: String(row.parent), ref: { apiVersion: String(row.apiVersion), kind: String(row.kind),
        namespace: this.access.namespace ?? "v1", name: String(row.id), uid: String(row.uid) },
    } }));
  }

  entry(uid: string): FSEntry | undefined {
    return this.rows("e.name='aide.fs.parent' AND e.source=(SELECT key FROM resources WHERE uid=?)", [uid], 1)[0]?.entry;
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

  visibleEntry(uid: string) {
    const entry = this.entry(uid);
    return entry && this.visible(entry) && (this.access.readable?.(entry) ?? true) ? entry : undefined;
  }

  private visible(entry: FSEntry) { return this.access.visible?.(entry, this) ?? true; }

  private children(parent: string, after: string, match?: Match, limit = pageSize, kinds?: readonly string[], exclude = false, order?: DirectoryOrder) {
    let where: string;
    let args: string[];
    if (order) {
      const index = order.by === "name" ? "aide.fs.name" : "aide.fs.updatedAt";
      where = `e.index_name='${index}' AND e.scope=? AND e.namespace=? AND e.index_value=?`;
      args = [this.scope, this.access.namespace ?? "v1", parent];
      if (after) {
        where += " AND (e.order_key,e.source)" + (order.by === "name" ? ">" : "<") + "(?,?)";
        args.push(order.value, after);
      }
    } else if (match) {
      const index = fsChildNameIndex(parent, match.name);
      where = "e.name=? AND e.value=? AND e.source>?";
      args = [match.alias ? "aide.fs.alias" : index.name, index.value, after];
    } else {
      where = "e.name IN ('aide.fs.parent','aide.fs.link') AND e.value=? AND e.source>?";
      args = [parent, after];
    }
    if (kinds?.length) {
      where += " AND t.kind " + (exclude ? "NOT IN" : "IN") + " (" + kinds.map(() => "?").join(",") + ")";
      args.push(...kinds);
    } else if (kinds && !exclude) return [];
    if (match?.resource) {
      where += " AND t.resource_name=? AND t.kind=? AND t.api_version=?";
      args.push(match.resource.name, match.resource.kind, match.resource.apiVersion);
    }
    return this.rows(where, args, limit + 1, order?.by);
  }

  private *matches(parent: string, match: Match, kinds?: readonly string[], exclude = false) {
    let after = "";
    for (;;) {
      const page = this.children(parent, after, match, pageSize, kinds, exclude);
      for (const { entry } of page.slice(0, pageSize)) if (this.visible(entry)) yield entry;
      if (page.length <= pageSize) return;
      after = page[pageSize - 1]!.key;
    }
  }

  private lookup(parent: string, segment: string, kinds?: readonly string[], exclude = false) {
    const parts = segment.split(";").map(decodeURIComponent);
    if (parts.length !== 1 && parts.length !== 4) throw missing();
    const match = { name: parts[0]!, resource: parts.length === 4 ? { name: parts[1]!, kind: parts[2]!, apiVersion: parts[3]! } : undefined };
    let rows = this.matches(parent, match, kinds, exclude);
    let entry = rows.next();
    if (entry.done && !match.resource && this.access.compactNames && /@[0-9a-f]{8}$/.test(match.name)) {
      rows = this.matches(parent, { name: match.name, alias: true }, kinds, exclude);
      entry = rows.next();
    }
    if (rows.next().value) throw new FSQueryError("invalid", "Ambiguous entry name; use the segment returned by ls");
    return entry.done ? undefined : entry.value;
  }

  private segment(parent: string, entry: FSEntry, reserved: Set<string>, kinds?: readonly string[], exclude = false) {
    const conflicts = (match: Match) => {
      for (const sibling of this.matches(parent, match, kinds, exclude)) {
        if (sibling.ref.uid !== entry.ref.uid) return true;
      }
      return false;
    };
    if (this.access.compactNames) return compactSegment(entry.name, entry.ref, (name, alias) =>
      reserved.has(name) || conflicts({ name }) || (alias && conflicts({ name, alias: true })));
    return fsNameSegment(entry.name, reserved.has(entry.name) || conflicts({ name: entry.name }) ? entry.ref : undefined);
  }

  private layout(owner: FSEntry) { return this.storage.definition(this.scope, owner.ref).fs!; }

  private files(owner: FSEntry) {
    return this.access.readable?.(owner) === false ? {} : this.load(owner).node.files ?? {};
  }

  private virtuals(owner: FSEntry, prefix = ""): Virtual[] {
    const layout = this.layout(owner);
    const entries: Virtual[] = [];
    for (const path of Object.keys(layout.directories ?? {})) {
      if (path.split("/").slice(0, -1).join("/") === prefix) entries.push({ path, type: "directory" });
    }
    if (!prefix && this.access.readable?.(owner) !== false) {
      const rows = this.storage.db.prepare(`SELECT i.value FROM resource_indexes i JOIN resources r ON r.key=i.source
        WHERE r.scope=? AND r.uid=? AND i.name='aide.fs.file'`).all(this.scope, owner.ref.uid);
      for (const row of rows) entries.push({ path: String(row.value), type: "file" });
    }
    return entries.filter(v => this.access.virtual?.(owner, v.path, v.type) !== false);
  }

  private resolve(path: string): Resolved {
    let link = false, mount: string | undefined, childSegment: string | undefined;
    let at: Location = "/";
    let virtual: Virtual | undefined;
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
        mount = segment;
        if (catalog.fs!.mountRoot) {
          const roots = this.children(at, "");
          if (roots.length !== 1 || !this.visible(roots[0]!.entry)) throw missing();
          at = roots[0]!.entry;
        }
      } else {
        if (virtual?.type === "file" || (typeof at !== "string" && at.entryType === "file")) throw missing();
        if (typeof at !== "string" && !segment.includes(";")) {
          const name = decodeURIComponent(segment);
          const next = (virtual ? virtual.path + "/" : "") + name;
          const child = this.virtuals(at, virtual?.path).find(v => v.path === next);
          if (child) { virtual = child; link = false; mount = undefined; continue; }
        }
        const parent: string = typeof at === "string" ? at : "@" + at.ref.uid;
        const folders = typeof at === "string" ? undefined : this.layout(at).directories;
        const grouped = folders && Object.values(folders).flat();
        const found: FSEntry | undefined = virtual ? this.lookup(parent, segment, folders?.[virtual.path])
          : this.lookup(parent, segment, grouped, true) ?? (grouped && this.lookup(parent, segment, grouped));
        if (!found) throw missing();
        at = found;
        childSegment = segment;
        virtual = undefined;
        link = at.parent !== parent;
        mount = undefined;
      }
    }
    return { at, link, catalog: mount, virtual, segment: childSegment };
  }

  /** @why Only potential collisions need per-sibling visibility checks. Include names beyond the current page. */
  private duplicateNames(parent: string, names: string[]) {
    const keys = names.map(name => fsChildNameIndex(parent, name));
    if (!keys.length) return new Set<string>();
    const rows = this.storage.db.prepare(`SELECT value FROM resource_indexes
      WHERE name IN (?, 'aide.fs.alias') AND value IN (${keys.map(() => "?").join(",")}) GROUP BY value HAVING count(*) > 1`)
      .all(keys[0]!.name, ...keys.map(key => key.value));
    const duplicates = new Set(rows.map(row => row.value));
    return new Set(names.filter((_, i) => duplicates.has(keys[i]!.value)));
  }

  private page({ at, virtual }: Resolved, after: string, limit: number,
    { project = describe, select, directories, order }: { project?: typeof describe; select?: (item: DirectoryEntry) => boolean;
      directories?: boolean; order?: DirectoryOrder } = {}): DirectoryPage {
    if (at === "/") {
      const definitions = this.catalogs();
      const catalogs = [...new Set(definitions.map(d => d.fs!.catalog!))].sort().filter(name => order || name > after);
      const rows = catalogs.slice(0, order ? catalogs.length : limit).map(name => {
        const definition = definitions.find(d => d.fs!.catalog === name)!;
        if (!definition.fs!.mountRoot) return { key: name, item: project({ at: "/" + name, link: false }) };
        const roots = this.children("/" + name, "", undefined, 1);
        const root = roots.length === 1 && roots[0]!.entry;
        return { key: name, item: root && this.visible(root) ? project({ at: root, link: false, catalog: name }) : undefined };
      });
      return order ? orderedPage(rows, after, order, limit) : { rows, more: catalogs.length > limit };
    }
    if (virtual?.type === "file" || (typeof at !== "string" && at.entryType === "file")) return { rows: [], more: false };
    // Virtual entries precede stored resources only in the unsorted walk.
    const virtualKey = "\u0000";
    const inVirtual = !after || after.startsWith(virtualKey);
    const virtuals = typeof at === "string" ? [] : this.virtuals(at, virtual?.path);
    const reserved = new Set(virtuals.map(v => v.path.split("/").at(-1)!));
    const entries = !order && !inVirtual ? [] : virtuals
      .map(v => ({ key: virtualKey + v.path, item: project({ at, link: false, virtual: v }) }))
      .filter(row => order || row.key > after).sort((a, b) => a.key < b.key ? -1 : 1);
    if (!order && entries.length > limit) return { rows: entries.slice(0, limit), more: true };
    const parent = typeof at === "string" ? at : "@" + at.ref.uid;
    const folders = typeof at === "string" ? undefined : this.layout(at).directories;
    const kinds = virtual ? folders?.[virtual.path] : folders && Object.values(folders).flat();
    const remaining = order ? limit : limit - entries.length;
    // Project directory-only searches onto indexed directory kinds, including all possible ancestors.
    // Use the original sibling set below when disambiguating path segments.
    const directoryKinds = directories && this.storage.fsDefinitions(this.scope)
      .filter(d => d.fs!.entryType !== "file" && (!kinds || kinds.includes(d.type.kind) === !!virtual))
      .map(d => d.type.kind);
    const rows = this.children(parent, !order && inVirtual ? "" : after, undefined, remaining,
      directoryKinds || kinds, !directories && !virtual, order);
    const page = rows.slice(0, remaining);
    const names = page.map(({ entry }) => this.access.compactNames && shortLabel(entry.name) !== entry.name
      ? fsAlias(entry.name, entry.ref.uid) : entry.name);
    const duplicates = this.duplicateNames(parent, names);
    const projected = page.map(({ key, entry }, index) => {
      const name = names[index]!;
      const segment = reserved.has(name) || duplicates.has(name)
        ? this.segment(parent, entry, reserved, kinds, !virtual) : fsNameSegment(name);
      const child = { at: entry, link: entry.parent !== parent, segment };
      if ((select && !select(describe(child))) || !this.visible(entry)) return { key, orderKey: order && entry[order.by] };
      return { key, item: project(child) };
    });
    const combined = [...entries, ...projected];
    return order ? orderedPage(combined, after, order, limit, rows.length > limit)
      : { rows: combined, more: rows.length > remaining };
  }

  /** Project a known resource into the same named directory entry that ls would return. */
  childSegment(path: string, ref: ResourceOwnerReference) {
    return this.storage.transaction(() => {
      const { at, virtual } = this.resolve(path);
      if (at === "/" || virtual?.type === "file" || (typeof at !== "string" && at.entryType === "file")) return;
      const parent = typeof at === "string" ? at : "@" + at.ref.uid;
      const folders = typeof at === "string" ? undefined : this.layout(at).directories;
      const kinds = virtual ? folders?.[virtual.path] : folders && Object.values(folders).flat();
      const entry = this.entry(ref.uid);
      if (!entry || !this.visible(entry) || (kinds && kinds.includes(entry.ref.kind) !== !!virtual)) return;
      if (parent !== entry.parent && (typeof at === "string" || !this.linkParents(entry).includes(at.ref.uid))) return;
      const virtuals = typeof at === "string" ? [] : this.virtuals(at, virtual?.path);
      return this.segment(parent, entry, new Set(virtuals.map(v => v.path.split("/").at(-1)!)), kinds, !virtual);
    });
  }

  /** @spec A link exposes a primary path only when its entire ancestry is visible in the current view. */
  primaryPath(uid: string): string | undefined {
    const segments: string[] = [];
    const visited = new Set<string>();
    let entry = this.entry(uid);
    while (entry && this.visible(entry) && !visited.has(entry.ref.uid)) {
      const { ref, parent } = entry;
      visited.add(ref.uid);
      if (!parent.startsWith("@")) {
        const catalog = this.catalogs().find(d => "/" + d.fs!.catalog === parent)?.fs;
        if (!catalog) return;
        if (!catalog.mountRoot) segments.push(this.segment(parent, entry, new Set()));
        return parent + (segments.length ? "/" + segments.reverse().join("/") : "");
      }

      const owner = this.entry(parent.slice(1));
      if (!owner || !this.visible(owner)) return;
      const directories = this.layout(owner).directories ?? {};
      const folder = Object.keys(directories).find(path => {
        if (!directories[path]!.includes(ref.kind)) return false;
        const parts = path.split("/");
        return parts.every((_, index) => this.access.virtual?.(owner, parts.slice(0, index + 1).join("/"), "directory") !== false);
      });
      const kinds = folder ? directories[folder] : undefined;
      const reserved = new Set(this.virtuals(owner, folder).map(item => item.path.split("/").at(-1)!));
      segments.push(this.segment(parent, entry, reserved, kinds));
      if (folder) segments.push(folder);
      entry = owner;
    }
  }

  private cursorScope() {
    return JSON.stringify([this.storage.home, this.scope, this.access.namespace ?? "v1", this.access.view, this.access.cwd?.uid]);
  }

  private fileTime(file: import("@compforge/aide-plugin").FSVirtualFile) {
    const time = file.updatedAt?.(this.context);
    return time === undefined ? undefined : new Date(time).toISOString();
  }

  /** @spec Directory cursors conceal filtered rows and bind the directory, view and sort order.
   * @link docs/plugin/resource.md#resource-fs
   * @case tests/resource-fs.test.ts
   */
  ls(path = ".", after = "", sort?: DirectoryOrder["by"]) {
    const { items, next } = this.listPage(path, after, sort);
    return { items, next };
  }

  listPage(path = ".", after = "", sort?: DirectoryOrder["by"]) {
    return this.storage.transaction(() => {
      const location = this.resolve(path);
      const binding = JSON.stringify([this.cursorScope(), "ls", path, entryId(describe(location)), sort]);
      const position = after ? decodeCursor<{ key: string; orderKey?: string }>(after, binding) : undefined;
      const page = this.page(location, position?.key ?? "", pageSize, {
        order: sort && { by: sort, value: position?.orderKey ?? "" },
        project: child => {
          const item = describe(child);
          if (child.virtual?.type === "file" && typeof child.at !== "string") {
            const file = this.files(child.at)[child.virtual.path];
            if (file) item.updatedAt = this.fileTime(file);
          }
          return item;
        },
      });
      const items = page.rows.flatMap(({ item }) => {
        if (!item) return [];
        const targetPath = item.target && this.primaryPath(item.target.uid);
        return [targetPath ? { ...item, targetPath } : item];
      });
      const last = page.rows.at(-1);
      return { items, scanned: page.rows.length, next: page.more && last ? encodeCursor({ key: last.key, orderKey: last.orderKey }, binding) : null };
    });
  }

  private parentEdge(entry: FSEntry, node?: Pick<import("@compforge/aide-plugin").FSNode, "move" | "parent">) {
    const parent = entry.parent.startsWith("@") ? this.entry(entry.parent.slice(1)) : undefined;
    if (!parent || !this.visible(parent)) return { parentRef: null };
    const move = node?.move;
    const rationale = move ? { reason: move.reason, since: move.since } : node?.parent;
    return { parentRef: parent.ref, ...(move && { move }), ...(rationale && { parent: rationale }) };
  }

  stat(path: string, followLinks = false) {
    return this.storage.transaction(() => {
      const resolved = this.resolve(path);
      const item = describe(followLinks ? { ...resolved, link: false } : resolved);
      const entry = resolved.at;
      if (typeof entry === "string" || item.entryType === "symlink") return item;
      if (resolved.virtual) {
        const file = resolved.virtual.type === "file" && this.files(entry)[resolved.virtual.path];
        return { ...item, ...(file && { contentVersion: file.version, updatedAt: this.fileTime(file) }) };
      }
      const resource = this.storage.getByUid(this.scope, entry.ref, entry.ref.uid);
      if (!resource) throw missing();
      const node = this.access.readable?.(entry) === false ? undefined : this.layout(entry).open(resource);
      const metadata = node?.stat?.();
      return { ...item, ...(metadata && { metadata }), resourceVersion: resource.metadata.resourceVersion, ...this.parentEdge(entry, node) };
    });
  }

  private query(path: string, query: FSQuery, options: WalkOptions) {
    // A page and its descendants share one snapshot. Resume revalidates all active ancestors.
    const resolved = new Map<string, Resolved>();
    return this.storage.transaction(() => walk({
      stat: path => {
        const current = this.resolve(path);
        resolved.set(path, current);
        return describe(current);
      },
      page: (path, after, limit, select) => this.page(resolved.get(path)!, after, limit, {
        select, directories: query.operation === "find" && query.entryType === "directory",
        project: child => {
          const item = describe(child);
          resolved.set(childPath(path, item.segment), child);
          return item;
        },
      }),
      text: (item, path) => {
        const entry = resolved.get(path)!.at;
        if (typeof entry === "string" || this.access.readable?.(entry) === false) return;
        if (item.virtualPath) {
          const file = this.files(entry)[item.virtualPath];
          return file?.searchable ? file.read(this.context).text : undefined;
        }
        const { node, resource } = this.load(entry);
        const projection = this.access.project?.(resource);
        return projection ? projection.searchText?.() : node.searchText?.(this.context);
      },
    }, this.cursorScope(), path, query, options));
  }

  tree(path = ".", options: WalkOptions = {}) { return this.query(path, { operation: "tree" }, options); }
  find(path: string, options: FindOptions = {}) {
    return this.query(path, { operation: "find", name: options.name, glob: options.glob, entryType: options.entryType }, options);
  }
  rg(path: string, text: string, options: SearchOptions = {}) {
    return this.query(path, { operation: "rg", text, glob: options.glob }, options);
  }

  private open({ at: entry, virtual }: Resolved) {
    if (virtual) throw new Error("Virtual entries have no write operation");
    if (typeof entry === "string") throw new FSQueryError("invalid", "Use ls to read a catalog");
    if (this.access.readable && !this.access.readable(entry)) throw missing();
    return this.load(entry);
  }

  private load(entry: FSEntry) {
    const resource = this.storage.getByUid(this.scope, entry.ref, entry.ref.uid);
    const node = resource && this.storage.definition(this.scope, entry.ref).fs?.open(resource);
    if (!node || !resource || resource.metadata.deletionTimestamp) throw missing();
    return { entry, node, resource };
  }

  read(path: string, offset = 0, expectedVersion?: string) {
    return this.storage.transaction(() => {
      const resolved = this.resolve(path);
      if (resolved.virtual) {
        const owner = resolved.at;
        if (typeof owner === "string" || resolved.virtual.type !== "file") throw new FSDirectoryError();
        if (this.access.readable?.(owner) === false) throw missing();
        const { node, resource } = this.load(owner);
        const file = node.files?.[resolved.virtual.path];
        if (!file) throw missing();
        if (expectedVersion !== undefined && expectedVersion !== file.version) throw new FSQueryError("changed", "FS content version changed; read again");
        const { text, metadata } = file.read(this.context);
        return { ref: owner.ref, parentRef: owner.ref, name: resolved.virtual.path, virtualPath: resolved.virtual.path,
          resourceVersion: resource.metadata.resourceVersion, contentVersion: file.version, ...(metadata && { metadata }),
          text: text.slice(offset, offset + 8000), nextOffset: offset + 8000 < text.length ? offset + 8000 : null };
      }
      const { at } = resolved;
      if (typeof at === "string" || (at.entryType === "directory" && this.access.readable?.(at) === false))
        throw new FSDirectoryError();
      const { entry, node, resource } = this.open(resolved);
      const projection = this.access.project?.(resource)?.read();
      if (expectedVersion !== undefined && expectedVersion !== (projection?.version ?? resource.metadata.resourceVersion))
        throw new FSQueryError("changed", "FS content version changed; read again");
      const value = projection ? projection.content : node.read(this.context);
      const text = typeof value === "string" ? value : JSON.stringify(value);
      if (text === undefined) throw new Error("FS read must return text or a JSON value");
      const comments = this.access.includeComments && offset === 0 && node.comments?.(this.context);
      return { ...(comments && comments.length ? { comments } : {}), ...(projection ? { contentVersion: projection.version } : {}), ref: entry.ref, ...this.parentEdge(entry, node), name: entry.name, resourceVersion: resource.metadata.resourceVersion,
        text: text.slice(offset, offset + 8000), nextOffset: offset + 8000 < text.length ? offset + 8000 : null };
    });
  }

  /** Called by a trusted domain writer with the live execution and version expected by this kind. */
  write(path: string, command: unknown) {
    const writer = this.access.writer;
    if (!writer) throw new Error("No FS writer bound to this view");
    const { node } = this.storage.transaction(() => {
      const opened = this.open(this.resolve(path));
      writer.authorize(opened.entry, command);
      return opened;
    });
    if (!node.write) throw new Error("This resource has no FS write operation");
    return node.write(writer.client, command);
  }
}
