/**
 * Online backup of the job store with `VACUUM INTO` (section 14.2).
 *
 * `VACUUM INTO` writes a consistent snapshot of the database from one read transaction, so it
 * runs while the API keeps writing (WAL readers do not block the writer). The steps:
 *
 * 1. the target must not exist (a backup never overwrites anything);
 * 2. a private staging directory `<target>.tmp-<random>/` is created exclusively in the target's
 *    directory (mode 0700 on POSIX), and in it `backup.db`, exclusively and empty, with mode
 *    0600, before SQLite writes a byte to it: the copy holds the same job metadata as the 0600
 *    store, and the umask must not widen it (F046). A descriptor stays open on that file until
 *    the end, so its inode is the backup's identity and cannot be reused meanwhile (F050);
 * 3. `VACUUM INTO` fills it; it is fsynced, then opened and checked: `integrity_check`,
 *    `foreign_key_check`, the complete LoreHub schema and the source's schema version;
 * 4. **publication**: right after checking that the staged name still refers to the verified
 *    inode, it is hard-linked to the target name. The link is atomic, never replaces an existing
 *    name, and is the commit point (F047). Right after it, the target name is checked to refer to
 *    the verified inode too (F050);
 * 5. the staged name and the staging directory are removed, and on POSIX the target's directory
 *    is fsynced.
 *
 * Before the commit point, any failure throws, and the only things removed are the staged file,
 * while it is still the file this backup created (same inode), and the staging directory, when
 * empty: nothing is left at the target, and nothing of anyone else's is touched. After the commit
 * point the backup exists under its name and is never removed again: a later failure does not
 * throw; it is returned in `problems`, with `durability: "unconfirmed"` when the directory could
 * not be synced (the name might not survive a power loss; the file's contents were synced before
 * the link).
 *
 * Trust (F050). The target's directory must be writable only by trusted principals: the account
 * that makes backups, and root or the administrators. Other accounts cannot change the staging
 * directory's entries (0700). A file put in place of the staged one before the identity check is
 * refused, and nothing is published. Only a principal that can write the staging directory or
 * rename it (a trusted one) could swap the file in the instant between that check and the link;
 * the check after the link detects it, the backup fails, and the name is left for the operator,
 * never deleted. This relies on stable inode numbers (local POSIX file systems, NTFS). On
 * Windows the staging directory inherits the target directory's ACL; there is no 0700.
 *
 * The report store is not part of this copy (section 14.2: back it up beside it); after a
 * restore, start-up recovery (R0) ends every restored lease and reconciliation (stage 4) repairs
 * divergence. Restoring is done with the API stopped: replace the database file and remove its
 * -wal and -shm files (docs/jobs-sqlite.md).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { checkSqliteVersion, loadSqlite, setBusyTimeout, type Database } from "./driver.ts";
import { backupFaults, type BackupStep } from "./internal.ts";
import { inspectSchema, MIGRATIONS, SchemaError } from "./schema.ts";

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

export interface JobStoreCounts { schemaVersion: number; jobs: number; attempts: number; events: number }
type Counts = JobStoreCounts;

function counts(db: Database): Counts {
  const recorded = inspectSchema(db);
  if (!recorded) throw new SchemaError("an empty database");
  const n = (table: string) => Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  return { schemaVersion: recorded.length, jobs: n("jobs"), attempts: n("job_attempts"), events: n("job_events") };
}

/** Opens a file and checks it: integrity, foreign keys, the complete LoreHub schema. `what` names it in errors. */
function check(path: string, what: string): Counts {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") {
      throw new BackupError(`${what} failed integrity_check: ${integrity.map(r => r.integrity_check).join("; ")}`);
    }
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    if (fk.length > 0) throw new BackupError(`${what} failed foreign_key_check (${fk.length} rows)`);
    return counts(db);
  } finally {
    db.close();
  }
}

/** Opens a finished copy and checks it before it is trusted. */
function verify(path: string, expectedVersion: number): Counts {
  const c = check(path, "the copy");
  if (c.schemaVersion !== expectedVersion) throw new BackupError(`the copy has schema version ${c.schemaVersion}, the source ${expectedVersion}`);
  return c;
}

/**
 * Checks a job store file that is about to be restored (lorehub-restore): integrity, foreign
 * keys, the complete LoreHub schema, and a schema version this code can open (older ones are
 * migrated by the API at start). Run it on a private staged copy: opening may create -wal/-shm
 * files beside it, which SQLite removes again on close.
 */
export function checkJobStoreFile(path: string): JobStoreCounts {
  const c = check(path, "the backup's job store");
  if (c.schemaVersion > MIGRATIONS.length) throw new BackupError(`the backup's job store has schema version ${c.schemaVersion}, newer than this LoreHub (${MIGRATIONS.length})`);
  return c;
}

/**
 * Creates `path` exclusively and empty, readable and writable by its owner only, and returns an
 * open descriptor and its inode: the identity of the backup for publication and for every later
 * removal. While the descriptor is open the inode cannot be freed and reused.
 */
function createPrivate(path: string): { fd: number; ino: bigint } {
  const fd = openSync(path, "wx", 0o600);
  try {
    if (process.platform !== "win32") fchmodSync(fd, 0o600); // exactly 0600, whatever the umask
    return { fd, ino: fstatSync(fd, { bigint: true }).ino };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** The inode `path` names now (not following a final symbolic link), or null if nothing is there. */
function inodeAt(path: string): bigint | null {
  try {
    return lstatSync(path, { bigint: true }).ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Removes the staging directory if it is empty; returns a note when it had to be left. */
function removeStaging(staging: string): string | null {
  try {
    rmdirSync(staging);
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return `the staging directory ${staging} was left: ${message(error)}`;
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
  const staging = resolve(dir, `${basename(path)}.tmp-${randomBytes(8).toString("hex")}`);
  const temporary = join(staging, "backup.db");
  const step = (name: BackupStep) => backupFaults.before?.(name, { temporary, target: path });

  step("create");
  mkdirSync(staging, { mode: 0o700 }); // exclusive: fails if the name exists
  let file: { fd: number; ino: bigint };
  try {
    if (process.platform !== "win32") chmodSync(staging, 0o700);
    file = createPrivate(temporary);
  } catch (error) {
    const left = removeStaging(staging);
    if (left) throw new BackupError(`${message(error)}; nothing was published, but ${left}`, { cause: error });
    throw error;
  }
  const { fd, ino: ours } = file;
  try {
    let copy: Counts;
    let bytes: number;
    try {
      step("vacuum");
      db.prepare("VACUUM INTO ?").run(temporary);
      step("sync");
      fsyncSync(fd);
      step("verify");
      copy = verify(temporary, source.schemaVersion);
      bytes = Number(fstatSync(fd).size);
      step("link");
      // F050: publish only the verified file. The name was used by SQLite above; it must still
      // refer to the inode this backup created, verified and holds open.
      if (inodeAt(temporary) !== ours) throw new BackupError(`the staged backup ${temporary} was replaced after it was verified; nothing was published`);
      step("after-identity-check");
      try {
        linkSync(temporary, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new BackupError(`the backup target appeared meanwhile (left as it is): ${path}`, { cause: error });
        throw error;
      }
    } catch (error) {
      // Not published: remove our staged file (only if it is still ours) and the staging directory, and nothing else.
      const left: string[] = [];
      try {
        if (removeIfOurs(temporary, ours) === "not ours") left.push(`${temporary} is no longer the file this backup created; left as it is`);
      } catch (cleanup) {
        left.push(`the staged file ${temporary} could not be removed: ${message(cleanup)}`);
      }
      const staged = removeStaging(staging);
      if (staged) left.push(staged);
      if (left.length > 0) throw new BackupError(`${message(error)}; nothing was published, but ${left.join("; ")}`, { cause: error });
      throw error;
    }

    // The link was made. The target name must refer to the verified file: if something else got
    // there in the instant between the identity check and the link (only possible for a principal
    // that can write the staging directory), it is not our backup: fail, and leave everything.
    if (inodeAt(path) !== ours) {
      throw new BackupError(`the name ${path} does not refer to the verified backup (something replaced the staged file during publication); nothing was removed, the operator must inspect ${path} and ${staging}`);
    }

    // Published (the commit point). From here nothing throws and nothing is removed but our staged name and directory.
    const problems: string[] = [];
    let durability: BackupResult["durability"] = "synced";
    try {
      step("unlink-temporary");
      const outcome = removeIfOurs(temporary, ours);
      if (outcome === "not ours") problems.push(`${temporary} is no longer the file this backup created; left as it is`);
    } catch (error) {
      problems.push(`the temporary name ${temporary} (a second name of the backup) could not be removed: ${message(error)}`);
    }
    const staged = removeStaging(staging);
    if (staged) problems.push(staged);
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
  } finally {
    closeSync(fd);
  }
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
