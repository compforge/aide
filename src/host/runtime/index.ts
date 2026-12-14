import { resolve } from "node:path";
import { ExecutionService, type ExecutionOptions } from "./execution.ts";
import { Manager, type ManagerOptions } from "../plugin/manager.ts";
import { createReconcileSnapshot } from "../plugin/reconcile-snapshot.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { RuntimeLogger } from "../logging.ts";
import type { ResourceType } from "@compforge/aide-plugin";
import { PluginInstanceStore } from "../plugin/instance.ts";

/**
 * @spec One application runtime owns plugin activation and resource scheduling, independent of topics.
 * @spec Harness is an optional capability; resource-only startup never opens its execution history.
 * @case tests/runtime.test.ts
 * @why Resource ownership and scheduling must not depend on the native session storage layout.
 * @link docs/harness/README.md
 */
export class ApplicationRuntime {
  private readonly logger: RuntimeLogger;
  private readonly executionService?: ExecutionService;
  get executions(): ExecutionService {
    if (!this.executionService) throw new Error("Harness execution is not configured");
    return this.executionService;
  }
  readonly plugins: Manager;
  private closing?: Promise<void>;
  private loopTimer?: ReturnType<typeof setInterval>;
  readonly harnesses: { id: string; harness: string; model?: string; effort?: string }[];
  constructor(home: string, options: {
    cwd: string;
    instances: readonly {
      pluginInstanceId: string;
      pluginId: string;
      packageVersion: string;
      marketplace?: string;
      config: Record<string, unknown>;
    }[];
    /** Optional capability; resource-only plugins need no adapter or execution storage. */
    harness?: Omit<ExecutionOptions, "resolveHarness" | "hooks"> & {
      harnesses: { id: string; harness: string; model?: string; effort?: string }[];
      defaultHarness?: string;
    };
    plugins: Omit<ManagerOptions, "instances" | "resourceHome" | "harness" | "snapshot" | "harnesses">;
  }) {
    mkdirSync(home, { recursive: true });
    this.logger = new RuntimeLogger(join(home, "runtime.log"), "runtime");
    this.harnesses = (options.harness?.harnesses ?? []).map((target) => ({ ...target }));
    try {
      if (options.harness) this.executionService = new ExecutionService(home, { ...options.harness, cwd: options.cwd,
        defaultHarness: options.harness.defaultHarness,
        resolveHarness: id => this.harnesses.find(target => target.id === id),
        hooks: {
          has: stage => this.plugins?.hasHook(stage) ?? false,
          inline: (stage, subject) => this.plugins?.inlineHook(stage, subject) ?? Promise.resolve(),
          defer: (stage, subject) => this.plugins?.deferHook(stage, subject),
        },
      });
    } catch (error) {
      void this.logger.close().catch(() => {});
      throw error;
    }
    try {
      const instances = new PluginInstanceStore({ home });
      for (const declaration of options.instances) {
        if (!instances.list().some((i) => i.pluginInstanceId === declaration.pluginInstanceId)) {
          instances.create(declaration);
        }
        instances.replaceConfig(declaration.pluginInstanceId, declaration.config);
      }
      const cwd = resolve(options.cwd);
      this.plugins = new Manager({ ...options.plugins, instances, resourceHome: home, harness: this.executionService,
        log: options.plugins.log ?? (entry => this.logger.log(entry)),
        snapshot: () => createReconcileSnapshot({ cwd, harnesses: this.harnesses }),
      });
    } catch (error) {
      // Startup has no admitted plugin work. Cleanup must release the execution
      // even when Manager validation fails, without hiding the original error.
      void (this.executionService?.close() ?? Promise.resolve()).finally(() => this.logger.close()).catch(() => {});
      throw error;
    }
  }
  enqueue(pluginInstanceId: string, type: ResourceType, name: string): Promise<void> {
    return this.plugins.enqueue({ pluginInstanceId, namespace: "v1",
      resourceApiVersion: type.apiVersion, resourceKind: type.kind, resourceId: name });
  }

  subscribe(listener: () => void) { return this.executionService?.subscribe(listener) ?? (() => {}); }
  start() {
    if (!this.loopTimer && !this.closing) {
      // @why RPC handler timing starts only when the Host can dispatch the request.
      const intervalMs = 250;
      let previous = performance.now();
      this.loopTimer = setInterval(() => {
        const now = performance.now();
        const delayMs = Math.round(now - previous - intervalMs);
        previous = now;
        if (delayMs >= 1000) this.logger.log({ level: "warn", source: "aide", component: "host",
          message: "Host event loop delayed", attributes: { delayMs, intervalMs } });
      }, intervalMs);
      this.loopTimer.unref();
    }
    return this.plugins.start();
  }
  close(): Promise<void> {
    return this.closing ??= (async () => {
      clearInterval(this.loopTimer);
      const results = [];
      // Stop resource owners before closing the capability they may still be awaiting.
      for (const close of [() => this.plugins.close(), () => this.executionService?.close(), () => this.logger.close()]) {
        try { await close(); } catch (reason) { results.push({ status: "rejected" as const, reason }); }
      }
      const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (errors.length) throw new AggregateError(errors, "Could not close application runtime");
    })();
  }
}
