import pino from "pino";
import { once } from "node:events";
import type { ToHost, ToWeb, WebRequest, WebResult } from "../protocol/web.ts";
import { webServer } from "./server.ts";
import { openQueries } from "./queries.ts";

const log = pino({ level: process.env.LOG_LEVEL ?? "info" }).child({ component: "web" });
const pending = new Map<number, (result: WebResult) => void>();
const listeners = new Set<(uids?: readonly string[]) => void>();
let next = 0;
let lastHeartbeat = performance.now();
let server: ReturnType<typeof webServer> | undefined;

function send(message: ToHost) {
  if (!process.send) throw new Error("Host IPC unavailable");
  process.send(message);
}

/** @spec A timeout does not cancel a dispatched command. Never replay it automatically.
 * @link docs/channel/web.md#进程边界
 */
function call(request: WebRequest): Promise<WebResult> {
  if (pending.size >= 128) return Promise.resolve({ status: 503, value: { error: "Host 忙，请稍后再试。" } });
  const id = ++next;
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pending.delete(id);
      log.warn({ id, path: request.path }, "Host response timed out");
      resolve({ status: 504, value: { error: request.method === "POST" ? "操作结果未确认，请刷新核对。" : "Host 查询超时。" } });
    }, 15_000);
    pending.set(id, result => { clearTimeout(timer); resolve(result); });
    send({ type: "request", id, request });
  });
}

function stop() {
  server?.close();
  server?.closeAllConnections();
  process.exit(0);
}

process.on("disconnect", stop);
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
async function start({ config, snapshot }: Extract<ToWeb, { type: "start" }>) {
  const aide = openQueries(config, log, {
    defaultAddress: () => snapshot.defaultAddress,
    invocations: () => snapshot.invocations,
    approvals: () => snapshot.approvals,
    health: () => performance.now() - lastHeartbeat < 5000 ? snapshot.health
      : { status: "unavailable", unavailablePlugins: snapshot.health.unavailablePlugins },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  });
  process.on("message", (message: ToWeb) => {
    if (message.type === "result") {
      pending.get(message.id)?.(message.result);
      pending.delete(message.id);
    } else if (message.type === "heartbeat") lastHeartbeat = performance.now();
    else if (message.type === "runtime") {
      snapshot = message.snapshot;
      for (const listener of listeners) listener();
    } else if (message.type === "invalidate") {
      for (const listener of listeners) listener(message.uids);
    }
  });
  server = webServer(aide, log, call, config.fsToken);
  server.listen(config.port, config.host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing Web port");
  send({ type: "ready", port: address.port });
}
process.once("message", (message: ToWeb) => {
  if (message.type !== "start") throw new Error("Expected Web startup snapshot");
  void start(message).catch(err => { log.error({ err }, "Web startup failed"); process.exit(1); });
});
