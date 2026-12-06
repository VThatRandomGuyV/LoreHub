/**
 * Profile A supervision (stage 4b; docs/design/report-processing-pipeline.md, sections 13.2 and
 * 13.3; docs/runner.md): the API starts one runner child as its own OS user.
 *
 * Profile A is for development and the private sandbox. The runner and its workers run as the
 * API's OS user, so a compromised worker can read whatever that user can: the job store, the
 * report store, the tokens (section 13.2). What supervision does limit:
 * - **Environment** (A36.1): the child gets an explicit allow-list, never the API's whole
 *   environment: no `NODE_OPTIONS` (it could preload code), no configuration or secrets.
 * - **Token** (A36.2): the runner's token is written to the child's stdin once, never put in argv
 *   (visible to other users) or the environment, and never logged.
 *
 * The token and its record: the API owns a runner record (default name `supervised`) and keeps
 * its token in `<dataDir>/supervised-runner.token` (0600, like `admin.token`), created with the
 * record at the first start and read at later ones. Runner records change only by revocation
 * (stage 4a), so the token is not rotated per start. A revoked record, or a record whose token
 * file is missing or doesn't match, refuses the API's start: pick another name in the
 * configuration (and revoke the old record).
 *
 * The child: `node apps/runner/src/main.ts --supervised`, stdin a pipe (one handshake line,
 * `{ api, token }`, then kept open: its end tells the runner to stop, also when the API dies),
 * stdout and stderr pipes drained into the API's log. On POSIX it leads its own process group.
 *
 * Restarts: an exit the API did not ask for is restarted after a backoff (1 s, doubling up to
 * 60 s; reset after a minute of running), except exit 2 (configuration), 3 (refused: work root
 * in use, token not accepted) and 4 (an operator must look): those need an operator, and the
 * runner stays stopped until the API is restarted.
 *
 * Stop: stdin is ended and the runner stops by itself (it kills its worker, removes its work
 * directory, releases its work root); if it hasn't exited within `stopWaitMs`, its tree is killed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { hashToken, tokenMatches } from "@lorehub/jobs";
import { readSmall, StartupRefusedError, writeExclusive, type Log, type Processing } from "./processing.ts";

const POSIX = process.platform !== "win32";

export const SUPERVISED_TOKEN_FILE = "supervised-runner.token";
/** The runner's entry, beside the API in the repository (as the web app's build is). */
export const RUNNER_MAIN = fileURLToPath(new URL("../../../runner/src/main.ts", import.meta.url));

/**
 * What the runner child inherits (section 13.3): the variables Node, the OS and the Lore SDK need,
 * and the path of the runner's configuration. The same list as the worker's allow-list
 * (apps/cli/src/report/worker-environment.ts) plus `LOREHUB_RUNNER_CONFIG`; a test keeps them equal.
 */
export const RUNNER_ENVIRONMENT = ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG"] as const;
export const RUNNER_CONFIG_ENV = "LOREHUB_RUNNER_CONFIG";

/** The runner child's environment: the allow-listed variables of `parent`, plus the configuration path. Never `NODE_OPTIONS`. */
export function runnerEnvironment(parent: NodeJS.ProcessEnv, configPath: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const fold = platform === "win32" ? (name: string) => name.toUpperCase() : (name: string) => name;
  const allowed = new Set<string>(RUNNER_ENVIRONMENT.map(fold));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parent)) {
    if (value !== undefined && allowed.has(fold(name))) env[name] = value;
  }
  env[RUNNER_CONFIG_ENV] = configPath;
  return env;
}

/**
 * The supervised runner's token: read from its file when its record exists, or made with a new
 * record (and file) when none does. Refuses (StartupRefusedError) a revoked record, and a record
 * whose file is missing, unsafe or holds another token. Never logs the token.
 */
export function supervisedRunnerToken(processing: Processing, dataDir: string, name: string, servers: string[], log: Log): { token: string; path: string; created: boolean } {
  const path = join(dataDir, SUPERVISED_TOKEN_FILE);
  const record = processing.jobs.listRunners().find(r => r.name === name);
  if (!record) {
    // A file without a record (left by a start that stopped before adding it, or a restored job
    // store) names no runner: replace it.
    const token = randomBytes(32).toString("hex");
    const temporary = `${path}.tmp-${randomBytes(8).toString("hex")}`;
    writeExclusive(temporary, `${token}\n`);
    try {
      renameSync(temporary, path);
    } catch (e) {
      rmSync(temporary, { force: true });
      throw e;
    }
    processing.jobs.addRunner({ name, tokenHash: hashToken(token), servers });
    processing.refreshRunners();
    return { token, path, created: true };
  }
  if (record.revokedAt !== null) {
    throw new StartupRefusedError(`the supervised runner's record "${name}" is revoked (revocation is never undone); set processing.runner.supervise.name to a new name`);
  }
  if (!existsSync(path)) {
    throw new StartupRefusedError(`the supervised runner's record "${name}" exists but its token file is missing: ${path}. Revoke "${name}" and set processing.runner.supervise.name to a new name`);
  }
  if (lstatSync(path).isSymbolicLink()) throw new StartupRefusedError(`the supervised runner's token file is a link: ${path}`);
  const file = readSmall(path, 1024);
  if (POSIX) {
    if ((file.mode & 0o077) !== 0) throw new StartupRefusedError(`the supervised runner's token file is readable by other users (mode ${(file.mode & 0o777).toString(8)}); make it 0600: ${path}`);
    if (typeof process.getuid === "function" && file.uid !== process.getuid()) throw new StartupRefusedError(`the supervised runner's token file belongs to another user: ${path}`);
  }
  const token = file.text.trim();
  if (!/^[0-9a-f]{64}$/.test(token) || !tokenMatches(token, record.tokenHash)) {
    throw new StartupRefusedError(`the supervised runner's token file does not hold the token of the record "${name}": ${path}. Revoke "${name}" and set processing.runner.supervise.name to a new name`);
  }
  const missing = servers.filter(s => !record.servers.includes(s));
  if (missing.length) {
    log("warn", { runner: name, missing }, "the supervised runner's record does not include every configured Lore server (records never change); jobs of the others are not given to it");
  }
  return { token, path, created: false };
}

export const RESTART_BACKOFF_MS: readonly number[] = Object.freeze([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000]);
/** Exits that need an operator: the runner is not restarted (RUNNER_EXIT usage, refused, operatorRequired). */
export const NO_RESTART_EXITS: ReadonlySet<number> = new Set([2, 3, 4]);
const STABLE_MS = 60_000;
/** The longest line of the runner's output passed to the API's log. */
const MAX_LINE = 2048;

export interface SupervisorOptions {
  name: string;
  /** The runner's configuration file (absolute). */
  config: string;
  /** The API's runner listener, e.g. http://127.0.0.1:4301. */
  api: string;
  token: string;
  log: Log;
  /** Test seams. */
  script?: string;
  execArgv?: string[];
  /** The environment the allow-list is taken from. Default process.env. */
  parentEnv?: NodeJS.ProcessEnv;
  restartBackoffMs?: readonly number[];
  /** How long a stop waits for the runner's own exit before killing its tree. Default 60 s (its worker's kill wait is 30 s). */
  stopWaitMs?: number;
}

export interface SupervisorStats {
  name: string;
  state: "starting" | "running" | "restarting" | "stopped" | "stopping";
  pid: number | null;
  starts: number;
  lastExit: { code: number | null; signal: string | null; at: number } | null;
  /** Why it is not restarted, when it isn't. */
  held: string | null;
}

/** Kills a process tree: taskkill /T /F, or SIGKILL to the POSIX process group the child leads. */
function killTree(pid: number): void {
  if (POSIX) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
    return;
  }
  const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  const kill = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  kill.once("error", () => {});
  kill.unref();
}

export class RunnerSupervisor {
  readonly #options: SupervisorOptions;
  #child: ChildProcess | null = null;
  #exited: Promise<void> | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #stopping: Promise<void> | null = null;
  #failures = 0;
  #stats: SupervisorStats;

  constructor(options: SupervisorOptions) {
    this.#options = options;
    this.#stats = { name: options.name, state: "stopped", pid: null, starts: 0, lastExit: null, held: null };
  }

  stats(): SupervisorStats {
    return { ...this.#stats, lastExit: this.#stats.lastExit && { ...this.#stats.lastExit } };
  }

  start(): void {
    if (this.#stopping || this.#child) return;
    this.#spawn();
  }

  #spawn(): void {
    const o = this.#options;
    this.#timer = null;
    this.#stats.state = "starting";
    this.#stats.held = null;
    const child = spawn(process.execPath, [...(o.execArgv ?? ["--experimental-strip-types", "--no-warnings"]), o.script ?? RUNNER_MAIN, "--supervised"], {
      env: runnerEnvironment(o.parentEnv ?? process.env, o.config),
      stdio: ["pipe", "pipe", "pipe"],
      detached: POSIX,
      windowsHide: true,
    });
    this.#child = child;
    const started = Date.now();
    this.#stats.starts++;
    this.#stats.pid = child.pid ?? null;
    for (const stream of [child.stdout!, child.stderr!]) {
      createInterface({ input: stream, crlfDelay: Infinity }).on("line", line => {
        o.log("info", { runner: o.name, pid: child.pid }, line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line);
      });
    }
    child.stdin!.on("error", () => {}); // the runner may exit before reading it
    this.#exited = new Promise<void>(resolve => {
      child.once("exit", (code, signal) => {
        this.#child = null;
        this.#stats.pid = null;
        this.#stats.lastExit = { code, signal, at: Date.now() };
        resolve();
        if (this.#stopping) return;
        if (code !== null && NO_RESTART_EXITS.has(code)) {
          this.#stats.state = "stopped";
          this.#stats.held = `exit ${code}: ${code === 2 ? "configuration" : code === 3 ? "refused (work root in use, or token not accepted)" : "an operator must look (a worker may still run)"}`;
          o.log("error", { runner: o.name, code }, `the supervised runner stopped and is not restarted (${this.#stats.held}); see its last lines above, fix the cause, then restart the API`);
          return;
        }
        if (Date.now() - started >= STABLE_MS) this.#failures = 0;
        const backoff = o.restartBackoffMs ?? RESTART_BACKOFF_MS;
        const delay = backoff[Math.min(this.#failures, backoff.length - 1)]!;
        this.#failures++;
        this.#stats.state = "restarting";
        o.log("warn", { runner: o.name, code, signal, delayMs: delay }, "the supervised runner exited; restarting it");
        this.#timer = setTimeout(() => this.#spawn(), delay);
      });
    });
    child.once("error", e => o.log("error", { runner: o.name, error: e.message }, "the supervised runner could not be started"));
    if (child.pid !== undefined) {
      child.stdin!.write(`${JSON.stringify({ api: o.api, token: o.token })}\n`);
      this.#stats.state = "running";
    }
  }

  /** Stops the runner: ends its stdin, waits for its exit, kills its tree after `stopWaitMs`. Idempotent. */
  stop(): Promise<void> {
    this.#stopping ??= (async () => {
      this.#stats.state = "stopping";
      if (this.#timer) clearTimeout(this.#timer);
      const child = this.#child;
      if (child && this.#exited) {
        child.stdin!.end();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waited = await Promise.race([
          this.#exited.then(() => true),
          new Promise<boolean>(r => { timer = setTimeout(() => r(false), this.#options.stopWaitMs ?? 60_000); }),
        ]);
        clearTimeout(timer);
        if (!waited && child.pid !== undefined) {
          this.#options.log("warn", { runner: this.#options.name, pid: child.pid }, "the supervised runner did not stop in time; killing it");
          killTree(child.pid);
          const killed = await Promise.race([this.#exited.then(() => true), new Promise<boolean>(r => { timer = setTimeout(() => r(false), 10_000); })]);
          clearTimeout(timer);
          if (!killed) {
            this.#options.log("error", { runner: this.#options.name, pid: child.pid }, "the supervised runner did not exit after being killed; its work root lock and work directory may be left");
            child.unref();
          }
        }
      }
      this.#stats.state = "stopped";
    })();
    return this.#stopping;
  }
}
