import type { ToolCall } from "@compforge/agent-observation";
import { sessionView, type PiObservationSnapshot } from "@compforge/agent-pi/observation";
import type { FileEntry, SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { open, type FileHandle } from "node:fs/promises";

type Position = { offset: number; length: number; parentId: string | null };

class CallIndex {
  header?: SessionHeader;
  scope?: string;
  malformed = false;
  readonly entries = new Map<string, Position>();
  readonly results = new Map<string, string[]>();
  readonly proposals = new Map<string, Set<string>>();

  add(line: Buffer, offset: number) {
    const text = line.toString();
    if (!text.trim()) return;
    let entry: FileEntry;
    try { entry = JSON.parse(text); }
    catch { this.malformed = true; return; }
    if (!this.header) {
      if (entry.type !== "session") throw new Error("Native Pi session header missing");
      this.header = entry;
      return;
    }
    if (entry.type === "session" || this.entries.has(entry.id)) throw new Error("Duplicate native Pi entry");
    this.entries.set(entry.id, { offset, length: line.length, parentId: entry.parentId });
    if (entry.type === "custom" && entry.customType === "aide.agent-scope" && this.scope === undefined)
      this.scope = (entry.data as { scope?: string } | null)?.scope ?? "";
    if (entry.type !== "message") return;
    if (entry.message.role === "toolResult") {
      const id = entry.message.toolCallId;
      const results = this.results.get(id) ?? [];
      results.push(entry.id);
      this.results.set(id, results);
    }
    if (entry.message.role === "assistant") for (const part of entry.message.content) {
      if (part.type !== "toolCall") continue;
      const proposals = this.proposals.get(part.id) ?? new Set<string>();
      proposals.add(entry.id);
      this.proposals.set(part.id, proposals);
    }
  }

  // Follow only preceding entries, as Pi's append-ordered projector does.
  ancestor(entry: Position, candidates: ReadonlySet<string>) {
    let child = entry;
    while (child.parentId !== null) {
      const parent = this.entries.get(child.parentId);
      if (!parent || parent.offset >= child.offset) break;
      if (candidates.has(child.parentId)) return child.parentId;
      child = parent;
    }
    return null;
  }
}

async function indexFile(file: FileHandle, size: number) {
  const index = new CallIndex();
  if (!size) return index;
  // Buffer slices preserve byte offsets for UTF-8 and for records spanning multiple chunks.
  let parts: Buffer[] = [], offset = 0;
  const stream = file.createReadStream({ start: 0, end: size - 1, autoClose: false, highWaterMark: 512 * 1024 });
  for await (const chunk of stream) {
    const bytes: Buffer = chunk;
    let start = 0;
    for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
      const tail = bytes.subarray(start, end);
      const line = parts.length ? Buffer.concat([...parts, tail]) : tail;
      index.add(line, offset);
      offset += line.length + 1;
      parts = [];
      start = end + 1;
    }
    if (start < bytes.length) parts.push(bytes.subarray(start));
  }
  if (parts.length) index.add(Buffer.concat(parts), offset);
  return index;
}

async function entryAt(file: FileHandle, id: string, position: Position) {
  const bytes = Buffer.allocUnsafe(position.length);
  for (let n = 0; n < bytes.length;) {
    const { bytesRead } = await file.read(bytes, n, bytes.length - n, position.offset + n);
    if (!bytesRead) throw new Error("Native Pi session changed during evidence lookup");
    n += bytesRead;
  }
  const entry: SessionEntry = JSON.parse(bytes.toString());
  if (entry.id !== id || entry.parentId !== position.parentId) throw new Error("Native Pi session changed during evidence lookup");
  return entry;
}

/** @spec Cache only entry locations and call identities. A rewritten Pi file can reuse entry IDs. */
export class PiCallReader {
  private readonly indexes = new Map<string, { version: string; index: Promise<CallIndex> }>();

  async read(path: string, ids: readonly string[], verify: (header?: SessionHeader, scope?: string) => void, snapshot?: PiObservationSnapshot) {
    const file = await open(path, "r");
    try {
      const stat = await file.stat({ bigint: true });
      const version = [stat.dev, stat.ino, stat.size, stat.ctimeNs].join("/");
      let cached = this.indexes.get(path);
      if (cached?.version !== version) {
        const index = indexFile(file, Number(stat.size));
        cached = { version, index };
        this.indexes.delete(path);
        this.indexes.set(path, cached);
        if (this.indexes.size > 8) this.indexes.delete(this.indexes.keys().next().value!);
        index.catch(() => {
          if (this.indexes.get(path)?.index === index) this.indexes.delete(path);
        });
      }
      const index = await cached.index;
      verify(index.header, index.scope);
      const selected = new Set<string>();
      const requested = new Set(ids);
      for (const id of requested) for (const entry of index.results.get(id) ?? []) {
        selected.add(entry);
        const proposals = index.proposals.get(id);
        const model = proposals && index.ancestor(index.entries.get(entry)!, proposals);
        if (model) selected.add(model);
      }
      // Runtime starts can exist without a native result. Retain explicit supplement links in either direction.
      let supplement: PiObservationSnapshot | undefined;
      if (snapshot) {
        const captured = new Set<string>();
        for (const node of snapshot.nodes) {
          if (node.kind !== "tool_call" || !requested.has((node as ToolCall).tool_call_id ?? "")) continue;
          captured.add(node.id);
          const model = (node as ToolCall).model_call_id;
          if (model) captured.add(model);
        }
        for (const link of snapshot.links) if (captured.has(link.nodeId) && index.entries.has(link.entryId)) selected.add(link.entryId);
        const links = snapshot.links.filter(link => selected.has(link.entryId) || captured.has(link.nodeId));
        for (const link of links) captured.add(link.nodeId);
        supplement = { ...snapshot, inputs: [], links, nodes: snapshot.nodes.filter(n => captured.has(n.id)),
          issues: snapshot.issues.filter(i => !i.startsWith("node ") || [...captured].some(id => i.startsWith(`node ${id}:`))) };
      }
      const entries: SessionEntry[] = [];
      const ordered = [...selected].sort((a, b) => index.entries.get(a)!.offset - index.entries.get(b)!.offset);
      for (const id of ordered) {
        const pos = index.entries.get(id)!;
        const entry = await entryAt(file, id, pos);
        // Compact the selected tree for Pi's native projector, then restore the recorded parent on exported evidence.
        entries.push({ ...entry, parentId: index.ancestor(pos, selected) });
      }
      const view = sessionView(index.header!, entries, supplement);
      for (const node of view.nodes) {
        const id = node.attributes?.native_entry_id ?? node.id;
        if (typeof id === "string" && selected.has(id)) {
          const pos = index.entries.get(id)!;
          node.attributes = { ...node.attributes, parent_id: pos.parentId };
          if (pos.parentId !== null && !index.entries.has(pos.parentId)) view.issues!.push(`entry ${id}: parent ${pos.parentId} not observed`);
        }
      }
      if (index.malformed) view.issues!.push("Native Session contains malformed or incomplete records; only parsed entries are shown.");
      // An SDK migration may rewrite the same inode. Never join offsets from different file versions.
      const after = await file.stat({ bigint: true });
      if (after.ctimeNs !== stat.ctimeNs || after.size !== stat.size) throw new Error("Native Pi session changed during evidence lookup; retry");
      return view;
    } finally { await file.close(); }
  }
}
