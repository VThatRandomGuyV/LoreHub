/**
 * The job store's schema and its forward-only migrations (section 14.2).
 *
 * - The file is marked with `PRAGMA application_id` (LORE_JOBS). A database with another
 *   application id, or tables but no migration record, is refused: the store never adopts a
 *   file it did not create.
 * - `schema_migrations` records each applied migration with a SHA-256 of its SQL. Migrations are
 *   never edited once released: a recorded checksum that differs from the code's is refused, and
 *   so is a database recording a version this code does not know (written by a newer LoreHub;
 *   there is no downgrade).
 * - Each migration runs in its own `BEGIN IMMEDIATE` transaction together with its record, so a
 *   crash or an error leaves the previous version intact. Two processes opening the same file
 *   serialize on that lock, and the second finds the migration already applied.
 *
 * The constraints are structural (types, formats, the fields of a current attempt going
 * together, append-only history). They are defence in depth: the lifecycle rules are in
 * `@lorehub/jobs` and are not repeated here.
 */
import { createHash } from "node:crypto";
import type { Database } from "./driver.ts";

/** `PRAGMA application_id`: "LHJB" (0x4C484A42). */
export const APPLICATION_ID = 0x4c484a42;

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const hex = (col: string, n: number) => `(length(${col}) = ${n} AND ${col} NOT GLOB '*[^0-9a-f]*')`;
const STATES = `('queued', 'running', 'publishing', 'succeeded', 'failed', 'cancelled')`;
const bool = (col: string) => `${col} IN (0, 1)`;

/** Version 1: jobs, their attempts and their history (sections 6.2, 6.7). */
const V1 = `
CREATE TABLE jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server TEXT NOT NULL CHECK ${hex("server", 16)},
  repository_id TEXT NOT NULL CHECK ${hex("repository_id", 32)},
  revision TEXT NOT NULL CHECK ${hex("revision", 64)},
  baseline TEXT NOT NULL CHECK (baseline = 'root' OR (substr(baseline, 1, 13) = 'first-parent:' AND ${hex("substr(baseline, 14)", 64)})),
  processor_version TEXT NOT NULL CHECK (length(processor_version) BETWEEN 1 AND 6 AND processor_version NOT GLOB '*[^0-9]*' AND processor_version NOT GLOB '0*'),
  state TEXT NOT NULL CHECK (state IN ${STATES}),
  cycle INTEGER NOT NULL CHECK (cycle >= 1),
  replace INTEGER NOT NULL CHECK (${bool("replace")}),
  replace_generation TEXT CHECK (replace_generation IS NULL OR ${hex("replace_generation", 32)}),
  available_at INTEGER NOT NULL CHECK (available_at >= 0),
  claims INTEGER NOT NULL CHECK (claims >= 0),
  failures INTEGER NOT NULL CHECK (failures >= 0),
  deferrals INTEGER NOT NULL CHECK (deferrals >= 0),
  interruptions INTEGER NOT NULL CHECK (interruptions >= 0),
  -- The cycle's current or last attempt: its record is in job_attempts; the lease fields live here.
  attempt_id TEXT,
  token_hash TEXT CHECK (token_hash IS NULL OR ${hex("token_hash", 64)}),
  lease_expires_at INTEGER,
  cancel_requested INTEGER CHECK (cancel_requested IS NULL OR ${bool("cancel_requested")}),
  published_generation TEXT CHECK (published_generation IS NULL OR ${hex("published_generation", 32)}),
  external INTEGER NOT NULL CHECK (${bool("external")}),
  code TEXT,
  lock_left TEXT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  -- Incremented by every write: each update is a compare-and-set on it.
  row_version INTEGER NOT NULL CHECK (row_version >= 1),
  CHECK ((attempt_id IS NULL) = (token_hash IS NULL)
     AND (attempt_id IS NULL) = (lease_expires_at IS NULL)
     AND (attempt_id IS NULL) = (cancel_requested IS NULL)),
  CHECK (state NOT IN ('running', 'publishing') OR attempt_id IS NOT NULL),
  UNIQUE (server, repository_id, revision, baseline, processor_version),
  FOREIGN KEY (id, attempt_id) REFERENCES job_attempts (job_id, attempt_id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

-- The claim and the sweep: queued jobs by availableAt then creation; running jobs.
CREATE INDEX jobs_by_state ON jobs (state, available_at, id);

CREATE TABLE job_attempts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs (id) DEFERRABLE INITIALLY DEFERRED,
  attempt_id TEXT NOT NULL CHECK (length(attempt_id) > 0),
  cycle INTEGER NOT NULL CHECK (cycle >= 1),
  runner_id TEXT NOT NULL CHECK (length(runner_id) > 0),
  generation TEXT NOT NULL CHECK ${hex("generation", 32)},
  claimed_at INTEGER NOT NULL CHECK (claimed_at >= 0),
  ended_at INTEGER CHECK (ended_at IS NULL OR ended_at >= claimed_at),
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('succeeded', 'failed', 'lost', 'cancelled', 'deferred', 'interrupted')),
  code TEXT,
  result_digest TEXT,
  CHECK ((ended_at IS NULL) = (outcome IS NULL)),
  UNIQUE (job_id, attempt_id)
) STRICT;

CREATE INDEX job_attempts_by_job ON job_attempts (job_id, seq);
-- A generation names the API's own files in the report store (section 5): never two attempts with one.
CREATE UNIQUE INDEX job_attempts_generation ON job_attempts (generation);

CREATE TABLE job_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES jobs (id) DEFERRABLE INITIALLY DEFERRED,
  at INTEGER NOT NULL CHECK (at >= 0),
  cycle INTEGER NOT NULL CHECK (cycle >= 1),
  rule TEXT NOT NULL CHECK (length(rule) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('transition', 'stale_call')),
  from_state TEXT CHECK (from_state IS NULL OR from_state IN ${STATES}),
  to_state TEXT NOT NULL CHECK (to_state IN ${STATES}),
  attempt_id TEXT,
  runner_id TEXT,
  caller_runner_id TEXT,
  code TEXT
) STRICT;

CREATE INDEX job_events_by_job ON job_events (job_id, seq);

-- History is append-only; an attempt's identity never changes; nothing is deleted (retention is stage 7).
CREATE TRIGGER job_events_no_update BEFORE UPDATE ON job_events BEGIN SELECT RAISE(ABORT, 'job_events is append-only'); END;
CREATE TRIGGER job_events_no_delete BEFORE DELETE ON job_events BEGIN SELECT RAISE(ABORT, 'job_events is append-only'); END;
CREATE TRIGGER job_attempts_no_delete BEFORE DELETE ON job_attempts BEGIN SELECT RAISE(ABORT, 'job_attempts rows are kept'); END;
CREATE TRIGGER job_attempts_identity BEFORE UPDATE OF job_id, attempt_id, cycle, runner_id, generation, claimed_at ON job_attempts
  WHEN NEW.job_id IS NOT OLD.job_id OR NEW.attempt_id IS NOT OLD.attempt_id OR NEW.cycle IS NOT OLD.cycle
    OR NEW.runner_id IS NOT OLD.runner_id OR NEW.generation IS NOT OLD.generation OR NEW.claimed_at IS NOT OLD.claimed_at
  BEGIN SELECT RAISE(ABORT, 'an attempt''s identity does not change'); END;
CREATE TRIGGER jobs_no_delete BEFORE DELETE ON jobs BEGIN SELECT RAISE(ABORT, 'jobs are kept'); END;
`;

/** Every migration, in order. Released migrations are never edited (their checksum is recorded). */
export const MIGRATIONS: readonly Migration[] = Object.freeze([
  Object.freeze({ version: 1, name: "jobs, attempts and history", sql: V1 }),
]);

export const SCHEMA_VERSION = MIGRATIONS.at(-1)!.version;

export class SchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SchemaError";
  }
}

export function checksum(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

const RECORD_TABLE = `CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY CHECK (version >= 1),
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at INTEGER NOT NULL
) STRICT`;

function checkMigrationList(migrations: readonly Migration[]): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new SchemaError(`migration ${i} has version ${m.version}; versions must be 1, 2, 3, …`);
  });
}

interface Recorded { version: number; name: string; checksum: string }

/**
 * Reads the schema state without changing anything: `null` for an empty new file, else the
 * applied migrations. Refuses a file that is not a LoreHub job store, or whose records do not
 * match `migrations` (an edited migration, or a version from a newer LoreHub).
 */
export function inspectSchema(db: Database, migrations: readonly Migration[] = MIGRATIONS): Recorded[] | null {
  const appId = Number((db.prepare("PRAGMA application_id").get() as { application_id: number }).application_id);
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
  if (appId === 0 && tables.length === 0) return null;
  if (appId !== APPLICATION_ID) throw new SchemaError(`not a LoreHub job store (application_id ${appId})`);
  if (!tables.some(t => t.name === "schema_migrations")) throw new SchemaError("a LoreHub job store without its migration record");
  const recorded = db.prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version").all() as unknown as Recorded[];
  recorded.forEach((r, i) => {
    if (r.version !== i + 1) throw new SchemaError(`migration records are not 1…n (found ${r.version} at ${i + 1})`);
    const known = migrations[i];
    if (!known) throw new SchemaError(`schema version ${recorded.length} is newer than this LoreHub knows (${migrations.length}); there is no downgrade`);
    if (r.checksum !== checksum(known.sql)) throw new SchemaError(`migration ${r.version} (${r.name}) differs from the one applied to this database`);
  });
  return recorded;
}

/** The schema version of an open job store (0 for an empty new file). Read-only. */
export function schemaVersion(db: Database, migrations: readonly Migration[] = MIGRATIONS): number {
  return inspectSchema(db, migrations)?.length ?? 0;
}

/**
 * Brings the database to the last migration, one transaction per migration. `now` is recorded
 * as `applied_at`. Returns the versions applied by this call. A database that is already up to
 * date is only read (no write lock), so opening a store never waits for another writer.
 */
export function migrate(db: Database, now: () => number, migrations: readonly Migration[] = MIGRATIONS): number[] {
  checkMigrationList(migrations);
  db.exec("BEGIN");
  try {
    const recorded = inspectSchema(db, migrations);
    db.exec("COMMIT");
    if (recorded?.length === migrations.length) return [];
  } catch (error) {
    rollback(db);
    throw error;
  }
  const applied: number[] = [];
  for (;;) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Re-read under the write lock: another process may have migrated meanwhile.
      const recorded = inspectSchema(db, migrations);
      const next = migrations[recorded?.length ?? 0];
      if (!next) {
        db.exec("COMMIT");
        return applied;
      }
      if (recorded === null) {
        db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
        db.exec(RECORD_TABLE);
      }
      db.exec(next.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(next.version, next.name, checksum(next.sql), now());
      db.exec("COMMIT");
      applied.push(next.version);
    } catch (error) {
      rollback(db);
      throw error;
    }
  }
}

/** ROLLBACK, tolerating "no transaction is active" (SQLite may have rolled back already, for example after an I/O error). */
export function rollback(db: Database): void {
  try {
    db.exec("ROLLBACK");
  } catch (error) {
    if (!/no transaction is active/.test(String((error as Error)?.message))) throw error;
  }
}
