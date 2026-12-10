import { resourceJSON } from "../../../resource/value.ts";
import { hostOperation, type HostOperation } from "../../../protocol/ipc.ts";
import type { RuntimeScope } from "../../../protocol/runtime.ts";
import type { ConnectorClient } from "@compforge/aide-plugin";
import { dispatchConnector, emptyConnectors } from "../../../connector/client.ts";
import { AsyncResource } from "node:async_hooks";
import { fileURLToPath } from "node:url";

import type { PluginDataDirectories, PluginInstance, ResourceClient } from "@compforge/aide-plugin";
import type { PluginLogRecord } from "../../../protocol/ipc.ts";
import type {
  ExecutionScope,
  VerbRequest,
  VerbResponse,
} from "../../../protocol/verbs.ts";

import {
  type ActivationResult,
  type ChildCall,
  type ChildMessage,
  type ChildReply,
  type HostRequest,
  type ParentCall,
  type ParentReply,
  type PluginPackageEntry,
  type RunnerRequest,
  restoredError,
  serializedError,
} from "../../../protocol/ipc.ts";

interface PendingCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly request: RunnerRequest;
  timeout?: ReturnType<typeof setTimeout>;
}

interface ExecutionCall {
  readonly callId: number;
  readonly asyncResource: AsyncResource;
  blockers: number;
}

interface ControllerExecution {
  scope: ExecutionScope;
  startedAt: number;
  armedAt: number;
  budgetRemainingMs: number;
  budgetStartedAt: number;
  timer?: ReturnType<typeof setTimeout>;
  blockers: number;
  pending: Map<number, { operation: HostOperation; startedAt: number }>;
  completed: number;
  operations: Record<string, { count: number; totalMs: number; maxMs: number }>;
  lastCompleted?: { operation: HostOperation; elapsedMs: number; finishedAt: number };
}

export interface PluginRunnerCallbacks {
  readonly controllerRequest?: (request: Extract<HostRequest, { method: "controller.scan" | "controller.begin" | "controller.finish" | "controller.schedule" }>) => Promise<unknown>;
  readonly connectors?: ConnectorClient;
  readonly resources: ResourceClient;
  readonly printers: Pick<import("@compforge/aide-plugin").PluginPrinters, "describe" | "summarize">;
  readonly invokeVerb: (
    context: ExecutionScope,
    request: VerbRequest,
  ) => Promise<VerbResponse>;
  readonly onLog: (record: PluginLogRecord) => void;
  readonly onOutput?: (
    stream: "stdout" | "stderr",
    output: string,
  ) => void;
  readonly onFailure?: (error: Error) => void;
}

const RUNNER_CLOSE_GRACE_MS = 2_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_LINE_CHARS = 8 * 1024;

export interface PluginRunnerClientOptions extends PluginRunnerCallbacks {
  readonly requestTimeoutMs?: number;
  readonly controllerBudgetMs?: number;
}

/**
 * One PluginBinding's child-process client. Third-party code and synchronous
 * subprocess calls cannot occupy Aide's event loop.
 *
 * @rule Exclude a pending host-side Plugin verb from the generic Runner watchdog because the verb owns that wait's timeout; re-arm the watchdog after the host reply.
 * @rule Restore the host async causal scope by executionId before handling a Runner verb callback.
 */
export class PluginRunnerClient {
  private readonly controllerTimers = new Map<string, ControllerExecution>();

  private readonly child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  private readonly callbacks: PluginRunnerCallbacks;
  private readonly requestTimeoutMs: number;
  private readonly controllerBudgetMs: number;
  private readonly pending = new Map<number, PendingCall>();
  private readonly executionCalls = new Map<string, ExecutionCall>();
  private nextCallId = 1;
  private closing = false;
  private failed?: Error;

  constructor(options: PluginRunnerClientOptions) {
    this.callbacks = options;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(this.requestTimeoutMs) ||
      this.requestTimeoutMs < 1
    ) {
      throw new Error("Plugin Runner request timeout must be a positive integer");
    }
    this.controllerBudgetMs = options.controllerBudgetMs ?? this.requestTimeoutMs * 10;
    if (!Number.isSafeInteger(this.controllerBudgetMs) || this.controllerBudgetMs < this.requestTimeoutMs)
      throw new Error("Controller execution budget must be at least the Runner request timeout");
    this.child = Bun.spawn(
      [
        process.execPath,
        fileURLToPath(new URL("../../../runner/process.ts", import.meta.url)),
      ],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        ipc: (message) => {
          this.handleMessage(message);
        },
        onDisconnect: () => {
          if (!this.closing) {
            this.fail(new Error("Plugin Runner IPC disconnected"));
          }
        },
        onExit: (_child, exitCode, signalCode, error) => {
          if (this.closing) return;
          this.fail(
            error ??
              new Error(
                `Plugin Runner exited unexpectedly: ${
                  signalCode ?? exitCode
                }`,
              ),
          );
        },
      },
    );
    void this.captureOutput("stdout", this.child.stdout);
    void this.captureOutput("stderr", this.child.stderr);
  }

  private async captureOutput(
    stream: "stdout" | "stderr",
    readable: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const reader = readable.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline < 0) break;
          this.emitOutput(stream, buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
        }
        if (buffer.length > MAX_OUTPUT_LINE_CHARS) {
          this.emitOutput(stream, buffer);
          buffer = "";
        }
      }
      buffer += decoder.decode();
      this.emitOutput(stream, buffer);
    } catch {
      // Process termination can close the stream while the reader is pending.
    } finally {
      reader.releaseLock();
    }
  }

  private emitOutput(stream: "stdout" | "stderr", output: string): void {
    const text = output.trim();
    if (!text) return;
    try {
      this.callbacks.onOutput?.(
        stream,
        text.slice(0, MAX_OUTPUT_LINE_CHARS),
      );
    } catch {
      // Runtime output is diagnostic-only.
    }
  }

  async activate(
    entry: PluginPackageEntry,
    instance: PluginInstance,
    runtime: RuntimeScope,
    dataDirs: PluginDataDirectories,
  ): Promise<ActivationResult> {
    return await this.call({
      method: "activate",
      entry,
      instance: { pluginInstanceId: instance.pluginInstanceId, pluginId: instance.pluginId, marketplace: instance.marketplace, packageVersion: instance.packageVersion, enabled: instance.enabled, config: instance.config, createdAt: instance.createdAt, updatedAt: instance.updatedAt },
      runtime,
      dataDirs,
    }) as ActivationResult;
  }

  async invoke<T>(
    handlerId: string,
    ...args: readonly unknown[]
  ): Promise<T> {
    return await this.call({
      method: "invoke",
      handlerId,
      args,
    }) as T;
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    try {
      if (!this.failed && this.child.exitCode === null) {
        await Promise.race([
          this.send({ method: "close" }),
          new Promise<void>((resolve) =>
            setTimeout(resolve, RUNNER_CLOSE_GRACE_MS)
          ),
        ]);
      }
    } finally {
    for (const id of this.controllerTimers.keys()) this.clearControllerTimeout(id);
      if (this.child.exitCode === null) this.child.kill();
      this.child.disconnect();
      this.fail(new Error("Plugin Runner is closed"));
    }
  }

  private call(request: RunnerRequest): Promise<unknown> {
    if (this.closing) {
      return Promise.reject(
        this.failed ?? new Error("Plugin Runner is closing"),
      );
    }
    return this.send(request);
  }

  private send(request: RunnerRequest): Promise<unknown> {
    if (this.failed) return Promise.reject(this.failed);
    const callId = this.nextCallId++;
    return new Promise((resolve, reject) => {
      const pending: PendingCall = { resolve, reject, request };
      this.pending.set(callId, pending);
      const executionId = this.executionId(request);
      if (executionId) {
        this.executionCalls.set(executionId, {
          callId,
          asyncResource: new AsyncResource("PluginRunnerExecution", {
            requireManualDestroy: true,
          }),
          blockers: 0,
        });
      }
      this.armCallTimeout(callId, pending);
      try {
        this.child.send(resourceJSON({
          kind: "parent-call",
          callId,
          request,
        } satisfies ParentCall));
      } catch (error) {
        if (pending.timeout) clearTimeout(pending.timeout);
        this.pending.delete(callId);
        if (executionId) this.deleteExecutionCall(executionId);
        reject(error);
      }
    });
  }

  private handleMessage(message: unknown): void {
    if (
      !message ||
      typeof message !== "object" ||
      !("kind" in message) ||
      typeof message.kind !== "string"
    ) {
      this.fail(new Error("Plugin Runner sent an invalid IPC message"), true);
      return;
    }
    const childMessage = message as ChildMessage;
    if (childMessage.kind === "child-reply") {
      this.handleReply(childMessage);
      return;
    }
    if (childMessage.kind === "child-call") {
      void this.handleChildCall(childMessage);
      return;
    }
    if (childMessage.kind === "log") {
      this.callbacks.onLog(childMessage.record);
      return;
    }
    this.fail(
      new Error(`Plugin Runner sent an unknown IPC message: ${message.kind}`),
      true,
    );
  }

  private handleReply(reply: ChildReply): void {
    const pending = this.pending.get(reply.callId);
    if (!pending) return;
    this.pending.delete(reply.callId);
    if (pending.timeout) clearTimeout(pending.timeout);
    const executionId = this.executionId(pending.request);
    if (executionId) this.deleteExecutionCall(executionId);
    if (reply.ok) pending.resolve(reply.value);
    else pending.reject(restoredError(reply.error));
  }

  private async handleChildCall(call: ChildCall): Promise<void> {
    const executionId = call.request.method === "verb.invoke" ? call.request.context.executionId
      : call.request.method === "controller.finish" ? call.request.scope.executionId : call.executionId;
    const diagnostic = executionId ? this.controllerTimers.get(executionId) : undefined;
    const operation = hostOperation(call.request), startedAt = performance.now();
    diagnostic?.pending.set(call.callId, { operation, startedAt });
    let resultCount: number | undefined;
    let outcome = "success";
    const resumeTimeout = call.request.method === "verb.invoke"
      ? this.pauseControllerTimeout(call.request.context.executionId) ?? this.pauseExecutionTimeout(call.request.context.executionId)
      : undefined;
    try {
      const execution = call.request.method === "verb.invoke"
        ? this.executionCalls.get(call.request.context.executionId)
        : undefined;
      // IPC callbacks live outside the invocation's async chain. The execution ID
      // selects the host scope captured when that Runner invocation was sent.
      const value = await (execution
        ? execution.asyncResource.runInAsyncScope(
          () => this.handleHostRequest(call.request),
        )
        : this.handleHostRequest(call.request));
      if (Array.isArray(value)) resultCount = value.length;
      this.replyToChild({
        kind: "parent-reply",
        callId: call.callId,
        hostElapsedMs: Math.round(performance.now() - startedAt),
        ok: true,
        value,
      } satisfies ParentReply);
    } catch (error) {
      outcome = "failure";
      this.replyToChild({
        kind: "parent-reply",
        callId: call.callId,
        hostElapsedMs: Math.round(performance.now() - startedAt),
        ok: false,
        error: serializedError(error),
      } satisfies ParentReply);
    } finally {
      const elapsedMs = Math.round(performance.now() - startedAt);
      if (diagnostic) {
        diagnostic.pending.delete(call.callId);
        diagnostic.completed++;
        const stats = diagnostic.operations[operation.method] ??= { count: 0, totalMs: 0, maxMs: 0 };
        stats.count++; stats.totalMs += elapsedMs; stats.maxMs = Math.max(stats.maxMs, elapsedMs);
        diagnostic.lastCompleted = { operation, elapsedMs, finishedAt: performance.now() };
        if (outcome === "success" && this.controllerTimers.get(executionId!) === diagnostic) this.armControllerTimeout(executionId!);
      }
      if (call.request.method !== "verb.invoke" && elapsedMs >= 1000) {
        this.diagnosticLog("warn", "Plugin Runner Host operation slow", {
          executionId: executionId ?? null, ...operation, elapsedMs, outcome, resultCount: resultCount ?? null,
        });
      }
      resumeTimeout?.();
    }
  }

  private diagnosticLog(level: "warn" | "error", message: string, attributes: NonNullable<PluginLogRecord["context"]>["attributes"]): void {
    try { this.callbacks.onLog({ level, message, context: { component: "runner", attributes } }); }
    catch { /* Diagnostics cannot change execution or failure semantics. */ }
  }

  private replyToChild(reply: ParentReply): void {
    if (this.closing || this.failed || this.child.exitCode !== null) return;
    try {
      this.child.send(resourceJSON(reply));
    } catch (error) {
      if (this.closing || this.failed) return;
      this.fail(
        error instanceof Error ? error : new Error(String(error)),
        true,
      );
    }
  }

  request(request: RunnerRequest): Promise<unknown> { return this.call(request); }

  private async handleHostRequest(request: HostRequest): Promise<unknown> {
    switch (request.method) {
      case "controller.scan":
      case "controller.begin":
      case "controller.finish":
      case "controller.schedule": {
        if (!this.callbacks.controllerRequest || this.failed || this.closing) throw new Error("Controller runtime is unavailable");
        try {
          const result = await this.callbacks.controllerRequest(request);
          if (request.method === "controller.begin" && result) {
            const { scope } = result as { scope: ExecutionScope };
            this.controllerTimers.set(scope.executionId, { scope, startedAt: performance.now(), armedAt: performance.now(), budgetStartedAt: performance.now(), budgetRemainingMs: this.controllerBudgetMs, blockers: 0, pending: new Map(), completed: 0, operations: {} });
            this.armControllerTimeout(scope.executionId);
          }
          return result;
        } finally {
          if (request.method === "controller.finish") this.clearControllerTimeout(request.scope.executionId);
        }
      }

      case "connector.request":
        if (this.failed || this.closing) throw new Error("Plugin Runner is no longer active");
        return dispatchConnector(this.callbacks.connectors ?? emptyConnectors, request.request);
      case "verb.invoke":
        return await this.callbacks.invokeVerb(
          request.context,
          request.request,
        );
      case "printer.describe":
        return await this.callbacks.printers.describe(request.resource);
      case "printer.summarize":
        return await this.callbacks.printers.summarize(request.resource);
      case "resource.commit":
        return await this.callbacks.resources.commit(request.writes);
      case "resource.replace":
        return await this.callbacks.resources.replace(request.resource, request.spec, request.status);
      case "resource.get":
        return await this.callbacks.resources.get(request.ref);
      case "resource.countByIndex":
        return await this.callbacks.resources.countByIndex(request.type, request.options);
      case "resource.page":
        return await this.callbacks.resources.page(request.type, request.options);
      case "resource.list":
        return await this.callbacks.resources.list(
          request.type,
          request.options,
        );
      case "resource.create":
        return await this.callbacks.resources.create(
          request.type,
          request.init,
        );
      case "resource.delete":
        await this.callbacks.resources.delete(
          request.type,
          request.name,
          request.namespace, request.preconditions,
        );
        return undefined;
      case "resource.patch":
        return await this.callbacks.resources.patch(
          request.resource,
          request.patch, request.options,
        );
      case "resource.patchMetadata":
        return await this.callbacks.resources.patchMetadata(
          request.resource,
          request.patch,
        );
      case "resource.patchStatus":
        return await this.callbacks.resources.patchStatus(
          request.resource,
          request.patch, request.options,
        );

    }
  }

  private fail(error: Error, terminate = false): void {
    if (this.failed) return;
    this.failed = error;
    for (const pending of this.pending.values()) {
      if (pending.timeout) clearTimeout(pending.timeout);
      pending.reject(this.failed);
    }
    this.pending.clear();
    for (const execution of this.executionCalls.values()) {
      execution.asyncResource.emitDestroy();
    }
    this.executionCalls.clear();
    for (const id of this.controllerTimers.keys()) this.clearControllerTimeout(id);
    if (!this.closing) {
      try {
        this.callbacks.onFailure?.(this.failed);
      } catch {
        // A lifecycle observer cannot change Runner failure semantics.
      }
    }
    if (terminate && this.child.exitCode === null) {
      this.child.kill("SIGKILL");
      this.child.disconnect();
    }
  }

  private executionId(request: RunnerRequest): string | undefined {
    if (request.method !== "invoke") return;
    for (let index = request.args.length - 1; index >= 0; index -= 1) {
      const scope = request.args[index];
      if (
        scope &&
        typeof scope === "object" &&
        "executionId" in scope &&
        typeof scope.executionId === "string"
      ) {
        return scope.executionId;
      }
    }
    return undefined;
  }

  private deleteExecutionCall(executionId: string): void {
    const execution = this.executionCalls.get(executionId);
    if (!execution) return;
    this.executionCalls.delete(executionId);
    execution.asyncResource.emitDestroy();
  }

  private clearControllerTimeout(id: string): void {
    const execution = this.controllerTimers.get(id);
    if (execution?.timer) clearTimeout(execution.timer);
    this.controllerTimers.delete(id);
  }
  /** @spec Successful Host calls renew the idle watchdog; a separate active budget bounds busy loops.
   * @spec Verb waits pause both clocks because each verb owns its timeout.
   * @spec Capture bounded, payload-free Host operation evidence before terminating a timed-out Controller.
   * @case aide/tests/runner-diagnostics.test.ts
   * @link docs/deployment.md#controller-超时诊断
   */
  private armControllerTimeout(id: string): void {
    const execution = this.controllerTimers.get(id);
    if (!execution || execution.blockers || this.closing || this.failed) return;
    if (execution.timer) clearTimeout(execution.timer);
    execution.armedAt = performance.now();
    const budgetMs = execution.budgetRemainingMs - (execution.armedAt - execution.budgetStartedAt);
    const reason = budgetMs <= this.requestTimeoutMs ? "budget" : "idle";
    execution.timer = setTimeout(() => {
      const now = performance.now();
      this.diagnosticLog("error", "Plugin Runner Controller execution timed out", {
        executionId: id, timeoutReason: reason, controllerBudgetMs: this.controllerBudgetMs, controllerName: execution.scope.controllerName ?? "default",
        resourceKind: execution.scope.resourceRef?.kind ?? null, resourceName: execution.scope.resourceRef?.name ?? null,
        resourceUid: execution.scope.resourceRef?.uid ?? null,
        elapsedMs: Math.round(now - execution.startedAt), watchdogElapsedMs: Math.round(now - execution.armedAt),
        pendingHostCallCount: execution.pending.size,
        pendingHostCalls: [...execution.pending.values()].slice(0, 8).map(call => ({ ...call.operation, elapsedMs: Math.round(now - call.startedAt) })),
        completedHostCalls: execution.completed, operations: execution.operations,
        lastCompletedHostCall: execution.lastCompleted ? { ...execution.lastCompleted.operation, elapsedMs: execution.lastCompleted.elapsedMs,
          finishedAgoMs: Math.round(now - execution.lastCompleted.finishedAt) } : null,
      });
      this.fail(new Error(`Plugin Runner Controller execution ${id} timed out (${reason})`), true);
    }, Math.max(0, Math.min(this.requestTimeoutMs, budgetMs)));
    execution.timer.unref?.();
  }
  private pauseControllerTimeout(id: string): (() => void) | undefined {
    const execution = this.controllerTimers.get(id);
    if (!execution) return;
    if (execution.blockers++ === 0) execution.budgetRemainingMs -= performance.now() - execution.budgetStartedAt;
    if (execution.timer) clearTimeout(execution.timer);
    execution.timer = undefined;
    return () => {
      if (--execution.blockers === 0) execution.budgetStartedAt = performance.now();
      if (this.controllerTimers.get(id) === execution) this.armControllerTimeout(id);
    };
  }

  private armCallTimeout(callId: number, pending: PendingCall): void {
    if (pending.request.method === "controller.enqueue" || pending.request.method === "controllers.settled") return;
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.timeout = setTimeout(() => {
      if (!this.pending.has(callId)) return;
      this.fail(
        new Error(
          `Plugin Runner ${pending.request.method} timed out after ${this.requestTimeoutMs}ms`,
        ),
        true,
      );
    }, this.requestTimeoutMs);
  }

  /** A verb owns its timeout, so the outer Runner watchdog pauses while it waits. */
  private pauseExecutionTimeout(executionId: string): (() => void) | undefined {
    const execution = this.executionCalls.get(executionId);
    const pending = execution
      ? this.pending.get(execution.callId)
      : undefined;
    if (!execution || !pending) return;
    execution.blockers += 1;
    if (execution.blockers === 1 && pending.timeout) {
      clearTimeout(pending.timeout);
      pending.timeout = undefined;
    }
    return () => {
      const current = this.executionCalls.get(executionId);
      const active = current ? this.pending.get(current.callId) : undefined;
      if (!current || !active) return;
      current.blockers -= 1;
      if (current.blockers === 0) this.armCallTimeout(current.callId, active);
    };
  }
}
