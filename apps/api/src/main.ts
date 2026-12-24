/**
 * Starts the LoreHub browser API.
 *
 *   LOREHUB_CONFIG=path/to/lorehub.config.json npm run api
 *
 * Startup: validate the configuration (loopback listen host only), open the
 * LoreBrowser (validates the browser configuration, then locks the data
 * directory), listen, and check that the bound address is loopback.
 *
 * With a `processing` section (stage 4a, docs/processing.md), before any listener opens: the
 * job store, the report store's publisher registration, start-up recovery (R1, R0, R2) and
 * reconciliation, the spool cleanup and the admin token, then the publisher thread; then the
 * browser, runner and admin listeners, each on its own loopback port with only its own routes.
 * A refused or failed recovery stops the start before anything listens.
 *
 * With a `builds` section (docs/builds.md), a fourth loopback listener for builders. It closes
 * first of the four at shutdown and leaves running builds to their builders, which report to the
 * next start. Automatic builds have a discovery of their own, whether or not reports have one.
 *
 * Shutdown on SIGINT, SIGTERM or SIGHUP (its terminal closed): stop accepting
 * connections and finish in-flight HTTP requests, then close the LoreBrowser, which
 * waits for every running Lore operation (including timed-out ones whose native calls
 * still run) before it releases the data directory lock. A signal during startup is
 * acted on once startup has finished; a second one only reports what is still running.
 * Killing the process outright leaves the lock file, which must then be removed by
 * hand (docs/lore-browser-client.md, Lock).
 */
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FastifyInstance } from "fastify";
import { LoreBrowser, LoreCredentialError, observeLoreCalls, readLoreAccessTokenFile, redactLoreToken, redactSecret, serverKey, useLoreAccessToken } from "@lorehub/lore-client";
import { PROCESSOR_VERSION, type ReportKey } from "@lorehub/report-store";
import type { Clock, HostIdentity } from "@lorehub/jobs";
import { DEFAULT_PROVISIONING_LIMITS } from "@lorehub/jobs-sqlite";
import type { JWTVerifyGetKey } from "jose";
import { destination } from "pino";
import { Access } from "./access.ts";
import { buildBuilderListener } from "./builds/builder-routes.ts";
import { BuildDiscovery } from "./builds/discovery.ts";
import { BuildPages } from "./builds/pages.ts";
import { Builds } from "./builds/service.ts";
import { ConfigError, loadConfig, type ApiConfig } from "./config.ts";
import { buildAdminListener } from "./processing/admin-routes.ts";
import { Discovery } from "./processing/discovery.ts";
import type { CapacityLimits } from "./processing/capacity.ts";
import type { ListenerTimeouts } from "./http-server.ts";
import type { ProcessingHooks } from "./processing/processing.ts";
import { FAULT_ENV, parseFault, type Faults } from "./processing/faults.ts";
import { Processing, privateDirectory } from "./processing/processing.ts";
import { buildRunnerListener } from "./processing/runner-routes.ts";
import { RunnerSupervisor, supervisedRunnerToken, type SupervisorOptions } from "./processing/supervisor.ts";
import { checkCredentialSeparation, Provisioner, type ProvisioningLore, type ProvisioningTiming } from "./provisioning.ts";
import { ReportService } from "./reports.ts";
import { buildServer, isLoopbackAddress, type RepositoryBrowser } from "./server.ts";
import { loadWebApp, type WebApp } from "./web.ts";

/** Where `npm run web:build` puts the web app; served when it exists and no webDir is configured. */
export const DEFAULT_WEB_DIR = fileURLToPath(new URL("../../web/dist/", import.meta.url));

/**
 * A native Lore call at least this long is logged as a warning; every call is logged at
 * debug level (LOREHUB_LOG_LEVEL=debug). Diagnostics for T002, provisional.
 */
export const SLOW_LORE_CALL_MS = 5000;

export interface RunningApi {
  /** The bound address, e.g. http://127.0.0.1:4300. */
  url: string;
  /** The runner and admin listeners' addresses, when processing is configured. */
  runnerUrl: string | null;
  adminUrl: string | null;
  /** The builder listener's address and the builds service, when builds are configured. */
  builderUrl: string | null;
  builds: Builds | null;
  /** Finds new heads for automatic builds, when builds are configured. */
  buildDiscovery: BuildDiscovery | null;
  /** Durable processing, when configured. */
  processing: Processing | null;
  /** The supervised runner (profile A, stage 4b), when configured. */
  supervisor: RunnerSupervisor | null;
  /** Automatic revision discovery (stage 7a), when `processing.discovery` is configured. */
  discovery: Discovery | null;
  /** Repository creation (self-service S2): with processing; it creates only on servers `provisioning` enables. */
  provisioner: Provisioner | null;
  /** Whether the web app is served (false: API only, the build was not found). */
  servesWebApp: boolean;
  browser: LoreBrowser;
  /**
   * Stop accepting connections, finish in-flight HTTP requests, then close the
   * LoreBrowser (waits for every Lore operation, then releases the data directory
   * lock). Idempotent: every call returns the same promise.
   */
  stop(): Promise<void>;
}

/** Test seams; production passes none. */
export interface StartOptions {
  /** Wraps the opened LoreBrowser (which keeps the data directory lock): tests answer browsing calls with a fake. */
  browser?: (opened: LoreBrowser) => RepositoryBrowser;
  /** Tests: verify identity tokens with these keys instead of the team's published key set. */
  accessKeys?: JWTVerifyGetKey;
  processing?: {
    fault?: Faults | null;
    publisherTimeoutMs?: number;
    capacity?: Partial<CapacityLimits>;
    host?: HostIdentity;
    clock?: Clock;
    claimWaitMs?: number;
    hooks?: ProcessingHooks;
    /** The runner and admin listeners' timeouts (default PROCESSING_TIMEOUTS). */
    timeouts?: ListenerTimeouts;
    /** The supervised runner's process (tests: another script, the environment it inherits, shorter waits). */
    supervisor?: Pick<SupervisorOptions, "script" | "execArgv" | "parentEnv" | "restartBackoffMs" | "stopWaitMs" | "killWaitMs" | "execPath" | "signal" | "proc" | "treeKill">;
  };
  /** Self-service S2 (tests): Lore for provisioning instead of the opened LoreBrowser and the token files; shorter waits. */
  provisioning?: { lore?: (opened: LoreBrowser) => ProvisioningLore; timing?: Partial<ProvisioningTiming> };
}

async function listenLoopback(app: FastifyInstance, host: string, port: number): Promise<string> {
  await app.listen({ host, port });
  const address = app.server.address();
  if (typeof address !== "object" || !address || !isLoopbackAddress(address.address)) {
    throw new Error(`bound to a non-loopback address (${JSON.stringify(address)})`);
  }
  return `http://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}`;
}

/**
 * Opens the LoreBrowser and listens. Throws if the data directory is in use, the
 * server can't be built, the port is taken, or the bound address is not loopback.
 * From the moment the LoreBrowser holds the data directory lock, every failure
 * closes it again, so a later start can take the directory.
 */
export async function startApi(config: ApiConfig, logLevel = "info", startOptions: StartOptions = {}): Promise<RunningApi> {
  // The web app first, before the data directory is locked: a configured webDir must load;
  // the default build is optional (API only when it hasn't been built).
  const webDir = config.webDir ?? DEFAULT_WEB_DIR;
  const web: WebApp | null = config.webDir !== null || existsSync(webDir) ? loadWebApp(webDir) : null;

  // With processing, the data and report directories are the API's alone (profile B, A36.6),
  // checked before the LoreBrowser creates or locks the data directory.
  if (config.processing) {
    privateDirectory(config.dataDir, "data directory");
    privateDirectory(config.reportsDir, "report directory");
  }

  // Self-service S2: each enabled server's provisioning token, read now (a bad file stops the start
  // before the data directory is locked). Used only for that server's create call; never set
  // process-wide, never given to the runner, and redacted from every log line like the browsing token.
  const provisioningTokens = new Map<string, string>();
  if (config.provisioning && !startOptions.provisioning?.lore) {
    for (const [id, { loreAccessTokenFile }] of config.provisioning.servers) provisioningTokens.set(id, readLoreAccessTokenFile(loreAccessTokenFile));
    // F101: separate credentials, compared by value (the configuration only compared paths).
    checkCredentialSeparation(config.loreAccessTokenFile === null ? null : readLoreAccessTokenFile(config.loreAccessTokenFile), provisioningTokens);
  }
  const redact = (text: string) => [...provisioningTokens.values()].reduce((out, token) => redactSecret(out, token), redactLoreToken(text));

  // LoreBrowser diagnostics go to the server's log once it exists.
  let log = (message: string) => console.warn(redact(message));
  let logFields = (fields: Record<string, unknown>, message: string) => { if (logLevel !== "silent") console.warn(redact(`${message} ${JSON.stringify(fields)}`)); };
  // Every log line of the three listeners, as written, is without the Lore access tokens (F073):
  // Lore and SDK diagnostics can reach a log through error fields as well as messages.
  const logger = { level: logLevel, hooks: { streamWrite: redact }, ...(process.stdout.isTTY && { stream: terminalLog() }) };
  const loreBrowser = LoreBrowser.open({ dataDir: config.dataDir, servers: config.servers, limits: config.limits, log: message => log(message) });
  const browser: RepositoryBrowser = startOptions.browser ? startOptions.browser(loreBrowser) : loreBrowser;

  let server: FastifyInstance | undefined;
  let runnerApp: FastifyInstance | undefined;
  let adminApp: FastifyInstance | undefined;
  let builderApp: FastifyInstance | undefined;
  let builds: Builds | null = null;
  let buildPages: BuildPages | null = null;
  let buildDiscovery: BuildDiscovery | null = null;
  let processing: Processing | null = null;
  let supervisor: RunnerSupervisor | null = null;
  let discovery: Discovery | null = null;
  let provisioner: Provisioner | null = null;
  let supervisedToken: string | null = null;
  let stopping: Promise<void> | null = null;
  let restoreObserver: (() => void) | null = null;
  const stop = () => {
    stopping ??= (async () => {
      try {
        // Discovery first (no new jobs or builds), then the supervised runner, while its API still answers:
        // it ends its attempt and exits.
        await Promise.all([discovery?.stop(), buildDiscovery?.stop()]);
        await supervisor?.stop();
        await builderApp?.close();
        await Promise.all([server?.close(), runnerApp?.close(), adminApp?.close()]);
        await builds?.close();
        // S2: no new creation; every attempt in flight settles (its native call too) before the job store closes.
        await provisioner?.stop();
      } finally {
        try {
          await processing?.close(); // lets publications finish, stops the thread, closes the job store
        } finally {
          try {
            await loreBrowser.close(); // waits for every Lore call, so the last ones are still logged
          } finally {
            restoreObserver?.();
          }
        }
      }
    })();
    return stopping;
  };

  try {
    // Stage 5: with processing on, report lookups and the page's status endpoint read the job
    // store (opened below, before anything listens). Without it, neither touches jobs.
    const serverKeys = new Map(config.servers.map(s => [s.id, serverKey(s.url)]));
    const statusOf = config.processing
      ? (key: ReportKey) => {
        if (!processing) throw new Error("processing is not open"); // unreachable: nothing listens before it is
        return processing.statusOf(key);
      }
      : null;
    const reports = new ReportService({
      repositories: id => browser.repositories(id), servers: config.servers, reportsDir: config.reportsDir, limits: config.reportLimits,
      log: (fields, message) => logFields(fields, message), processing: statusOf,
    });
    // Identity and grants (item 4): the grants live in the job store, opened below before anything listens.
    const access = new Access(config.auth, {
      serverKeys,
      store: () => {
        if (!processing) throw new Error("processing is not open"); // unreachable: cloudflare-access requires processing, and nothing listens before it is open
        return processing.jobs;
      },
      keys: startOptions.accessKeys,
      log: (fields, message) => logFields(fields, message),
      provisioning: new Set(config.provisioning?.servers.keys() ?? []),
    });
    // Self-service S2: with processing (its job store holds the intents), whether or not a server is
    // enabled, so the administrator can list and abandon intents left from an earlier configuration.
    if (config.processing) {
      const lore: ProvisioningLore = startOptions.provisioning?.lore?.(loreBrowser) ?? {
        list: id => browser.repositories(id),
        create: (id, spec) => loreBrowser.createRepository(id, spec, provisioningTokens.get(id)!),
      };
      provisioner = new Provisioner({
        store: () => {
          if (!processing) throw new Error("processing is not open"); // unreachable: nothing listens or runs a pass before it is
          return processing.jobs;
        },
        lore, serverKeys, enabled: new Set(config.provisioning?.servers.keys() ?? []), limits: config.provisioning?.limits ?? DEFAULT_PROVISIONING_LIMITS,
        log: (level, fields, message) => built.log[level](fields, message), now: () => processing!.clock.now(), timing: startOptions.provisioning?.timing,
        // S3: a completion decides the repository's enrollment within discovery's shared limit (when discovery is configured).
        discovery: () => discovery?.capacity() ?? null,
      });
    }
    const built = buildServer({
      browser, servers: config.servers, port: config.listen.port, logger, reports, web, access, provisioner, mcp: config.mcp, builds: () => buildPages,
      automaticReports: (server, repositoryId) => discovery?.automaticReports(server, repositoryId) ?? "unavailable",
      processingStatus: statusOf && ((server, repositoryId, revision) => statusOf({ server: serverKeys.get(server)!, repositoryId, revision, processorVersion: PROCESSOR_VERSION })),
    });
    server = built;
    log = message => built.log.warn(message);
    logFields = (fields, message) => built.log.warn(fields, message);
    // Each native call's duration (operation names only, never paths).
    const previous = observeLoreCalls(event => {
      if (event.phase !== "finished") return;
      const fields = { operation: event.operation, durationMs: Math.round(event.durationMs), code: event.code };
      if (event.durationMs >= SLOW_LORE_CALL_MS) built.log.warn(fields, "slow Lore call");
      else built.log.debug(fields, "Lore call");
    });
    restoreObserver = () => { observeLoreCalls(previous); };

    // Processing: the whole start-up recovery runs before the thread starts and before anything listens.
    const p = config.processing;
    if (p) {
      const knobs = startOptions.processing ?? {};
      processing = Processing.open({
        dataDir: config.dataDir, reportsDir: config.reportsDir, servers: config.servers,
        serverKeys,
        log: (level, fields, message) => built.log[level](fields, message),
        fault: knobs.fault ?? null, publisherTimeoutMs: knobs.publisherTimeoutMs, capacity: knobs.capacity, host: knobs.host, clock: knobs.clock,
        hooks: knobs.hooks,
      });
      if (processing.startup.adminTokenCreated) built.log.info({ path: processing.adminTokenPath }, "created the admin token file");
      // Stage 7a: discovery is made now (it starts last, below), so that provisioning completions (S3
      // enrollment within the shared limit), the browser's owner notices and the admin listener see it.
      if (p.discovery) {
        const opened = processing;
        discovery = new Discovery({
          config: p.discovery, browser, store: opened.jobs,
          serverKeyOf: id => opened.serverKeyOf(id), serverIdOf: key => opened.serverIdOf(key) ?? undefined, notifyClaimable: () => opened.notifyClaimable(),
          log: (level, fields, message) => built.log[level](fields, message),
        });
      }
      // Profile A: the supervised runner's record and token, before anything listens (a refusal stops the start).
      if (p.runner.supervise) {
        const opened = processing;
        const supervised = supervisedRunnerToken(opened, config.dataDir, p.runner.supervise.name, config.servers.map(s => serverKey(s.url)), (level, fields, message) => built.log[level](fields, message));
        if (supervised.created) built.log.info({ runner: p.runner.supervise.name, path: supervised.path }, "created the supervised runner's record and token file");
        supervisedToken = supervised.token;
      }
      await processing.start();
      if (config.builds) {
        const opened = processing;
        builds = new Builds({ dir: config.builds.dir, limits: config.builds.limits, jobs: opened.jobs, log: (level, fields, message) => built.log[level](fields, message) });
        buildDiscovery = new BuildDiscovery({ builds, browser, serverIdOf: key => opened.serverIdOf(key), log: (level, fields, message) => built.log[level](fields, message) });
        buildPages = new BuildPages({ builds, browser, discovery: buildDiscovery, downloads: config.builds.downloads });
        builderApp = buildBuilderListener(builds, { port: config.builds.listen.port, builderOf: token => opened.runnerOf(token, "builds"), logger, timeouts: knobs.timeouts });
      }
      runnerApp = buildRunnerListener(processing, { port: p.runner.port, logger, claimWaitMs: knobs.claimWaitMs, timeouts: knobs.timeouts });
      adminApp = buildAdminListener(processing, {
        port: p.admin.port, browser, logger, timeouts: knobs.timeouts, access, provisioner,
        // Stage 5: the supervised runner's health in `status` (the admin listener only, behind its token).
        ...(p.runner.supervise && { supervisedRunner: () => supervisor?.stats() ?? null, supervisedRunnerName: p.runner.supervise.name }),
        discovery, builds: builds && buildDiscovery && { service: builds, discovery: buildDiscovery },
      });
    }

    const url = await listenLoopback(built, config.listen.host, config.listen.port);
    const runnerUrl = p && runnerApp ? await listenLoopback(runnerApp, p.runner.host, p.runner.port) : null;
    const adminUrl = p && adminApp ? await listenLoopback(adminApp, p.admin.host, p.admin.port) : null;
    const builderUrl = config.builds && builderApp ? await listenLoopback(builderApp, config.builds.listen.host, config.builds.listen.port) : null;
    builds?.start();
    buildDiscovery?.start();
    if (p?.runner.supervise && supervisedToken !== null && runnerUrl) {
      supervisor = new RunnerSupervisor({
        name: p.runner.supervise.name, config: p.runner.supervise.config, api: runnerUrl, token: supervisedToken, forbidden: processing!.forbiddenStrings,
        log: (level, fields, message) => built.log[level](fields, message), ...startOptions.processing?.supervisor,
      });
      supervisor.start();
    }
    // Stage 7a: discovery last, once everything that processes its jobs is up. S3: it first decides
    // the enrollment backlog (repositories created through LoreHub with no decision yet).
    discovery?.start();
    // S2: recovery of pending creations runs in the background, after the listeners are up: startup never waits for Lore.
    provisioner?.start();
    return { url, runnerUrl, adminUrl, builderUrl, builds, buildDiscovery, processing, supervisor, discovery, provisioner, servesWebApp: web !== null, browser: loreBrowser, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

/**
 * The log's writer in a terminal: pino's own, which never makes the server wait for a paused terminal
 * (Ctrl+S, or text selected in a Windows console). Once the terminal is closed, every write fails;
 * pino would throw that into whatever code runs, which could end the shutdown early (#84), so the
 * first error ends the log instead, as pino itself does for a closed pipe.
 */
function terminalLog() {
  const stream = destination({ dest: 1, sync: false });
  stream.on("error", () => {
    stream.write = () => true;
    stream.end = stream.flushSync = stream.destroy = () => {};
  });
  return stream;
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const configPath = env.LOREHUB_CONFIG;
  if (!configPath) {
    console.error("set LOREHUB_CONFIG to the path of a LoreHub configuration file (see apps/api/lorehub.config.example.json)");
    return 2;
  }
  let config: ApiConfig;
  try {
    config = loadConfig(configPath);
  } catch (e) {
    console.error(e instanceof ConfigError ? e.message : String(e));
    return 2;
  }
  if (config.loreAccessTokenFile !== null) {
    try {
      useLoreAccessToken(readLoreAccessTokenFile(config.loreAccessTokenFile));
    } catch (e) {
      console.error(e instanceof LoreCredentialError ? e.message : String(e));
      return 2;
    }
  }
  if (config.auth.mode === "development") {
    console.error("WARNING: auth.mode is development: there is no sign-in, and anyone who reaches the API's loopback port can read every configured repository. For development and synthetic sandboxes only (docs/access-control.md).");
  }
  if (env[FAULT_ENV]) console.error(`WARNING: ${FAULT_ENV} is set: test fault injection is armed. Never set it on an operational installation (docs/operations.md).`);

  // From before the data directory is locked: a signal that ended the process now would leave the lock.
  let early: string | null = null;
  let onSignal = (signal: string) => {
    early ??= signal;
    console.log(`${signal}: shutting down once the start has finished`);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => onSignal(signal));

  let api: RunningApi;
  try {
    api = await startApi(config, env.LOREHUB_LOG_LEVEL ?? "info", { processing: { fault: parseFault(env[FAULT_ENV]) } });
  } catch (e) {
    console.error(redactLoreToken(`cannot start: ${(e as Error).message}`));
    return 1;
  }
  console.log(`LoreHub API listening on ${api.url}`);
  if (api.runnerUrl) console.log(`runner listener on ${api.runnerUrl}, admin listener on ${api.adminUrl} (admin token: ${api.processing!.adminTokenPath})`);
  if (api.builderUrl) console.log(`game builds are on: builder listener on ${api.builderUrl}, ${api.builds!.store.configurations().length} configured (${api.buildDiscovery!.status().configurations.length} automatic), files in ${api.builds!.files.root}, downloads in the browser ${config.builds!.downloads ? "on" : "off"} (docs/builds.md)`);
  if (api.discovery) {
    const d = api.discovery.status();
    console.log(`discovering new revisions of ${d.capacity.configured} configured and ${d.capacity.enrolled + d.capacity.coveredByConfiguration} enrolled repositories (limit ${d.capacity.limit}) every ${d.intervalMs / 1000} s (docs/discovery.md)`);
  }
  if (api.supervisor) console.log(`supervising a runner (profile A: same OS user, development and private sandbox only; docs/runner.md), pid ${api.supervisor.stats().pid ?? "starting"}`);
  console.log(api.servesWebApp ? `LoreHub web app at ${api.url}/` : "web app not built (npm run web:build): serving the API only");

  return new Promise<number>(resolve => {
    let signalled = false;
    onSignal = signal => {
      // Nobody reads a closed terminal. A Windows console closed while text is selected would not even
      // refuse the line: writing it would never return, and the locks would stay.
      const unread = signal === "SIGHUP" && process.stdout.isTTY;
      if (signalled) {
        const s = api.browser.stats();
        if (!unread) console.warn(`still shutting down: ${s.running} Lore operations running (${s.timedOutStillRunning} timed out); waiting for them before releasing the data directory`);
        return;
      }
      signalled = true;
      if (!unread) console.log(`${signal}: shutting down`);
      api.stop().then(() => resolve(0), e => { console.error(redactLoreToken(`shutdown failed: ${(e as Error).message}`)); resolve(1); });
    };
    if (early !== null) onSignal(early);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  // Every write to a closed terminal fails; unhandled, that ends the process before the lock is released.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  main().then(code => { process.exitCode = code; });
}
