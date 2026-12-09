// Migration 5 (self-service S1; docs/design/self-service-repositories.md section 4.8): grant
// roles, the non-lowering upsert, the last-owner invariant on admin paths, owner operations bound
// to one repository id, and roles in a backup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "@lorehub/jobs";
import { GrantError, MIGRATIONS, SqliteJobStore, backupJobStore } from "@lorehub/jobs-sqlite";
import { connectionOf, inspectSchema, loadSqlite, migrateWith } from "@lorehub/jobs-sqlite/testing";

const T0 = Date.UTC(2026, 0, 1);
const ISS = "https://team.cloudflareaccess.com";
const ALICE = { issuer: ISS, subject: "alice-sub" };
const BOB = { issuer: ISS, subject: "bob-sub" };
const CAROL = { issuer: ISS, subject: "carol-sub" };
const S1 = "0123456789abcdef";
const GAME = { server: S1, repositoryId: "a".repeat(32) };
const OTHER = { server: S1, repositoryId: "b".repeat(32) };
const named = (r: typeof GAME, repositoryName = "game") => ({ ...r, repositoryName });

function open(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-ownership-"));
  const store = new SqliteJobStore({ path: join(dir, "jobs.db"), clock: new FakeClock(T0) });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, dir };
}

/** Everyone signs in once (the owner routes add only people who have). */
function signIn(store: SqliteJobStore, ...people: Array<typeof ALICE>) {
  for (const p of people) store.seePrincipal({ ...p, email: `${p.subject.split("-")[0]}@example.com` });
}

const roles = (store: SqliteJobStore, repository = GAME) => store.repositoryGrants(repository).map(c => `${c.subject}:${c.role}`);

function refused(fn: () => unknown, code: GrantError["code"]) {
  assert.throws(fn, (e: unknown) => e instanceof GrantError && e.code === code, code);
}

test("a version-4 store is upgraded: every existing grant stays readable as read, nobody becomes an owner", t => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-ownership-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "jobs.db");
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(path);
  migrateWith(db, MIGRATIONS.slice(0, 4), () => T0);
  db.prepare("INSERT INTO principals (issuer, subject, email, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)").run(ISS, ALICE.subject, "alice@example.com", T0, T0);
  db.prepare("INSERT INTO repository_grants (principal_id, server, repository_id, repository_name, granted_at) VALUES (1, ?, ?, 'game', ?)").run(S1, GAME.repositoryId, T0);
  db.close();

  const store = new SqliteJobStore({ path, clock: new FakeClock(T0) });
  try {
  assert.equal(inspectSchema(connectionOf(store))!.length, MIGRATIONS.length);
  assert.equal(store.canReadRepository(ALICE, GAME, false), true);
  assert.deepEqual(store.readableRepositories(ALICE, false), [{ ...GAME, access: "read" }]);
  assert.deepEqual(store.principals()[0]!.grants.map(g => g.role), ["read"]);
  assert.deepEqual([...store.ownedRepositoryIds(S1)], [], "the migration makes no owner");
  } finally {
    store.close();
  }
});

test("grants never lower an owner; lists say why each repository is readable (owner > read > community)", t => {
  const { store } = open(t);
  assert.deepEqual(store.grantRepository(ALICE, named(GAME), "owner"), { created: true, role: "owner" });
  assert.deepEqual(store.grantRepository(ALICE, named(GAME)), { created: false, role: "owner" }, "the existing admin grant, without a role, keeps the owner");
  assert.deepEqual(store.grantRepository(BOB, named(GAME)), { created: true, role: "read" });
  assert.deepEqual(store.grantRepository(BOB, named(GAME), "owner"), { created: false, role: "owner" }, "read can be raised");
  store.setCommunityRepository(named(GAME), true);
  store.setCommunityRepository(named(OTHER, "sample"), true);
  assert.deepEqual(store.readableRepositories(ALICE, true).sort((a, b) => a.repositoryId.localeCompare(b.repositoryId)),
    [{ ...GAME, access: "owner" }, { ...OTHER, access: "community" }]);
  assert.equal(store.canReadRepository(ALICE, GAME, false), true, "an owner can read");
});

test("the last owner can't be demoted, revoked or transferred away; revoke --orphan and transfer are explicit", t => {
  const { store } = open(t);
  store.grantRepository(ALICE, named(GAME), "owner");
  store.grantRepository(BOB, named(GAME));
  refused(() => store.demoteOwner(ALICE, GAME), "last_owner");
  refused(() => store.revokeRepository(ALICE, GAME), "last_owner");
  refused(() => store.transferOwnership(named(GAME), CAROL, BOB), "not_owner");
  refused(() => store.demoteOwner(CAROL, GAME), "grant_not_found");
  assert.deepEqual(roles(store), ["alice-sub:owner", "bob-sub:read"], "nothing changed");

  // Transfer to oneself never demotes, even with keepRead.
  assert.deepEqual(store.transferOwnership(named(GAME), ALICE, ALICE, { keepRead: true }), { changed: false });
  assert.deepEqual(roles(store), ["alice-sub:owner", "bob-sub:read"]);
  // Transfer: bob becomes the owner, alice keeps read access.
  assert.deepEqual(store.transferOwnership(named(GAME), BOB, ALICE, { keepRead: true }), { changed: true });
  assert.deepEqual(roles(store), ["bob-sub:owner", "alice-sub:read"]);
  // With two owners, one may be demoted; then the other is the last.
  store.grantRepository(CAROL, named(GAME), "owner");
  assert.deepEqual(store.demoteOwner(CAROL, GAME), { changed: true });
  assert.deepEqual(store.demoteOwner(CAROL, GAME), { changed: false });
  refused(() => store.revokeRepository(BOB, GAME), "last_owner");
  assert.deepEqual(store.revokeGrant(BOB, GAME, { orphan: true }), { role: "owner", orphaned: true });
  assert.deepEqual([...store.ownedRepositoryIds(S1)], [], "unassigned now");
  assert.equal(store.revokeRepository(CAROL, GAME), true, "read grants are revoked as before");
});

test("owner operations: only an owner of exactly this id, only read grants of signed-in people, never an owner", t => {
  const { store } = open(t);
  signIn(store, ALICE, BOB);
  store.grantRepository(ALICE, named(GAME), "owner");
  store.grantRepository(ALICE, named(OTHER, "other"));
  store.grantRepository(CAROL, named(OTHER, "other"), "owner"); // carol owns another repository, never signed in

  const added = store.addCollaborator(ALICE, GAME, { email: "BOB@example.com", issuer: ISS });
  assert.deepEqual(added, { created: true, collaborator: { ...BOB, email: "bob@example.com", role: "read" } });
  assert.equal(store.canReadRepository(BOB, GAME, false), true, "bob can read on his next request");
  assert.equal(store.addCollaborator(ALICE, GAME, BOB).created, false);
  assert.deepEqual(store.collaborators(ALICE, GAME, false).collaborators.map(c => [c.email, c.role]), [["alice@example.com", "owner"], ["bob@example.com", "read"]]);

  // Not an owner of this id (a reader, the owner of another id, or a reader on the other one): refused, nothing written.
  refused(() => store.collaborators(BOB, GAME, false), "not_owner");
  refused(() => store.addCollaborator(BOB, GAME, ALICE), "not_owner");
  refused(() => store.removeCollaborator(CAROL, GAME, BOB), "not_owner");
  refused(() => store.addCollaborator(ALICE, OTHER, BOB), "not_owner");
  // Never an owner: adding read for one, removing one (the caller included).
  store.grantRepository(CAROL, named(GAME), "owner");
  refused(() => store.addCollaborator(ALICE, GAME, CAROL), "owner_change_admin_only");
  refused(() => store.removeCollaborator(ALICE, GAME, CAROL), "owner_change_admin_only");
  refused(() => store.removeCollaborator(ALICE, GAME, ALICE), "owner_change_admin_only");
  // Only people who have signed in (carol hasn't), by an email nobody else uses.
  refused(() => store.addCollaborator(ALICE, OTHER, CAROL), "not_owner");
  store.grantRepository(ALICE, named(OTHER, "other"), "owner");
  refused(() => store.addCollaborator(ALICE, OTHER, CAROL), "owner_change_admin_only");
  refused(() => store.addCollaborator(ALICE, GAME, { email: "nobody@example.com", issuer: ISS }), "principal_not_found");
  refused(() => store.addCollaborator(ALICE, GAME, { ...BOB, subject: "never-seen" }), "principal_not_found");
  store.seePrincipal({ issuer: ISS, subject: "bob-2", email: "bob@example.com" });
  refused(() => store.addCollaborator(ALICE, OTHER, { email: "bob@example.com", issuer: ISS }), "ambiguous_email");
  assert.deepEqual(roles(store), ["alice-sub:owner", "carol-sub:owner", "bob-sub:read"], "no refused change wrote anything");

  assert.deepEqual(store.removeCollaborator(ALICE, GAME, BOB).collaborator.role, "read");
  assert.equal(store.canReadRepository(BOB, GAME, false), false, "removal applies to the next check");
  refused(() => store.removeCollaborator(ALICE, GAME, BOB), "grant_not_found");

  // A demoted owner can't manage any more.
  store.demoteOwner(ALICE, GAME);
  refused(() => store.addCollaborator(ALICE, GAME, BOB), "not_owner");
});

test("roles are in the online backup", t => {
  const { store, dir } = open(t);
  store.grantRepository(ALICE, named(GAME), "owner");
  store.grantRepository(BOB, named(GAME));
  backupJobStore(join(dir, "jobs.db"), join(dir, "backup.db"));
  const copy = new SqliteJobStore({ path: join(dir, "backup.db"), clock: new FakeClock(T0) });
  try {
    assert.deepEqual(roles(copy), ["alice-sub:owner", "bob-sub:read"]);
  } finally {
    copy.close();
  }
});
