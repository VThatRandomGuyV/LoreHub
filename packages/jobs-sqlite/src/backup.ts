/**
 * Online backup of the job store with `VACUUM INTO` (section 14.2).
 *
 * `VACUUM INTO` writes a consistent snapshot of the database from one read transaction, so it
 * runs while the API keeps writing (WAL readers do not block the writer). The steps:
 *
 * 1. the target must not exist (a backup never overwrites anything);
 * 2. `<target>.tmp-<random>` is created in the target's directory, exclusively and empty, with
 *    mode 0600 (POSIX), before SQLite writes a byte to it: the copy holds the same job metadata
 *    as the 0600 store, and the umask must not widen it (F046);
 * 3. `VACUUM INTO` fills it; it is fsynced, then opened and checked: `integrity_check`,
 *    `foreign_key_check`, the complete LoreHub schema and the source's schema version;
 * 4. **publication**: it is hard-linked to the target name. The link is atomic, never replaces
 *    an existing name, and is the commit point (F047);
 * 5. the temporary name is removed, and on POSIX the directory is fsynced.
 *
 * Before the commit point, any failure throws, and the only file removed is the temporary file,
 * and only while it is still the file this backup created (same inode): nothing is left at the
 * target, and nothing of anyone else's is touched. After the commit point the backup exists
 * under its name and is never removed again: a later failure does not throw; it is returned in
 * `problems`, with `durability: "unconfirmed"` when the directory could not be synced (the
 * name might not survive a power loss; the file's contents were synced before the link).
 *
 * The report store is not part of this copy (section 14.2: back it up beside it); after a
 * restore, start-up recovery (R0) ends every restored lease and reconciliation (stage 4) repairs
 * divergence. Restoring is done with the API stopped: replace the database file and remove its
 * -wal and -shm files (docs/jobs-sqlite.md).
 */
import { randomBytes } from "node:crypto";
import { closeSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { checkSqliteVersion, loadSqlite, setBusyTimeout, type Database } from "./driver.ts";
import { backupFaults, type BackupStep } from "./internal.ts";
import { inspectSchema, SchemaError } from "./schema.ts";

export interface BackupResult {
  /** The backup file (absolute). It exists under this name whenever a result is returned. */
  path: string;
  bytes: number;
  schemaVersion: number;
  jobs: number;
  attempts: number;
  events: number;
  /**
   * "synced": the file was fsynced before publication and, on POSIX, its directory after it.
   * "unconfirmed": published, but the directory sync failed (see `problems`). On Windows there
   * is no directory sync; the name relies on NTFS's own metadata journal.
   */
  durability: "synced" | "unconfirmed";
  /** What went wrong after publication (the operator's attention; nothing to undo). Empty when all went well. */
  problems: string[];
}

export class BackupError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BackupError";
  }
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function fsyncPath(path: string, flags: string): void {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const message = (error: unknown) => (error as Error)?.message ?? String(error);

interface Counts { schemaVersion: number; jobs: number; attempts: number; events: number }

function counts(db: Database): Counts {
  const recorded = inspectSchema(db);
  if (!recorded) throw new SchemaError("an empty database");
  const n = (table: string) => Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  return { schemaVersion: recorded.length, jobs: n("jobs"), attempts: n("job_attempts"), events: n("job_events") };
}

/** Opens a finished copy and checks it before it is trusted. */
function verify(path: string, expectedVersion: number): Counts {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") {
      throw new BackupError(`the copy failed integrity_check: ${integrity.map(r => r.integrity_check).join("; ")}`);
    }
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    if (fk.length > 0) throw new BackupError(`the copy failed foreign_key_check (${fk.length} rows)`);
    const c = counts(db);
    if (c.schemaVersion !== expectedVersion) throw new BackupError(`the copy has schema version ${c.schemaVersion}, the source ${expectedVersion}`);
    return c;
  } finally {
    db.close();
  }
}

/**
 * Creates `path` exclusively and empty, readable and writable by its owner only, and returns its
 * inode: the identity of "our" file for every later removal.
 */
function createPrivate(path: string): bigint {
  const fd = openSync(path, "wx", 0o600);
  try {
    if (process.platform !== "win32") fchmodSync(fd, 0o600); // exactly 0600, whatever the umask
    return fstatSync(fd, { bigint: true }).ino;
  } finally {
    closeSync(fd);
  }
}

/**
 * Removes `path` only if it is still the file with inode `ino` (the one this backup created).
 * Returns what happened; throws only when the removal itself fails.
 */
function removeIfOurs(path: string, ino: bigint): "removed" | "gone" | "not ours" {
  let current: bigint;
  try {
    current = lstatSync(path, { bigint: true }).ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "gone";
    throw error;
  }
  if (current !== ino) return "not ours";
  unlinkSync(path);
  return "removed";
}

/** `VACUUM INTO` from an open connection (not inside a transaction) to `target`; see the module comment. */
export function vacuumInto(db: Database, target: string): BackupResult {
  const path = resolve(target);
  const dir = dirname(path);
  if (!statSync(dir).isDirectory()) throw new BackupError(`not a directory: ${dir}`);
  if (exists(path)) throw new BackupError(`the backup target exists: ${path}`);
  const source = counts(db);
  const temporary = resolve(dir, `${basename(path)}.tmp-${randomBytes(8).toString("hex")}`);
  const step = (name: BackupStep) => backupFaults.before?.(name, { temporary, target: path });

  step("create");
  const ours = createPrivate(temporary);
  let copy: Counts;
  let bytes: number;
  try {
    step("vacuum");
    db.prepare("VACUUM INTO ?").run(temporary);
    step("sync");
    fsyncPath(temporary, "r+");
    step("verify");
    copy = verify(temporary, source.schemaVersion);
    bytes = statSync(temporary).size;
    step("link");
    try {
      linkSync(temporary, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new BackupError(`the backup target appeared meanwhile (left as it is): ${path}`, { cause: error });
      throw error;
    }
  } catch (error) {
    // Not published: remove our temporary file, and nothing else.
    let left: string | null = null;
    try {
      if (removeIfOurs(temporary, ours) === "not ours") left = `${temporary} is no longer the file this backup created; left as it is`;
    } catch (cleanup) {
      left = `the temporary file ${temporary} could not be removed: ${message(cleanup)}`;
    }
    if (left) throw new BackupError(`${message(error)}; nothing was published, but ${left}`, { cause: error });
    throw error;
  }

  // Published (the commit point). From here nothing throws and nothing is removed but our temporary name.
  const problems: string[] = [];
  let durability: BackupResult["durability"] = "synced";
  try {
    step("unlink-temporary");
    const outcome = removeIfOurs(temporary, ours);
    if (outcome === "not ours") problems.push(`${temporary} is no longer the file this backup created; left as it is`);
  } catch (error) {
    problems.push(`the temporary name ${temporary} (a second name of the backup) could not be removed: ${message(error)}`);
  }
  if (process.platform !== "win32") {
    try {
      step("sync-directory");
      fsyncPath(dir, "r");
    } catch (error) {
      durability = "unconfirmed";
      problems.push(`the directory ${dir} could not be synced, so the backup's name may not survive a power loss: ${message(error)}`);
    }
  }
  return { path, bytes, ...copy, durability, problems };
}

/**
 * Backs up the job store file `source` to `target`. The source is not migrated and its contents
 * are not changed (closing the last connection may checkpoint its WAL, as any close does). Safe
 * while the API runs. Refuses a source that is missing or is not a LoreHub
 * job store of a version this code knows.
 */
export function backupJobStore(source: string, target: string, options: { busyTimeoutMs?: number } = {}): BackupResult {
  const src = resolve(source);
  let isFile = false;
  try {
    isFile = statSync(src).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!isFile) throw new BackupError(`no job store at ${src}`);
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(src, { enableForeignKeyConstraints: true });
  try {
    setBusyTimeout(db, options.busyTimeoutMs ?? 5000);
    checkSqliteVersion((db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v);
    return vacuumInto(db, target);
  } finally {
    db.close();
  }
}
