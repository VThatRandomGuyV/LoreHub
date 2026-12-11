/**
 * The runner's own configuration (docs/design/report-processing-pipeline.md, sections 11–13;
 * docs/runner.md). A runner has its own Lore configuration: the API sends server keys, never a
 * Lore URL or credential (section 12), and the runner maps each key to a URL it was given here.
 *
 *   {
 *     "api": "http://127.0.0.1:4301",          standalone only: the API's runner listener
 *     "tokenFile": "runner.token",             standalone only: the runner token, 0600
 *     "workRoot": "runner-work",               work directories, owned by this runner alone
 *     "servers": [{ "url": "lore://127.0.0.1:41337" }],
 *     "limits": { "maxHandledFiles": 500, "maxFileMiB": 64, "maxDownloadMiB": 2048, "heapMiB": 1024, "minFreeMiB": 2048 },
 *     "loreAccessTokenFile": "lore.token",   optional: a Lore access token (JWT), 0600; loopback servers only
 *     "graphViews": true                     optional: false publishes reports without Blueprint graph views
 *   }
 *
 * Supervised (profile A, section 13.2): the API starts the runner and writes the API's address and
 * the token to its stdin, so `api` and `tokenFile` must not be in the file. Relative paths are
 * relative to the configuration file's directory.
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { canonicalServerUrl, serverKey } from "@lorehub/lore-client/server-url";
import { checkTokenServers } from "@lorehub/lore-client/credentials";

export class RunnerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerConfigError";
  }
}

export interface RunnerServer {
  /** The canonical `lore://host:port`. */
  url: string;
  /** Its server key (16 hex), as the API names it. */
  key: string;
}

export interface RunnerLimits {
  maxHandledFiles: number;
  maxFileBytes: number;
  /** The download budget per job (PD-10), in bytes. */
  maxDownloadBytes: number;
  heapMiB: number;
  /** A claim is made only with at least this much free disk on the work root (section 11). */
  minFreeBytes: number;
}

export interface RunnerConfig {
  /** The configuration file's directory. */
  dir: string;
  /** Standalone: the runner listener's base URL (http, loopback; TLS is stage 6). Null when supervised. */
  api: string | null;
  /** Standalone: the token file. Null when supervised. */
  tokenFile: string | null;
  workRoot: string;
  servers: RunnerServer[];
  limits: RunnerLimits;
  /** The Lore access token file (docs/operations.md), or null: the workers send no token. */
  loreAccessTokenFile: string | null;
  /**
   * Whether reports may carry optional Blueprint graph views (default true). false publishes the
   * semantic report only: the operator's way to publish a revision whose views the API refuses.
   */
  graphViews: boolean;
}

export const DEFAULT_RUNNER_LIMITS: RunnerLimits = Object.freeze({
  maxHandledFiles: 500, maxFileBytes: 64 * 1024 * 1024, maxDownloadBytes: 2 * 1024 * 1024 * 1024, heapMiB: 1024, minFreeBytes: 2 * 1024 * 1024 * 1024,
});

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** An http URL of a loopback host with a port and no path, credentials or query: the API's runner listener. */
export function checkApiUrl(value: unknown, where = "api"): string {
  if (typeof value !== "string") throw new RunnerConfigError(`${where} must be the API's runner listener URL, such as http://127.0.0.1:4301`);
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new RunnerConfigError(`${where} is not a URL: ${value}`);
  }
  if (u.protocol !== "http:") throw new RunnerConfigError(`${where} must be an http URL: TLS for a remote runner listener is not supported yet`);
  if (!LOOPBACK_HOSTS.has(u.hostname)) throw new RunnerConfigError(`${where} must be on a loopback address (127.0.0.1, [::1] or localhost): a runner listener on another address needs TLS, which is not supported yet`);
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) throw new RunnerConfigError(`${where} must be scheme, host and port only`);
  if (!u.port) throw new RunnerConfigError(`${where} needs a port`);
  return `http://${u.host}`;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function onlyKeys(v: Record<string, unknown>, keys: string[], where: string): void {
  for (const k of Object.keys(v)) if (!keys.includes(k)) throw new RunnerConfigError(`unknown setting ${where}${k}`);
}

function integer(v: unknown, where: string, min: number, max: number): number {
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw new RunnerConfigError(`${where} must be an integer from ${min} to ${max}`);
  return v as number;
}

/** Parses a configuration object; `dir` resolves relative paths. `supervised`: the API gives the address and token. */
export function parseRunnerConfig(json: unknown, dir: string, supervised: boolean): RunnerConfig {
  if (!isObject(json)) throw new RunnerConfigError("the runner configuration must be a JSON object");
  onlyKeys(json, ["api", "tokenFile", "workRoot", "servers", "limits", "loreAccessTokenFile", "graphViews"], "");
  if (json.graphViews !== undefined && typeof json.graphViews !== "boolean") throw new RunnerConfigError("graphViews must be true or false");
  const path = (v: unknown, where: string) => {
    if (typeof v !== "string" || v.length === 0) throw new RunnerConfigError(`${where} must be a path`);
    return isAbsolute(v) ? v : resolve(dir, v);
  };

  let api: string | null = null, tokenFile: string | null = null;
  if (supervised) {
    if (json.api !== undefined || json.tokenFile !== undefined) {
      throw new RunnerConfigError("a supervised runner gets the API's address and its token from the API: remove api and tokenFile from its configuration");
    }
  } else {
    api = checkApiUrl(json.api);
    tokenFile = path(json.tokenFile, "tokenFile");
  }
  const workRoot = path(json.workRoot, "workRoot");

  if (!Array.isArray(json.servers) || json.servers.length === 0 || json.servers.length > 64) throw new RunnerConfigError("servers must be a list of 1 to 64 Lore servers");
  const servers: RunnerServer[] = [];
  for (const [i, s] of json.servers.entries()) {
    if (!isObject(s)) throw new RunnerConfigError(`servers[${i}] must be an object`);
    onlyKeys(s, ["url"], `servers[${i}].`);
    let url: string;
    try {
      url = canonicalServerUrl(s.url as string);
    } catch (e) {
      throw new RunnerConfigError(`servers[${i}].url: ${(e as Error).message}`);
    }
    const key = serverKey(url);
    if (servers.some(o => o.key === key)) throw new RunnerConfigError(`servers[${i}] repeats ${url}`);
    servers.push({ url, key });
  }

  const l = json.limits ?? {};
  if (!isObject(l)) throw new RunnerConfigError("limits must be an object");
  onlyKeys(l, ["maxHandledFiles", "maxFileMiB", "maxDownloadMiB", "heapMiB", "minFreeMiB"], "limits.");
  const limits: RunnerLimits = {
    maxHandledFiles: l.maxHandledFiles === undefined ? DEFAULT_RUNNER_LIMITS.maxHandledFiles : integer(l.maxHandledFiles, "limits.maxHandledFiles", 1, 100_000),
    maxFileBytes: l.maxFileMiB === undefined ? DEFAULT_RUNNER_LIMITS.maxFileBytes : integer(l.maxFileMiB, "limits.maxFileMiB", 1, 4096) * 1024 * 1024,
    maxDownloadBytes: l.maxDownloadMiB === undefined ? DEFAULT_RUNNER_LIMITS.maxDownloadBytes : integer(l.maxDownloadMiB, "limits.maxDownloadMiB", 1, 1_048_576) * 1024 * 1024,
    heapMiB: l.heapMiB === undefined ? DEFAULT_RUNNER_LIMITS.heapMiB : integer(l.heapMiB, "limits.heapMiB", 64, 65_536),
    minFreeBytes: l.minFreeMiB === undefined ? DEFAULT_RUNNER_LIMITS.minFreeBytes : integer(l.minFreeMiB, "limits.minFreeMiB", 0, 1_048_576) * 1024 * 1024,
  };
  let loreAccessTokenFile: string | null = null;
  if (json.loreAccessTokenFile !== undefined) {
    loreAccessTokenFile = path(json.loreAccessTokenFile, "loreAccessTokenFile");
    try {
      checkTokenServers(servers.map(s => s.url), "loreAccessTokenFile");
    } catch (e) {
      throw new RunnerConfigError((e as Error).message);
    }
  }
  return { dir, api, tokenFile, workRoot, servers, limits, loreAccessTokenFile, graphViews: json.graphViews !== false };
}

export function loadRunnerConfig(file: string, supervised: boolean): RunnerConfig {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new RunnerConfigError(`cannot read the runner configuration ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new RunnerConfigError(`the runner configuration is not valid JSON: ${file}`);
  }
  return parseRunnerConfig(json, dirname(resolve(file)), supervised);
}
