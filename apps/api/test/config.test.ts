import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig, parseConfig } from "../src/config.ts";
import { main } from "../src/main.ts";
import { MIN_REPORT_LIMITS, REPORT_LIMITS } from "../src/reports.ts";

const base = resolve("/srv/lorehub");
const minimal = { servers: [{ id: "local", url: "lore://127.0.0.1:41337" }], auth: { mode: "development" } };

test("defaults: loopback 127.0.0.1:4300, .lorehub-data next to the file, label = id, no limits, default web app", () => {
  assert.deepEqual(parseConfig(minimal, base), {
    listen: { host: "127.0.0.1", port: 4300 },
    dataDir: join(base, ".lorehub-data"),
    servers: [{ id: "local", label: "local", url: "lore://127.0.0.1:41337" }],
    limits: {},
    webDir: null,
    reportsDir: join(base, ".lorehub-reports"),
    reportLimits: {},
    processing: null,
    loreAccessTokenFile: null,
    auth: { mode: "development" },
    provisioning: null,
    mcp: null,
    builds: null,
  });
});

test("game builds: off unless configured; a loopback listener of their own, a directory outside the report store, bounded limits", () => {
  const parse = (builds: unknown) => parseConfig({ ...minimal, processing: {}, builds }, base).builds;
  const MIB = 1024 * 1024;
  assert.deepEqual(parse({}), {
    dir: join(base, ".lorehub-builds"), listen: { host: "127.0.0.1", port: 4303 },
    limits: { concurrent: 1, maxPackageBytes: 2048 * MIB, maxStoredBytes: 20_480 * MIB, keepPackages: 5 }, downloads: false,
  });
  assert.equal(parse({ downloads: true })!.downloads, true);
  assert.throws(() => parseConfig({ ...minimal, builds: {} }, base), /builds needs a processing section/);
  for (const [builds, message] of [
    [{ dir: ".lorehub-reports/builds" }, /outside the report store/], [{ dir: "." }, /outside the report store/],
    [{ listen: { host: "0.0.0.0" } }, /builds.listen.host must be one of/], [{ listen: { port: 4302 } }, /must differ from the ports/],
    [{ limits: { concurrent: 0 } }, /from 1 to 8/], [{ limits: { maxPackageMiB: 100, maxStoredMiB: 50 } }, /must not be more than/],
    [{ limits: { keep: 1 } }, /unknown key "keep"/], [{ downloads: "yes" }, /must be true or false/], [{ command: "make" }, /unknown key "command"/], [null, /must not be null/],
  ] as const) assert.throws(() => parse(builds), (e: Error) => e instanceof ConfigError && message.test(e.message), JSON.stringify(builds));
});

test("read-only MCP: off by default and with enabled false; limits can be lowered, never raised", () => {
  assert.equal(parseConfig({ ...minimal, mcp: { enabled: false } }, base).mcp, null);
  assert.deepEqual(parseConfig({ ...minimal, mcp: { enabled: true } }, base).mcp, { limits: {} });
  assert.deepEqual(parseConfig({ ...minimal, mcp: { enabled: true, limits: { searchRevisionsPerCall: 10 } } }, base).mcp, { limits: { searchRevisionsPerCall: 10 } });
  for (const mcp of [{}, { enabled: "yes" }, { enabled: true, extra: 1 }, { enabled: true, limits: { searchRevisionsPerCall: 51 } }, { enabled: true, limits: { unknown: 1 } }, null]) {
    assert.throws(() => parseConfig({ ...minimal, mcp }, base), ConfigError, JSON.stringify(mcp));
  }
});

test("S2: provisioning lists configured servers, each with its own token file, and needs sign-in with a public origin", () => {
  const cf = { mode: "cloudflare-access", teamDomain: "https://team.cloudflareaccess.com", audience: "aud", publicOrigin: "https://lorehub.example.com" };
  const base1 = { ...minimal, auth: cf, processing: {}, loreAccessTokenFile: "lore.token" };
  const parsed = parseConfig({ ...base1, provisioning: { servers: { local: { loreAccessTokenFile: "provisioner.token" } }, limits: { pendingPerPrincipal: 3 } } }, base).provisioning!;
  assert.deepEqual([...parsed.servers], [["local", { loreAccessTokenFile: join(base, "provisioner.token") }]]);
  assert.deepEqual([parsed.limits.pendingPerPrincipal, parsed.limits.ownedPerPrincipal], [3, 10]);
  for (const [what, config, message] of [
    ["development mode (SS-12)", { ...minimal, provisioning: { servers: { local: { loreAccessTokenFile: "p" } } } }, /cloudflare-access/],
    ["no public origin", { ...base1, auth: { ...cf, publicOrigin: undefined }, provisioning: { servers: { local: { loreAccessTokenFile: "p" } } } }, /publicOrigin/],
    ["an unknown server", { ...base1, provisioning: { servers: { other: { loreAccessTokenFile: "p" } } } }, /not a configured server/],
    ["the browsing token reused", { ...base1, provisioning: { servers: { local: { loreAccessTokenFile: "lore.token" } } } }, /separate credential/],
    ["no server", { ...base1, provisioning: { servers: {} } }, /at least one/],
    ["an unknown limit", { ...base1, provisioning: { servers: { local: { loreAccessTokenFile: "p" } }, limits: { perDay: 1 } } }, /unknown key/],
    ["a zero limit", { ...base1, provisioning: { servers: { local: { loreAccessTokenFile: "p" } }, limits: { perServer: 0 } } }, /from 1/],
  ] as const) assert.throws(() => parseConfig(JSON.parse(JSON.stringify(config)), base), (e: Error) => e instanceof ConfigError && message.test(e.message), what);
  const { loreAccessTokenFile: _, ...noBrowsingToken } = base1;
  assert.throws(() => parseConfig({ ...noBrowsingToken, servers: [{ id: "lan", url: "lore://192.0.2.10:41337" }],
    provisioning: { servers: { lan: { loreAccessTokenFile: "p" } } } }, base), /TLS\) or to a loopback/, "the token is sent only over TLS or loopback");
});

test("operational readiness: a Lore access token file is resolved against the file's directory, and only with loopback servers", () => {
  assert.equal(parseConfig({ ...minimal, loreAccessTokenFile: "secrets/lore.token" }, base).loreAccessTokenFile, join(base, "secrets", "lore.token"));
  assert.throws(() => parseConfig({ servers: [{ id: "lan", url: "lore://192.0.2.10:41337" }], loreAccessTokenFile: "t" }, base), (e: Error) => e instanceof ConfigError && /loopback/.test(e.message));
  assert.throws(() => parseConfig({ ...minimal, loreAccessTokenFile: "" }, base), /non-empty path/);
});

test("stage 4a: processing is off unless configured; its listeners default to loopback 4301 and 4302", () => {
  assert.equal(parseConfig(minimal, base).processing, null);
  assert.deepEqual(parseConfig({ ...minimal, processing: {} }, base).processing, {
    runner: { host: "127.0.0.1", port: 4301, supervise: null }, admin: { host: "127.0.0.1", port: 4302 }, discovery: null,
  });
  assert.deepEqual(parseConfig({ ...minimal, processing: { runner: { host: "::1", port: 5001 }, admin: { host: "localhost", port: 5002 } } }, base).processing, {
    runner: { host: "::1", port: 5001, supervise: null }, admin: { host: "localhost", port: 5002 }, discovery: null,
  });
});

test("A36.3/A36.5: the runner and admin listeners refuse any non-loopback host; the three ports must differ", () => {
  for (const host of ["0.0.0.0", "::", "192.168.1.10", "example.test"]) {
    assert.throws(() => parseConfig({ ...minimal, processing: { runner: { host } } }, base), /processing.runner.host must be one of .*needs TLS/, host);
    assert.throws(() => parseConfig({ ...minimal, processing: { admin: { host } } }, base), /processing.admin.host must be one of .*this machine only/, host);
  }
  assert.throws(() => parseConfig({ ...minimal, processing: { runner: { port: 4300 } } }, base), /three different ports/);
  assert.throws(() => parseConfig({ ...minimal, processing: { runner: { port: 5000 }, admin: { port: 5000 } } }, base), /three different ports/);
  assert.throws(() => parseConfig({ ...minimal, processing: { runner: { port: 0 } } }, base), /port must be an integer from 1 to 65535/);
  assert.throws(() => parseConfig({ ...minimal, processing: { runner: { tls: true } } }, base), /unknown key "tls" in processing.runner/);
  assert.throws(() => parseConfig({ ...minimal, processing: { remote: {} } }, base), /unknown key "remote" in processing/);
  assert.throws(() => parseConfig({ ...minimal, processing: null }, base), /must not be null/);
});

test("stage 4b: processing.runner.supervise: config resolved against the file's directory, name defaults to \"supervised\"", () => {
  const parse = (supervise: unknown) => parseConfig({ ...minimal, processing: { runner: { supervise } } }, base).processing!.runner.supervise;
  assert.equal(parseConfig({ ...minimal, processing: {} }, base).processing!.runner.supervise, null);
  assert.deepEqual(parse({ config: "runner/runner.config.json" }), { config: resolve(base, "runner/runner.config.json"), name: "supervised" });
  assert.deepEqual(parse({ config: "r.json", name: "local-runner_1" }), { config: resolve(base, "r.json"), name: "local-runner_1" });
  assert.throws(() => parse({}), /supervise\.config must be the path/);
  assert.throws(() => parse({ config: "" }), /supervise\.config must be the path/);
  assert.throws(() => parse({ config: "r.json", name: "no spaces" }), /supervise\.name must be a runner name/);
  assert.throws(() => parse({ config: "r.json", token: "x" }), /unknown key "token"/);
  assert.throws(() => parse(null), /must not be null/);
  assert.throws(() => parse("r.json"), /supervise must be an object/);
  assert.throws(() => parseConfig({ ...minimal, processing: { admin: { supervise: { config: "r.json" } } } }, base), /unknown key "supervise" in processing.admin/);
});

test("stage 7a: processing.discovery: defaults, configured servers only, each repository once, each branch once", () => {
  const parse = (discovery: unknown) => parseConfig({ ...minimal, processing: { discovery } }, base).processing!.discovery;
  const target = { server: "local", repository: "game", branches: ["main"] };
  assert.deepEqual(parse({ targets: [target] }), { intervalMs: 60_000, revisionsPerPass: 20, historyLimit: 1000, targets: [target] });
  assert.deepEqual(parse({ intervalSeconds: 5, revisionsPerPass: 1, historyLimit: 10, targets: [target] }), { intervalMs: 5000, revisionsPerPass: 1, historyLimit: 10, targets: [target] });
  // S3: no configured target (enrolled repositories only); at most 100, the limit enrollments share.
  assert.deepEqual(parse({})!.targets, []);
  assert.deepEqual(parse({ targets: [] })!.targets, []);
  assert.throws(() => parse({ targets: Array.from({ length: 101 }, (_, i) => ({ ...target, repository: `r${i}` })) }), /targets must list at most 100/);
  assert.throws(() => parse({ targets: [{ ...target, server: "other" }] }), /server must be the id of a configured server/);
  assert.throws(() => parse({ targets: [{ ...target, branches: [] }] }), /branches must list 1 to 50/);
  assert.throws(() => parse({ targets: [{ ...target, branches: ["main", "Main"] }] }), /names a branch twice/);
  assert.throws(() => parse({ targets: [target, { ...target, branches: ["dev"] }] }), /repeats a repository/);
  assert.throws(() => parse({ intervalSeconds: 1, targets: [target] }), /intervalSeconds must be an integer from 5 to 3600/);
  assert.throws(() => parse({ revisionsPerPass: 0, targets: [target] }), /revisionsPerPass must be an integer from 1 to 100/);
  assert.throws(() => parse({ targets: [{ ...target, branch: "main" }] }), /unknown key "branch"/);
  assert.throws(() => parse(null), /must not be null/);
});

test("webDir is resolved against the configuration file's directory", () => {
  assert.equal(parseConfig({ ...minimal, webDir: "web/dist" }, base).webDir, join(base, "web", "dist"));
});

test("the report store is resolved against the file's directory, and report limits can only be lowered", () => {
  const limits = { maxStoredBytes: 1024, maxQueuedReads: 0, cacheBytes: 0 };
  const config = parseConfig({ ...minimal, reportsDir: "reports", reportLimits: limits }, base);
  assert.equal(config.reportsDir, join(base, "reports"));
  assert.deepEqual(config.reportLimits, limits);
  assert.deepEqual(parseConfig({ ...minimal, reportLimits: REPORT_LIMITS }, base).reportLimits, REPORT_LIMITS);
  const approved = {
    maxStoredBytes: 16 * 2 ** 20, maxResponseBytes: 4 * 2 ** 20, maxEventsPerFile: 1000, maxDisplayChars: 2000, maxQueuedReads: 4, cacheBytes: 32 * 2 ** 20,
    graphCacheBytes: 32 * 2 ** 20, // blueprint-graph-visualization.md, section 5.5
  };
  assert.deepEqual(REPORT_LIMITS, approved, "the approved provisional limits (design, section 8)");
  assert.throws(() => parseConfig({ ...minimal, reportLimits: { graphCacheBytes: 32 * 2 ** 20 + 1 } }, base), /graphCacheBytes/, "the graph cache can't be raised either");
});

test("the example configuration is valid", () => {
  const example = fileURLToPath(new URL("../lorehub.config.example.json", import.meta.url));
  const config = loadConfig(example);
  assert.equal(config.listen.host, "127.0.0.1");
  assert.equal(config.servers[0].label, "Local Lore");
});

test("only loopback listen hosts are accepted: there is no authentication", () => {
  for (const host of ["127.0.0.1", "::1", "localhost"]) {
    assert.equal(parseConfig({ ...minimal, listen: { host, port: 1 } }, base).listen.host, host);
  }
  for (const host of ["0.0.0.0", "::", "192.168.1.10", "", "LOCALHOST", "127.0.0.2", 5]) {
    assert.throws(() => parseConfig({ ...minimal, listen: { host, port: 4300 } }, base), /listen.host must be one of/, String(host));
  }
});

test("invalid values and unknown keys are refused", () => {
  const bad: [unknown, RegExp][] = [
    [[], /JSON object/],
    [{ ...minimal, extra: 1 }, /unknown key "extra" in the configuration/],
    [{ ...minimal, listen: { host: "127.0.0.1", port: 0 } }, /listen.port/],
    [{ ...minimal, listen: { host: "127.0.0.1", port: 70000 } }, /listen.port/],
    [{ ...minimal, listen: { host: "127.0.0.1", prot: 1 } }, /unknown key "prot" in listen/],
    [{ ...minimal, dataDir: "" }, /dataDir/],
    [{ servers: [] }, /at least one Lore server/],
    [{}, /at least one Lore server/],
    [{ servers: [{ id: "a", url: "lore://h:1", token: "x" }] }, /unknown key "token" in servers\[0\]/],
    [{ servers: [{ id: "a" }] }, /servers\[0\].url/],
    [{ servers: [{ id: "a", url: "lore://h:1", label: "" }] }, /label/],
    [{ ...minimal, limits: [] }, /limits must be an object/],
    [{ ...minimal, listen: null }, /listen must not be null/],
    [{ ...minimal, listen: { host: null } }, /listen.host must not be null/],
    [{ ...minimal, listen: { port: null } }, /listen.port must not be null/],
    [{ ...minimal, dataDir: null }, /dataDir must not be null/],
    [{ ...minimal, limits: null }, /limits must not be null/],
    [{ ...minimal, limits: { maxBlobBytes: null } }, /limits.maxBlobBytes must not be null/],
    [{ servers: [{ id: "a", url: "lore://h:1", label: null }] }, /servers\[0\].label must not be null/],
    [{ servers: null }, /at least one Lore server/],
    [{ servers: [{ id: null, url: "lore://h:1" }] }, /servers\[0\].id must be a string/],
    [{ ...minimal, webDir: "" }, /webDir must be a non-empty path/],
    [{ ...minimal, webDir: 5 }, /webDir must be a non-empty path/],
    [{ ...minimal, webDir: null }, /webDir must not be null/],
    [{ ...minimal, reportsDir: "" }, /reportsDir must be a non-empty path/],
    [{ ...minimal, reportsDir: 5 }, /reportsDir must be a non-empty path/],
    [{ ...minimal, reportsDir: null }, /reportsDir must not be null/],
    [{ ...minimal, reportLimits: [] }, /reportLimits must be an object/],
    [{ ...minimal, reportLimits: null }, /reportLimits must not be null/],
    [{ ...minimal, reportLimits: { maxBytes: 1 } }, /unknown key "maxBytes" in reportLimits/],
    [{ ...minimal, reportLimits: { maxStoredBytes: null } }, /reportLimits.maxStoredBytes must not be null/],
    ...Object.keys(REPORT_LIMITS).flatMap((key): [unknown, RegExp][] => {
      const limit = key as keyof typeof REPORT_LIMITS;
      return [REPORT_LIMITS[limit] + 1, MIN_REPORT_LIMITS[limit] - 1, 1.5, "1"].map(v => [{ ...minimal, reportLimits: { [limit]: v } }, new RegExp(`reportLimits.${limit} must be an integer`)]);
    }),
    [{ servers: [{ id: "api", url: "lore://h:1" }] }, /servers\[0\].id must not be "api", "assets", "runner", "admin"/],
    [{ servers: [{ id: "Assets", url: "lore://h:1" }] }, /servers\[0\].id must not be "api", "assets"/],
    [{ servers: [{ id: "runner", url: "lore://h:1" }] }, /servers\[0\].id must not be/],
    [{ servers: [{ id: "Admin", url: "lore://h:1" }] }, /servers\[0\].id must not be/],
  ];
  for (const [json, message] of bad) assert.throws(() => parseConfig(json, base), (e: unknown) => e instanceof ConfigError && message.test(e.message), message.source);
});

test("loadConfig reports unreadable files and invalid JSON", t => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => loadConfig(join(dir, "missing.json")), /cannot read/);
  writeFileSync(join(dir, "bad.json"), "{");
  assert.throws(() => loadConfig(join(dir, "bad.json")), /not valid JSON/);
  writeFileSync(join(dir, "ok.json"), JSON.stringify({ ...minimal, dataDir: "data" }));
  assert.equal(loadConfig(join(dir, "ok.json")).dataDir, join(dir, "data"));
});

test("main refuses to start without a configuration or with a non-loopback host, before touching the data directory", async t => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-main-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const errors: string[] = [];
  const original = console.error;
  console.error = (m: string) => errors.push(String(m));
  try {
    assert.equal(await main({}), 2);
    writeFileSync(join(dir, "c.json"), JSON.stringify({ ...minimal, listen: { host: "0.0.0.0", port: 4300 }, dataDir: "data" }));
    assert.equal(await main({ LOREHUB_CONFIG: join(dir, "c.json") }), 2);
    writeFileSync(join(dir, "d.json"), JSON.stringify({ ...minimal, dataDir: "data", limits: { maxConcurrentLoreCalls: 0 } }));
    assert.equal(await main({ LOREHUB_CONFIG: join(dir, "d.json") }), 1);
    writeFileSync(join(dir, "e.json"), JSON.stringify({ ...minimal, dataDir: "data", webDir: "no-such-build" }));
    assert.equal(await main({ LOREHUB_CONFIG: join(dir, "e.json") }), 1);
  } finally {
    console.error = original;
  }
  // Development mode is said at every start that gets past the configuration (item 4).
  assert.equal(errors.filter(e => /^WARNING: auth.mode is development/.test(e)).length, 2);
  const refusals = errors.filter(e => !e.startsWith("WARNING"));
  assert.match(refusals[0]!, /set LOREHUB_CONFIG/);
  assert.match(refusals[1]!, /listen.host must be one of/);
  assert.match(refusals[2]!, /maxConcurrentLoreCalls/);
  assert.match(refusals[3]!, /cannot read the web app build/);
  assert.throws(() => rmSync(join(dir, "data"), { recursive: false }), /ENOENT/, "no data directory was created");
});

test("item 4: auth is required and explicit; cloudflare-access takes an https team domain and an audience, and needs processing", () => {
  const { auth: _, ...noAuth } = minimal;
  assert.throws(() => parseConfig(noAuth, base), /auth is required/);
  const cf = { mode: "cloudflare-access", teamDomain: "https://team.cloudflareaccess.com/", audience: "a".repeat(64) };
  assert.deepEqual(parseConfig({ ...minimal, auth: cf, processing: {} }, base).auth,
    { mode: "cloudflare-access", teamDomain: "https://team.cloudflareaccess.com", audience: "a".repeat(64), community: false });
  assert.equal((parseConfig({ ...minimal, auth: { ...cf, community: true }, processing: {} }, base).auth as { community: boolean }).community, true);
  // S1: the public origin state-changing requests must come from; optional (absent: they are all refused).
  assert.equal((parseConfig({ ...minimal, auth: { ...cf, publicOrigin: "https://lorehub.example.com" }, processing: {} }, base).auth as { publicOrigin?: string }).publicOrigin, "https://lorehub.example.com");
  const bad: Array<[unknown, RegExp]> = [
    [{ ...cf }, /needs a processing section/],
    [{ mode: "none" }, /auth.mode must be one of cloudflare-access, development/],
    [{ mode: "development", community: true }, /unknown key "community" in auth \(development mode\)/],
    [{ ...cf, teamDomain: "http://team.cloudflareaccess.com" }, /https origin/],
    [{ ...cf, teamDomain: "https://team.cloudflareaccess.com/path" }, /https origin/],
    [{ ...cf, audience: "" }, /AUD tag/],
    [{ ...cf, community: "yes" }, /true or false/],
    [{ ...cf, publicOrigin: "http://lorehub.example.com" }, /publicOrigin must be the https origin/],
    [{ ...cf, publicOrigin: "https://lorehub.example.com/" }, /publicOrigin must be the https origin/],
    [{ ...cf, publicOrigin: "https://lorehub.example.com/app" }, /publicOrigin must be the https origin/],
    [{ mode: "development", publicOrigin: "https://lorehub.example.com" }, /unknown key "publicOrigin" in auth \(development mode\)/],
    [{ ...cf, header: "x-user" }, /unknown key "header" in auth/],
    [null, /auth must not be null/],
  ];
  for (const [auth, message] of bad) {
    const processing = (auth as { mode?: string } | null)?.mode === "cloudflare-access" && message.source !== "needs a processing section" ? {} : undefined;
    assert.throws(() => parseConfig({ ...minimal, auth, ...(processing && { processing }) }, base), (e: unknown) => e instanceof ConfigError && message.test(e.message), message.source);
  }
});
