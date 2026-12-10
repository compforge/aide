import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { logError, type LogAttributes, type LogLevel, type LogSink } from "../logging.ts";
import { createConnectorAccess, connectorData, ConnectorTimeoutError, type ConnectorApi, type ConnectorAccess, type ConnectorCallOptions,
  type ConnectorRequest, type ConnectorDescription, type ConnectorImplementation, type ConnectorRef } from "@compforge/aide-connector";

export interface ConnectorInvocationOptions extends ConnectorCallOptions { readonly signal?: AbortSignal }
export interface ConnectorLimits { readonly maxConcurrentCalls?: number; readonly maxQueuedCalls?: number }
interface Binding {
  description: ConnectorDescription;
  implementation: ConnectorImplementation<any>;
  abort: AbortController;
  active: number;
  queue: Array<{ start(): void; cancel(error: Error): void }>;
  limits: { maxConcurrentCalls: number; maxQueuedCalls: number };
}
const SLOW_CALL_MS = 5_000;
const keyOf = (ref: Pick<ConnectorRef, "kind" | "name">) => JSON.stringify([ref.kind, ref.name]);
const cancelled = (signal: AbortSignal) => signal.reason instanceof Error ? signal.reason : new Error("Connector call cancelled");

/**
 * @spec Every caller resolves the same (kind,name) binding. Stale versions/revisions and unknown methods fail explicitly; callable methods come from the registered handlers.
 * @spec Descriptions expose only declared public metadata. Queueing and active calls share one Connector capacity budget.
 * @spec Routine successes are DEBUG; slow calls are WARN and failures are ERROR, except intentional cancellation at DEBUG. Diagnostics include queue/execution timing and error causes, never arguments or results.
 * @why Kind is a string identifier; operation signatures belong to domain interfaces, not a core runtime schema.
 * @link docs/connector/extensions.md
 * @case aide/tests/connector-registry.test.ts
 */
export class ConnectorRegistry implements ConnectorAccess {
  private readonly bindings = new Map<string, Binding>();
  private closed = false;
  private closing?: Promise<void>;
  private readonly callOptions = new AsyncLocalStorage<ConnectorInvocationOptions>();
  private readonly client = createConnectorAccess(async <T>(request: ConnectorRequest): Promise<T> => {
    if (request.operation === "connector.list") return this.descriptions(request.kind, request.version) as T;
    return await this.call(request.connector, request.method, request.args, { timeoutMs: request.timeoutMs }) as T;
  });
  constructor(private readonly log?: LogSink) {}
  withCallOptions<T>(options: ConnectorInvocationOptions, operation: () => Promise<T>): Promise<T> {
    return this.callOptions.run(options, operation);
  }
  private report(level: LogLevel, message: string, attributes: LogAttributes, error?: unknown) {
    try {
      this.log?.({ level, source: "aide", component: "connector", message, attributes,
        ...(error === undefined ? {} : { error: logError(error) }) });
    } catch { /* Diagnostics do not own access lifecycle. */ }
  }

  register<A extends ConnectorApi<A>>(kind: string, version: string, name: string, implementation: ConnectorImplementation<A>,
    options: ConnectorLimits & { revision?: string; signal?: AbortSignal } = {}): ConnectorDescription {
    if (this.closed) throw new Error("Connector registry is closed");
    if (typeof kind !== "string" || !kind.trim()) throw new Error("Connector kind must be a non-empty string");
    if (typeof version !== "string" || !version.trim()) throw new Error(`Connector version must be a non-empty string: ${kind}`);
    if (!name.trim()) throw new Error("Connector name must not be empty");
    const key = keyOf({ kind, name });
    if (this.bindings.has(key)) throw new Error(`Connector already registered: ${kind}/${name}`);
    if (!implementation?.handlers || typeof implementation.handlers !== "object" || Array.isArray(implementation.handlers)) throw new Error(`Invalid Connector handlers: ${kind}/${name}`);
    const methods = Object.keys(implementation.handlers);
    if (!methods.length || methods.some(method => !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(method)
      || ["then", "constructor", "prototype", "__proto__"].includes(method) || typeof implementation.handlers[method as keyof A] !== "function")) throw new Error(`Invalid Connector handlers: ${kind}/${name}`);
    if (implementation.hostHandlers !== undefined && (!implementation.hostHandlers || typeof implementation.hostHandlers !== "object" || Array.isArray(implementation.hostHandlers)
      || Object.entries(implementation.hostHandlers).some(([method, handler]) => !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(method)
        || ["then", "constructor", "prototype", "__proto__"].includes(method) || typeof handler !== "function"))) throw new Error(`Invalid Host Connector handlers: ${kind}/${name}`);
    const maxConcurrentCalls = options.maxConcurrentCalls ?? 4, maxQueuedCalls = options.maxQueuedCalls ?? 64;
    if (!Number.isSafeInteger(maxConcurrentCalls) || maxConcurrentCalls < 1 || !Number.isSafeInteger(maxQueuedCalls) || maxQueuedCalls < 0) throw new Error(`Invalid Connector capacity: ${kind}/${name}`);
    const metadata = connectorData(implementation.metadata ?? {});
    const description: ConnectorDescription = Object.freeze({ kind, version, name, revision: options.revision ?? randomUUID(),
      methods: Object.freeze(methods), metadata: structuredClone(metadata) });
    const abort = new AbortController();
    if (options.signal) {
      if (options.signal.aborted) throw cancelled(options.signal);
      options.signal.addEventListener("abort", () => abort.abort(options.signal!.reason), { once: true });
    }
    this.bindings.set(key, { description, implementation, abort, active: 0, queue: [], limits: { maxConcurrentCalls, maxQueuedCalls } });
    this.report("info", "Connector registered", { kind, version, name });
    return structuredClone(description);
  }
  descriptions(kind?: string, version?: string): readonly ConnectorDescription[] {
    if (this.closed) throw new Error("Connector registry is closed");
    return [...this.bindings.values()].filter(b => !b.abort.signal.aborted && (kind === undefined || b.description.kind === kind) && (version === undefined || b.description.version === version))
      .map(b => structuredClone(b.description));
  }
  async list(kind?: string, version?: string): Promise<readonly ConnectorDescription[]> {
    return this.descriptions(kind, version);
  }
  get<A extends ConnectorApi<A>>(connector: ConnectorDescription): A { return this.client.get<A>(connector); }

  async call(ref: ConnectorRef, method: string, supplied: readonly unknown[], options: ConnectorInvocationOptions = {}): Promise<unknown> {
    return this.invoke(ref, method, supplied, options, false);
  }
  /** @spec Host delivery shares capacity and cancellation, but is absent from the public access transport. */
  async callHost(ref: ConnectorRef, method: string, supplied: readonly unknown[], options: ConnectorInvocationOptions = {}): Promise<unknown> {
    return this.invoke(ref, method, supplied, options, true);
  }
  private async invoke(ref: ConnectorRef, method: string, supplied: readonly unknown[], options: ConnectorInvocationOptions, host: boolean): Promise<unknown> {
    const binding = this.bindings.get(keyOf(ref));
    if (this.closed || !binding || binding.abort.signal.aborted) throw new Error(`Connector is unavailable: ${ref.kind}/${ref.name}`);
    if (binding.description.revision !== ref.revision || binding.description.version !== ref.version) throw new Error(`Connector reference is stale: ${ref.kind}/${ref.name}`);
    const handlers = host ? binding.implementation.hostHandlers : binding.implementation.handlers;
    if (!handlers || !Object.hasOwn(handlers, method) || (!host && !binding.description.methods.includes(method))) throw new Error(`Connector method is not registered: ${ref.kind}/${ref.name}.${method}`);
    let args = [...supplied]; while (args.length && args.at(-1) === undefined) args.pop();
    args = connectorData(args);
    const inherited = this.callOptions.getStore();
    const timeoutMs = Math.min(options.timeoutMs ?? inherited?.timeoutMs ?? 90_000, inherited?.timeoutMs ?? Infinity);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error("Connector timeoutMs must be a positive timer-safe integer");
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new ConnectorTimeoutError(`Connector timed out: ${ref.kind}/${ref.name}.${method}`)), timeoutMs);
    const signal = AbortSignal.any([binding.abort.signal, deadline.signal, ...(options.signal ? [options.signal] : []), ...(inherited?.signal ? [inherited.signal] : [])]);
    const startedAt = Date.now();
    let executionStartedAt: number | undefined;
    const timing = () => {
      const finishedAt = Date.now();
      return { elapsedMs: finishedAt - startedAt, queueMs: (executionStartedAt ?? finishedAt) - startedAt,
        executionMs: executionStartedAt === undefined ? 0 : finishedAt - executionStartedAt };
    };
    try {
      await this.acquire(binding, signal);
      if (signal.aborted) { this.release(binding); throw cancelled(signal); }
      executionStartedAt = Date.now();
      const operation = Promise.resolve().then(() => {
        if (signal.aborted) throw cancelled(signal);
        return handlers[method]!({ signal }, ...args);
      }).then(value => {
        return connectorData(value);
      }).finally(() => this.release(binding));
      let onAbort: () => void = () => {};
      try {
        const value = await Promise.race([operation, new Promise<never>((_, reject) => {
          onAbort = () => reject(cancelled(signal));
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        })]);
        const elapsed = timing(), slow = elapsed.elapsedMs >= SLOW_CALL_MS;
        this.report(slow ? "warn" : "debug", slow ? "Connector call slow" : "Connector call completed",
          { kind: ref.kind, name: ref.name, method, ...elapsed, timeoutMs });
        return value;
      } finally { signal.removeEventListener("abort", onAbort); }
    } catch (error) {
      const timedOut = deadline.signal.aborted || (signal.aborted && (signal.reason instanceof ConnectorTimeoutError || signal.reason?.name === "TimeoutError"));
      const intentionalCancellation = signal.aborted && !timedOut;
      this.report(intentionalCancellation ? "debug" : "error", "Connector call failed",
        { kind: ref.kind, name: ref.name, method, ...timing(), timeoutMs,
          phase: executionStartedAt === undefined ? "queued" : "running",
          activeCalls: binding.active, queuedCalls: binding.queue.length,
          cancelled: signal.aborted, timedOut }, error);
      throw error;
    } finally { clearTimeout(timer); }
  }

  private async acquire(binding: Binding, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw cancelled(signal);
    if (binding.active < binding.limits.maxConcurrentCalls) { binding.active++; return; }
    if (binding.queue.length >= binding.limits.maxQueuedCalls) throw new Error(`Connector queue is full: ${binding.description.kind}/${binding.description.name}`);
    await new Promise<void>((resolve, reject) => {
      const remove = () => signal.removeEventListener("abort", onAbort);
      const entry = { start: () => { remove(); binding.active++; resolve(); }, cancel: (error: Error) => { remove(); reject(error); } };
      const onAbort = () => { binding.queue = binding.queue.filter(item => item !== entry); entry.cancel(cancelled(signal)); };
      binding.queue.push(entry); signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  private release(binding: Binding) { binding.active--; binding.queue.shift()?.start(); }
  async unregister(ref: ConnectorRef): Promise<void> {
    const binding = this.bindings.get(keyOf(ref));
    if (!binding || binding.description.revision !== ref.revision || binding.description.version !== ref.version) throw new Error(`Connector reference is stale: ${ref.kind}/${ref.name}`);
    this.bindings.delete(keyOf(ref)); binding.abort.abort(new Error("Connector closed"));
    try { await binding.implementation.close?.(); }
    finally { this.report("info", "Connector closed", { kind: ref.kind, name: ref.name }); }
  }
  close(): Promise<void> { return this.closing ??= this.closeAll(); }
  private async closeAll(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const errors: unknown[] = [];
    for (const binding of [...this.bindings.values()].reverse()) {
      try { await this.unregister(binding.description); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Connector shutdown failed");
  }
}
