/**
 * Test support only (exported as `@lorehub/jobs-sqlite/testing`, never used by application
 * code): direct access to a store's connection, and seeding of arbitrary job values so that the
 * stage 2 tests, which build jobs directly, can run their transitions through this store.
 */
import { attemptRecord, type Job } from "@lorehub/jobs";
import { JOB_COLUMNS, attemptColumns, jobColumns } from "./codec.ts";
import type { Database } from "./driver.ts";
import { backupFaults, connections, type BackupStep } from "./internal.ts";
import { migrate, type Migration } from "./schema.ts";
import type { SqliteJobStore } from "./sqlite-store.ts";

export { migrate, inspectSchema, checksum, rollback } from "./schema.ts";
export { loadSqlite } from "./driver.ts";
export type { Migration, Database, BackupStep };

/** The store's connection (for schema, constraint and pragma tests). */
export function connectionOf(store: SqliteJobStore): Database {
  const db = connections.get(store);
  if (!db) throw new Error("not an open SqliteJobStore");
  return db;
}

/** Inserts `job` as it is (row, and its attempt's record), in one transaction. Its id must be a decimal row id. */
export function seedJob(store: SqliteJobStore, job: Job): void {
  const db = connectionOf(store);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`INSERT INTO jobs (${JOB_COLUMNS.join(", ")}, row_version) VALUES (${JOB_COLUMNS.map(() => "?").join(", ")}, 1)`).run(...jobColumns(job));
    const record = attemptRecord(job);
    if (record) {
      db.prepare(`INSERT INTO job_attempts (job_id, attempt_id, cycle, runner_id, generation, claimed_at, ended_at, outcome, code, result_digest)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...attemptColumns(record));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Runs `migrate` with a custom migration list on a raw connection (migration tests). */
export function migrateWith(db: Database, migrations: readonly Migration[], now = () => 0): number[] {
  return migrate(db, now, migrations);
}

/** Makes the next backups call `fault` before each step (a throw fails that step); `undefined` removes it. */
export function setBackupFault(fault: ((step: BackupStep, paths: { temporary: string; target: string }) => void) | undefined): void {
  backupFaults.before = fault;
}
