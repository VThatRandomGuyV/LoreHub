// Migration 2 (stage 4a): runner records and repository name hints, and that a version-1 store
// is migrated in place without touching its jobs.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock, hashToken } from "@lorehub/jobs";
import { MIGRATIONS, RunnerExistsError, SqliteJobStore } from "@lorehub/jobs-sqlite";
import { connectionOf, inspectSchema, loadSqlite, migrateWith } from "@lorehub/jobs-sqlite/testing";

const T0 = Date.UTC(2026, 0, 1);
const SERVER = "0123456789abcdef";
const KEY = { server: SERVER, repositoryId: "a".repeat(32), revision: "b".repeat(64), baseline: "root", processorVersion: "1" };

/** A temporary directory, removed after the test once everything it holds is closed (Windows refuses open files). */
function dir(t: { after(fn: () => void): void }, closers: Array<() => void>): string {
  const d = mkdtempSync(join(tmpdir(), "lorehub-runners-"));
  t.after(() => {
    for (const close of closers.splice(0).reverse()) close();
    rmSync(d, { recursive: true, force: true });
  });
  return d;
}

function openStore(t: { after(fn: () => void): void }, clock = new FakeClock(T0)): SqliteJobStore {
  const closers: Array<() => void> = [];
  const store = new SqliteJobStore({ path: join(dir(t, closers), "jobs.db"), clock });
  closers.push(() => store.close());
  return store;
}

describe("migration 2: runners", () => {
  test("add, list, revoke once; names unique; the token only as its hash", t => {
    const clock = new FakeClock(T0);
    const store = openStore(t, clock);
    const a = store.addRunner({ name: "local-1", tokenHash: hashToken("secret-a"), servers: [SERVER, SERVER] });
    assert.match(a.id, /^[0-9a-f]{32}$/);
    assert.deepEqual(a.servers, [SERVER], "deduplicated");
    assert.equal(a.repositories, null);
    assert.throws(() => store.addRunner({ name: "local-1", tokenHash: hashToken("secret-b"), servers: [SERVER] }), RunnerExistsError);
    const b = store.addRunner({ name: "scoped", tokenHash: hashToken("secret-b"), servers: [SERVER], repositories: ["c".repeat(32)] });
    assert.deepEqual(store.listRunners().map(r => r.name), ["local-1", "scoped"]);
    clock.advance(1000);
    const revoked = store.revokeRunner("local-1")!;
    assert.equal(revoked.revokedAt, T0 + 1000);
    clock.advance(1000);
    assert.equal(store.revokeRunner("local-1")!.revokedAt, T0 + 1000, "a second revocation changes nothing");
    assert.equal(store.revokeRunner("nobody"), null);
    assert.equal(store.listRunners().find(r => r.name === "scoped")!.id, b.id);
    const text = JSON.stringify(connectionOf(store).prepare("SELECT * FROM runners").all());
    assert.ok(!text.includes("secret-a") && !text.includes("secret-b"), "no plaintext token stored");
  });

  test("invalid input is refused before any write; rows are never deleted or re-keyed", t => {
    const store = openStore(t);
    for (const bad of [
      { name: "", tokenHash: hashToken("x"), servers: [SERVER] },
      { name: "-leading-dash", tokenHash: hashToken("x"), servers: [SERVER] },
      { name: "a".repeat(65), tokenHash: hashToken("x"), servers: [SERVER] },
      { name: "ok", tokenHash: "plain", servers: [SERVER] },
      { name: "ok", tokenHash: hashToken("x"), servers: [] },
      { name: "ok", tokenHash: hashToken("x"), servers: ["lore://host:1"] },
      { name: "ok", tokenHash: hashToken("x"), servers: [SERVER], repositories: [] },
      { name: "ok", tokenHash: hashToken("x"), servers: [SERVER], repositories: ["name"] },
    ]) assert.throws(() => store.addRunner(bad), TypeError, JSON.stringify(bad));
    assert.deepEqual(store.listRunners(), []);
    store.addRunner({ name: "r", tokenHash: hashToken("x"), servers: [SERVER] });
    const db = connectionOf(store);
    assert.throws(() => db.exec("DELETE FROM runners"), /runner records are kept/);
    assert.throws(() => db.exec(`UPDATE runners SET token_hash = '${"0".repeat(64)}'`), /changes only by revocation/);
    db.exec("UPDATE runners SET revoked_at = 1 + created_at");
    assert.throws(() => db.exec("UPDATE runners SET revoked_at = 2 + created_at"), /revoked once/);
  });
});

describe("migration 2: repository name hints", () => {
  test("written with the enqueue, updated by a later one, never part of the key", t => {
    const store = openStore(t);
    const first = store.enqueue(KEY, { repositoryName: "game" });
    assert.equal(first.created, true);
    assert.equal(store.repositoryNameOf(first.job.id), "game");
    const again = store.enqueue(KEY, { repositoryName: "game-renamed" });
    assert.equal(again.created, false);
    assert.equal(again.job.id, first.job.id);
    assert.equal(store.repositoryNameOf(first.job.id), "game-renamed");
    const plain = store.enqueue({ ...KEY, revision: "c".repeat(64) });
    assert.equal(store.repositoryNameOf(plain.job.id), null);
    assert.equal(store.repositoryNameOf("999"), null);
    assert.equal(store.repositoryNameOf("not-an-id"), null);
    assert.throws(() => store.enqueue(KEY, { repositoryName: "" }), TypeError);
    assert.throws(() => store.enqueue(KEY, { repositoryName: "x".repeat(256) }), TypeError);
  });
});

test("a version-1 job store is migrated to version 2 in place; it then works as a store", t => {
  const closers: Array<() => void> = [];
  const path = join(dir(t, closers), "jobs.db");
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(path);
  migrateWith(db, MIGRATIONS.slice(0, 1), () => T0);
  db.close();
  const v1 = new DatabaseSync(path);
  assert.equal(inspectSchema(v1, MIGRATIONS.slice(0, 1))!.length, 1);
  v1.close();
  const store = new SqliteJobStore({ path, clock: new FakeClock(T0) });
  closers.push(() => store.close());
  assert.equal(inspectSchema(connectionOf(store))!.length, MIGRATIONS.length);
  const { job } = store.enqueue(KEY, { repositoryName: "game" });
  assert.equal(store.get(job.id)!.state, "queued");
});
