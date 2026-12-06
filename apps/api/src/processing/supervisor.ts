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
 * runner stays stopped until the API is restarted. A child that could not be started (the spawn
 * failed: no `exit` event follows, F061) counts as an unexpected exit, exactly once.
 *
 * Stop: stdin is ended and the runner stops by itself (it kills its worker, removes its work
 * directory, releases its work root). If it hasn't exited within `stopWaitMs`, it is killed with
 * its workers (F060), and the kill is verified:
 * - **Linux.** The runner's process group is frozen (SIGSTOP), so it starts nothing more. Its
 *   descendants are read from /proc; each one that leads its own process group (the worker: the
 *   producer starts it detached, so SIGKILL to the runner's group would not reach it) is frozen
 *   with its group. Then every such group, every other descendant and the runner's group get
 *   SIGKILL. Only the runner's own descendants (by their parent pids, read before the kill) and
 *   groups they lead are signalled, never another group. Then /proc is read until the runner and
 *   every descendant have exited (a zombie counts as exited).
 * - **Windows.** `taskkill /T /F` on the runner, then its exit is awaited. Its worker is in the
 *   runner's kill-on-close job object (Node's libuv puts every child it starts that is not
 *   detached into one), so the OS ends the worker with the runner even if taskkill missed it.
 * - **Elsewhere** (POSIX without /proc), the runner's group is killed but its workers can't be
 *   found: that counts as not verified.
 * A survivor, or a kill that can't be verified, **fails closed**: the supervisor reports which
 * processes may still run, holds the runner (`stats().held`; it is not restarted), and touches
 * nothing of the runner's: its work root lock and the worker's work directory and owner record
 * stay, so the next runner refuses to start (exit 3) or to claim (exit 4) until an operator has
 * checked. A kill outright always leaves the lock (docs/runner.md). The worker's exit on IPC
 * disconnect is not relied on here: a worker that is blocked never sees the disconnect.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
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
/** The longest line of the runner's output passed to the API's log; longer ones are cut there, and the rest is never buffered. */
export const MAX_LINE = 2048;
/** How long a forced stop waits for the runner and its workers to be gone. */
const KILL_WAIT_MS = 10_000;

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
  /** How long a forced stop waits for the runner and its workers to be gone. Default 10 s. */
  killWaitMs?: number;
  /** The Node executable. Default process.execPath. */
  execPath?: string;
  /** POSIX: sends a signal to a pid or (negative) a process group. Default process.kill. */
  signal?: (target: number, signal: NodeJS.Signals) => void;
  /** Windows: kills a process tree. Default taskkill /T /F. */
  treeKill?: (pid: number) => Promise<void>;
}

export interface SupervisorStats {
  name: string;
  state: "starting" | "running" | "restarting" | "stopped" | "stopping";
  pid: number | null;
  starts: number;
  /** `error`: the child could not be started (no exit code). */
  lastExit: { code: number | null; signal: string | null; at: number; error: string | null } | null;
  /** Why it is not restarted, when it isn't; after a forced stop that could not be verified, which processes may still run. */
  held: string | null;
}

/** Windows: taskkill /T /F, awaited (bounded by the caller). */
function taskkillTree(pid: number): Promise<void> {
  const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  return new Promise<void>(resolve => {
    const kill = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    kill.once("error", () => resolve());
    kill.once("exit", () => resolve());
    kill.unref();
  });
}

/** A process as /proc/<pid>/stat gives it. */
export interface ProcStat { pid: number; state: string; ppid: number; pgrp: number }

/** Parses /proc/<pid>/stat (the command may hold spaces and parentheses: the fields follow the last ')'). */
export function parseProcStat(text: string): ProcStat | null {
  const close = text.lastIndexOf(")");
  const pid = Number.parseInt(text, 10);
  if (close < 0 || !Number.isSafeInteger(pid)) return null;
  const [state, ppid, pgrp] = text.slice(close + 2).split(" ");
  if (!state || ppid === undefined || pgrp === undefined) return null;
  return { pid, state, ppid: Number(ppid), pgrp: Number(pgrp) };
}

/** Every process /proc lists now. */
function processTable(): ProcStat[] {
  const table: ProcStat[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(name)) continue;
    try {
      const stat = parseProcStat(readFileSync(`/proc/${name}/stat`, "utf8"));
      if (stat) table.push(stat);
    } catch {
      // Exited meanwhile.
    }
  }
  return table;
}

/** Whether `pid` has exited: gone from /proc, or a zombie (it runs no more code). */
function exited(pid: number): boolean {
  try {
    const stat = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return stat === null || stat.state === "Z" || stat.state === "X";
  } catch {
    return true;
  }
}

/** The descendants of `root` in `table` (not `root` itself), by parent pid. */
export function descendants(table: readonly ProcStat[], root: number): ProcStat[] {
  const children = new Map<number, ProcStat[]>();
  for (const p of table) {
    if (p.pid === root) continue;
    const list = children.get(p.ppid) ?? [];
    list.push(p);
    children.set(p.ppid, list);
  }
  const found: ProcStat[] = [];
  const queue = [root];
  while (queue.length) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (child.state === "Z" || child.state === "X" || found.some(f => f.pid === child.pid)) continue;
      found.push(child);
      queue.push(child.pid);
    }
  }
  return found;
}

/**
 * A line splitter for the runner's output that never holds more than `max` characters: a longer
 * line is passed on cut at `max` (with "…") as soon as it is that long, and the rest of it is
 * dropped as it arrives (F061).
 */
export class BoundedLines {
  readonly #max: number;
  readonly #emit: (line: string) => void;
  #text = "";
  #skipping = false;
  constructor(max: number, emit: (line: string) => void) {
    this.#max = max;
    this.#emit = emit;
  }
  push(chunk: string): void {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf("\n", start);
      const part = nl < 0 ? chunk.slice(start) : chunk.slice(start, nl);
      if (!this.#skipping) {
        const room = this.#max - this.#text.length;
        if (part.length > room) {
          this.#emit(`${this.#text}${part.slice(0, room)}…`);
          this.#text = "";
          this.#skipping = true;
        } else {
          this.#text += part;
        }
      }
      if (nl < 0) return;
      if (!this.#skipping) this.#emit(this.#text.endsWith("\r") ? this.#text.slice(0, -1) : this.#text);
      this.#text = "";
      this.#skipping = false;
      start = nl + 1;
    }
  }
  end(): void {
    if (!this.#skipping && this.#text) this.#emit(this.#text);
    this.#text = "";
    this.#skipping = false;
  }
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
    if (this.#stopping || this.#child || this.#timer) return;
    this.#spawn();
  }

  #spawn(): void {
    const o = this.#options;
    this.#timer = null;
    if (this.#stopping) return;
    this.#stats.state = "starting";
    this.#stats.held = null;
    this.#stats.starts++;
    const started = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(o.execPath ?? process.execPath, [...(o.execArgv ?? ["--experimental-strip-types", "--no-warnings"]), o.script ?? RUNNER_MAIN, "--supervised"], {
        env: runnerEnvironment(o.parentEnv ?? process.env, o.config),
        stdio: ["pipe", "pipe", "pipe"],
        detached: POSIX,
        windowsHide: true,
      });
    } catch (e) {
      // Some spawn failures throw rather than emit (F061): the same path as an emitted one.
      this.#exited = Promise.resolve();
      this.#ended({ code: null, signal: null, error: (e as Error).message }, started);
      return;
    }
    this.#child = child;
    this.#stats.pid = child.pid ?? null;
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      const lines = new BoundedLines(MAX_LINE, line => o.log("info", { runner: o.name, pid: child.pid }, line));
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => lines.push(chunk));
      stream.once("end", () => lines.end());
      stream.on("error", () => {});
    }
    child.stdin?.on("error", () => {}); // the runner may exit before reading it
    let settled = false;
    let resolveExited!: () => void;
    this.#exited = new Promise<void>(resolve => { resolveExited = resolve; });
    /** Exactly once per child: its exit, or the error of a spawn that failed (which has no exit, F061). */
    const settle = (end: { code: number | null; signal: string | null; error: string | null }) => {
      if (settled) return;
      settled = true;
      if (this.#child === child) this.#child = null;
      this.#stats.pid = null;
      resolveExited();
      this.#ended(end, started);
    };
    child.once("exit", (code, signal) => settle({ code, signal, error: null }));
    child.on("error", e => {
      if (child.pid === undefined) settle({ code: null, signal: null, error: e.message });
      else o.log("warn", { runner: o.name, pid: child.pid, error: e.message }, "the supervised runner's process reported an error");
    });
    if (child.pid !== undefined) {
      child.stdin!.write(`${JSON.stringify({ api: o.api, token: o.token })}\n`);
      this.#stats.state = "running";
    }
  }

  /** The child is gone (or never started): restart it after a backoff, or hold it (exits 2, 3, 4), unless stopping. */
  #ended(end: { code: number | null; signal: string | null; error: string | null }, started: number): void {
    const o = this.#options;
    this.#stats.lastExit = { ...end, at: Date.now() };
    if (end.error !== null) o.log("error", { runner: o.name, error: end.error }, "the supervised runner could not be started");
    if (this.#stopping) return;
    const { code, signal } = end;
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
    o.log("warn", { runner: o.name, code, signal, error: end.error, delayMs: delay }, end.error === null ? "the supervised runner exited; restarting it" : "starting the supervised runner again");
    this.#timer = setTimeout(() => this.#spawn(), delay);
  }

  /** Stops the runner: ends its stdin, waits for its exit, then kills it with its workers and verifies that (F060). Idempotent. */
  stop(): Promise<void> {
    this.#stopping ??= (async () => {
      const o = this.#options;
      this.#stats.state = "stopping";
      if (this.#timer) clearTimeout(this.#timer);
      this.#timer = null;
      const child = this.#child;
      const exitedPromise = this.#exited;
      if (child && exitedPromise && child.pid !== undefined) {
        child.stdin!.end();
        const waited = await within(exitedPromise, o.stopWaitMs ?? 60_000);
        if (!waited) {
          o.log("warn", { runner: o.name, pid: child.pid }, "the supervised runner did not stop in time; killing it and its workers");
          const left = await this.#forceStop(child.pid, exitedPromise);
          if (left) {
            this.#stats.held = left;
            o.log("error", { runner: o.name, pid: child.pid }, `the supervised runner was killed, but ${left}. Its work root lock, and any work directory with its owner record, are kept: the next runner refuses to start or to claim until an operator has made sure these processes are gone and removed them (docs/runner.md, "Stopping a supervised runner")`);
            child.unref();
          } else {
            o.log("warn", { runner: o.name, pid: child.pid }, "the supervised runner and its workers were killed (verified). Its work root lock is left, as after any kill outright: remove it once you have checked (docs/runner.md)");
          }
        }
      }
      this.#stats.state = "stopped";
    })();
    return this.#stopping;
  }

  /** Kills the runner and its workers; null when verified, otherwise which processes may still run. */
  async #forceStop(pid: number, exitedPromise: Promise<void>): Promise<string | null> {
    const o = this.#options;
    const waitMs = o.killWaitMs ?? KILL_WAIT_MS;
    const send = (target: number, signal: NodeJS.Signals) => {
      try {
        (o.signal ?? process.kill)(target, signal);
      } catch {
        // Already gone.
      }
    };
    if (!POSIX) {
      await within((o.treeKill ?? taskkillTree)(pid), waitMs);
      return (await within(exitedPromise, waitMs)) ? null : `the runner (pid ${pid}) has not exited`;
    }
    if (process.platform !== "linux" || !existsSync("/proc/self/stat")) {
      send(-pid, "SIGKILL");
      const gone = await within(exitedPromise, waitMs);
      return `${gone ? "" : `the runner (pid ${pid}) has not exited, and `}its workers, which lead their own process groups, can't be found on this system (no /proc): whether they still run is not known`;
    }
    // Freeze first, so nothing starts another process while the tree is read; then read it again.
    send(-pid, "SIGSTOP");
    for (const p of descendants(processTable(), pid)) if (p.pgrp === p.pid) send(-p.pid, "SIGSTOP");
    const tree = descendants(processTable(), pid);
    const leaders = new Set(tree.filter(p => p.pgrp === p.pid).map(p => p.pid));
    for (const leader of leaders) send(-leader, "SIGKILL");
    // A descendant in a group it does not lead (the runner's group, or one of the leaders') is
    // killed by its pid: a group no descendant leads is never signalled.
    for (const p of tree) if (!leaders.has(p.pgrp)) send(p.pid, "SIGKILL");
    send(-pid, "SIGKILL");
    const deadline = Date.now() + waitMs;
    let runnerGone = false;
    void exitedPromise.then(() => { runnerGone = true; });
    for (;;) {
      const alive = tree.filter(p => !exited(p.pid));
      if (runnerGone && alive.length === 0) return null;
      if (Date.now() >= deadline) {
        const parts = [...(runnerGone ? [] : [`the runner (pid ${pid}) has not exited`]), ...(alive.length ? [`its worker process${alive.length === 1 ? "" : "es"} ${alive.map(p => `pid ${p.pid} (group ${p.pgrp})`).join(", ")} still run${alive.length === 1 ? "s" : ""}`] : [])];
        return parts.join(", and ");
      }
      await new Promise(r => setTimeout(r, 50));
    }
  }
}

/** Whether `p` settles within `ms`. */
async function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p.then(() => true, () => true), new Promise<boolean>(r => { timer = setTimeout(() => r(false), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}
