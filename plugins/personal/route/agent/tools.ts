import { Type, type TSchema } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
const text = Type.String({ minLength: 1 });
const tool = <T extends TSchema>(definition: ToolDefinition<T>): ToolDefinition<T> => definition;
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} });
export interface RouteTools {
  route(input: { inputId: string; destination: { topicUid: string } | "fallback"; reason: string }, toolCallId: string): Promise<unknown>;
  input(id: string | undefined, offset: number, candidateOffset?: number): unknown;
}
/** @spec Route alone receives route_input. Catalog and fact reads are bounded and carry no action capability. */
export function routeTools(port: RouteTools, pending: Set<string>): ToolDefinition[] {
  return [
    tool({ name: "route_input", label: "Route input", description: "Commit the complete routing decision for one admitted Input. Pass destination as { topicUid } for a source candidate at any depth, or a domain when the Input has no key. Fallback selects the source primary, Gate for private Gate requests, or Default otherwise. A successful call acknowledges routing, not business processing.",
      parameters: Type.Object({ inputId: text, destination: Type.Union([Type.Object({ topicUid: text }, { additionalProperties: false }), Type.Literal("fallback")]), reason: Type.String({ minLength: 1, maxLength: 4000 }) }),
      async execute(id, args, signal) {
        signal?.throwIfAborted();
        const receipt = await port.route(args, id);
        return { ...result(receipt), terminate: pending.delete(args.inputId) && pending.size === 0 };
      } }),
    tool({ name: "read_input", label: "Read input", description: "Read an Input admitted to this execution in text pages. Omit inputId to list its still-pending admitted Inputs. Follow nextOffset for text. For a keyed Input follow sourceCandidates.nextOffset with candidateOffset.",
      parameters: Type.Object({ inputId: Type.Optional(text), offset: Type.Optional(Type.Integer({ minimum: 0 })), candidateOffset: Type.Optional(Type.Integer({ minimum: 0 })) }),
      async execute(_id, args) { return result(port.input(args.inputId, args.offset ?? 0, args.candidateOffset)); } }),
  ];
}
