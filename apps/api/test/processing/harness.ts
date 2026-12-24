// Test harness for stage 4a: an API with processing on free loopback ports, a fake browser for
// the Lore calls (the real LoreBrowser still holds the data directory lock), an admin client and a
// scripted fake runner. Everything is synthetic; no Lore server is needed.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RevisionDetail } from "@lorehub/api-types";
import { BrowseError, serverKey, type LoreBrowser } from "@lorehub/lore-client";
import { PROCESSOR_VERSION, type StoredReport } from "@lorehub/report-store";
import { parseConfig, type ApiConfig, type DiscoveryConfig } from "../../src/config.ts";
import { startApi, type RunningApi, type StartOptions } from "../../src/main.ts";
import { parseProcStat } from "../../src/processing/supervisor.ts";
import type { RepositoryBrowser } from "../../src/server.ts";
import { cleanupStack } from "../cleanup.ts";
import { BASE, ID, POSIX, REV, SERVERS, envelope } from "../report-fixtures.ts";

export { BASE, ID, POSIX, REV, SERVERS };
export const SERVER_KEYS = { local: serverKey(SERVERS[0]!.url) };

export const freePort = () => new Promise<number>(resolve => {
  const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
});

export async function freePorts(n: number): Promise<number[]> {
  const ports = new Set<number>();
  while (ports.size < n) ports.add(await freePort());
  return [...ports];
}

/** What the fake Lore side answers: the repository `game` with id `repositoryId`, any revision with base `base`, `head` (default REV) on its branch `main` and `release`, if set, on the branch of that name; no listing while it is `down`.
 * `parents`: each revision's first parent, for the history. `reading` runs whenever a history is asked for, `listing` whenever the repositories are. */
export interface FakeLore {
  repositoryId: string; base: string | null; calls: number; head?: string; release?: string; down?: boolean;
  parents?: Record<string, string | undefined>; reading?: () => void; listing?: () => void;
}

export function fakeBrowser(opened: LoreBrowser, lore: FakeLore): RepositoryBrowser {
  const unavailable = async () => { throw new BrowseError("lore_unavailable", "no Lore server in this test"); };
  return {
    stats: () => opened.stats(),
    repositories: async (server: string) => {
      lore.calls++;
      if (lore.down) await unavailable();
      lore.listing?.();
      return [{ server, name: "game", id: lore.repositoryId }];
    },
    revision: async (_server: string, name: string, revision: string): Promise<RevisionDetail> => {
      lore.calls++;
      if (name !== "game") throw new BrowseError("repository_not_found", "repository not found");
      return {
        revision, number: 2, parents: lore.base ? [lore.base] : [], message: "synthetic", timestamp: 0, author: null,
        repositoryId: lore.repositoryId, base: lore.base, changes: [], warnings: [], incomplete: false,
      };
    },
    repository: async (server: string, name: string, guard?: (id: string) => void) => {
      guard?.(lore.repositoryId);
      return { server, name, id: lore.repositoryId, defaultBranch: "main", description: "", createdAt: null };
    },
    resolveBranch: async (_server: string, _name: string, branch: string, guard?: (id: string) => void) => {
      guard?.(lore.repositoryId);
      const revision = branch === "main" ? lore.head ?? REV : branch === "release" ? lore.release : undefined;
      if (!revision) throw new BrowseError("branch_not_found", "branch not found");
      return { branch, revision, repositoryId: lore.repositoryId };
    },
    history: async (_server: string, _name: string, anchor: string, { limit = 100 }: { limit?: number }, guard?: (id: string) => void) => {
      lore.calls++;
      lore.reading?.();
      if (!lore.parents || lore.down) return unavailable();
      guard?.(lore.repositoryId);
      const revisions = [];
      for (let at: string | undefined = anchor; at !== undefined && revisions.length < limit; at = lore.parents[at]) {
        revisions.push({ revision: at, number: 1, parents: lore.parents[at] === undefined ? [] : [lore.parents[at]!], message: `message of ${at.slice(0, 4)}`, timestamp: 0, author: null });
      }
      return { repositoryId: lore.repositoryId, anchor, revisions, nextCursor: null };
    },
    branches: unavailable, resolveRevision: unavailable, merges: unavailable, fileHistory: unavailable, tree: unavailable, blob: unavailable, download: unavailable,
  } as RepositoryBrowser;
}

export interface Harness {
  dir: string;
  dataDir: string;
  reportsDir: string;
  config: ApiConfig;
  api: RunningApi;
  lore: FakeLore;
  admin: AdminClient;
  /** Starts another API on the same directories (after `api.stop()`). */
  restart(options?: StartOptions): Promise<RunningApi>;
  defer(step: () => unknown): void;
  spoolFiles(): string[];
}

export interface HarnessOptions extends StartOptions {
  /** Reuse these directories (a second API). */
  dir?: string;
  logLevel?: string;
  /** Stage 4b: a supervised runner (profile A) with this runner configuration file. */
  supervise?: { config: string; name?: string };
  /** Stage 7a: automatic discovery with this configuration. */
  discovery?: DiscoveryConfig;
  /** Item 4: the browser listener's identity mode (default development). */
  auth?: ApiConfig["auth"];
  /** Game builds (docs/builds.md) with these limits (default: no builds section). */
  builds?: object;
  /** `builds.downloads`. */
  downloads?: boolean;
}

/** A temporary directory with a configuration that enables processing on three free ports, and builds on a fourth. */
export async function makeConfig(dir: string, builds?: object, downloads = false): Promise<ApiConfig> {
  const [browser, runner, admin, builder] = await freePorts(4);
  return parseConfig({
    listen: { host: "127.0.0.1", port: browser }, dataDir: "data", reportsDir: "reports",
    servers: SERVERS, processing: { runner: { port: runner }, admin: { port: admin } }, auth: { mode: "development" },
    ...(builds && { builds: { dir: "builds", listen: { port: builder }, limits: builds, downloads } }),
  }, dir);
}

export async function harness(t: { after(fn: () => unknown): void }, options: HarnessOptions = {}): Promise<Harness> {
  const defer = cleanupStack(t);
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "lorehub-processing-"));
  if (!options.dir) {
    defer(() => {
      if (POSIX) try { chmodSync(dir, 0o700); } catch { /* gone */ }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
  }
  const config = await makeConfig(dir, options.builds, options.downloads);
  if (options.supervise) config.processing!.runner.supervise = { config: options.supervise.config, name: options.supervise.name ?? "supervised" };
  if (options.discovery) config.processing!.discovery = options.discovery;
  if (options.auth) config.auth = options.auth;
  const lore: FakeLore = { repositoryId: ID, base: BASE, calls: 0 };
  const start = async (o: StartOptions) => {
    const api = await startApi(config, options.logLevel ?? "silent", { browser: opened => fakeBrowser(opened, lore), ...o });
    defer(() => api.stop());
    return api;
  };
  const api = await start(options);
  const h: Harness = {
    dir, dataDir: config.dataDir, reportsDir: config.reportsDir, config, api, lore,
    admin: new AdminClient(api),
    restart: async (o = {}) => {
      const next = await start({ ...options, ...o });
      h.api = next;
      h.admin = new AdminClient(next);
      return next;
    },
    defer,
    spoolFiles: () => readdirSync(join(config.dataDir, "spool")),
  };
  return h;
}

// ---------------------------------------------------------------- a terminal

/** Why a test that needs a real terminal is skipped here; false where util-linux's `script` can make one. */
export const NO_TERMINAL = !(process.platform === "linux" && /util-linux/.test(spawnSync("script", ["--version"], { encoding: "utf8" }).stdout ?? ""))
  && "needs a real terminal: Linux and util-linux's script";

/**
 * Runs a TypeScript program in a terminal of its own, until the test ends. Killing the returned
 * process closes the terminal; its stdin is the keyboard, its stdout what the terminal shows.
 */
export function inTerminal(t: { after(fn: () => unknown): void }, program: string, env: Record<string, string>): ChildProcess {
  const terminal = spawn("script", ["-qfec", `exec "${process.execPath}" --experimental-strip-types --no-warnings "${program}"`, "/dev/null"], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => terminal.kill("SIGKILL"));
  return terminal;
}

/** Linux: whether a process has ended. One whose end nobody collects (a container without an init) stays as a zombie. */
export function hasEnded(pid: number): boolean {
  try {
    return ["Z", "X"].includes(parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"))!.state);
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------- HTTP

export interface Answer { status: number; headers: IncomingHttpHeaders; body: any; text: string }

/** One request on its own connection (agent: false), body sent whole. */
export function call(base: string, method: string, path: string, options: { headers?: Record<string, string>; body?: Buffer | string | object; host?: string } = {}): Promise<Answer> {
  const url = new URL(path, base);
  const body = options.body === undefined ? undefined : Buffer.isBuffer(options.body) || typeof options.body === "string" ? Buffer.from(options.body) : Buffer.from(JSON.stringify(options.body));
  const headers: Record<string, string> = {
    host: options.host ?? url.host,
    ...(body !== undefined && !Buffer.isBuffer(options.body) && typeof options.body !== "string" && { "content-type": "application/json" }),
    ...(body !== undefined && { "content-length": String(body.length) }),
    ...options.headers,
  };
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method, headers, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: unknown = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
        resolve({ status: res.statusCode!, headers: res.headers, body: json, text });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * Sends the headers only, then waits for the answer while the body is still unsent (A35.1). The
 * connection is destroyed afterwards; `sent` says how many body bytes were written (0).
 */
export function headersOnly(base: string, path: string, headers: Record<string, string>): Promise<{ status: number; headers: IncomingHttpHeaders; body: any; sent: number }> {
  const url = new URL(path, base);
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { host: url.host, ...headers }, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        let json: unknown = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* not JSON */ }
        resolve({ status: res.statusCode!, headers: res.headers, body: json, sent: 0 });
        req.destroy();
      });
    });
    req.on("error", e => reject(e));
    req.flushHeaders();
  });
}

/** An upload whose body is written by the test, piece by piece. */
export function openUpload(base: string, path: string, headers: Record<string, string>) {
  const url = new URL(path, base);
  let settle!: (a: Answer | Error) => void;
  const answer = new Promise<Answer | Error>(r => { settle = r; });
  const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { host: url.host, ...headers }, agent: false }, res => {
    const chunks: Buffer[] = [];
    res.on("data", c => chunks.push(c));
    res.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let json: unknown = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      settle({ status: res.statusCode!, headers: res.headers, body: json, text });
    });
  });
  req.on("error", e => settle(e));
  req.flushHeaders();
  return {
    write: (bytes: Buffer) => new Promise<void>(r => { req.write(bytes, () => r()); }),
    end: (bytes?: Buffer) => { req.end(bytes); },
    destroy: () => { req.destroy(); },
    answer,
  };
}

export const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

// ---------------------------------------------------------------- admin

export class AdminClient {
  readonly api: RunningApi;
  constructor(api: RunningApi) {
    this.api = api;
  }
  call(method: string, path: string, body?: object): Promise<Answer> {
    return call(this.api.adminUrl!, method, path, { headers: { authorization: `Bearer ${readToken(this.api)}` }, ...(body && { body }) });
  }
  async enqueue(revision = REV, repository = "game"): Promise<any> {
    const r = await this.call("POST", "/admin/v1/jobs", { server: "local", repository, revision });
    if (r.status !== 201 && r.status !== 200) throw new Error(`enqueue: ${r.status} ${r.text}`);
    return r.body.job;
  }
  async job(id: string): Promise<any> {
    const r = await this.call("GET", `/admin/v1/jobs/${id}`);
    if (r.status !== 200) throw new Error(`job: ${r.status} ${r.text}`);
    return r.body;
  }
  async status(): Promise<any> {
    const r = await this.call("GET", "/admin/v1/status");
    if (r.status !== 200) throw new Error(`status: ${r.status} ${r.text}`);
    return r.body;
  }
  async addRunner(name = "runner-1", servers = ["local"]): Promise<FakeRunner> {
    const r = await this.call("POST", "/admin/v1/runners", { name, servers });
    if (r.status !== 201) throw new Error(`runner add: ${r.status} ${r.text}`);
    return new FakeRunner(this.api.runnerUrl!, r.body.token as string, r.body.runner.id as string);
  }
}

export function readToken(api: RunningApi): string {
  return readFileSync(api.processing!.adminTokenPath, "utf8").trim();
}

// ---------------------------------------------------------------- the fake runner

export interface Claim {
  job: { id: string; key: { server: string; repositoryId: string; revision: string; processorVersion: string }; repositoryName: string | null; baseline: string; limits: object };
  cycle: number; attempt: string; generation: string; leaseToken: string; leaseExpiresAt: number;
}

/** A scripted runner: the protocol of section 12, nothing more. */
export class FakeRunner {
  readonly url: string;
  readonly token: string;
  readonly id: string;
  constructor(url: string, token: string, id: string) {
    this.url = url;
    this.token = token;
    this.id = id;
  }
  headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, "x-lorehub-protocol": "1", ...extra };
  }
  post(path: string, body: object): Promise<Answer> {
    return call(this.url, "POST", path, { headers: this.headers(), body });
  }
  claimRaw(servers: string[] = [SERVER_KEYS.local]): Promise<Answer> {
    return this.post("/runner/v1/claim", { protocol: 1, processorVersion: PROCESSOR_VERSION, handlers: ["uasset-diff"], servers });
  }
  async claim(): Promise<Claim> {
    const r = await this.claimRaw();
    if (r.status !== 200) throw new Error(`claim: ${r.status} ${r.text}`);
    return r.body as Claim;
  }
  heartbeat(c: Claim, token = c.leaseToken): Promise<Answer> {
    return this.post(`/runner/v1/jobs/${c.job.id}/heartbeat`, { leaseToken: token, progress: { files: 1 } });
  }
  failure(c: Claim, code: string, token = c.leaseToken): Promise<Answer> {
    return this.post(`/runner/v1/jobs/${c.job.id}/failure`, { leaseToken: token, code });
  }
  resultHeaders(c: Claim, bytes: Buffer, over: Record<string, string> = {}): Record<string, string> {
    return this.headers({
      "content-type": "application/octet-stream", "content-length": String(bytes.length),
      "x-lorehub-lease-token": c.leaseToken, "x-lorehub-digest": sha256(bytes), ...over,
    });
  }
  result(c: Claim, bytes: Buffer, over: Record<string, string> = {}): Promise<Answer> {
    return call(this.url, "POST", `/runner/v1/jobs/${c.job.id}/result`, { headers: this.resultHeaders(c, bytes, over), body: bytes });
  }
}


/** The envelope a runner would produce for a claim: key, generation and base as the job says. */
export function resultFor(c: Claim, over: Partial<StoredReport> = {}): Buffer {
  return Buffer.from(JSON.stringify(envelope(undefined, { key: c.job.key, generation: c.generation, ...over })));
}

export const until = async (check: () => boolean | Promise<boolean>, what: string, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
};
