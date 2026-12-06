/**
 * The runner's work root (docs/design/report-processing-pipeline.md, sections 8.3 and 11).
 *
 * - **Exclusive.** One runner per work root, through `runner.lock`, created with O_EXCL. Like the
 *   API's data directory lock (D016) it is never taken over automatically, even when its process
 *   seems gone: a runner that was killed outright leaves it, and an operator who has checked
 *   deletes it. A graceful stop removes it.
 * - **One work directory per attempt**, `<generation>/`, beside its owner record
 *   `<generation>.owner.json` (this runner's pid, then the worker's once it runs). The record is
 *   written before the directory is made and before the worker is started, and removed after the
 *   directory: so a directory without a record was not made by this code.
 * - **Leftovers at start (F062).** A work directory is removed only when its owner record is
 *   complete and valid (every field of the right type; pids positive safe integers), names this
 *   host, and its worker is known to be gone (signal 0 answered ESRCH), or no worker was ever
 *   started (no pid recorded and no directory, which is made before the worker starts). Anything
 *   else is kept and reported, and the runner refuses to claim (fail closed): a record that is
 *   unreadable, not JSON, `null`, incomplete or of the wrong types; a pid that is not a positive
 *   safe integer; another host; a directory without a record; a link or a file where a directory
 *   or record belongs; a worker that still runs; and a liveness check that fails in any other way
 *   (EPERM counts as alive, any other error as unknown). Only the runner removes a work
 *   directory, and only after its worker has exited (section 11, M§7).
 *
 * The pid is the process identity: a reused pid looks alive and keeps a leftover (fail closed),
 * never the other way round. Entries whose names are not a runner's are never touched.
 */
import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

export const LOCK_FILE = "runner.lock";
const OWNER_SUFFIX = ".owner.json";
const GENERATION = /^[0-9a-f]{32}$/;
const POSIX = process.platform !== "win32";

/** The work root can't be used: its lock is held, or it is not safe to use. Exit 3 for the runner. */
export class WorkRootRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkRootRefusedError";
  }
}

/** Whether a process exists: `gone` only when the OS says so (ESRCH); `unknown` when it can't tell. */
export type Liveness = "alive" | "gone" | "unknown";

export interface ProcessEnvironment {
  pid: number;
  hostname: string;
  liveness(pid: number): Liveness;
}

/** Signal 0: delivered or refused (EPERM) → alive; ESRCH → gone; anything else → unknown. */
export function processLiveness(pid: number): Liveness {
  if (!isPid(pid)) return "unknown";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ESRCH" ? "gone" : code === "EPERM" ? "alive" : "unknown";
  }
}

export const defaultEnvironment: ProcessEnvironment = { pid: process.pid, hostname: hostname(), liveness: processLiveness };

/** A pid as a record may hold it: a positive safe integer (never 0 or negative, which signal groups). */
export function isPid(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

interface LockRecord { pid: number; hostname: string; startedAt: string; token: string }

/** An owner record: who made the work directory, and its worker once it runs. */
export interface OwnerRecord { runnerPid: number; hostname: string; startedAt: string; workerPid: number | null; jobId: string }

/** A work directory kept at start, and why. */
export interface Leftover { generation: string; path: string; reason: string }

export interface WorkDirectory { generation: string; dir: string; ownerPath: string; owner: OwnerRecord }

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

const JOB_ID = /^[1-9][0-9]{0,15}$/;
const OWNER_KEYS = ["runnerPid", "hostname", "startedAt", "workerPid", "jobId"].sort().join();

/** Parses an owner record strictly. A string: why it is not a valid record (the directory is then kept). */
export function parseOwnerRecord(value: unknown): OwnerRecord | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "it is not a JSON object";
  const o = value as Record<string, unknown>;
  if (Object.keys(o).sort().join() !== OWNER_KEYS) return "its fields are not those of an owner record";
  if (!isPid(o.runnerPid)) return "its runnerPid is not a positive integer";
  if (typeof o.hostname !== "string" || o.hostname.length === 0) return "its hostname is not a name";
  if (typeof o.startedAt !== "string" || Number.isNaN(Date.parse(o.startedAt))) return "its startedAt is not a time";
  if (o.workerPid !== null && !isPid(o.workerPid)) return "its workerPid is neither null nor a positive integer";
  if (typeof o.jobId !== "string" || !JOB_ID.test(o.jobId)) return "its jobId is not a job id";
  return { runnerPid: o.runnerPid, hostname: o.hostname, startedAt: o.startedAt, workerPid: o.workerPid as number | null, jobId: o.jobId };
}

/** What is at `path`, without following a link. */
function kind(path: string): "none" | "directory" | "file" | "other" {
  try {
    const st = lstatSync(path);
    return st.isDirectory() ? "directory" : st.isFile() ? "file" : "other";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "none";
    return "other";
  }
}

export class WorkRoot {
  readonly root: string;
  readonly lockPath: string;
  readonly #env: ProcessEnvironment;
  readonly #token: string;
  #released = false;
  /** Leftovers whose worker may still run: while there are any, the runner must not claim. */
  readonly kept: readonly Leftover[];
  /** Work directories removed at start (their workers were gone). */
  readonly removed: readonly string[];
  /** Entries that are not ours (left alone, reported). */
  readonly unknown: readonly string[];

  private constructor(root: string, env: ProcessEnvironment, token: string, scan: { kept: Leftover[]; removed: string[]; unknown: string[] }) {
    this.root = root;
    this.lockPath = join(root, LOCK_FILE);
    this.#env = env;
    this.#token = token;
    this.kept = Object.freeze(scan.kept);
    this.removed = Object.freeze(scan.removed);
    this.unknown = Object.freeze(scan.unknown);
  }

  /** Creates the work root (0700) if needed, takes its lock, then scans and cleans leftovers. */
  static async open(root: string, env: ProcessEnvironment = defaultEnvironment): Promise<WorkRoot> {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const st = lstatSync(root);
    if (!st.isDirectory()) throw new WorkRootRefusedError(`the work root is not a directory: ${root}`);
    if (POSIX) {
      if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new WorkRootRefusedError(`the work root belongs to another user: ${root}`);
      if ((st.mode & 0o022) !== 0) throw new WorkRootRefusedError(`other users can write to the work root (mode ${(st.mode & 0o777).toString(8)}); make it 0700: ${root}`);
    }
    const lockPath = join(root, LOCK_FILE);
    const record: LockRecord = { pid: env.pid, hostname: env.hostname, startedAt: new Date().toISOString(), token: randomBytes(16).toString("hex") };
    let fd: number;
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw lockHeld(lockPath, env);
      throw e;
    }
    try {
      writeFileSync(fd, JSON.stringify(record));
    } catch (e) {
      closeSync(fd);
      rmSync(lockPath, { force: true });
      throw e;
    } finally {
      try { closeSync(fd); } catch { /* closed above */ }
    }
    const work = new WorkRoot(root, env, record.token, { kept: [], removed: [], unknown: [] });
    try {
      const scan = await scanLeftovers(root, env);
      return new WorkRoot(root, env, record.token, scan);
    } catch (e) {
      work.release();
      throw e;
    }
  }

  /** Writes the owner record, then makes the (empty) work directory for this attempt. */
  prepare(generation: string, jobId: string): WorkDirectory {
    if (!GENERATION.test(generation)) throw new Error("not a generation");
    if (!JOB_ID.test(jobId)) throw new Error("not a job id");
    const ownerPath = join(this.root, generation + OWNER_SUFFIX);
    const dir = join(this.root, generation);
    const owner: OwnerRecord = { runnerPid: this.#env.pid, hostname: this.#env.hostname, startedAt: new Date().toISOString(), workerPid: null, jobId };
    writeFileSync(ownerPath, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
    mkdirSync(dir, { mode: 0o700 });
    return { generation, dir, ownerPath, owner };
  }

  /** Records the worker's pid in the owner record (replaced whole, so it is never half written). */
  recordWorker(work: WorkDirectory, workerPid: number): void {
    if (!isPid(workerPid)) throw new Error(`not a pid: ${workerPid}`);
    const temporary = `${work.ownerPath}.tmp`;
    writeFileSync(temporary, JSON.stringify({ ...work.owner, workerPid }), { mode: 0o600 });
    renameSync(temporary, work.ownerPath);
    work.owner = { ...work.owner, workerPid };
  }

  /** Removes the work directory, then its owner record. Only after the worker's exit. False: something is left (logged by the caller). */
  async remove(work: WorkDirectory, retries = 10): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      await rm(work.dir, { recursive: true, force: true, maxRetries: retries, retryDelay: 100 });
      rmSync(`${work.ownerPath}.tmp`, { force: true });
      rmSync(work.ownerPath, { force: true });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as NodeJS.ErrnoException).code ?? (e as Error).message };
    }
  }

  /** Releases the lock if this runner still holds it. Safe to call more than once. */
  release(): void {
    if (this.#released) return;
    this.#released = true;
    try {
      const current = readJson(this.lockPath) as Partial<LockRecord>;
      if (current.token === this.#token) rmSync(this.lockPath, { force: true });
    } catch {
      // Gone or unreadable: not ours to remove.
    }
  }
}

function lockHeld(path: string, env: ProcessEnvironment): WorkRootRefusedError {
  let who = "another process (the lock file is unreadable)";
  let hint = "If no runner uses this work root, delete the lock file and start again.";
  try {
    const lock = readJson(path) as Partial<LockRecord>;
    if (typeof lock.pid === "number" && typeof lock.hostname === "string") {
      who = `process ${lock.pid} on ${lock.hostname}, since ${lock.startedAt}`;
      hint = lock.hostname === env.hostname && lock.pid !== env.pid && env.liveness(lock.pid) === "gone"
        ? "That process no longer seems to run on this host. If no runner uses this work root, delete the lock file and start again."
        : "Stop that runner first. Delete the lock file only if you are sure no runner uses this work root.";
    }
  } catch { /* unreadable */ }
  return new WorkRootRefusedError(`the work root is in use by ${who}. Only one runner may use a work root. ${hint} Lock file: ${path}`);
}

async function scanLeftovers(root: string, env: ProcessEnvironment): Promise<{ kept: Leftover[]; removed: string[]; unknown: string[] }> {
  const kept: Leftover[] = [], removed: string[] = [], unknown: string[] = [];
  const generations = new Set<string>();
  for (const name of readdirSync(root)) {
    if (name === LOCK_FILE) continue;
    if (GENERATION.test(name)) generations.add(name);
    else if (name.endsWith(OWNER_SUFFIX) && GENERATION.test(name.slice(0, -OWNER_SUFFIX.length))) generations.add(name.slice(0, -OWNER_SUFFIX.length));
    else if (name.endsWith(`${OWNER_SUFFIX}.tmp`) && GENERATION.test(name.slice(0, -OWNER_SUFFIX.length - 4))) generations.add(name.slice(0, -OWNER_SUFFIX.length - 4));
    else unknown.push(name);
  }
  for (const generation of [...generations].sort()) {
    const dir = join(root, generation);
    const ownerPath = join(root, generation + OWNER_SUFFIX);
    const dirKind = kind(dir), ownerKind = kind(ownerPath);
    const keep = (reason: string) => kept.push({ generation, path: dir, reason });
    if (dirKind !== "none" && dirKind !== "directory") {
      keep(`${dir} is not a directory (a link or another file): not a runner's work directory`);
      continue;
    }
    const hasDir = dirKind === "directory";
    if (ownerKind === "none") {
      if (hasDir) {
        keep("it has no owner record, so it was not made by a runner or its owner is unknown");
        continue;
      }
      // Only a half-written replacement of a record that is gone, and no directory: nothing a worker uses.
      if (kind(`${ownerPath}.tmp`) === "file") rmSync(`${ownerPath}.tmp`, { force: true });
      continue;
    }
    if (ownerKind !== "file") {
      keep(`its owner record is not a regular file (a link or another file): ${ownerPath}`);
      continue;
    }
    let parsed: OwnerRecord | string;
    try {
      parsed = parseOwnerRecord(readJson(ownerPath));
    } catch {
      parsed = "it is unreadable or not JSON";
    }
    if (typeof parsed === "string") {
      keep(`its owner record is not valid (${parsed}), so whether its worker runs is unknown: ${ownerPath}`);
      continue;
    }
    const owner = parsed;
    if (owner.hostname !== env.hostname) {
      keep(`its owner record names another host (${owner.hostname})`);
      continue;
    }
    if (owner.workerPid === null) {
      if (hasDir) {
        keep("its worker may have started, but its pid was not recorded");
        continue;
      }
      // The record without its directory: the worker starts only after the directory is made.
    } else {
      const state = env.liveness(owner.workerPid);
      if (state === "alive") {
        keep(`its worker (pid ${owner.workerPid}) still runs${hasDir ? "" : " (its directory is gone)"}`);
        continue;
      }
      if (state !== "gone") {
        keep(`whether its worker (pid ${owner.workerPid}) still runs could not be checked`);
        continue;
      }
    }
    // The worker is known to be gone, or none was started: remove what is left.
    try {
      if (hasDir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      rmSync(`${ownerPath}.tmp`, { force: true });
      rmSync(ownerPath, { force: true });
      if (hasDir) removed.push(dir);
    } catch (e) {
      keep(`it could not be removed (${(e as NodeJS.ErrnoException).code ?? "error"})`);
    }
  }
  return { kept, removed, unknown };
}
