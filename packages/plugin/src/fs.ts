import type { Resource, ResourceClient, ResourceOwnerReference, ResourceValidationContext } from "./resource.ts";
import type { StreamReader, StreamRef } from "./stream.ts";

function escapeName(name: string): string {
  if (name === "." || name === "..") return name.replaceAll(".", "%2E");
  return Array.from(name, char => "/%;".includes(char) || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127
    ? encodeURIComponent(char) : char).join("");
}

/** A unique display name is its own path segment. Qualify collisions with the CRD's namespaced type and name. */
export function fsNameSegment(name: string, resource?: Pick<ResourceOwnerReference, "apiVersion" | "kind" | "name">): string {
  return (resource ? [name, resource.name, resource.kind, resource.apiVersion] : [name]).map(escapeName).join(";");
}

/** Exact-name lookup in a resource directory or an absolute catalog such as /inputs. */
export function fsChildNameIndex(parent: Pick<ResourceOwnerReference, "uid"> | string, name: string) {
  return { name: "aide.fs.childName", value: JSON.stringify([typeof parent === "string" ? parent : "@" + parent.uid, name]) };
}

export interface FSReadContext {
  resources: Pick<ResourceValidationContext, "page">;
  streams: { reader(ref: StreamRef): StreamReader };
}

export interface FSVirtualFile {
  /** Opt in to literal searches of this file's text in readable views. */
  readonly searchable?: boolean;
  /** Revision time of a derived file, resolved only for listings and stat. */
  updatedAt?(context: FSReadContext): string | undefined;
  readonly version: string;
  read(context: FSReadContext): { text: string; metadata?: Readonly<Record<string, unknown>> };
}

/** A resource-owned access projection. The Host indexes its direct parent and secondary entries.
 * Content and business authorization stay with the implementing kind.
 */
export interface FSNode<W = unknown> {
  readonly name: string;
  /** ISO timestamp selected by this kind for directory order and display. Defaults to creationTimestamp. */
  readonly updatedAt?: string;
  readonly parentRef: ResourceOwnerReference | null;
  /** Why this node currently belongs under its primary parent. */
  readonly parent?: { readonly reason?: string; readonly since?: string };
  readonly move?: { readonly parentRef: ResourceOwnerReference; readonly reason?: string; readonly since?: string };
  /** Optional discussion attached to the first detail page, outside versioned content. */
  comments?(context: FSReadContext): readonly unknown[];
  readonly links?: readonly ResourceOwnerReference[];
  /** Optional owner-derived files. The Host indexes names and reads content on demand. */
  readonly files?: Readonly<Record<string, FSVirtualFile>>;
  /** Additional public metadata for explicit stat, scoped by the caller's view. */
  stat?(): Readonly<Record<string, unknown>>;
  read(context: FSReadContext): unknown;
  /** Text available to content search in the current readable view. */
  searchText?(context: FSReadContext): string;
  write?(client: ResourceClient, command: W): Promise<unknown>;
}
export interface ResourceFSDefinition<S, T> {
  /** Directory for resources without a parent. A singleton root can itself serve this directory. */
  readonly catalog?: string;
  /** Resource nodes are browsable directories by default. Leaf kinds may declare file. */
  readonly entryType?: "directory" | "file";
  readonly mountRoot?: boolean;
  /** Relative collection paths mapped to the child CRD kinds listed there. */
  readonly directories?: Readonly<Record<string, readonly string[]>>;
  open(resource: Readonly<Resource<S, T>>): FSNode | undefined;
}
