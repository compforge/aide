import type { Resource, ResourceClient, ResourceOwnerReference, ResourceValidationContext } from "./resource.ts";
import type { StreamReader, StreamRef } from "./stream.ts";

/** Stable path segment for addressing a resource by UID within its directory. */
export function fsUidSegment(uid: string): string {
  return "@" + encodeURIComponent(uid);
}

export interface FSReadContext {
  resources: Pick<ResourceValidationContext, "page">;
  streams: { reader(ref: StreamRef): StreamReader };
}

export interface FSVirtualFile {
  /** Opt in to literal searches of this file's text in readable views. */
  readonly searchable?: boolean;
  readonly version: string;
  read(context: FSReadContext): { text: string; metadata?: Readonly<Record<string, unknown>> };
}

/** A resource-owned access projection. The Host indexes its direct parent and secondary entries.
 * Content and business authorization stay with the implementing kind.
 */
export interface FSNode<W = unknown> {
  readonly name: string;
  readonly parentRef: ResourceOwnerReference | null;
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
