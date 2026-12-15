import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { parsePersonalConfig } from "../plugins/personal/config.ts";
import { Aide } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { emptyConnectors } from "../src/connector/client.ts";
const workCatalog = (me?: { userKey: string }) => [{ kind: "requirement", version: "v1", name: "work", revision: "fixture", methods: ["list", "identity"], metadata: { ...(me ? { me } : {}) } }];
import { fakeOptions } from "./fake-harness.ts";

const agent = { async execute(): Promise<never> { throw new Error("Unexpected work"); } };

test("Personal sources use one strict namespace, explicit scopes and no Lark kinds", () => {
  assert.deepEqual(parsePersonalConfig(), { topic: undefined, note: { maxChars: 4000, summaryMaxChars: 1500 }, sources: { requirements: [], repositories: [], pullRequests: [] } });
  const policy = parsePersonalConfig({ sources: { lark: {}, environments: { targets: [] }, requirements: [] } });
  assert.equal(policy.sources.lark!.intervalMs, 60_000);
  assert.deepEqual(policy.sources.environments!.targets, []);
  for (const config of [
    { messages: {} }, { watches: [] }, { source: {} },
    { sources: null }, { sources: { lrak: {} } }, { sources: { lark: { kinds: [] } } },
    { sources: { environments: {} } },
    { sources: { environments: { targets: [{ environment: "dev", namespaces: [] }] } } },
    { sources: { requirements: [{ id: "mine", source: "work", userKeys: [] }] } },
  ]) assert.throws(() => parsePersonalConfig(config), /Invalid Personal config/);
  assert.throws(() => parsePersonalConfig({ sources: { lark: { intervalMs: "SECRET_SENTINEL" } } }),
    (error: unknown) => error instanceof Error && error.message.includes("sources.lark.intervalMs") && !error.message.includes("SECRET_SENTINEL"));
});

test("Output attempt limits use defaults and reject invalid configuration", () => {
  assert.equal(parsePersonalConfig({ output: {} }).output!.maxAttempts, 5);
  assert.equal(parsePersonalConfig({ output: { maxAttempts: 1 } }).output!.maxAttempts, 1);
  assert.equal(parsePersonalConfig({ output: { maxAttempts: 12 } }).output!.maxAttempts, 12);
  for (const maxAttempts of [-1, 0, 1.5, "5", null]) assert.throws(() => parsePersonalConfig({ output: { maxAttempts } }), /output.maxAttempts/);
});

test("Startup rejects Source references without matching Connectors before opening Sessions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aide-source-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configFile = join(root, "config.yaml");
  for (const sources of [
    { lark: {} },
    { pullRequests: [{ id: "mine", forge: "missing", author: "me" }] },
    { environments: { targets: [{ environment: "missing", namespaces: ["app"] }] } },
    { requirements: [{ id: "mine", source: "missing", userKeys: ["me"] }] },
  ]) {
    writeFileSync(configFile, JSON.stringify({ plugins: { personal: { sources } } }));
    assert.throws(() => new Aide(root, { ...fakeOptions(agent, root), config: loadConfig(configFile) }, pino({ level: "silent" })),
      /connectors.lark|unknown connector/);
  }
});

test("Only configured sources poll; removing policies stops restored observers while Connector reads remain available", { timeout: 20_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aide-source-lifecycle-"));
  const configFile = join(root, "config.yaml");
  const declarations = { environments: { kind: "environment", version: "v1", config: { dev: { kind: "kubernetes", kubeconfig: "unused" } } },
    lark: { kind: "messages", version: "v1", config: { appId: "cli_app", userId: "ou_me", me: [{ appId: "cli_app", openId: "ou_me" }] } },
    work: { kind: "requirement", version: "v1", config: { provider: "tracker", projectKey: "p" } } };
  const person = { identities: [{ provider: "lark", scope: "cli_app", id: "ou_me" }] };
  const sources = { environments: { targets: [{ environment: "dev", namespaces: ["app"] }] }, lark: {},
    requirements: [{ id: "mine", source: "work", userKeys: ["me"] }, { id: "team", source: "work", userKeys: ["team"] }] };
  const seen = { environments: 0, messageKinds: [] as string[], assignees: [] as string[][] };
  const connectors = { ...emptyConnectors,
    environments: { ...emptyConnectors.environments, async workloads(environment: string, namespace?: string) {
      seen.environments++;
      return { environment, namespace: namespace!, observedAt: new Date().toISOString(), workloads: [] };
    } },
    messages: { ...emptyConnectors.messages,
      async identity() { return { accountId: "cli_app", userId: "ou_me" }; },
      async search(query: { chatType?: string }) {
        seen.messageKinds.push(query.chatType!);
        return { messages: [], hasMore: false, observedThrough: new Date().toISOString() };
      },
    },
    requirements: { ...emptyConnectors.requirements, async identity() { return { provider: "tracker", scope: "fixture/p" }; }, async list(_source: string, query?: { assigneeUserKeys?: readonly string[] }) {
      seen.assignees.push([...query?.assigneeUserKeys ?? []]); return { items: [] };
    } },
  };
  const logs: Record<string, unknown>[] = [];
  const log = pino({}, { write(line) { logs.push(JSON.parse(line)); } });
  const create = () => new Aide(root, { ...fakeOptions(agent, root), connectors, connectorCatalog: workCatalog(), config: loadConfig(configFile) }, log);
  writeFileSync(configFile, JSON.stringify({ connectors: declarations }));
  let aide = create();
  t.after(async () => { await aide.close(); rmSync(root, { recursive: true, force: true }); });
  await aide.start(); await aide.settled();
  assert.equal(aide.runtime.plugins.listInstances().length, 1);
  assert.equal(seen.environments, 0);
  assert.equal(seen.messageKinds.length, 0);
  assert.equal(seen.assignees.length, 0);
  await aide.close();

  writeFileSync(configFile, JSON.stringify({ connectors: declarations, plugins: { personal: { sources } } }));
  aide = create(); await aide.start(); await aide.settled();
  assert.ok(seen.environments > 0);
  assert.deepEqual([...new Set(seen.messageKinds)].sort(), ["group", "p2p"]);
  assert.deepEqual([...new Set(seen.assignees.map((keys) => keys.join(",")))].sort(), ["me", "team"]);
  const summary = logs.findLast((line) => line.msg === "Personal observation sources configured")!;
  assert.deepEqual(summary.lark, { intervalMs: 60_000, scenarios: ["direct", "mention", "sent"] });
  assert.doesNotMatch(JSON.stringify(summary), /ou_me|cli_app|userKeys/);
  const counts = structuredClone(seen);
  await aide.close();

  writeFileSync(configFile, JSON.stringify({ connectors: declarations, plugins: { personal: { sources: {} } } }));
  aide = create(); await aide.start(); await aide.settled();
  assert.deepEqual(seen, counts, "Restoring Source Sessions must not reactivate removed policies");
  await connectors.environments.workloads("dev", "manual");
  await connectors.requirements.list("work");
  assert.equal(seen.environments, counts.environments + 1);
  assert.deepEqual(seen.assignees.at(-1), []);
});

test("Topic configuration budgets context and rejects obsolete batching controls", () => {
  for (const key of ["maxPending", "batchSize", "maxWaitSeconds"]) assert.throws(() => parsePersonalConfig({ topic: { [key]: 5 } }), /Invalid Personal config/);
  const legacy = parsePersonalConfig({ topic: { contextChars: 4096, summaryChars: 1000 } });
  assert.equal(legacy.topic!.contextChars, 4096); assert.equal(legacy.note.maxChars, 1000); assert.equal(legacy.topic!.maxNotes, 10);
  assert.ok(!("summaryChars" in legacy.topic!));
  assert.equal(parsePersonalConfig({ topic: { summaryChars: 1000, maxChars: 2000 } }).note.maxChars, 2000);
  assert.deepEqual(parsePersonalConfig().note, { maxChars: 4000, summaryMaxChars: 1500 });
  assert.deepEqual(parsePersonalConfig({ topic: { maxChars: 3000 }, note: { maxChars: 500, summaryMaxChars: 700 } }).note,
    { maxChars: 500, summaryMaxChars: 700 });
  assert.deepEqual(parsePersonalConfig({ topic: { maxChars: 666 }, note: { summaryMaxChars: 555 } }).note,
    { maxChars: 666, summaryMaxChars: 555 });
  assert.throws(() => parsePersonalConfig({ note: { maxChars: 255 } }));
  assert.throws(() => parsePersonalConfig({ note: { summaryMaxChars: 16001 } }));
  assert.throws(() => parsePersonalConfig({ topic: { maxNotes: 0 } }));
});


test("Requirement Me resolves canonical identity without equating profile or watched people with Me", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "aide-tracker-me-"));
  const configFile = join(root, "config.yaml");
  writeFileSync(configFile, JSON.stringify({ connectors: {work: {kind:"requirement",version:"v1",config:{
    provider: "tracker", projectKey: "alias", profile: "robot", me: { userKey: "human" },
  }}} }));
  const connectors = { ...emptyConnectors, requirements: { ...emptyConnectors.requirements,
    async identity() { return { provider: "tracker", scope: "https://tracker.test/canonical" }; },
    async list() { return { items: [] }; },
  } };
  const aide = new Aide(root, { ...fakeOptions(agent, root), connectors, connectorCatalog: workCatalog({ userKey: "human" }), config: loadConfig(configFile) }, pino({ level: "silent" }));
  t.after(async () => { await aide.close(); rmSync(root, { recursive: true, force: true }); });
  await aide.start();
  const me = await aide.persons.findIdentity({ provider: "tracker", scope: "https://tracker.test/canonical", id: "human" });
  assert.ok(me?.spec.identities.some((identity) => identity.provider === "tracker" && identity.scope === "https://tracker.test/canonical" && identity.id === "human"));
  assert.ok(!me?.spec.identities.some((identity) => identity.id === "robot"));
});

test("Source classification is optional, validated and supports explicit restricted policies", () => {
  const policy = parsePersonalConfig({ sources: {
    repositories: [{ id: "repos", forge: "github", sensitivity: "L2", visibility: "topic" }],
    pullRequests: [{ id: "mine", repositories: "repos", author: "me", sensitivity: "L1", visibility: "any" }],
    requirements: [{ id: "work", source: "work", userKeys: ["me"], sensitivity: "L3", visibility: "people" }],
    environments: { targets: [], sensitivity: "L2", visibility: "root" }, lark: {},
  } });
  assert.equal(policy.sources.repositories[0]!.sensitivity, "L2");
  assert.equal(policy.sources.pullRequests[0]!.visibility, "any");
  assert.equal(policy.sources.requirements[0]!.sensitivity, "L3");
  assert.equal(policy.sources.environments!.visibility, "root");
  assert.equal(policy.sources.lark!.sensitivity, undefined);
  assert.equal(policy.sources.lark!.visibility, undefined);
  assert.throws(() => parsePersonalConfig({ sources: { lark: { sensitivity: "L0" } } }), /sensitivity/);
  assert.throws(() => parsePersonalConfig({ sources: { environments: { targets: [], visibility: "public" } } }), /visibility/);
});
