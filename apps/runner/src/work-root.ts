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
 * - **Leftovers at start.** A work directory whose worker is gone is removed. One whose worker
 *   still runs (or might: an unknown pid, an unreadable record, another host, no record) is kept
 *   and reported, and the runner refuses to claim (fail closed). Only the runner removes a work
 *   directory, and only after its worker has exited (section 11, M§7).
 *
 * A pid is "alive" when signal 0 reaches it or is refused (EPERM). A reused pid therefore keeps a
 * leftover (fail closed), never the other way round.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

export interface ProcessEnvironment {
  pid: number;
  hostname: string;
  isAlive(pid: number): boolean;
}

export const defaultEnvironment: ProcessEnvironment = {
  pid: process.pid,
  hostname: hostname(),
  isAlive(pid: number) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  },
};

interface LockRecord { pid: number; hostname: string; startedAt: string; token: string }

/** An owner record: who made the work directory, and its worker once it runs. */
export interface OwnerRecord { runnerPid: number; hostname: string; startedAt: string; workerPid: number | null; jobId: string }

/** A work directory kept at start, and why. */
export interface Leftover { generation: string; path: string; reason: string }

export interface WorkDirectory { generation: string; dir: string; ownerPath: string }

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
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
    const ownerPath = join(this.root, generation + OWNER_SUFFIX);
    const dir = join(this.root, generation);
    const owner: OwnerRecord = { runnerPid: this.#env.pid, hostname: this.#env.hostname, startedAt: new Date().toISOString(), workerPid: null, jobId };
    writeFileSync(ownerPath, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
    mkdirSync(dir, { mode: 0o700 });
    return { generation, dir, ownerPath };
  }

  /** Records the worker's pid in the owner record (replaced whole, so it is never half written). */
  recordWorker(work: WorkDirectory, workerPid: number): void {
    const owner = readJson(work.ownerPath) as OwnerRecord;
    const temporary = `${work.ownerPath}.tmp`;
    writeFileSync(temporary, JSON.stringify({ ...owner, workerPid }), { mode: 0o600 });
    renameSync(temporary, work.ownerPath);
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
      hint = lock.hostname === env.hostname && lock.pid !== env.pid && !env.isAlive(lock.pid)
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
    const hasDir = existsSync(dir), hasOwner = existsSync(ownerPath);
    const keep = (reason: string) => kept.push({ generation, path: dir, reason });
    if (!hasOwner) {
      if (hasDir) {
        keep("it has no owner record, so it was not made by a runner or its owner is unknown");
        continue;
      }
      rmSync(`${ownerPath}.tmp`, { force: true });
      continue;
    }
    let owner: Partial<OwnerRecord>;
    try {
      owner = readJson(ownerPath) as Partial<OwnerRecord>;
    } catch {
      keep(`its owner record is unreadable: ${ownerPath}`);
      continue;
    }
    if (owner.hostname !== env.hostname) {
      keep(`its owner record names another host (${String(owner.hostname)})`);
      continue;
    }
    if (hasDir && (owner.workerPid === null || owner.workerPid === undefined)) {
      keep("its worker may have started, but its pid was not recorded");
      continue;
    }
    if (hasDir && typeof owner.workerPid === "number" && env.isAlive(owner.workerPid)) {
      keep(`its worker (pid ${owner.workerPid}) still runs`);
      continue;
    }
    // The worker is gone (or none was started and there is no directory): remove what is left.
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      rmSync(`${ownerPath}.tmp`, { force: true });
      rmSync(ownerPath, { force: true });
      if (hasDir) removed.push(dir);
    } catch (e) {
      keep(`it could not be removed (${(e as NodeJS.ErrnoException).code ?? "error"})`);
    }
  }
  return { kept, removed, unknown };
}
