/**
 * Loading `node:sqlite` (PD-2) with explicit runtime checks.
 *
 * `node:sqlite` is built into Node from 22.5, behind `--experimental-sqlite` until 22.13.0, and
 * still marked experimental (it prints an ExperimentalWarning when loaded). The engine floor is
 * 22.13 (root `package.json`). The module is loaded lazily through `process.getBuiltinModule`,
 * so that importing this package on an older Node fails with a message that says why, and so
 * that nothing loads it before a store is opened.
 *
 * The SQLite library inside Node must have STRICT tables (3.37) and `RETURNING` (3.35); Node
 * 22.13.0 ships 3.47.2. `checkSqliteVersion` is applied to every connection.
 */
import type * as Sqlite from "node:sqlite";

export type SqliteModule = typeof Sqlite;
export type Database = Sqlite.DatabaseSync;
export type StatementSync = Sqlite.StatementSync;

/** The lowest Node release with `node:sqlite` unflagged (PD-2). */
export const MINIMUM_NODE = "22.13.0";
/** STRICT tables need 3.37.0. */
export const MINIMUM_SQLITE = "3.37.0";

export class UnsupportedRuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedRuntimeError";
  }
}

function parse(version: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Whether `version` (for example "22.12.0" or "v24.1.0") is at least `minimum`. Unparsable: false. */
export function atLeast(version: string, minimum: string): boolean {
  const v = parse(version);
  const min = parse(minimum)!;
  if (!v) return false;
  for (let i = 0; i < 3; i++) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}

/** Throws UnsupportedRuntimeError on a Node release below the floor. */
export function checkNodeVersion(version: string = process.versions.node): void {
  if (!atLeast(version, MINIMUM_NODE)) {
    throw new UnsupportedRuntimeError(`the job store needs Node ${MINIMUM_NODE} or later for node:sqlite; this is Node ${version}`);
  }
}

/** Throws UnsupportedRuntimeError if the SQLite library is older than MINIMUM_SQLITE. */
export function checkSqliteVersion(version: string): void {
  if (!atLeast(version, MINIMUM_SQLITE)) {
    throw new UnsupportedRuntimeError(`the job store needs SQLite ${MINIMUM_SQLITE} or later; node:sqlite has ${version}`);
  }
}

let loaded: SqliteModule | null = null;

/** `node:sqlite`, after the Node version check. */
export function loadSqlite(): SqliteModule {
  if (loaded) return loaded;
  checkNodeVersion();
  const mod = process.getBuiltinModule?.("node:sqlite") as SqliteModule | undefined;
  if (!mod || typeof mod.DatabaseSync !== "function") {
    throw new UnsupportedRuntimeError(`node:sqlite is not available in Node ${process.versions.node}`);
  }
  loaded = mod;
  return mod;
}

/** The SQLite error code of an error from node:sqlite (`errcode`), or null. */
export function sqliteErrorCode(error: unknown): number | null {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" ? code : null;
}

/** SQLITE_BUSY (5) and its extended codes: another connection holds the lock past the busy timeout. */
export function isBusy(error: unknown): boolean {
  const code = sqliteErrorCode(error);
  return code !== null && (code & 0xff) === 5;
}

/** Sets `PRAGMA busy_timeout` (it does not touch the file, so it can't itself be busy). */
export function setBusyTimeout(db: Database, ms: number): void {
  if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError("busyTimeoutMs must be a non-negative integer");
  db.exec(`PRAGMA busy_timeout = ${ms}`);
}
