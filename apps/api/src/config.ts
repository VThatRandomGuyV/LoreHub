/**
 * The API's configuration: a JSON file whose path is in LOREHUB_CONFIG
 * (docs/design/repository-browser.md, section 5). The repository holds only
 * `lorehub.config.example.json`, with placeholders.
 *
 * Validation is strict: unknown keys are refused, so a typo can't silently
 * fall back to a default, and so is an explicit `null`. Only a missing key
 * takes the default. Limits are checked by LoreBrowser.open, which checks
 * the whole browser configuration before it touches the data directory.
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { DEFAULT_PROVISIONING_LIMITS, type ProvisioningLimits } from "@lorehub/jobs-sqlite";
import type { BrowseLimits, ServerTarget } from "@lorehub/lore-client";
import { checkTokenServers } from "@lorehub/lore-client/credentials";
import { MIN_REPORT_LIMITS, REPORT_LIMITS, type ReportLimits } from "./reports.ts";
import { MCP_LIMITS, MIN_MCP_LIMITS, type McpLimits } from "./mcp/limits.ts";
import type { BuildLimits } from "./builds/service.ts";

/** The only hosts the API may listen on: people reach it through the managed ingress (docs/access-control.md) or SSH. */
export const LOOPBACK_LISTEN_HOSTS = ["127.0.0.1", "::1", "localhost"] as const;

/**
 * Server ids that would collide with the web app's URLs, whose routes start with a server id:
 * /api/..., /assets/..., and (stage 4a) /runner/... and /admin/..., which the browser listener
 * always answers 404 so that no other listener's route is served there.
 */
export const RESERVED_SERVER_IDS = ["api", "assets", "runner", "admin"] as const;

export interface ConfiguredServer extends ServerTarget { label: string }

export interface ApiConfig {
  listen: { host: (typeof LOOPBACK_LISTEN_HOSTS)[number]; port: number };
  /** Absolute; a relative path in the file is resolved against the file's directory. */
  dataDir: string;
  servers: ConfiguredServer[];
  limits: Partial<BrowseLimits>;
  /** The built web app to serve (absolute), or null for the default, apps/web/dist, when it exists. */
  webDir: string | null;
  /** The report store (absolute). It need not exist. */
  reportsDir: string;
  /** Report limits set in the file; the rest take their defaults (REPORT_LIMITS), which are also the highest values. */
  reportLimits: Partial<ReportLimits>;
  /**
   * Durable report processing (stage 4a; docs/processing.md): the runner and admin listeners,
   * the job store and the publisher. Null (the key absent): the API browses only, as before.
   */
  processing: ProcessingConfig | null;
  /**
   * The Lore access token file (docs/operations.md): the API's browsing and discovery send this
   * token to Lore. Every server must then be loopback (lore:// has no TLS). Null: no token.
   */
  loreAccessTokenFile: string | null;
  /** Who may use the browser listener (item 4, D031; docs/access-control.md). Required: no default. */
  auth: AuthConfig;
  /**
   * Repository creation through LoreHub (self-service S2; docs/repository-provisioning.md). Null
   * (the key absent): creation is off everywhere. A server not listed: off there.
   */
  provisioning: ProvisioningConfig | null;
  /**
   * Read-only MCP (docs/mcp.md): `{ "enabled": true, "limits"?: {...} }`. Null (the key absent, or
   * enabled false): off, and /api/mcp does not exist.
   */
  mcp: { limits: Partial<McpLimits> } | null;
  /**
   * Game builds (docs/builds.md): the builder listener, where logs and packages are kept, and the
   * limits. Null (the key absent): off. On, nothing is built until the operator configures a
   * repository's builds (`lorehub-admin build configure`). Needs `processing`.
   */
  builds: BuildsConfig | null;
}

export interface BuildsConfig {
  /** Absolute; outside the report store. */
  dir: string;
  listen: { host: (typeof LOOPBACK_LISTEN_HOSTS)[number]; port: number };
  limits: BuildLimits;
  /** Whether people who can read a repository can download its packages in the browser. */
  downloads: boolean;
}

const MIB = 1024 * 1024;
/** Each limit's default, lowest and highest value, as the file writes them. */
export const BUILD_LIMITS = {
  concurrent: [1, 1, 8], maxPackageMiB: [2048, 1, 65_536], maxStoredMiB: [20_480, 1, 16_777_216], keepPackages: [5, 1, 1000],
} as const;

/**
 * The servers LoreHub may create repositories on, each with its own Lore token (a separate
 * subject with `read` only: SS-3), used for nothing but the create call; and the limits.
 * Needs cloudflare-access mode with `auth.publicOrigin` (creation is a state-changing request;
 * SS-12: never in development mode).
 */
export interface ProvisioningConfig {
  /** Configured server id to its provisioning token file (absolute). */
  servers: ReadonlyMap<string, { loreAccessTokenFile: string }>;
  limits: ProvisioningLimits;
}

/** The highest value a provisioning limit may be configured to. */
export const MAX_PROVISIONING_LIMIT = 10_000;

/**
 * `cloudflare-access`: Cloudflare Access application tokens, verified against the team's keys;
 * repository grants in the job store (needs `processing`). `development`: no identity, every
 * configured repository readable; for development and synthetic sandboxes only.
 */
export type AuthConfig =
  | { mode: "development" }
  | {
    mode: "cloudflare-access";
    /** The team domain, e.g. https://example.cloudflareaccess.com: the tokens' issuer; its keys are at /cdn-cgi/access/certs. */
    teamDomain: string;
    /** The Access application's AUD tag: the tokens' audience. */
    audience: string;
    /** Community visibility: authenticated principals may read the repositories marked community. Default false. */
    community: boolean;
    /**
     * The origin people open LoreHub at, e.g. https://lorehub.example.com (self-service S1). A
     * state-changing browser request (collaborator changes) must carry exactly this `Origin`.
     * Absent: every state-changing request is refused (403 forbidden_origin); reads are unaffected.
     */
    publicOrigin?: string;
  };

export const AUTH_MODES = ["cloudflare-access", "development"] as const;

/** The two processing listeners. Loopback only: TLS for a remote runner listener is stage 6. */
export interface ProcessingConfig {
  runner: { host: (typeof LOOPBACK_LISTEN_HOSTS)[number]; port: number; supervise: SuperviseConfig | null };
  admin: { host: (typeof LOOPBACK_LISTEN_HOSTS)[number]; port: number };
  /** Stage 7a (docs/discovery.md): enqueue report jobs for new revisions of these branches. Null: none. */
  discovery: DiscoveryConfig | null;
}

/** One configured monitored repository: a configured server id, the repository's name, the branches to follow. */
export interface DiscoveryTarget { server: string; repository: string; branches: string[] }

export interface DiscoveryConfig {
  /** Pause between the end of one pass and the start of the next. */
  intervalMs: number;
  /** The most jobs one pass enqueues for one branch; the rest follow in later passes, oldest first. */
  revisionsPerPass: number;
  /** How many revisions a pass reads back from a branch's head looking for its checkpoint before it reports the branch as stalled. */
  historyLimit: number;
  /**
   * Configured targets (0–100). Self-service S3: they share MAX_DISCOVERY_TARGETS with the
   * repositories enrolled in the job store (docs/discovery.md, "Enrolled repositories").
   */
  targets: DiscoveryTarget[];
}

export const DISCOVERY_DEFAULTS = { intervalSeconds: 60, revisionsPerPass: 20, historyLimit: 1000 } as const;
const DISCOVERY_RANGES = { intervalSeconds: [5, 3600], revisionsPerPass: [1, 100], historyLimit: [10, 100_000] } as const;
export const MAX_DISCOVERY_TARGETS = 100;
export const MAX_DISCOVERY_BRANCHES = 50;

/**
 * Profile A (stage 4b, docs/runner.md): the API starts one runner child with this runner
 * configuration file, gives it its token on stdin, and restarts it if it fails.
 */
export interface SuperviseConfig {
  /** The runner's own configuration file (absolute). */
  config: string;
  /** The runner record the API owns for it. Default "supervised". */
  name: string;
}

export const DEFAULT_SUPERVISED_NAME = "supervised";

export const DEFAULT_RUNNER_PORT = 4301;
export const DEFAULT_ADMIN_PORT = 4302;
export const DEFAULT_BUILDER_PORT = 4303;

export class ConfigError extends Error {
  constructor(message: string) {
    super(`invalid LoreHub configuration: ${message}`);
    this.name = "ConfigError";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function onlyKeys(value: Record<string, unknown>, allowed: string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new ConfigError(`unknown key "${key}" in ${where}`);
  }
}

/** The value of `key`, or undefined when the key is absent. An explicit null is refused, not taken as absent. */
function field(value: Record<string, unknown>, key: string, where: string): unknown {
  if (!Object.hasOwn(value, key)) return undefined;
  const v = value[key];
  if (v === null || v === undefined) throw new ConfigError(`${where}${key} must not be null; leave it out to use the default`);
  return v;
}

/** Reads and validates the configuration file at `path`. */
export function loadConfig(path: string): ApiConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new ConfigError(`cannot read ${path}: ${(e as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`${path} is not valid JSON: ${(e as Error).message}`);
  }
  return parseConfig(json, dirname(resolve(path)));
}

/** Validates parsed configuration. `baseDir` resolves a relative `dataDir`. */
export function parseConfig(json: unknown, baseDir: string): ApiConfig {
  if (!isObject(json)) throw new ConfigError("the file must hold a JSON object");
  onlyKeys(json, ["listen", "dataDir", "servers", "limits", "webDir", "reportsDir", "reportLimits", "processing", "loreAccessTokenFile", "auth", "provisioning", "mcp", "builds"], "the configuration");

  const listen = field(json, "listen", "") ?? {};
  if (!isObject(listen)) throw new ConfigError("listen must be an object");
  onlyKeys(listen, ["host", "port"], "listen");
  const host = field(listen, "host", "listen.") ?? "127.0.0.1";
  if (typeof host !== "string" || !(LOOPBACK_LISTEN_HOSTS as readonly string[]).includes(host)) {
    throw new ConfigError(`listen.host must be one of ${LOOPBACK_LISTEN_HOSTS.join(", ")}: the API has no authentication and serves this machine only`);
  }
  const port = field(listen, "port", "listen.") ?? 4300;
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) throw new ConfigError("listen.port must be an integer from 1 to 65535");

  const dataDir = field(json, "dataDir", "") ?? ".lorehub-data";
  if (typeof dataDir !== "string" || dataDir.trim() === "") throw new ConfigError("dataDir must be a non-empty path");

  if (!Array.isArray(json.servers) || json.servers.length === 0) throw new ConfigError("servers must list at least one Lore server");
  const servers = json.servers.map((s: unknown, i: number): ConfiguredServer => {
    if (!isObject(s)) throw new ConfigError(`servers[${i}] must be an object`);
    onlyKeys(s, ["id", "label", "url"], `servers[${i}]`);
    if (typeof s.id !== "string") throw new ConfigError(`servers[${i}].id must be a string`);
    if ((RESERVED_SERVER_IDS as readonly string[]).includes(s.id.toLowerCase())) {
      throw new ConfigError(`servers[${i}].id must not be ${RESERVED_SERVER_IDS.map(r => `"${r}"`).join(", ")}: the web app's URLs start with the server id`);
    }
    if (typeof s.url !== "string") throw new ConfigError(`servers[${i}].url must be a string`);
    const label = field(s, "label", `servers[${i}].`) ?? s.id;
    if (typeof label !== "string" || label.trim() === "" || label.length > 100) throw new ConfigError(`servers[${i}].label must be a non-empty string of at most 100 characters`);
    return { id: s.id, label, url: s.url };
  });

  const webDir = field(json, "webDir", "");
  if (webDir !== undefined && (typeof webDir !== "string" || webDir.trim() === "")) throw new ConfigError("webDir must be a non-empty path");

  const limits = field(json, "limits", "") ?? {};
  if (!isObject(limits)) throw new ConfigError("limits must be an object");
  for (const [key, value] of Object.entries(limits)) {
    if (value === null) throw new ConfigError(`limits.${key} must not be null; leave it out to use the default`);
  }

  const reportsDir = field(json, "reportsDir", "") ?? ".lorehub-reports";
  if (typeof reportsDir !== "string" || reportsDir.trim() === "") throw new ConfigError("reportsDir must be a non-empty path");

  const reportLimits = field(json, "reportLimits", "") ?? {};
  if (!isObject(reportLimits)) throw new ConfigError("reportLimits must be an object");
  onlyKeys(reportLimits, Object.keys(REPORT_LIMITS), "reportLimits");
  for (const key of Object.keys(reportLimits) as (keyof ReportLimits)[]) {
    const value = field(reportLimits, key, "reportLimits.");
    const min = MIN_REPORT_LIMITS[key], max = REPORT_LIMITS[key];
    if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
      throw new ConfigError(`reportLimits.${key} must be an integer from ${min} to ${max}`);
    }
  }

  const processing = parseProcessing(field(json, "processing", ""), port as number, baseDir, servers);

  const tokenFile = field(json, "loreAccessTokenFile", "");
  if (tokenFile !== undefined) {
    if (typeof tokenFile !== "string" || tokenFile.trim() === "") throw new ConfigError("loreAccessTokenFile must be a non-empty path");
    try {
      checkTokenServers(servers.map(s => s.url), "loreAccessTokenFile");
    } catch (e) {
      throw new ConfigError((e as Error).message);
    }
  }

  const auth = parseAuth(field(json, "auth", ""), processing !== null);
  const provisioning = parseProvisioning(field(json, "provisioning", ""), baseDir, servers, auth,
    tokenFile === undefined ? null : resolve(baseDir, tokenFile as string));

  return {
    listen: { host: host as ApiConfig["listen"]["host"], port: port as number },
    dataDir: resolve(baseDir, dataDir),
    servers,
    limits: limits as Partial<BrowseLimits>,
    webDir: webDir === undefined ? null : resolve(baseDir, webDir as string),
    reportsDir: resolve(baseDir, reportsDir),
    reportLimits: reportLimits as Partial<ReportLimits>,
    processing,
    loreAccessTokenFile: tokenFile === undefined ? null : resolve(baseDir, tokenFile as string),
    auth,
    provisioning,
    mcp: parseMcp(field(json, "mcp", "")),
    builds: parseBuilds(field(json, "builds", ""), baseDir, port as number, processing, resolve(baseDir, reportsDir)),
  };
}

function parseBuilds(value: unknown, baseDir: string, browserPort: number, processing: ProcessingConfig | null, reportsDir: string): BuildsConfig | null {
  if (value === undefined) return null;
  if (!isObject(value)) throw new ConfigError("builds must be an object");
  onlyKeys(value, ["dir", "listen", "limits", "downloads"], "builds");
  if (!processing) throw new ConfigError("builds needs a processing section: builds are kept in the job store and managed through the admin listener");
  const dirValue = field(value, "dir", "builds.") ?? ".lorehub-builds";
  if (typeof dirValue !== "string" || dirValue.trim() === "") throw new ConfigError("builds.dir must be a non-empty path");
  const dir = resolve(baseDir, dirValue);
  const inside = (child: string, parent: string) => { const r = relative(parent, child); return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r)); };
  if (inside(dir, reportsDir) || inside(reportsDir, dir)) throw new ConfigError("builds.dir must be outside the report store (reportsDir), and the report store outside it");
  const listen = field(value, "listen", "builds.") ?? {};
  if (!isObject(listen)) throw new ConfigError("builds.listen must be an object");
  onlyKeys(listen, ["host", "port"], "builds.listen");
  const host = field(listen, "host", "builds.listen.") ?? "127.0.0.1";
  if (!(LOOPBACK_LISTEN_HOSTS as readonly unknown[]).includes(host)) throw new ConfigError(`builds.listen.host must be one of ${LOOPBACK_LISTEN_HOSTS.join(", ")}: a builder on another machine reaches it through SSH forwarding`);
  const port = field(listen, "port", "builds.listen.") ?? DEFAULT_BUILDER_PORT;
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) throw new ConfigError("builds.listen.port must be an integer from 1 to 65535");
  if ([browserPort, processing.runner.port, processing.admin.port].includes(port as number)) throw new ConfigError("builds.listen.port must differ from the ports of listen and processing: each listener serves only its own routes");
  const given = field(value, "limits", "builds.") ?? {};
  if (!isObject(given)) throw new ConfigError("builds.limits must be an object");
  onlyKeys(given, Object.keys(BUILD_LIMITS), "builds.limits");
  const limit = (key: keyof typeof BUILD_LIMITS): number => {
    const [standard, min, max] = BUILD_LIMITS[key];
    const v = field(given, key, "builds.limits.") ?? standard;
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw new ConfigError(`builds.limits.${key} must be an integer from ${min} to ${max}`);
    return v as number;
  };
  const limits = { concurrent: limit("concurrent"), maxPackageBytes: limit("maxPackageMiB") * MIB, maxStoredBytes: limit("maxStoredMiB") * MIB, keepPackages: limit("keepPackages") };
  if (limits.maxPackageBytes > limits.maxStoredBytes) throw new ConfigError("builds.limits.maxPackageMiB must not be more than builds.limits.maxStoredMiB");
  const downloads = field(value, "downloads", "builds.") ?? false;
  if (typeof downloads !== "boolean") throw new ConfigError("builds.downloads must be true or false");
  return { dir, listen: { host: host as BuildsConfig["listen"]["host"], port: port as number }, limits, downloads };
}

/** The `mcp` section: off unless `enabled` is true; limits can be lowered, not raised. */
function parseMcp(value: unknown): ApiConfig["mcp"] {
  if (value === undefined) return null;
  if (!isObject(value)) throw new ConfigError("mcp must be an object");
  onlyKeys(value, ["enabled", "limits"], "mcp");
  const enabled = field(value, "enabled", "mcp.");
  if (typeof enabled !== "boolean") throw new ConfigError("mcp.enabled must be true or false");
  const limits = field(value, "limits", "mcp.") ?? {};
  if (!isObject(limits)) throw new ConfigError("mcp.limits must be an object");
  onlyKeys(limits, Object.keys(MCP_LIMITS), "mcp.limits");
  for (const key of Object.keys(limits) as (keyof McpLimits)[]) {
    const v = field(limits, key, "mcp.limits.");
    const min = MIN_MCP_LIMITS[key], max = MCP_LIMITS[key];
    if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) throw new ConfigError(`mcp.limits.${key} must be an integer from ${min} to ${max}`);
  }
  return enabled ? { limits: limits as Partial<McpLimits> } : null;
}

function parseProvisioning(value: unknown, baseDir: string, servers: ConfiguredServer[], auth: AuthConfig, browsingTokenFile: string | null): ProvisioningConfig | null {
  if (value === undefined) return null;
  const where = "provisioning";
  if (!isObject(value)) throw new ConfigError(`${where} must be an object`);
  onlyKeys(value, ["servers", "limits"], where);
  if (auth.mode !== "cloudflare-access") throw new ConfigError(`${where} needs auth.mode cloudflare-access: repositories are created for signed-in people only, never in development mode`);
  if (auth.publicOrigin === undefined) throw new ConfigError(`${where} needs auth.publicOrigin: creating a repository is a state-changing request, refused without it`);
  const list = field(value, "servers", `${where}.`);
  if (!isObject(list) || Object.keys(list).length === 0) throw new ConfigError(`${where}.servers must map at least one configured server id to { "loreAccessTokenFile": ... }`);
  const enabled = new Map<string, { loreAccessTokenFile: string }>();
  for (const [id, entry] of Object.entries(list)) {
    const at = `${where}.servers.${id}`;
    if (!servers.some(s => s.id === id)) throw new ConfigError(`${at}: not a configured server id`);
    if (!isObject(entry)) throw new ConfigError(`${at} must be an object`);
    onlyKeys(entry, ["loreAccessTokenFile"], at);
    const file = field(entry, "loreAccessTokenFile", `${at}.`);
    if (typeof file !== "string" || file.trim() === "") throw new ConfigError(`${at}.loreAccessTokenFile must be the path of that server's provisioning token file`);
    const path = resolve(baseDir, file);
    if (path === browsingTokenFile) throw new ConfigError(`${at}.loreAccessTokenFile must not be loreAccessTokenFile: the provisioning token is a separate credential (docs/repository-provisioning.md)`);
    try {
      checkTokenServers([servers.find(s => s.id === id)!.url], `${at}.loreAccessTokenFile`);
    } catch (e) {
      throw new ConfigError((e as Error).message);
    }
    enabled.set(id, { loreAccessTokenFile: path });
  }
  const limitsValue = field(value, "limits", `${where}.`) ?? {};
  if (!isObject(limitsValue)) throw new ConfigError(`${where}.limits must be an object`);
  onlyKeys(limitsValue, Object.keys(DEFAULT_PROVISIONING_LIMITS), `${where}.limits`);
  const limits: ProvisioningLimits = { ...DEFAULT_PROVISIONING_LIMITS };
  for (const key of Object.keys(limitsValue) as (keyof ProvisioningLimits)[]) {
    const v = field(limitsValue, key, `${where}.limits.`);
    if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > MAX_PROVISIONING_LIMIT) throw new ConfigError(`${where}.limits.${key} must be an integer from 1 to ${MAX_PROVISIONING_LIMIT}`);
    limits[key] = v as number;
  }
  return { servers: enabled, limits };
}

function parseAuth(value: unknown, hasProcessing: boolean): AuthConfig {
  if (value === undefined) {
    throw new ConfigError('auth is required: { "mode": "cloudflare-access", "teamDomain": ..., "audience": ... } for people, or { "mode": "development" } for development and synthetic sandboxes only (docs/access-control.md)');
  }
  if (!isObject(value)) throw new ConfigError("auth must be an object");
  const mode = field(value, "mode", "auth.");
  if (mode === "development") {
    onlyKeys(value, ["mode"], "auth (development mode)");
    return { mode };
  }
  if (mode !== "cloudflare-access") throw new ConfigError(`auth.mode must be one of ${AUTH_MODES.join(", ")}`);
  onlyKeys(value, ["mode", "teamDomain", "audience", "community", "publicOrigin"], "auth");
  const domain = field(value, "teamDomain", "auth.");
  let url: URL | null = null;
  try {
    url = typeof domain === "string" ? new URL(domain) : null;
  } catch { /* refused below */ }
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash) {
    throw new ConfigError("auth.teamDomain must be the team domain as an https origin with no path, e.g. https://example.cloudflareaccess.com");
  }
  const audience = field(value, "audience", "auth.");
  if (typeof audience !== "string" || !/^[!-~]{1,255}$/.test(audience)) throw new ConfigError("auth.audience must be the Access application's AUD tag");
  const community = field(value, "community", "auth.") ?? false;
  if (typeof community !== "boolean") throw new ConfigError("auth.community must be true or false");
  if (!hasProcessing) throw new ConfigError("auth.mode cloudflare-access needs a processing section: repository grants are kept in the job store and managed through the admin listener");
  const origin = field(value, "publicOrigin", "auth.");
  let publicOrigin: URL | null = null;
  if (origin !== undefined) {
    try {
      publicOrigin = typeof origin === "string" ? new URL(origin) : null;
    } catch { /* refused below */ }
    if (!publicOrigin || publicOrigin.protocol !== "https:" || publicOrigin.username || publicOrigin.password || publicOrigin.pathname !== "/" || publicOrigin.search || publicOrigin.hash || origin !== publicOrigin.origin) {
      throw new ConfigError("auth.publicOrigin must be the https origin people open LoreHub at, with no path or trailing slash, e.g. https://lorehub.example.com");
    }
  }
  return { mode, teamDomain: url.origin, audience, community, ...(publicOrigin && { publicOrigin: publicOrigin.origin }) };
}

function parseListener(value: unknown, name: "runner" | "admin", defaultPort: number): ProcessingConfig["admin"] {
  const where = `processing.${name}`;
  const v = value ?? {};
  if (!isObject(v)) throw new ConfigError(`${where} must be an object`);
  onlyKeys(v, name === "runner" ? ["host", "port", "supervise"] : ["host", "port"], where);
  const host = field(v, "host", `${where}.`) ?? "127.0.0.1";
  if (typeof host !== "string" || !(LOOPBACK_LISTEN_HOSTS as readonly string[]).includes(host)) {
    throw new ConfigError(`${where}.host must be one of ${LOOPBACK_LISTEN_HOSTS.join(", ")}: `
      + (name === "admin" ? "the admin listener serves this machine only" : "a runner listener on another address needs TLS, which is not supported yet"));
  }
  const port = field(v, "port", `${where}.`) ?? defaultPort;
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) throw new ConfigError(`${where}.port must be an integer from 1 to 65535`);
  return { host: host as ProcessingConfig["runner"]["host"], port: port as number };
}

function parseSupervise(value: unknown, baseDir: string): SuperviseConfig | null {
  if (value === undefined || value === null) return null;
  const where = "processing.runner.supervise";
  if (!isObject(value)) throw new ConfigError(`${where} must be an object`);
  onlyKeys(value, ["config", "name"], where);
  const config = field(value, "config", `${where}.`);
  if (typeof config !== "string" || config.length === 0) throw new ConfigError(`${where}.config must be the path of the runner's configuration file`);
  const name = field(value, "name", `${where}.`) ?? DEFAULT_SUPERVISED_NAME;
  if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw new ConfigError(`${where}.name must be a runner name (1 to 64 letters, digits, dots, dashes or underscores)`);
  return { config: resolve(baseDir, config), name };
}

function parseDiscovery(value: unknown, servers: ConfiguredServer[]): DiscoveryConfig | null {
  if (value === undefined) return null;
  const where = "processing.discovery";
  if (!isObject(value)) throw new ConfigError(`${where} must be an object`);
  onlyKeys(value, ["intervalSeconds", "revisionsPerPass", "historyLimit", "targets"], where);
  const integer = (name: keyof typeof DISCOVERY_RANGES) => {
    const v = field(value, name, `${where}.`) ?? DISCOVERY_DEFAULTS[name];
    const [min, max] = DISCOVERY_RANGES[name];
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw new ConfigError(`${where}.${name} must be an integer from ${min} to ${max}`);
    return v as number;
  };
  // S3: targets may be left out (or empty): discovery then follows enrolled repositories only.
  // Configured and enrolled repositories share the one limit (docs/discovery.md).
  const targets = value.targets ?? [];
  if (!Array.isArray(targets) || targets.length > MAX_DISCOVERY_TARGETS) {
    throw new ConfigError(`${where}.targets must list at most ${MAX_DISCOVERY_TARGETS} repositories to monitor`);
  }
  const seen = new Set<string>();
  const parsed = targets.map((t: unknown, i: number): DiscoveryTarget => {
    const at = `${where}.targets[${i}]`;
    if (!isObject(t)) throw new ConfigError(`${at} must be an object`);
    onlyKeys(t, ["server", "repository", "branches"], at);
    if (typeof t.server !== "string" || !servers.some(s => s.id === t.server)) throw new ConfigError(`${at}.server must be the id of a configured server`);
    if (typeof t.repository !== "string" || t.repository.length < 1 || t.repository.length > 255) throw new ConfigError(`${at}.repository must be a repository name (1 to 255 characters)`);
    const branches = t.branches;
    if (!Array.isArray(branches) || branches.length === 0 || branches.length > MAX_DISCOVERY_BRANCHES
      || !branches.every(b => typeof b === "string" && b.length >= 1 && b.length <= 255)) {
      throw new ConfigError(`${at}.branches must list 1 to ${MAX_DISCOVERY_BRANCHES} branch names`);
    }
    // Lore compares branch names regardless of case.
    if (new Set(branches.map(b => (b as string).toLowerCase())).size !== branches.length) throw new ConfigError(`${at}.branches names a branch twice`);
    const id = JSON.stringify([t.server, t.repository]);
    if (seen.has(id)) throw new ConfigError(`${at} repeats a repository: list all its branches in one entry`);
    seen.add(id);
    return { server: t.server, repository: t.repository, branches: branches as string[] };
  });
  return { intervalMs: integer("intervalSeconds") * 1000, revisionsPerPass: integer("revisionsPerPass"), historyLimit: integer("historyLimit"), targets: parsed };
}

function parseProcessing(value: unknown, browserPort: number, baseDir: string, servers: ConfiguredServer[]): ProcessingConfig | null {
  if (value === undefined) return null;
  if (!isObject(value)) throw new ConfigError("processing must be an object");
  onlyKeys(value, ["runner", "admin", "discovery"], "processing");
  const runnerValue = field(value, "runner", "processing.");
  const runner = {
    ...parseListener(runnerValue, "runner", DEFAULT_RUNNER_PORT),
    supervise: parseSupervise(isObject(runnerValue) ? field(runnerValue, "supervise", "processing.runner.") : undefined, baseDir),
  };
  const admin = parseListener(field(value, "admin", "processing."), "admin", DEFAULT_ADMIN_PORT);
  if (new Set([browserPort, runner.port, admin.port]).size !== 3) {
    throw new ConfigError("listen.port, processing.runner.port and processing.admin.port must be three different ports: each listener serves only its own routes");
  }
  return { runner, admin, discovery: parseDiscovery(field(value, "discovery", "processing."), servers) };
}
