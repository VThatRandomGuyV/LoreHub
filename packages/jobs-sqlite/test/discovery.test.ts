// Migration 3 (stage 7a): discovery checkpoints, recorded in the same transaction as the jobs
// discovery enqueues, and the in-place upgrade of a version-2 store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "@lorehub/jobs";
import { MIGRATIONS, SqliteJobStore } from "@lorehub/jobs-sqlite";
import { connectionOf, inspectSchema, loadSqlite, migrateWith } from "@lorehub/jobs-sqlite/testing";

const T0 = Date.UTC(2026, 0, 1);
const REF = { server: "0123456789abcdef", repositoryId: "a".repeat(32), branch: "main" };
const key = (rev: string, base: string | null) => ({
  server: REF.server, repositoryId: REF.repositoryId, revision: rev, baseline: base ? `first-parent:${base}` : "root", processorVersion: "1",
});
const R1 = "1".repeat(64), R2 = "2".repeat(64), R3 = "3".repeat(64);

function tempPath(t: { after(fn: () => void): void }, closers: Array<() => void>): string {
  const d = mkdtempSync(join(tmpdir(), "lorehub-discovery-"));
  t.after(() => {
    for (const close of closers.splice(0).reverse()) close();
    rmSync(d, { recursive: true, force: true });
  });
  return join(d, "jobs.db");
}

test("recordDiscovery enqueues the revisions and moves the checkpoint together; repeats create no job", t => {
  const closers: Array<() => void> = [];
  const clock = new FakeClock(T0);
  const store = new SqliteJobStore({ path: tempPath(t, closers), clock });
  closers.push(() => store.close());
  assert.equal(store.discoveryCheckpoint(REF), null);

  const first = store.recordDiscovery({ keys: [key(R1, null), key(R2, R1)], repositoryName: "game", checkpoint: { ...REF, revision: R2 } });
  assert.deepEqual(first.map(r => r.created), [true, true]);
  assert.deepEqual(store.list().map(j => j.key.revision), [R1, R2], "oldest first, in the given order");
  assert.equal(store.repositoryNameOf(first[1]!.job.id), "game");
  assert.deepEqual(store.discoveryCheckpoint(REF), { ...REF, revision: R2, updatedAt: T0 });

  clock.advance(1000);
  const again = store.recordDiscovery({ keys: [key(R2, R1), key(R3, R2)], repositoryName: "game", checkpoint: { ...REF, revision: R3 } });
  assert.deepEqual(again.map(r => r.created), [false, true], "an existing key is returned, not duplicated");
  assert.equal(store.list().length, 3);
  assert.deepEqual(store.discoveryCheckpoint(REF), { ...REF, revision: R3, updatedAt: T0 + 1000 });
  assert.equal(store.discoveryCheckpoint({ ...REF, repositoryId: "b".repeat(32) }), null, "keyed by repository id, not name");

  // A refused key rolls the whole record back: no job and no checkpoint move.
  assert.throws(() => store.recordDiscovery({ keys: [key("4".repeat(64), R3), { ...key("5".repeat(64), R3), revision: "nope" }], repositoryName: "game", checkpoint: { ...REF, revision: "5".repeat(64) } }), TypeError);
  assert.equal(store.list().length, 3);
  assert.equal(store.discoveryCheckpoint(REF)!.revision, R3);
});

test("a version-2 job store is migrated to version 3 in place; it then works as a store", t => {
  const closers: Array<() => void> = [];
  const path = tempPath(t, closers);
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(path);
  migrateWith(db, MIGRATIONS.slice(0, 2), () => T0);
  db.close();
  const store = new SqliteJobStore({ path, clock: new FakeClock(T0) });
  closers.push(() => store.close());
  assert.equal(inspectSchema(connectionOf(store))!.length, MIGRATIONS.length);
  store.recordDiscovery({ keys: [key(R1, null)], repositoryName: "game", checkpoint: { ...REF, revision: R1 } });
  assert.equal(store.discoveryCheckpoint(REF)!.revision, R1);
});
