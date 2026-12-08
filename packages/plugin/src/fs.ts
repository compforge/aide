import type { Resource, ResourceClient, ResourceOwnerReference, ResourceValidationContext } from "./resource.ts";
import type { StreamReader, StreamRef } from "./stream.ts";

export interface FSReadContext {
  resources: Pick<ResourceValidationContext, "page">;
  streams: { reader(ref: StreamRef): StreamReader };
}

/** A resource-owned access projection. The Host indexes its direct parent and secondary entries.
 * Content and business authorization stay with the implementing kind.
 */
export interface FSNode<W = unknown> {
  readonly name: string;
  readonly parentRef: ResourceOwnerReference | null;
  readonly links?: readonly ResourceOwnerReference[];
  read(context: FSReadContext): unknown;
  write?(client: ResourceClient, command: W): Promise<unknown>;
}
export interface ResourceFSDefinition<S, T> {
  /** Directory for resources without a parent. A singleton root can itself serve this directory. */
  readonly catalog?: string;
  readonly mountRoot?: boolean;
  open(resource: Readonly<Resource<S, T>>): FSNode | undefined;
}
