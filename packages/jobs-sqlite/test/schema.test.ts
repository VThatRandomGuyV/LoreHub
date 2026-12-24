/**
 * The SQLite store's own guarantees, beyond the shared stage 2 contract: pragmas (WAL,
 * synchronous=FULL, foreign keys), forward-only migrations and the refusal of foreign or newer
 * files, constraints and append-only history, indexes used by the claim and the sweep, the
 * compare-and-set on rows, re-entrancy, corrupt rows, the runtime floor and the package boundary.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FakeClock, systemClock } from "@lorehub/jobs";
import {
  APPLICATION_ID, ConcurrentUpdateError, CorruptRowError, MIGRATIONS, MINIMUM_NODE, SCHEMA_VERSION, SchemaError, SqliteJobStore,
  UnsupportedRuntimeError, atLeast, checkNodeVersion,
} from "@lorehub/jobs-sqlite";
import { checksum, connectionOf, inspectSchema, loadSqlite, migrateWith } from "@lorehub/jobs-sqlite/testing";
import { SERVER, T0, keyOf } from "./fixtures/ops.ts";

const ROOT = join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..", "..");
const RUNNER = { id: "runner-a", servers: [SERVER], processorVersion: "1" };
let dir: string;
let n = 0;
const file = () => join(dir, `s-${++n}.db`);

before(() => { dir = mkdtempSync(join(tmpdir(), "lorehub-jobs-schema-")); });
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

function raw(path: string) {
  const { DatabaseSync } = loadSqlite();
  return new DatabaseSync(path);
}
const one = (db: ReturnType<typeof raw>, sql: string) => db.prepare(sql).get() as Record<string, unknown>;

describe("a new database file", () => {
  test("WAL, synchronous=FULL, foreign keys on; the application id; every migration recorded with its checksum", () => {
    const path = file();
    const store = new SqliteJobStore({ path, clock: new FakeClock(T0) });
    const db = connectionOf(store);
    assert.equal(one(db, "PRAGMA journal_mode").journal_mode, "wal");
    assert.equal(one(db, "PRAGMA synchronous").synchronous, 2);
    assert.equal(one(db, "PRAGMA foreign_keys").foreign_keys, 1);
    assert.equal(one(db, "PRAGMA application_id").application_id, APPLICATION_ID);
    assert.deepEqual(db.prepare("SELECT version, name, checksum, applied_at FROM schema_migrations").all().map(r => ({ ...r })),
      MIGRATIONS.map(m => ({ version: m.version, name: m.name, checksum: checksum(m.sql), applied_at: T0 })));
    assert.equal(SCHEMA_VERSION, 10, "migration 10 (docs/builds.md): owners set up builds");
    assert.equal(SCHEMA_VERSION, MIGRATIONS.length);
    store.enqueue(keyOf(0));
    assert.ok(existsSync(`${path}-wal`), "commits go to the WAL");
    store.close();
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600, "created readable by its owner only");
  });

  test("committed changes are there after close and reopen; reopening migrates nothing", () => {
    const path = file();
    const a = new SqliteJobStore({ path, clock: new FakeClock(T0) });
    const id = a.enqueue(keyOf(0)).job.id;
    const claimed = a.claim(RUNNER, { lockExists: () => false })!;
    a.close();
    const b = new SqliteJobStore({ path, clock: new FakeClock(T0 + 1000) });
    assert.equal(b.get(id)!.state, "running");
    assert.equal(b.get(id)!.attempt!.tokenHash, claimed.job.attempt!.tokenHash);
    assert.deepEqual(b.history(id).map(h => h.row), ["T1", "T3"]);
    assert.equal(connectionOf(b).prepare("SELECT count(*) AS n FROM schema_migrations").get()!.n, MIGRATIONS.length);
    b.close();
  });

  test("a closed store refuses calls", () => {
    const store = new SqliteJobStore({ path: ":memory:", clock: new FakeClock(T0) });
    store.close();
    store.close();
    assert.throws(() => store.list(), /closed/);
  });

  test("a path that is a directory is refused", () => {
    assert.throws(() => new SqliteJobStore({ path: dir, clock: systemClock }), /not a file/);
  });
});

describe("migrations are forward-only and refuse what they did not make", () => {
  const bytes = (path: string) => readFileSync(path);

  test("another SQLite database (tables, no LoreHub id) is refused and left unchanged", () => {
    const path = file();
    const db = raw(path);
    db.exec("CREATE TABLE notes (x TEXT); INSERT INTO notes VALUES ('keep');");
    db.close();
    const before = bytes(path);
    assert.throws(() => new SqliteJobStore({ path, clock: systemClock }), SchemaError);
    assert.deepEqual(bytes(path), before);
  });

  // F048: each refusal below happens before the journal mode changes (bytes 18–19 of the header
  // say rollback or WAL) or anything is migrated, so the file is byte-for-byte as it was.
  const refusedUnchanged = (path: string, pattern: RegExp) => {
    const before = bytes(path);
    assert.throws(() => new SqliteJobStore({ path, clock: systemClock }), (e: Error) => e instanceof SchemaError && pattern.test(e.message));
    assert.deepEqual(bytes(path), before);
    assert.equal(existsSync(`${path}-wal`), false, "no WAL was created");
  };

  test("a foreign database with only a view (no table) is not taken for an empty one: refused, unchanged", () => {
    const path = file();
    const db = raw(path);
    db.exec("CREATE VIEW v AS SELECT 1 AS x");
    db.close();
    assert.deepEqual(bytes(path).subarray(18, 20), Buffer.from([1, 1]), "a rollback-journal file");
    refusedUnchanged(path, /not a LoreHub job store \(no LoreHub application_id; 1 schema objects/);
  });

  test("a file with no schema but a user_version (another application's) is refused, unchanged", () => {
    const path = file();
    const db = raw(path);
    db.exec("PRAGMA user_version = 5");
    db.close();
    refusedUnchanged(path, /user_version 5/);
  });

  test("a LoreHub-marked database whose migration record is empty is refused, unchanged", () => {
    const path = file();
    const db = raw(path);
    db.exec(`PRAGMA application_id = ${APPLICATION_ID}; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT;`);
    db.close();
    refusedUnchanged(path, /incomplete LoreHub job store: marked, but no migration is recorded/);
  });

  test("a job store whose migration records were deleted is refused, unchanged", () => {
    const path = file();
    new SqliteJobStore({ path, clock: new FakeClock(T0) }).close();
    const db = raw(path);
    db.exec("DELETE FROM schema_migrations");
    db.close();
    refusedUnchanged(path, /no migration is recorded/);
  });

  test("a job store whose schema differs from its recorded migrations (an object added, dropped or changed) is refused", () => {
    for (const [change, pattern] of [
      ["CREATE VIEW extra_view AS SELECT id FROM jobs", /extra or changed: view extra_view/],
      ["DROP TRIGGER job_events_no_update", /missing or changed: trigger job_events_no_update/],
      ["DROP INDEX jobs_by_state; CREATE INDEX jobs_by_state ON jobs (state)", /missing or changed: index jobs_by_state; extra or changed: index jobs_by_state/],
    ] as const) {
      const path = file();
      new SqliteJobStore({ path, clock: new FakeClock(T0) }).close();
      const db = raw(path);
      db.exec(change);
      db.close();
      const before = bytes(path);
      assert.throws(() => new SqliteJobStore({ path, clock: systemClock }), pattern, change);
      assert.deepEqual(bytes(path), before, change);
    }
  });

  // F048 (second review): `_` is a LIKE wildcard, so a `LIKE 'sqlite_stat%'` filter also hid
  // tables such as this one. Only the exact statistics table names are ignored now.
  test("a foreign database whose only table is named like a statistics table (sqliteXstat_payload) is refused, unchanged", () => {
    const path = file();
    const db = raw(path);
    db.exec("CREATE TABLE sqliteXstat_payload (x TEXT); INSERT INTO sqliteXstat_payload VALUES ('keep');");
    db.close();
    refusedUnchanged(path, /not a LoreHub job store \(no LoreHub application_id; 1 schema objects/);
  });

  test("a job store with an added table named like a statistics table (sqliteXstat_payload) is refused, unchanged", () => {
    const path = file();
    new SqliteJobStore({ path, clock: new FakeClock(T0) }).close();
    const db = raw(path);
    db.exec("CREATE TABLE sqliteXstat_payload (x TEXT)");
    db.close();
    refusedUnchanged(path, /extra or changed: table sqliteXstat_payload/);
  });

  test("statistics from ANALYZE (sqlite_stat tables) are not schema: the store still opens", () => {
    const path = file();
    const store = new SqliteJobStore({ path, clock: new FakeClock(T0) });
    store.enqueue(keyOf(0));
    connectionOf(store).exec("ANALYZE");
    store.close();
    new SqliteJobStore({ path, clock: new FakeClock(T0) }).close();
  });

  test("another application id is refused", () => {
    const path = file();
    const db = raw(path);
    db.exec("PRAGMA application_id = 7; CREATE TABLE t (x INTEGER);");
    db.close();
    assert.throws(() => new SqliteJobStore({ path, clock: systemClock }), /application_id 7/);
  });

  test("a file that is not a database is refused and left unchanged", () => {
    const path = file();
    writeFileSync(path, "not a database at all, just some text that is long enough to have a header".repeat(10));
    const before = bytes(path);
    assert.throws(() => new SqliteJobStore({ path, clock: systemClock }), /not a database|file is (encrypted|not a database)/);
    assert.deepEqual(bytes(path), before);
  });

  test("a database from a newer LoreHub (a version this code does not know) is refused; there is no downgrade", () => {
    const path = file();
    const db = raw(path);
    migrateWith(db, [...MIGRATIONS, { version: MIGRATIONS.length + 1, name: "later", sql: "CREATE TABLE later (x INTEGER) STRICT;" }]);
    db.close();
    assert.throws(() => new SqliteJobStore({ path, clock: systemClock }), /newer than this LoreHub knows/);
  });

  test("an applied migration whose SQL changed is refused", () => {
    const path = file();
    const db = raw(path);
    migrateWith(db, [{ ...MIGRATIONS[0] }]);
    db.prepare("UPDATE schema_migrations SET checksum = ? WHERE version = 1").run("0".repeat(64));
    db.close();
    assert.throws(() => new SqliteJobStore({ path, clock: systemClock }), /differs from the one applied/);
  });

  test("a migration that fails is rolled back whole: the version and the schema stay as they were", () => {
    const path = file();
    const db = raw(path);
    migrateWith(db, MIGRATIONS);
    const failing = { version: MIGRATIONS.length + 1, name: "fails", sql: "CREATE TABLE half (x INTEGER) STRICT; INSERT INTO half VALUES ('not an integer');" };
    assert.throws(() => migrateWith(db, [...MIGRATIONS, failing]), /cannot store TEXT value in INTEGER column/);
    assert.equal(inspectSchema(db)!.length, MIGRATIONS.length);
    assert.equal(one(db, "SELECT count(*) AS n FROM sqlite_schema WHERE name = 'half'").n, 0);
    db.close();
  });

  test("a later migration applies on top, in its own transaction, and is recorded", () => {
    const path = file();
    const db = raw(path);
    const list = [...MIGRATIONS, { version: MIGRATIONS.length + 1, name: "add", sql: "CREATE TABLE extra (x INTEGER) STRICT;" }];
    assert.deepEqual(migrateWith(db, list), list.map(m => m.version));
    assert.deepEqual(migrateWith(db, list), []);
    assert.equal(inspectSchema(db, list)!.length, list.length);
    db.close();
  });

  test("migration versions must be 1, 2, 3, …", () => {
    const db = raw(":memory:");
    assert.throws(() => migrateWith(db, [{ version: 2, name: "x", sql: "" }]), SchemaError);
    db.close();
  });
});

describe("constraints (defence in depth; the lifecycle rules stay in @lorehub/jobs)", () => {
  function fresh() {
    const store = new SqliteJobStore({ path: ":memory:", clock: new FakeClock(T0) });
    const id = store.enqueue(keyOf(0)).job.id;
    store.claim(RUNNER, { lockExists: () => false });
    return { store, db: connectionOf(store), id };
  }
  const refused = (db: ReturnType<typeof connectionOf>, sql: string, pattern: RegExp, ...params: (string | number | null)[]) =>
    assert.throws(() => db.prepare(sql).run(...params), pattern, sql);

  test("column formats and states", () => {
    const { store, db, id } = fresh();
    refused(db, "UPDATE jobs SET state = 'paused' WHERE id = ?", /CHECK constraint failed/, Number(id));
    refused(db, "UPDATE jobs SET server = 'XYZ' WHERE id = ?", /CHECK constraint failed/, Number(id));
    refused(db, "UPDATE jobs SET token_hash = 'abc' WHERE id = ?", /CHECK constraint failed/, Number(id));
    refused(db, "UPDATE jobs SET external = 2 WHERE id = ?", /CHECK constraint failed/, Number(id));
    refused(db, "UPDATE jobs SET claims = -1 WHERE id = ?", /CHECK constraint failed/, Number(id));
    refused(db, "UPDATE jobs SET available_at = 1.5 WHERE id = ?", /cannot store REAL value/, Number(id));
    store.close();
  });

  test("a running job has its attempt, and the lease fields go together", () => {
    const { store, db, id } = fresh();
    refused(db, "UPDATE jobs SET attempt_id = NULL, token_hash = NULL, lease_expires_at = NULL, cancel_requested = NULL WHERE id = ?", /CHECK constraint failed/, Number(id));
    refused(db, "UPDATE jobs SET token_hash = NULL WHERE id = ?", /CHECK constraint failed/, Number(id));
    store.close();
  });

  test("the job key is unique", () => {
    const { store, db } = fresh();
    refused(db, "INSERT INTO jobs SELECT id + 1, server, repository_id, revision, baseline, processor_version, 'queued', 1, 0, NULL, 0, 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, 0, 1 FROM jobs", /UNIQUE constraint failed/);
    store.close();
  });

  test("a job's attempt must exist (checked at commit)", () => {
    const { store, db, id } = fresh();
    db.exec("BEGIN");
    db.prepare("UPDATE jobs SET attempt_id = 'nowhere' WHERE id = ?").run(Number(id));
    assert.throws(() => db.exec("COMMIT"), /FOREIGN KEY constraint failed/);
    db.exec("ROLLBACK");
    store.close();
  });

  test("history is append-only, attempts keep their identity, nothing is deleted", () => {
    const { store, db, id } = fresh();
    refused(db, "UPDATE job_events SET rule = 'T99'", /append-only/);
    refused(db, "DELETE FROM job_events", /append-only/);
    refused(db, "UPDATE job_attempts SET runner_id = 'someone-else'", /identity does not change/);
    refused(db, "UPDATE job_attempts SET generation = ?", /identity does not change/, "f".repeat(32));
    refused(db, "DELETE FROM job_attempts", /are kept/);
    refused(db, "DELETE FROM jobs WHERE id = ?", /are kept/, Number(id));
    // Ending an attempt (its outcome) is allowed: that is what transitions do.
    db.prepare("UPDATE job_attempts SET ended_at = claimed_at, outcome = 'lost' WHERE job_id = ?").run(Number(id));
    store.close();
  });

  test("two attempts never share a generation", () => {
    const { store, db } = fresh();
    refused(db, "INSERT INTO job_attempts (job_id, attempt_id, cycle, runner_id, generation, claimed_at) SELECT job_id, 'another', cycle, runner_id, generation, claimed_at FROM job_attempts", /UNIQUE constraint failed/);
    store.close();
  });
});

describe("indexes", () => {
  test("the claim and the sweep read jobs through the state index, not a table scan", () => {
    const store = new SqliteJobStore({ path: ":memory:", clock: new FakeClock(T0) });
    const db = connectionOf(store);
    const plan = (sql: string, ...p: number[]) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...p).map(r => String((r as { detail: string }).detail)).join(" | ");
    assert.match(plan("SELECT * FROM jobs j WHERE j.state = 'queued' AND j.available_at <= ? ORDER BY j.id", T0), /jobs_by_state/);
    assert.match(plan("SELECT * FROM jobs j WHERE j.state = 'running' ORDER BY j.id"), /jobs_by_state/);
    assert.match(plan("SELECT * FROM job_events WHERE job_id = ? ORDER BY seq", 1), /job_events_by_job/);
    assert.match(plan("SELECT * FROM job_attempts WHERE job_id = ? ORDER BY seq", 1), /job_attempts_by_job/);
    store.close();
  });
});

describe("transactions", () => {
  test("compare-and-set: a row changed under a transaction aborts it; nothing is committed", () => {
    const store = new SqliteJobStore({ path: ":memory:", clock: new FakeClock(T0) });
    store.enqueue(keyOf(0));
    store.enqueue(keyOf(1));
    const db = connectionOf(store);
    const before = JSON.stringify([store.list(), store.history("1"), store.history("2")]);
    // Inside the claim's transaction, bump job 1's row_version behind the store's back.
    assert.throws(() => store.claim(RUNNER, { lockExists: () => { db.prepare("UPDATE jobs SET row_version = row_version + 1 WHERE id = 1").run(); return true; } }), ConcurrentUpdateError);
    assert.equal(JSON.stringify([store.list(), store.history("1"), store.history("2")]), before);
    assert.equal(db.prepare("SELECT row_version FROM jobs WHERE id = 1").get()!.row_version, 1, "the bump was rolled back with the transaction");
    store.close();
  });

  test("a callback calling back into the store is refused, and the transaction rolls back", () => {
    const store = new SqliteJobStore({ path: ":memory:", clock: new FakeClock(T0) });
    store.enqueue(keyOf(0));
    assert.throws(() => store.claim(RUNNER, { lockExists: () => store.get("1") !== null }), /inside one of its own transactions/);
    assert.equal(store.get("1")!.state, "queued");
    assert.deepEqual(store.history("1").map(h => h.row), ["T1"]);
    store.close();
  });

  test("a clock that throws aborts the transaction", () => {
    let fail = false;
    const store = new SqliteJobStore({ path: ":memory:", clock: { now: () => { if (fail) throw new Error("clock"); return T0; } } });
    store.enqueue(keyOf(0));
    fail = true;
    assert.throws(() => store.apply("1", { kind: "cancel" }), /clock/);
    fail = false;
    assert.equal(store.get("1")!.state, "queued");
    store.close();
  });

  test("a corrupt row is refused, not guessed at", () => {
    const store = new SqliteJobStore({ path: ":memory:", clock: new FakeClock(T0) });
    store.enqueue(keyOf(0));
    connectionOf(store).prepare("UPDATE jobs SET code = 'bogus' WHERE id = 1").run();
    assert.throws(() => store.get("1"), CorruptRowError);
    assert.throws(() => store.apply("1", { kind: "cancel" }), CorruptRowError);
    store.close();
  });

  test("ids that are not row ids name no job", () => {
    const store = new SqliteJobStore({ path: ":memory:", clock: new FakeClock(T0) });
    store.enqueue(keyOf(0));
    for (const id of ["0", "01", "1.0", " 1", "x", "99999999999999999999"]) assert.equal(store.get(id), null, id);
    store.close();
  });

  test("a writer waits for another connection's lock, then fails with SQLITE_BUSY after busyTimeoutMs", () => {
    const path = file();
    const a = new SqliteJobStore({ path, clock: new FakeClock(T0) });
    const b = new SqliteJobStore({ path, clock: new FakeClock(T0), busyTimeoutMs: 150 });
    a.enqueue(keyOf(0));
    const t0 = Date.now();
    assert.throws(() => a.claim(RUNNER, { lockExists: () => { b.enqueue(keyOf(1)); return false; } }), (e: { errcode?: number }) => (e.errcode! & 0xff) === 5);
    assert.ok(Date.now() - t0 >= 140, "waited for the busy timeout");
    assert.equal(a.list().length, 1, "neither transaction committed");
    a.close();
    b.close();
  });
});

describe("runtime floor (PD-2) and package boundary", () => {
  test("node:sqlite needs Node 22.13 or later; older releases are refused with a reason", () => {
    assert.equal(MINIMUM_NODE, "22.13.0");
    for (const v of ["22.12.0", "v22.12.9", "22.5.1", "20.19.0", "garbage"]) assert.throws(() => checkNodeVersion(v), UnsupportedRuntimeError, v);
    for (const v of ["22.13.0", "22.23.5", "23.4.0", "24.0.0", "v26.1.0"]) assert.doesNotThrow(() => checkNodeVersion(v), v);
    assert.equal(atLeast(process.versions.node, MINIMUM_NODE), true, "this test run itself");
  });

  test("the engines fields say the same floor", () => {
    const engines = (p: string) => JSON.parse(readFileSync(join(ROOT, p), "utf8")).engines?.node;
    assert.equal(engines("package.json"), ">=22.13");
    assert.equal(engines("packages/jobs-sqlite/package.json"), ">=22.13");
  });

  test("src imports only node:crypto, node:fs, node:path, node:sqlite (types), the pure rules in @lorehub/jobs and @lorehub/builds, and its own files", () => {
    const src = join(ROOT, "packages/jobs-sqlite/src");
    for (const f of readdirSync(src)) {
      const text = readFileSync(join(src, f), "utf8");
      for (const m of text.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+"([^"]+)"/gms)) {
        const spec = m[1];
        assert.ok(["node:crypto", "node:fs", "node:path", "node:sqlite", "@lorehub/jobs", "@lorehub/builds"].includes(spec) || spec.startsWith("./"), `${f} imports ${spec}`);
        if (spec === "node:sqlite") assert.match(m[0], /import type/, `${f} loads node:sqlite eagerly`);
      }
    }
    const pkg = JSON.parse(readFileSync(join(ROOT, "packages/jobs-sqlite/package.json"), "utf8"));
    assert.deepEqual(pkg.dependencies, { "@lorehub/builds": "0.0.0", "@lorehub/jobs": "0.0.0" });
  });
});
