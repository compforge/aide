import { CommentsDefinition } from "../node/comment.ts";
import { isChannelAddress, larkEndpoint } from "../../../src/channel/address.ts";
import { outputFilePreview, outputPreviewAnnotation } from "./view.ts";
import { StreamStore } from "../../../src/host/stream/store.ts";
import { INPUT_TYPE } from "../input/model.ts";
import { Addresses } from "../address/service.ts";
import { deliveryEndpoint } from "../address/locator.ts";
import { cloneResourceValue, equalResourceValue } from "../../../src/resource/value.ts";
import { PluginResourceStore } from "../../../src/host/plugin/resource/store.ts";
import { OutputDefinition, OutputSpecSchema, OutputStatusSchema } from "./definition.ts";
export { OutputSpecSchema } from "./definition.ts";
import { assertChannelDelivery } from "../../../src/channel/address.ts";
import { createHash } from "node:crypto";
import { type Address, type ResourceListOptions } from "@compforge/aide-plugin";
import { OUTPUT_TYPE, receiverIdentity, type Output, type OutputSpec, type OutputSubmission, type OutputStatus } from "./model.ts";
import { ResourceStorage } from "../../../src/host/resource/storage.ts";

// The Stream UID is part of the envelope identity; its body belongs to its writer.
const outputIntent = (spec: OutputSpec) => receiverIdentity(spec);

/** @spec Output is independent of Input and Topic lifetime. Associations are provenance, not retention edges.
 * @spec Content, receivers and target never change after admission. The Output coordinator owns delivery state.
 * @link docs/personal/output.md
 */
export class OutputStore {
  readonly storage: ResourceStorage;
  readonly streams: StreamStore;
  readonly resources: PluginResourceStore;
  key(id: string): string { return this.resources.key(OUTPUT_TYPE, id); }
  check?: (id: string, originalOnly?: boolean) => Promise<void>;
  async prepare(id: string, originalOnly = false): Promise<Output> {
    if (!this.check) throw new Error("Output approval checker is unavailable");
    const pending = this.get(id);
    if (pending?.status.phase === "pending" && !pending.status.attempts && pending.spec.replyTo
      && this.resources.page(INPUT_TYPE, { limit: 1, matchIndex: { name: "obsoleteReply", value: pending.spec.replyTo.key } }).items.length) {
      this.cancel(id, "Me already replied to the original message, or it was withdrawn");
      return this.get(id)!;
    }
    await this.check(id, originalOnly);
    const output = this.get(id);
    if (output?.status.phase === "cancelled") return output;
    if (!output) throw new Error("Output is missing");
    return output;
  }
  private readonly listeners = new Set<(output: Output) => void>();
  constructor(home: string, private readonly validateTarget: (target: Address) => void = assertChannelDelivery) {
    this.storage = ResourceStorage.open(home);
    this.streams = new StreamStore(home, "personal");
    this.storage.register("personal", [OutputDefinition, CommentsDefinition]);
    this.resources = new PluginResourceStore({ home: this.storage.home, pluginInstanceId: "personal" });
    if (!this.storage.readOnly) this.storage.db.exec(`CREATE INDEX IF NOT EXISTS output_topic ON resources(json_extract(data,'$.object.spec.topic.uid')) WHERE kind='aide.dev/Output';
      CREATE INDEX IF NOT EXISTS output_execution ON resources(json_extract(data,'$.object.spec.executionId')) WHERE kind='aide.dev/Output';`);
  }
  /** @spec Configured delivery is a local capability, independent of mute, disclosure and platform acceptance. */
  deliveryCapability(target: OutputSpec["target"], replyAppId?: string) {
    const address = new Addresses(this.storage.home).read(target);
    try {
      const endpoint = deliveryEndpoint(address, undefined, replyAppId, this.configured);
      if (!isChannelAddress(endpoint)) return { reason: "Connector delivery is not checked by Channel configuration" };
      this.validateTarget(endpoint);
      return { configured: true };
    } catch { return { configured: false, reason: "No configured delivery route for this Address" }; }
  }
  private readonly configured = (target: Address) => {
    try { this.validateTarget(target); return true; } catch { return false; }
  };
  get(id: string): Output | undefined { return this.storage.read(this.key(id), true)?.object as Output | undefined; }
  list(options: { owner?: string; topicUid?: string; executionId?: string; inputId?: string; after?: string; limit?: number; matchLabels?: ResourceListOptions["matchLabels"] } = {}): Output[] {
    const clauses = ["scope='personal'", "kind='aide.dev/Output'", "json_extract(data, '$.object.apiVersion')=?"];
    const args: string[] = [OUTPUT_TYPE.apiVersion];
    for (const [path, value] of [["$.owner", options.owner], ["$.object.spec.topic.uid", options.topicUid], ["$.object.spec.executionId", options.executionId]] as const) {
      if (value !== undefined) { clauses.push(`json_extract(data,'${path}')=?`); args.push(value); }
    }
    if (options.after) { clauses.push("key>?"); args.push(this.key(options.after)); }
    if (options.inputId !== undefined) {
      clauses.push("EXISTS (SELECT 1 FROM json_each(data, '$.object.spec.inputIds') WHERE value=?)"); args.push(options.inputId);
    }
    // Prefer the association over key order. A scope-ordered scan also visits every non-Output.
    const index = options.executionId !== undefined ? "output_execution" : options.topicUid !== undefined ? "output_topic" : "resource_kind";
    const rows = this.storage.db.prepare(`SELECT data FROM resources INDEXED BY ${index} WHERE ${clauses.join(" AND ")} ORDER BY key`);
    const result: Output[] = [];
    for (const row of rows.iterate(...args)) {
      const output = this.storage.decode("personal", row.data as string).object as Output;
      if (Object.entries(options.matchLabels ?? {}).some(([k, v]) => output.metadata.labels?.[k] !== v)) continue;
      result.push(output); if (options.limit && result.length >= options.limit) break;
    }
    return result;
  }
  create(owner: string, id: string, raw: OutputSubmission, preview = outputFilePreview("", raw.topicId)): Output {
    return this.storage.transaction(() => this.createEnvelope(owner, id, raw, preview));
  }
  private createEnvelope(owner: string, id: string, raw: OutputSubmission, preview: string): Output {
    if (!id || id.length > 200) throw new Error("Invalid Output ID");
    const addresses = new Addresses(this.storage.home);
    const target = addresses.ref(raw.target);
    const address = addresses.read(target);
    const endpoint = raw.target.kind !== "Address" ? raw.target : address.spec.type === "group" ? undefined : deliveryEndpoint(address);
    const lark = endpoint && larkEndpoint(endpoint);
    const spec = OutputSpecSchema.parse({ ...JSON.parse(JSON.stringify(raw)), target,
      ...(lark && address.spec.type === "group" ? { replyAppId: lark.appId } : {}),
      ...(lark?.replyToMessageId ? { replyToMessageId: lark.replyToMessageId } : {}) }) as OutputSpec;
    const key = this.key(id), previous = this.storage.read(key);
    if (previous) {
      if (previous.owner !== owner || !equalResourceValue(outputIntent(previous.object.spec as OutputSpec), outputIntent(spec))) throw new Error("Output identity already exists with different content or owner");
      const output = previous.object as Output;
      return output;
    }
    const fingerprint = createHash("sha256").update(JSON.stringify({ owner, spec: outputIntent(spec) }, (_key, value) => value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value)).digest("hex");
    const receipt = this.storage.receipt(`output:${id}`);
    if (receipt) {
      const saved = JSON.parse(receipt);
      if (saved.fingerprint !== fingerprint) throw new Error("Output identity already exists with different content or owner");
      throw new Error("Output was already created and reclaimed; do not recreate delivery");
    }
    if (endpoint && !lark) this.validateTarget(endpoint);
    // Preserve admission order even for same-ms outputs and after restart.
    const latest = this.storage.db.prepare("SELECT max(created) AS at FROM resources WHERE kind='aide.dev/Output'").get()?.at as string | null;
    const at = new Date(Math.max(Date.now(), latest ? Date.parse(latest) + 1 : 0)).toISOString();
    const output: Output = { ...OUTPUT_TYPE, metadata: { name: id, uid: `output:${id}`, namespace: "v1",
      annotations: { [outputPreviewAnnotation]: preview },
      creationTimestamp: at, resourceVersion: "1", generation: 1,
      labels: { "aide.dev/topic-uid": spec.topic.uid, ...(spec.executionId ? { "aide.dev/execution-id": spec.executionId } : {}) } }, spec,
      status: { phase: "pending", attempts: 0 } };
    this.storage.write(key, "personal", { owner, object: output, control: {} }, { key: `output:${id}`, value: JSON.stringify({ fingerprint }) });
    this.notify(output); return output;
  }
  update(id: string, change: (current: OutputStatus) => OutputStatus): void {
    this.storage.transaction(() => {
      const stored = this.storage.read(this.key(id)); if (!stored) throw new Error(`Output missing: ${id}`);
      const output = stored.object as Output;
      const status = OutputStatusSchema.parse(change(output.status));
      if (equalResourceValue(status, output.status)) return;
      const next: Output = { ...output, metadata: { ...output.metadata, resourceVersion: String(Number(output.metadata.resourceVersion) + 1) }, status };
      this.storage.write(this.key(id), "personal", { ...stored, object: next }); this.notify(next);
    });
  }
  destination(output: Output): Address {
    const address = new Addresses(this.storage.home).read(output.spec.target);
    return deliveryEndpoint(address, output.spec.replyToMessageId, output.spec.replyAppId, this.configured);
  }
  cancel(id: string, reason: string): void { this.update(id, s => s.phase === "pending" && !s.attempts ? { ...s, phase: "cancelled", deliveryWait: undefined, lastError: reason } : s); }
  /** @spec Pin the current operation and reserve its attempt atomically before an external effect; acknowledgement releases this budget.
   * @case tests/output-retry.test.ts
   */
  begin(id: string, maxAttempts = Number.MAX_SAFE_INTEGER): boolean {
    let started = false;
    this.update(id, s => {
      if (!["pending", "sending"].includes(s.phase)) return s;
      if (!s.approval || !s.delivery) throw new Error("Output approval has not been checked");
      const operation = s.delivery.operation ?? { snapshot: this.streams.get(s.delivery.stream).status, attempts: 0, maxAttempts };
      if (operation.attempts >= maxAttempts) return s;
      started = true;
      return { ...s, phase: "sending", deliveryWait: undefined, lastError: undefined, preparationAttempts: undefined, attempts: s.attempts + 1,
        delivery: { ...s.delivery, operation: { ...operation, attempts: operation.attempts + 1, maxAttempts, lastFailureKind: undefined } } };
    });
    return started;
  }
  /** @spec Confirm exactly the reserved snapshot and terminal delivery in one transaction, even if the producer appended or closed during transport. */
  confirm(id: string, receipt?: OutputStatus["receipt"]): void {
    this.update(id, s => {
      const operation = s.delivery?.operation;
      if (!operation) throw new Error("Output has no delivery operation to confirm");
      const snapshot = operation.snapshot;
      return { ...s, phase: snapshot.phase === "completed" ? "delivered" : snapshot.phase === "interrupted" ? "failed" : "sending",
        deliveryWait: undefined, lastError: snapshot.phase === "interrupted" ? snapshot.error ?? "Output generation was interrupted" : undefined,
        ...(snapshot.phase === "completed" ? { deliveredAt: new Date().toISOString() } : {}),
        delivery: { ...s.delivery!, confirmedSeq: snapshot.lastSeq, operation: undefined }, ...(receipt ? { receipt } : {}) };
    });
  }
  delivered(id: string, receipt?: OutputStatus["receipt"]): void { this.update(id, (s) => s.phase === "delivered" ? s : { ...s, phase: "delivered", deliveryWait: undefined, lastError: undefined, attempts: s.attempts, deliveredAt: new Date().toISOString(), ...(receipt ? { receipt } : {}) }); }
  failed(id: string, error: string): void { this.update(id, s => s.phase === "delivered" ? s : { ...s, phase: "failed", deliveryWait: undefined, lastError: error.slice(0, 4000) }); }
  uncertain(id: string, error: string): void { this.update(id, (s) => s.phase === "delivered" ? s : { ...s, phase: "uncertain", deliveryWait: undefined, lastError: error.slice(0, 4000) }); }
  retry(id: string, error: string, until?: string): void { this.update(id, (s) => s.phase === "delivered" ? s : { ...s, phase: "pending", deliveryWait: until ? { reason: "provider", until } : undefined, attempts: s.attempts, lastError: error.slice(0, 4000) }); }
  subscribe(listener: (output: Output) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private notify(output: Output): void { this.storage.afterCommit(() => { for (const listener of this.listeners) { try { listener(cloneResourceValue(output)); } catch { /* persistence already committed */ } } }); }
}
