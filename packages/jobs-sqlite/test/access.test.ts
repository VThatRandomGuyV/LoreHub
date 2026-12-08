// Migration 4 (item 4, D031): principals, repository grants keyed by stable identity, revocation,
// community repositories, the in-place upgrade of a version-3 store, and grants in a backup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "@lorehub/jobs";
import { MIGRATIONS, PRINCIPAL_SEEN_REFRESH_MS, SqliteJobStore, backupJobStore } from "@lorehub/jobs-sqlite";
import { connectionOf, inspectSchema, loadSqlite, migrateWith } from "@lorehub/jobs-sqlite/testing";

const T0 = Date.UTC(2026, 0, 1);
const ISS = "https://team.cloudflareaccess.com";
const ALICE = { issuer: ISS, subject: "alice-sub" };
const BOB = { issuer: ISS, subject: "bob-sub" };
const S1 = "0123456789abcdef", S2 = "fedcba9876543210";
const GAME = { server: S1, repositoryId: "a".repeat(32) };
const OTHER = { server: S1, repositoryId: "b".repeat(32) };

function temp(t: { after(fn: () => void): void }): { dir: string; closers: Array<() => void> } {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-access-"));
  const closers: Array<() => void> = [];
  t.after(() => {
    for (const close of closers.splice(0).reverse()) close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, closers };
}

function open(t: { after(fn: () => void): void }, clock = new FakeClock(T0)) {
  const { dir, closers } = temp(t);
  const store = new SqliteJobStore({ path: join(dir, "jobs.db"), clock });
  closers.push(() => store.close());
  return { store, clock, dir, closers };
}

test("a new principal is recorded with no access; a grant allows exactly its repository; revocation applies to the next check", t => {
  const { store } = open(t);
  const alice = store.seePrincipal({ ...ALICE, email: "alice@example.com" });
  assert.deepEqual([alice.email, alice.createdAt, alice.lastSeenAt], ["alice@example.com", T0, T0]);
  assert.deepEqual(store.readableRepositories(ALICE, true), [], "no grant, no community repository");
  assert.equal(store.canReadRepository(ALICE, GAME, true), false);

  assert.deepEqual(store.grantRepository(ALICE, { ...GAME, repositoryName: "game" }), { created: true, role: "read" });
  assert.deepEqual(store.grantRepository(ALICE, { ...GAME, repositoryName: "game-renamed" }), { created: false, role: "read" });
  assert.equal(store.canReadRepository(ALICE, GAME, false), true);
  assert.equal(store.canReadRepository(ALICE, OTHER, false), false, "another repository of the same server");
  assert.equal(store.canReadRepository(ALICE, { server: S2, repositoryId: GAME.repositoryId }, false), false, "the same id on another server");
  assert.equal(store.canReadRepository(BOB, GAME, false), false, "another principal");
  assert.equal(store.canReadRepository({ issuer: "https://other.cloudflareaccess.com", subject: ALICE.subject }, GAME, false), false, "the same subject from another issuer");
  assert.deepEqual(store.readableRepositories(ALICE, false), [{ ...GAME, access: "read" }]);
  assert.deepEqual(store.principals().map(p => [p.subject, p.grants.map(g => g.repositoryName)]), [["alice-sub", ["game-renamed"]]]);

  assert.equal(store.revokeRepository(ALICE, GAME), true);
  assert.equal(store.canReadRepository(ALICE, GAME, false), false);
  assert.equal(store.revokeRepository(ALICE, GAME), false, "nothing left to revoke");
  assert.equal(store.revokeRepository(BOB, GAME), false, "an unknown principal has nothing to revoke");
});

test("a grant made before the principal signs in binds to its issuer and subject; the email is display only", t => {
  const { store, clock } = open(t);
  store.grantRepository(BOB, { ...GAME, repositoryName: "game" });
  assert.deepEqual(store.principals().map(p => [p.subject, p.email, p.lastSeenAt]), [["bob-sub", null, null]]);
  store.seePrincipal({ ...BOB, email: "bob@example.com" });
  assert.equal(store.canReadRepository(BOB, GAME, false), true);
  // Another identity claiming the same email gets nothing: grants follow issuer and subject.
  store.seePrincipal({ issuer: ISS, subject: "mallory-sub", email: "bob@example.com" });
  assert.equal(store.canReadRepository({ issuer: ISS, subject: "mallory-sub" }, GAME, false), false);
  assert.deepEqual(store.principalsByEmail("BOB@example.com").map(p => p.subject), ["bob-sub", "mallory-sub"]);

  // lastSeenAt is written at most every PRINCIPAL_SEEN_REFRESH_MS, the email whenever it changes.
  clock.advance(1000);
  assert.equal(store.seePrincipal({ ...BOB, email: "bob@example.com" }).lastSeenAt, T0);
  assert.equal(store.seePrincipal({ ...BOB, email: "robert@example.com" }).email, "robert@example.com");
  clock.advance(PRINCIPAL_SEEN_REFRESH_MS);
  assert.equal(store.seePrincipal({ ...BOB, email: "robert@example.com" }).lastSeenAt, T0 + 1000 + PRINCIPAL_SEEN_REFRESH_MS);
});

test("community repositories are readable by every principal only when the caller enables community visibility", t => {
  const { store } = open(t);
  assert.equal(store.setCommunityRepository({ ...OTHER, repositoryName: "sample" }, true), true);
  assert.equal(store.setCommunityRepository({ ...OTHER, repositoryName: "sample" }, true), false);
  assert.equal(store.canReadRepository(ALICE, OTHER, false), false, "community visibility off");
  assert.equal(store.canReadRepository(ALICE, OTHER, true), true);
  assert.equal(store.canReadRepository(ALICE, GAME, true), false, "only the marked repository");
  assert.deepEqual(store.readableRepositories(ALICE, true), [{ ...OTHER, access: "community" }]);
  assert.equal(store.setCommunityRepository({ ...OTHER, repositoryName: "sample" }, false), true);
  assert.equal(store.canReadRepository(ALICE, OTHER, true), false);
});

test("a version-3 store is upgraded in place; grants are in its online backup", t => {
  const { dir, closers } = temp(t);
  const path = join(dir, "jobs.db");
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(path);
  migrateWith(db, MIGRATIONS.slice(0, 3), () => T0);
  db.close();
  const store = new SqliteJobStore({ path, clock: new FakeClock(T0) });
  closers.push(() => store.close());
  assert.equal(inspectSchema(connectionOf(store))!.length, MIGRATIONS.length);
  store.grantRepository(ALICE, { ...GAME, repositoryName: "game" });
  store.setCommunityRepository({ ...OTHER, repositoryName: "sample" }, true);

  backupJobStore(path, join(dir, "backup.db"));
  const copy = new SqliteJobStore({ path: join(dir, "backup.db"), clock: new FakeClock(T0) });
  closers.push(() => copy.close());
  assert.equal(copy.canReadRepository(ALICE, GAME, false), true);
  assert.deepEqual(copy.communityRepositories().map(r => r.repositoryName), ["sample"]);
});
