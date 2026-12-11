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
 * its workers (F060), and the kill is verified, or else reported as not verified:
 * - **Linux** (`forceStopLinux`). The runner's process group is frozen (SIGSTOP), so it starts
 *   nothing more. Its descendants are read from /proc by parent pid; each is frozen, with the
 *   group it leads (the worker: the producer starts it detached, so a SIGKILL to the runner's
 *   group would not reach it). SIGSTOP takes effect later, so each process is read again until
 *   it is seen stopped, and the tree is read again until a read made after everything was seen
 *   stopped finds nothing new. Every descendant ever seen is kept, by pid and start time, so one
 *   that later leaves the tree is still killed and checked. Then the groups they lead, each of
 *   them by pid, and the runner's group get SIGKILL, and /proc is read until every one has exited
 *   (a zombie counts) and the runner's exit is reported. A process is signalled only after it is
 *   read again with the same start time (a reused pid is never signalled), a group only while
 *   that process still leads it, the runner's group only until the runner's exit is reported.
 *   Not verified: a /proc entry that can't be read or parsed (only ENOENT and ESRCH count as
 *   gone), a signal that fails (other than ESRCH), a process that does not stop or that exits
 *   before it was frozen, a tree still changing after 8 reads, a process not seen exited in time.
 * - **Windows** (`forceStopWindows`). `taskkill /T /F` on the runner, then its exit is awaited.
 *   Verified only when taskkill exits 0 and the runner exits. The supervisor does not list the
 *   workers itself: their end rests on taskkill's walk of the tree and on the runner's
 *   kill-on-close job object (libuv puts every child it starts that is not detached into one).
 * - **Elsewhere** (POSIX without /proc), the runner's group is killed but its workers can't be
 *   found: never verified.
 * A survivor, or a kill that is not verified, **fails closed**: the supervisor reports why
 * (`stats().held`, "not verified: …"), holds the runner (it is not restarted), lets go of its
 * ends of the runner's pipes, and touches nothing of the runner's: its work root lock and the
 * worker's work directory and owner record stay, so the next runner refuses to start (exit 3) or
 * to claim (exit 4) until an operator has checked. A kill outright always leaves the lock
 * (docs/runner.md). The worker's exit on IPC disconnect is not relied on here: a worker that is
 * blocked never sees the disconnect.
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
export const RUNNER_ENVIRONMENT = ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "SSL_CERT_FILE"] as const;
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
  /** The API's forbidden strings (Processing.forbiddenStrings), sent in the handshake. Default: none. */
  forbidden?: readonly string[];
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
  /** POSIX: sends a signal to a pid or (negative) a process group, with process.kill's errors. Default process.kill. */
  signal?: (target: number, signal: NodeJS.Signals) => void;
  /** Linux: the process table. Default /proc. */
  proc?: ProcReader;
  /** Windows: kills a process tree. Default taskkill /T /F (ok on exit 0). */
  treeKill?: (pid: number) => Promise<TreeKillResult>;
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

/** What a tree kill reported: `ok` only when it said every process it found was ended. */
export type TreeKillResult = { ok: true } | { ok: false; why: string };

/** Windows: taskkill /T /F, awaited (bounded by the caller). Ok only on exit 0. */
function taskkillTree(pid: number): Promise<TreeKillResult> {
  const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  return new Promise<TreeKillResult>(resolve => {
    let kill: ChildProcess;
    try {
      kill = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } catch (e) {
      resolve({ ok: false, why: (e as Error).message });
      return;
    }
    kill.once("error", e => resolve({ ok: false, why: e.message }));
    kill.once("exit", (code, signal) => resolve(code === 0 ? { ok: true } : { ok: false, why: code !== null ? `exit ${code}` : `signal ${signal}` }));
    kill.unref();
  });
}

/**
 * A process as /proc/<pid>/stat gives it. `start` is its start time (clock ticks after boot):
 * with the pid it names one process, so a pid that was reused is told apart from it.
 */
export interface ProcStat { pid: number; state: string; ppid: number; pgrp: number; start: string }

/**
 * Parses /proc/<pid>/stat: the command (field 2) may hold spaces and parentheses, so the fields
 * follow the last ')'. Null when anything needed is missing or not of its form.
 */
export function parseProcStat(text: string): ProcStat | null {
  const open = text.indexOf(" (");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const head = text.slice(0, open);
  if (!/^[1-9][0-9]*$/.test(head)) return null;
  const pid = Number(head);
  // From field 3: state, ppid, pgrp, … field 22, starttime, is the 20th.
  const fields = text.slice(close + 1).trim().split(/\s+/);
  const [state, ppid, pgrp] = fields;
  const start = fields[19];
  if (!Number.isSafeInteger(pid) || state === undefined || !/^[A-Za-z]$/.test(state)) return null;
  if (![ppid, pgrp, start].every(f => f !== undefined && /^[0-9]+$/.test(f))) return null;
  return { pid, state, ppid: Number(ppid), pgrp: Number(pgrp), start: start! };
}

/** What a forced stop reads of the process table (Linux: /proc). Errors are thrown as node:fs throws them. */
export interface ProcReader {
  /** Every pid listed now. Throws when the table can't be listed. */
  list(): number[];
  /** The text of the pid's stat. ENOENT or ESRCH: the process is gone. */
  stat(pid: number): string;
}

/** Linux /proc. */
export const PROC: ProcReader = {
  list: () => readdirSync("/proc").filter(name => /^[0-9]+$/.test(name)).map(Number),
  stat: pid => readFileSync(`/proc/${pid}/stat`, "utf8"),
};

/** One read of a pid: gone (confirmed by ENOENT or ESRCH), seen, or unknown (any other error, or a stat that doesn't parse). */
export type Observation = { kind: "gone" } | { kind: "seen"; stat: ProcStat } | { kind: "unknown"; why: string };

export function observe(proc: ProcReader, pid: number): Observation {
  let text: string;
  try {
    text = proc.stat(pid);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return { kind: "gone" };
    return { kind: "unknown", why: `the /proc stat of pid ${pid} could not be read (${code ?? (e as Error).message})` };
  }
  const stat = parseProcStat(text);
  if (!stat || stat.pid !== pid) return { kind: "unknown", why: `the /proc stat of pid ${pid} could not be parsed` };
  return { kind: "seen", stat };
}

const isExited = (state: string) => state === "Z" || state === "X";
const isStopped = (state: string) => state === "T" || state === "t";

/**
 * Where a known process is now: exited (gone, a zombie, or its pid names another process: its
 * start time differs), stopped, running, or unknown.
 */
function statusOf(proc: ProcReader, p: ProcStat): { state: "exited" | "stopped" | "running" } | { state: "unknown"; why: string } {
  const o = observe(proc, p.pid);
  if (o.kind === "gone") return { state: "exited" };
  if (o.kind === "unknown") return { state: "unknown", why: o.why };
  if (o.stat.start !== p.start || isExited(o.stat.state)) return { state: "exited" };
  return { state: isStopped(o.stat.state) ? "stopped" : "running" };
}

/**
 * The processes of `table` descended, by parent pid, from `roots`, not counting the roots. A root
 * counts only while `table` has it with the same start time (its pid was not reused). Exited ones
 * (zombies) are left out: they run nothing and their children were already given to another parent.
 */
export function descendants(table: readonly ProcStat[], roots: readonly ProcStat[]): ProcStat[] {
  const now = new Map(table.map(p => [p.pid, p]));
  const children = new Map<number, ProcStat[]>();
  for (const p of table) {
    const list = children.get(p.ppid) ?? [];
    list.push(p);
    children.set(p.ppid, list);
  }
  const queue = roots.filter(r => now.get(r.pid)?.start === r.start).map(r => r.pid);
  const seen = new Set(queue);
  const found: ProcStat[] = [];
  while (queue.length) {
    for (const child of children.get(queue.shift()!) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      if (isExited(child.state)) continue;
      found.push(child);
      queue.push(child.pid);
    }
  }
  return found;
}

/** How many times the tree is read before a forced stop gives up waiting for it to stop changing. */
const MAX_TREE_READS = 8;
/** How long one round waits for its SIGSTOPs to take effect. */
const FREEZE_WAIT_MS = 2000;

export interface LinuxStop {
  /** The runner's pid. It leads its own process group. */
  runner: number;
  /**
   * Whether the runner has exited: its exit was reported (Node reaps it and reports it in one step,
   * so until then its pid, which is also its group's id, can't name another process).
   */
  runnerGone: () => boolean;
  proc: ProcReader;
  /** process.kill's contract: throws ESRCH when nothing matches, EPERM and others on failure. */
  signal: (target: number, signal: NodeJS.Signals) => void;
  /** Bounds both the freeze (tree reads and stops) and, after the SIGKILLs, the wait for every process to be gone. */
  waitMs: number;
  pollMs?: number;
}

/**
 * The Linux forced stop (F060): freezes the runner's tree, kills it and verifies that. Null when
 * every process was seen to exit; otherwise why that is not known, which the caller treats as
 * held and unverified. Anything uncertain counts against verification: a /proc entry that can't
 * be read or parsed, a signal that fails other than ESRCH, a process that doesn't stop, a process
 * that exits before it was frozen (what it started may have gone to another parent unseen), a
 * tree that keeps changing. Every process ever seen as the runner's descendant is kept by pid and
 * start time across reads, so one that later leaves the tree (its parent exited) is still killed
 * and checked. Nothing is signalled without first being re-read with the same start time; a
 * process group, only while its leader is that process and still leads it.
 */
export async function forceStopLinux(s: LinuxStop): Promise<string | null> {
  const pollMs = s.pollMs ?? 25;
  const doubts: string[] = [];
  const doubt = (why: string) => {
    if (!doubts.includes(why)) doubts.push(why);
  };
  const wait = () => new Promise(r => setTimeout(r, pollMs));
  const key = (p: ProcStat) => `${p.pid}/${p.start}`;
  /** Every descendant ever seen, by identity. */
  const known = new Map<string, ProcStat>();
  const frozen = new Set<string>();
  const exitedUnfrozen = new Set<string>();
  let runnerFrozen = false;
  const send = (target: number, sig: NodeJS.Signals): void => {
    try {
      s.signal(target, sig);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // ESRCH: nothing left to signal; whether it exited is decided by reading it.
      if (code !== "ESRCH") doubt(`${sig} to ${target < 0 ? `process group ${-target}` : `pid ${target}`} failed (${code ?? (e as Error).message})`);
    }
  };
  /** Signals a known process, or the group it leads, only after reading it again: same start time, not exited. */
  const sendKnown = (p: ProcStat, sig: NodeJS.Signals, group: boolean): void => {
    const o = observe(s.proc, p.pid);
    if (o.kind === "gone") return;
    if (o.kind === "unknown") {
      doubt(`${o.why}, so it was not sent ${sig}`);
      return;
    }
    if (o.stat.start !== p.start || isExited(o.stat.state)) return; // exited: its pid may name another process now
    send(group && o.stat.pgrp === p.pid ? -p.pid : p.pid, sig);
  };
  /** The runner, read while its pid is still its own (it has not been reported exited). */
  const runnerNow = (): Observation | null => (s.runnerGone() ? null : observe(s.proc, s.runner));

  /** Waits until the runner and every known process are seen stopped (or exited); what isn't by the bound is a doubt. */
  const confirmFrozen = async (until: number) => {
    for (;;) {
      const waiting: string[] = [];
      if (!runnerFrozen) {
        const o = runnerNow();
        if (o === null || o.kind === "gone" || (o.kind === "seen" && isExited(o.stat.state))) {
          doubt(`the runner (pid ${s.runner}) exited before it was frozen, so a process it started may not have been found`);
          runnerFrozen = true; // reported once
        } else if (o.kind === "unknown") waiting.push(o.why);
        else if (isStopped(o.stat.state)) runnerFrozen = true;
        else waiting.push(`the runner (pid ${s.runner}) did not stop (state ${o.stat.state})`);
      }
      for (const [k, p] of known) {
        if (frozen.has(k) || exitedUnfrozen.has(k)) continue;
        const status = statusOf(s.proc, p);
        if (status.state === "stopped") frozen.add(k);
        else if (status.state === "exited") {
          exitedUnfrozen.add(k);
          doubt(`pid ${p.pid} exited before it was frozen, so a process it started may not have been found`);
        } else waiting.push(status.state === "unknown" ? status.why : `pid ${p.pid} did not stop (it was ${status.state})`);
      }
      if (!waiting.length) return;
      if (Date.now() >= until) {
        for (const why of waiting) doubt(why);
        return;
      }
      await wait();
    }
  };

  // 1. Freeze the runner's group, so the runner starts nothing more.
  const freezeDeadline = Date.now() + s.waitMs;
  if (s.runnerGone()) doubt(`the runner (pid ${s.runner}) exited before its processes could be read, so any it left can't be found`);
  else send(-s.runner, "SIGSTOP");

  // 2. Read the tree, freeze what is new, and wait until everything is seen stopped; again, until a
  //    read made after everything known was stopped finds nothing new.
  for (let read = 0; ; read++) {
    if (read === MAX_TREE_READS || (read > 0 && Date.now() >= freezeDeadline)) {
      doubt(`the runner's process tree was still changing after ${read} reads`);
      break;
    }
    let pids: number[];
    try {
      pids = s.proc.list();
    } catch (e) {
      doubt(`the process table could not be listed (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
      break;
    }
    const table: ProcStat[] = [];
    for (const pid of pids) {
      const o = observe(s.proc, pid);
      // Unreadable or unparseable: it may be one of the runner's, so the tree is not known in full.
      if (o.kind === "unknown") doubt(o.why);
      else if (o.kind === "seen") table.push(o.stat);
    }
    const roots = [...known.values()];
    const runner = s.runnerGone() ? undefined : table.find(p => p.pid === s.runner);
    if (runner) roots.push(runner);
    const fresh = descendants(table, roots).filter(p => !known.has(key(p)));
    for (const p of fresh) {
      known.set(key(p), p);
      sendKnown(p, "SIGSTOP", p.pgrp === p.pid);
    }
    if (read > 0 && fresh.length === 0) break;
    await confirmFrozen(Math.min(freezeDeadline, Date.now() + FREEZE_WAIT_MS));
  }

  // 3. Kill: the groups the known processes lead, then each known process by pid, then the runner's group.
  for (const p of known.values()) if (p.pgrp === p.pid) sendKnown(p, "SIGKILL", true);
  for (const p of known.values()) sendKnown(p, "SIGKILL", false);
  if (!s.runnerGone()) send(-s.runner, "SIGKILL");

  // 4. Verify: the runner reported exited, and every known process seen exited.
  const deadline = Date.now() + s.waitMs;
  for (;;) {
    const left: string[] = [];
    if (!s.runnerGone()) left.push(`the runner (pid ${s.runner}) has not exited`);
    for (const p of known.values()) {
      const status = statusOf(s.proc, p);
      if (status.state === "unknown") left.push(`whether pid ${p.pid} (group ${p.pgrp}) has exited is not known: ${status.why}`);
      else if (status.state !== "exited") left.push(`pid ${p.pid} (group ${p.pgrp}) still runs`);
    }
    if (!left.length) return doubts.length ? `not verified: ${doubts.join("; ")}` : null;
    if (Date.now() >= deadline) return `not verified: ${[...left, ...doubts].join("; ")}`;
    await wait();
  }
}

export interface WindowsStop {
  runner: number;
  treeKill: (pid: number) => Promise<TreeKillResult>;
  /** Settles when the runner's exit is reported. */
  exited: Promise<void>;
  waitMs: number;
}

/**
 * The Windows forced stop (F060): `taskkill /T /F`, then the runner's exit. Verified only when
 * taskkill reported success within `waitMs` and the runner exited within `waitMs` after it.
 * That is all the supervisor can check: it does not list the workers itself. The guarantee for
 * the workers is taskkill's own walk of the tree, backed by the runner's kill-on-close job object
 * (the OS ends them when the runner ends). A taskkill that failed, threw or didn't finish is not
 * verified, even if the runner then exited.
 */
export async function forceStopWindows(s: WindowsStop): Promise<string | null> {
  const doubts: string[] = [];
  let result: TreeKillResult | "timeout";
  try {
    result = await settleWithin(s.treeKill(s.runner), s.waitMs);
  } catch (e) {
    result = { ok: false, why: (e as Error).message };
  }
  if (result === "timeout") doubts.push(`taskkill /T /F on the runner (pid ${s.runner}) did not finish within ${s.waitMs} ms`);
  else if (!result.ok) doubts.push(`taskkill /T /F on the runner (pid ${s.runner}) failed (${result.why})`);
  const exited = (await settleWithin(s.exited.then(() => true, () => true), s.waitMs)) === true;
  if (!exited) doubts.push(`the runner (pid ${s.runner}) has not exited`);
  else if (doubts.length) doubts.push("the runner exited, but whether its workers ended with it (through its job object) can't be checked here");
  return doubts.length ? `not verified: ${doubts.join("; ")}` : null;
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
      child.stdin!.write(`${JSON.stringify({ api: o.api, token: o.token, ...(o.forbidden?.length && { forbidden: o.forbidden }) })}\n`);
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
          const left = await this.#forceStop(child, child.pid, exitedPromise);
          if (left) {
            this.#stats.held = left;
            o.log("error", { runner: o.name, pid: child.pid }, `the forced stop of the supervised runner is ${left}. Its work root lock, and any work directory with its owner record, are kept: the next runner refuses to start or to claim until an operator has made sure no process of it runs and removed them (docs/runner.md, "Stopping a supervised runner")`);
            // A process that may still run keeps its pipes open: let go of the API's ends, so they
            // don't keep the API alive. This says nothing about whether the process is gone.
            for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
            child.unref();
          } else {
            o.log("warn", { runner: o.name, pid: child.pid }, `the supervised runner and its workers were killed (${POSIX ? "verified" : "taskkill succeeded and the runner exited; its workers end with it through its job object"}). Its work root lock is left, as after any kill outright: remove it once you have checked (docs/runner.md)`);
          }
        }
      }
      this.#stats.state = "stopped";
    })();
    return this.#stopping;
  }

  /** Kills the runner and its workers (F060); null when verified, otherwise why not ("not verified: …"). */
  async #forceStop(child: ChildProcess, pid: number, exitedPromise: Promise<void>): Promise<string | null> {
    const o = this.#options;
    const waitMs = o.killWaitMs ?? KILL_WAIT_MS;
    if (!POSIX) return forceStopWindows({ runner: pid, treeKill: o.treeKill ?? taskkillTree, exited: exitedPromise, waitMs });
    const signal = o.signal ?? ((target: number, sig: NodeJS.Signals) => void process.kill(target, sig));
    // Set by Node in the same step that reaps the runner, before any other JavaScript runs.
    const runnerGone = () => child.exitCode !== null || child.signalCode !== null;
    const proc = o.proc ?? (process.platform === "linux" && existsSync("/proc/self/stat") ? PROC : null);
    if (proc) return forceStopLinux({ runner: pid, runnerGone, proc, signal, waitMs });
    // POSIX without /proc: the runner's group can be killed, its workers (their own groups) can't be found.
    if (!runnerGone()) {
      try {
        signal(-pid, "SIGKILL");
      } catch {
        // Its exit, or not, is what is reported.
      }
    }
    const gone = await within(exitedPromise, waitMs);
    return `not verified: ${gone ? "" : `the runner (pid ${pid}) has not exited, and `}its workers, which lead their own process groups, can't be found on this system (no /proc)`;
  }
}

/** `p`'s value if it settles within `ms`, otherwise "timeout"; a rejection is thrown. */
async function settleWithin<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<"timeout">(r => { timer = setTimeout(() => r("timeout"), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether `p` settles (either way) within `ms`. */
async function within(p: Promise<unknown>, ms: number): Promise<boolean> {
  return (await settleWithin(p.then(() => true, () => true), ms)) === true;
}
