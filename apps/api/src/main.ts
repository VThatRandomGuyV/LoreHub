/**
 * Starts the LoreHub browser API.
 *
 *   LOREHUB_CONFIG=path/to/lorehub.config.json npm run api
 *
 * Startup: validate the configuration (loopback listen host only), open the
 * LoreBrowser (validates the browser configuration, then locks the data
 * directory), listen, and check that the bound address is loopback.
 *
 * Shutdown on SIGINT or SIGTERM: stop accepting connections and finish
 * in-flight HTTP requests, then close the LoreBrowser, which waits for every
 * running Lore operation (including timed-out ones whose native calls still run)
 * before it releases the data directory lock. A second signal only reports what
 * is still running. Killing the process outright leaves the lock file, which
 * must then be removed by hand (docs/lore-browser-client.md, Lock).
 */
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FastifyInstance } from "fastify";
import { LoreBrowser, observeLoreCalls } from "@lorehub/lore-client";
import { ConfigError, loadConfig, type ApiConfig } from "./config.ts";
import { ReportService } from "./reports.ts";
import { buildServer, isLoopbackAddress } from "./server.ts";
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

/**
 * Opens the LoreBrowser and listens. Throws if the data directory is in use, the
 * server can't be built, the port is taken, or the bound address is not loopback.
 * From the moment the LoreBrowser holds the data directory lock, every failure
 * closes it again, so a later start can take the directory.
 */
export async function startApi(config: ApiConfig, logLevel = "info"): Promise<RunningApi> {
  // The web app first, before the data directory is locked: a configured webDir must load;
  // the default build is optional (API only when it hasn't been built).
  const webDir = config.webDir ?? DEFAULT_WEB_DIR;
  const web: WebApp | null = config.webDir !== null || existsSync(webDir) ? loadWebApp(webDir) : null;

  // LoreBrowser diagnostics go to the server's log once it exists.
  let log = (message: string) => console.warn(message);
  let logFields = (fields: Record<string, unknown>, message: string) => { if (logLevel !== "silent") console.warn(message, fields); };
  const browser = LoreBrowser.open({ dataDir: config.dataDir, servers: config.servers, limits: config.limits, log: message => log(message) });

  let server: FastifyInstance | undefined;
  let stopping: Promise<void> | null = null;
  let restoreObserver: (() => void) | null = null;
  const stop = () => {
    stopping ??= (async () => {
      try {
        await server?.close();
      } finally {
        try {
          await browser.close(); // waits for every Lore call, so the last ones are still logged
        } finally {
          restoreObserver?.();
        }
      }
    })();
    return stopping;
  };

  try {
    const reports = new ReportService({
      repositories: id => browser.repositories(id), servers: config.servers, reportsDir: config.reportsDir, limits: config.reportLimits,
      log: (fields, message) => logFields(fields, message),
    });
    const built = buildServer({ browser, servers: config.servers, port: config.listen.port, logger: { level: logLevel }, reports, web });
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
    await built.listen({ host: config.listen.host, port: config.listen.port });
    const address = built.server.address();
    if (typeof address !== "object" || !address || !isLoopbackAddress(address.address)) {
      throw new Error(`bound to a non-loopback address (${JSON.stringify(address)})`);
    }
    const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
    return { url: `http://${host}:${address.port}`, servesWebApp: web !== null, browser, stop };
  } catch (e) {
    await stop();
    throw e;
  }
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

  let api: RunningApi;
  try {
    api = await startApi(config, env.LOREHUB_LOG_LEVEL ?? "info");
  } catch (e) {
    console.error(`cannot start: ${(e as Error).message}`);
    return 1;
  }
  console.log(`LoreHub API listening on ${api.url}`);
  console.log(api.servesWebApp ? `LoreHub web app at ${api.url}/` : "web app not built (npm run web:build): serving the API only");

  return new Promise<number>(resolve => {
    let signalled = false;
    const onSignal = (signal: string) => {
      if (signalled) {
        const s = api.browser.stats();
        console.warn(`still shutting down: ${s.running} Lore operations running (${s.timedOutStillRunning} timed out); waiting for them before releasing the data directory`);
        return;
      }
      signalled = true;
      console.log(`${signal}: shutting down`);
      api.stop().then(() => resolve(0), e => { console.error(`shutdown failed: ${(e as Error).message}`); resolve(1); });
    };
    process.on("SIGINT", () => onSignal("SIGINT"));
    process.on("SIGTERM", () => onSignal("SIGTERM"));
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(code => { process.exitCode = code; });
}
