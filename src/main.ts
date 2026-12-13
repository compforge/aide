import { parseArgs } from "node:util";
import { AgentSessionMode } from "../plugins/personal/execution/session.ts";
import { UsageStore } from "../plugins/personal/observation/usage-store.ts";
import { PiObservations, ObservationConfigSchema } from "../agents/pi/observation.ts";
import type { PiConfig } from "./host/harness/pi/config.ts";
import { ChannelSettings } from "./channel/settings.ts";
import { configPath, loadConfig } from "./config.ts";
import { resolveHarnessConfigs } from "./host/harness/config.ts";
import { homedir } from "node:os";
import { resolve, dirname } from "node:path";
import { enabledLarkApps } from "./channel/config.ts";
import pino from "pino";
import { z } from "zod";
import { requirementTransport } from "../plugins/personal/output/requirements.ts";
import { Connectors } from "../connectors/index.ts";
import { Aide } from "./app.ts";
import { createHarnessAdapter } from "./host/harness/registry.ts";
import { startWeb } from "./host/web/supervisor.ts";
import { processLink } from "./channel/process-link.ts";
import { LarkChannel } from "./channel/lark/index.ts";
import { larkTransport } from "./channel/lark/client.ts";
import { withAsyncFileLock } from "./host/file-lock.ts";

export async function startAide(options: { connectorRegistration?: import("@compforge/aide-connector").ConnectorPackage } = {}): Promise<void> {
const { values } = parseArgs({ options: { "agent-session": { type: "string", default: "continue" } } });
const agentSession = AgentSessionMode.parse(values["agent-session"]);
const environment = Object.freeze({ ...process.env });
const log = pino({ level: environment.LOG_LEVEL ?? "info" });
const traceNativeEvents = environment.AIDE_HARNESS_NATIVE_TRACE === "1";
const home = resolve(environment.AIDE_HOME ?? `${homedir()}/.aide`);
const path = resolve(home, "host");
const host = environment.AIDE_HOST ?? "0.0.0.0";
const port = z.coerce.number().int().min(1).max(65535).parse(environment.AIDE_PORT ?? "7433");
const webUrl = z.url().max(2048).refine(value => { const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash; }, "AIDE_WEB_URL must be an HTTP(S) origin").optional().parse(environment.AIDE_WEB_URL);
const timezone = environment.AIDE_TIMEZONE ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
new Intl.DateTimeFormat("en", { timeZone: timezone });

await withAsyncFileLock(path, async () => {
  const file = configPath(home);
  const config = loadConfig();
  const cwd = resolve(environment.AIDE_CWD ?? process.cwd());
  const resolved = await resolveHarnessConfigs(config, { home, cwd, file, environment, log });
  const observation = new PiObservations(resolve(home, "observations/pi"), ObservationConfigSchema.parse(config.observation ?? {}), log);
  log.info({ observation: ObservationConfigSchema.parse(config.observation ?? {}) }, "Resolved Pi observation policy");
  const connectors = await Connectors.load(config.connectors, { environment, registration: environment.AIDE_CONNECTOR_REGISTRATION ?? options.connectorRegistration, baseDir: dirname(file), log: entry => log[entry.level]({ component: entry.component, ...entry.attributes, ...(entry.error ? { err: entry.error } : {}) }, entry.message) });
  let usageStore: UsageStore | undefined;
  try { usageStore = new UsageStore(resolve(home, "usage.sqlite")); }
  catch (err) { log.warn({ err }, "Usage database unavailable"); }
  const observed = (config: PiConfig): PiConfig => ({ ...config, observation,
    observeEntry: (scope, sessionId, entry, origin) => {
      try { usageStore?.record(scope, sessionId, entry, origin); }
      catch (err) { log.warn({ err, scope, sessionId, entryId: entry.id }, "Could not record model usage"); }
    },
  });
  const harnesses = { ...resolved, chief: observed(resolved.chief), route: observed(resolved.route), weave: observed(resolved.weave),
    task: observed(resolved.task), routine: observed(resolved.routine), pi: resolved.pi && observed(resolved.pi) };
  const sessionConfigs: Record<string, PiConfig | undefined> = { chief: harnesses.chief, route: harnesses.route, weave: harnesses.weave,
    task: harnesses.task, routine: harnesses.routine, pi: harnesses.pi };
  try {
    const transports = new Map(Object.values(config.channels).filter(c => c.enabled).map(c => [c.appId, larkTransport(c, log.child({ appId: c.appId }))]));
    const aide: Aide = new Aide(home, {
      usageStore, agentSession, traceNativeEvents, config, connectors, connectorCatalog: await connectors.list(),
      readSession: (agent, expectedScopeRole, toolCallIds) => {
        // Historical receipts can still reference the retired harness in the same native Pi directory.
        const selected = agent.harness === "gate" ? harnesses.chief : sessionConfigs[agent.harness];
        if (!selected) throw new Error("Session observation is not supported for this Harness");
        return observation.read(cwd, selected, agent.sessionId, expectedScopeRole, toolCallIds);
      },
      cwd, timezone, defaultHarnessConfig: harnesses.defaultHarnessConfig,
      createAdapter: (target, ports) => createHarnessAdapter(target, { ...ports, rootDir: home,
        targetConfig: target.harness === "weave" ? { harness: "weave" } : target.harness === "routine" ? { harness: "routine" } : target.harness === "task" ? { harness: "task" } : target.harness === "route" ? { harness: "route" } : target.harness === "chief" ? { harness: "chief" } : harnesses.defaultHarnessOptions,
        ...(target.harness === "weave" ? { weaveSession: aide.weaveSession(ports.scope, harnesses.weave) } : {}),
        ...(target.harness === "route" ? { routeSession: aide.routeSession(ports.scope, harnesses.route) } : {}),
        ...(target.harness === "pi" ? { piConfig: harnesses.pi } : {}),
        ...(target.harness === "routine" ? { routineSession: aide.routineSession(ports.scope, harnesses.routine) } : {}),
        ...(target.harness === "task" ? { taskSession: aide.taskSession(ports.scope, harnesses.task) } : {}),
        ...(target.harness === "chief" ? { chiefSession: aide.chiefSession(ports.scope, harnesses.chief) } : {}),
      }),
    }, log);
    aide.registerOutputTransport(requirementTransport(aide.outputStore, connectors));
    const bots = Object.entries(config.channels).filter(([, channel]) => channel.enabled).map(([id, channel]) => {
      const channelLog = log.child({ channelId: id, appId: channel.appId });
      const bot = new LarkChannel(home, channel.appId, aide, transports.get(channel.appId)!, channelLog,
        processLink(aide.topics, aide.addresses, ref => aide.privateMeAddress(ref), webUrl));
      return { bot, channelLog };
    });
    let web: Awaited<ReturnType<typeof startWeb>> | undefined;
    try {
      await aide.start();
      web = await startWeb(aide, {
        home, host, port, marks: aide.persons.marks, usage: !!usageStore,
        larkApps: enabledLarkApps(config.channels), fsToken: environment.AIDE_FS_TOKEN,
      }, log, new ChannelSettings(file, config, log));
      for (const { bot, channelLog } of bots)
        void bot.start().catch(() => channelLog.error("Lark channel startup failed; check credentials and network"));
      log.info({ host, port, path, agentSession, traceNativeEvents }, "Aide listening");
      await new Promise<void>((done) => {
        const stop = () => {
          process.off("SIGTERM", stop);
          process.off("SIGINT", stop);
          done();
        };
        process.on("SIGTERM", stop);
        process.on("SIGINT", stop);
      });
    } finally {
      await web?.close();
      const closingBots = Promise.all(bots.map(({ bot }) => bot.close()));
      await aide.close();
      await closingBots;
    }
    log.info("Aide stopped");
  } finally {
    try { usageStore?.close(); }
    finally { await connectors.close(); }
  }
}, 0);

}

if (import.meta.main) await startAide();
