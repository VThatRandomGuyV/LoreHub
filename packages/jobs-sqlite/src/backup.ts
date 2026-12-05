/**
 * Online backup of the job store with `VACUUM INTO` (section 14.2).
 *
 * `VACUUM INTO` writes a consistent snapshot of the database from one read transaction, so it
 * runs while the API keeps writing (WAL readers do not block the writer). The copy is made
 * safe to rely on before it gets its name:
 *
 * 1. the target must not exist (a backup never overwrites anything);
 * 2. `VACUUM INTO` writes `<target>.tmp-<random>` in the target's directory;
 * 3. that file is fsynced, then opened and checked: `integrity_check`, `foreign_key_check`, the
 *    LoreHub application id and the same schema version as the source;
 * 4. it is hard-linked to the target name (atomic, and fails if the name appeared meanwhile),
 *    the temporary name is removed, and on POSIX the directory is synced.
 *
 * On any failure the temporary file is removed and nothing is left at the target. The report
 * store is not part of this copy (section 14.2: back it up beside it); after a restore, start-up
 * recovery (R0) ends every restored lease and reconciliation (stage 4) repairs divergence.
 * Restoring is done with the API stopped: replace the database file and remove its -wal and -shm
 * files (docs/jobs-sqlite.md).
 */
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, rmSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { checkSqliteVersion, loadSqlite, type Database } from "./driver.ts";
import { inspectSchema, SchemaError } from "./schema.ts";

export interface BackupResult {
  /** The backup file (absolute). */
  path: string;
  bytes: number;
  schemaVersion: number;
  jobs: number;
  attempts: number;
  events: number;
}

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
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

/** `VACUUM INTO` from an open connection (not inside a transaction) to `target`; see the module comment. */
export function vacuumInto(db: Database, target: string): BackupResult {
  const path = resolve(target);
  const dir = dirname(path);
  if (!statSync(dir).isDirectory()) throw new BackupError(`not a directory: ${dir}`);
  if (exists(path)) throw new BackupError(`the backup target exists: ${path}`);
  const source = counts(db);
  const tmp = resolve(dir, `${basename(path)}.tmp-${randomBytes(8).toString("hex")}`);
  try {
    db.prepare("VACUUM INTO ?").run(tmp);
    fsyncPath(tmp, "r+");
    const c = verify(tmp, source.schemaVersion);
    try {
      linkSync(tmp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new BackupError(`the backup target appeared meanwhile: ${path}`);
      throw error;
    }
    unlinkSync(tmp);
    if (process.platform !== "win32") fsyncPath(dir, "r");
    return { path, bytes: statSync(path).size, ...c };
  } finally {
    rmSync(tmp, { force: true });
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
    checkSqliteVersion((db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v);
    db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? 5000}`);
    return vacuumInto(db, target);
  } finally {
    db.close();
  }
}
