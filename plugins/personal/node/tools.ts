import { Type, type TSchema } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Store } from "../work/store.ts";
import { GATE_TOPIC_ID, type TopicResource } from "../topic/model.ts";
import { NodeDirectory, type DirectoryRole } from "./directory.ts";

const tool = <T extends TSchema>(definition: ToolDefinition<T>) => definition;
const path = Type.String({ maxLength: 4096 });
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} });

export function directoryTools(store: Store, role: DirectoryRole, active: () => TopicResource | void): ToolDefinition[] {
  function current() {
    const cwd = active() ?? store.topics.resource(GATE_TOPIC_ID);
    if (!cwd) throw new Error("Gate directory unavailable");
    return new NodeDirectory(store, role, cwd);
  }
  return [
    tool({ name: "ls_nodes", label: "List Personal directory",
      description: "List one directory. / lists your available catalogs. /topics starts at Gate. Relative paths start at your Topic. Enter an exact name (percent-encode / or a leading @) or use the @uid segment from an earlier ls_nodes. Follow next with the same path and after. A Symlink resolves to the referenced resource.",
      parameters: Type.Object({ path: Type.Optional(path), after: Type.Optional(Type.String({ maxLength: 2048 })) }),
      async execute(_id, args) { return result(current().ls(args.path, args.after)); } }),
    tool({ name: "read_node", label: "Read Personal node",
      description: "Read the node itself at a directory path. Follow nextOffset for more content. Summary and Note content carry their own citation versions. Use role-specific tools to act on what you find.",
      parameters: Type.Object({ path, offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
      async execute(_id, args) { return result(current().read(args.path, args.offset)); } }),
  ];
}
