import { invocationPhase } from "../../channel/view.ts";
import { resourceJSON } from "../../resource/value.ts";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { Logger } from "pino";
import type { Resource } from "@compforge/aide-plugin";
import type { InputStatus } from "../../../plugins/personal/input/model.ts";
import type { WebService } from "../../api/service.ts";
import type { ChannelSettings } from "../../channel/settings.ts";
import type { ToHost, ToWeb, WebConfig, WebSnapshot } from "../../protocol/web.ts";
import { webOperations } from "./operations.ts";

function runtime(aide: WebService, defaultAddress = aide.defaultAddress()): WebSnapshot {
  return {
    health: aide.health(), defaultAddress,
    // @spec Keep the Host retention window for lazy message reads. Process evidence stays on Host.
    // @case tests/web-progress.test.ts
    invocations: aide.invocations().map(item => {
      const { executionId, invocationId, topicId, inputIds, resourceRef, harnessName } = item;
      return { executionId, invocationId, topicId, inputIds, resourceRef, harnessName, phase: invocationPhase(item) };
    }),
    approvals: aide.runtime.executions.approvals().map(item => item.request).filter(item => item.status === "pending"),
  };
}

/** @spec IPC hints follow committed writes. A child restart always starts from current facts.
 * @why A delayed result from an exited child must never settle the next child's request with the same ID.
 * @link docs/channel/web.md#进程边界
 * @case tests/web-process.test.ts
 */
export async function startWeb(aide: WebService, config: WebConfig, log: Logger, settings?: ChannelSettings) {
  const execute = webOperations(aide, log, settings);
  const storage = aide.topics.resources.storage;
  let child: Bun.Subprocess | undefined;
  let closing = false, failures = 0, port = config.port;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let dispose = () => {};

  function restart() {
    if (closing || retry) return;
    const delayMs = Math.min(30_000, 500 * 2 ** failures++);
    log.warn({ delayMs }, "Restarting Web process");
    retry = setTimeout(() => {
      retry = undefined;
      launch().catch(err => { log.error({ err }, "Web restart failed"); restart(); });
    }, delayMs);
  }

  async function launch() {
    const ready = Promise.withResolvers<void>();
    let listening = false;
    const started = performance.now();
    let previous = runtime(aide);
    let addressChanged = false;
    const worker = Bun.spawn([process.execPath, fileURLToPath(new URL("../../api/process.ts", import.meta.url))], {
      stdin: "ignore", stdout: "inherit", stderr: "inherit",
      env: { LOG_LEVEL: log.level, AIDE_REVISION: process.env.AIDE_REVISION, TZ: process.env.TZ },
      ipc(message: ToHost) {
        if (child !== worker || closing) return;
        if (message.type === "ready") {
          listening = true;
          port = message.port;
          log.info({ webPid: worker.pid, port }, "Web process listening");
          ready.resolve();
        } else if (message.type === "request") {
          void execute(message.request).then(result => {
            if (message.request.method === "POST") {
              if (message.request.path === "/channels/config") addressChanged = true;
              publish();
            }
            send({ type: "result", id: message.id, result: { ...result, value: resourceJSON(result.value) } });
          }).catch(err => {
            log.error({ err, path: message.request.path }, "Web operation dispatch failed");
            send({ type: "result", id: message.id, result: { status: 500, value: { error: "Host operation failed" } } });
          });
        }
      },
      onDisconnect() { if (child === worker) worker.kill(); },
      onExit(_, code, signal, error) {
        if (child !== worker) return;
        child = undefined;
        dispose();
        if (!listening) ready.reject(error ?? new Error(`Web exited during startup: ${code ?? signal}`));
        if (closing || !listening) return;
        log.error({ code, signal, webPid: worker.pid, err: error }, "Web process exited");
        if (performance.now() - started > 60_000) failures = 0;
        restart();
      },
    });
    child = worker;
    function send(message: ToWeb) {
      if (closing || child !== worker) return;
      try { worker.send(message); }
      catch (err) { log.error({ err, type: message.type }, "Web IPC failed"); worker.kill(); }
    }
    function publish() {
      if (closing || child !== worker) return;
      try {
        const snapshot = runtime(aide, addressChanged ? aide.defaultAddress() : previous.defaultAddress);
        addressChanged = false;
        if (!isDeepStrictEqual(previous, snapshot)) {
          previous = snapshot;
          send({ type: "runtime", snapshot });
        }
        return true;
      } catch (err) {
        log.error({ err }, "Web runtime snapshot failed");
        return false;
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const dependencies = new Set<string>();
    let all = false;
    function schedule() {
      timer ??= setTimeout(() => {
        timer = undefined;
        publish();
        if (all || dependencies.size) send({ type: "invalidate", uids: all ? undefined : [...dependencies] });
        all = false;
        dependencies.clear();
      }, 75);
    }
    function change(scope: string, resource: Resource<unknown, unknown>, old?: Resource<unknown, unknown>) {
      if (scope !== "personal") return;
      if (resource.kind === "Input") {
        for (const input of [resource, old] as (Resource<unknown, InputStatus> | undefined)[]) {
          if (input?.status.topic) dependencies.add(input.status.topic.uid);
          if (input?.status.initialTopic) dependencies.add(input.status.initialTopic.uid);
        }
      } else if (resource.kind === "Stream") {
        dependencies.add(resource.metadata.uid);
      } else if (resource.kind === "Address") {
        addressChanged = true;
      } else if (resource.kind === "Topic" || resource.kind === "Output") {
        // Moves, invitations and linked Outputs can change scope across several conversations.
        all = true;
      } else return;
      schedule();
    }
    const unsubscribe = [storage.subscribeWrites(change), storage.subscribe(change), aide.subscribe(schedule)];
    const heartbeat = setInterval(() => { if (publish()) send({ type: "heartbeat" }); }, 1000);
    const timeout = setTimeout(() => { if (!listening) worker.kill("SIGKILL"); }, 30_000);
    dispose = () => {
      clearTimeout(timer);
      clearTimeout(timeout);
      clearInterval(heartbeat);
      for (const stop of unsubscribe) stop();
    };
    send({ type: "start", config: { ...config, port }, snapshot: previous });
    await ready.promise;
    clearTimeout(timeout);
  }

  await launch();
  return {
    get pid() { return child?.pid; },
    get port() { return port; },
    async close() {
      closing = true;
      clearTimeout(retry);
      dispose();
      const current = child;
      if (!current) return;
      current.kill();
      const timeout = setTimeout(() => current.kill("SIGKILL"), 3000);
      await current.exited;
      clearTimeout(timeout);
    },
  };
}
