// Migration 6 (self-service S2; docs/design/self-service-repositories.md sections 4.1–4.5, 7.1):
// creators, reservations with their limits, and intents that end once by a conditional update.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "@lorehub/jobs";
import { DEFAULT_PROVISIONING_LIMITS, HOUR_MS, MIGRATIONS, ProvisioningError, SqliteJobStore, type ProvisioningLimits } from "@lorehub/jobs-sqlite";
import { connectionOf, loadSqlite, migrateWith } from "@lorehub/jobs-sqlite/testing";

const T0 = Date.UTC(2026, 0, 1);
const ISS = "https://team.cloudflareaccess.com";
const ALICE = { issuer: ISS, subject: "alice-sub" };
const BOB = { issuer: ISS, subject: "bob-sub" };
const S1 = "0123456789abcdef";
const S2 = "fedcba9876543210";

function open(t: { after(fn: () => void): void }, random?: (n: number) => Uint8Array) {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-provisioning-"));
  const clock = new FakeClock(T0);
  const store = new SqliteJobStore({ path: join(dir, "jobs.db"), clock, ...(random && { random }) });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const p of [ALICE, BOB]) store.seePrincipal({ ...p, email: `${p.subject.split("-")[0]}@example.com` });
  return { store, clock, dir };
}

const reserve = (store: SqliteJobStore, name: string, options: { principal?: typeof ALICE; server?: string; limits?: Partial<ProvisioningLimits> } = {}) =>
  store.reserveProvisioning({ principal: options.principal ?? ALICE, server: options.server ?? S1, name, description: "", limits: { ...DEFAULT_PROVISIONING_LIMITS, ...options.limits } });

function refused(fn: () => unknown, code: ProvisioningError["code"], limit: string | null = null) {
  assert.throws(fn, (e: unknown) => e instanceof ProvisioningError && e.code === code && e.limit === limit, `${code} ${limit ?? ""}`);
}

const counts = (store: SqliteJobStore) => store.provisioningCounts();

test("a version-5 store is upgraded to 6 with its grants intact and no creator", t => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-provisioning-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "jobs.db");
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(path);
  migrateWith(db, MIGRATIONS.slice(0, 5), () => T0);
  db.prepare("INSERT INTO principals (issuer, subject, email, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)").run(ISS, ALICE.subject, "alice@example.com", T0, T0);
  db.prepare("INSERT INTO repository_grants (principal_id, server, repository_id, repository_name, granted_at, role) VALUES (1, ?, ?, 'game', ?, 'owner')").run(S1, "a".repeat(32), T0);
  db.close();
  const store = new SqliteJobStore({ path, clock: new FakeClock(T0) });
  try {
    assert.deepEqual(store.readableRepositories(ALICE, false), [{ server: S1, repositoryId: "a".repeat(32), access: "owner" }]);
    assert.deepEqual([store.creators(), store.provisioningIntents()], [[], []]);
  } finally {
    store.close();
  }
});

test("only an allowed creator on that server reserves; a pending name is held; nothing is written when refused", t => {
  const { store } = open(t);
  refused(() => reserve(store, "game"), "not_creator");
  assert.deepEqual(store.allowCreator(ALICE, S1), { created: true });
  assert.deepEqual(store.allowCreator(ALICE, S1), { created: false });
  refused(() => reserve(store, "game", { server: S2 }), "not_creator");
  refused(() => reserve(store, "game", { principal: { issuer: ISS, subject: "never-seen" } }), "not_creator");
  assert.deepEqual(store.creatorServers(ALICE), [S1]);

  const intent = reserve(store, "game");
  assert.match(intent.repositoryId, /^[0-9a-f]{32}$/);
  assert.deepEqual([intent.state, intent.creates, intent.failure, intent.listedName, intent.requester.subject], ["pending", 0, null, null, ALICE.subject]);
  store.allowCreator(BOB, S1);
  refused(() => reserve(store, "game", { principal: BOB }), "name_pending");
  assert.deepEqual(counts(store), { pending: 1, complete: 0, failed: 0, abandoned: 0 });
  assert.deepEqual(store.readableRepositories(ALICE, false), [], "a reservation grants nothing");
});

test("an intent ends once: completion writes exactly its owner grant; later transitions change nothing", t => {
  const { store } = open(t);
  store.allowCreator(ALICE, S1);
  const intent = reserve(store, "game");
  const id = intent.repositoryId;
  assert.equal(store.recordProvisioningCreate(id)!.creates, 1);
  assert.equal(store.completeProvisioning(id, "game-renamed"), true);
  assert.deepEqual(store.readableRepositories(ALICE, false), [{ server: S1, repositoryId: id, access: "owner" }]);
  assert.equal(store.provisioningIntent(id)!.listedName, "game-renamed");
  for (const [what, fn] of [
    ["complete again", () => store.completeProvisioning(id, "game")],
    ["fail", () => store.failProvisioning(id, "refused")],
    ["abandon", () => store.abandonProvisioning(id)],
  ] as const) assert.equal(fn(), false, what);
  assert.equal(store.recordProvisioningCreate(id), null);
  assert.equal(store.deferProvisioning(id, 60_000), null);
  assert.throws(() => connectionOf(store).prepare("UPDATE repository_provisioning SET state = 'pending', listed_name = NULL WHERE repository_id = ?").run(id), /never changes/);
  assert.throws(() => connectionOf(store).prepare("DELETE FROM repository_provisioning").run(), /kept/);

  // An abandoned intent grants nothing, even if completion is tried afterwards.
  const other = reserve(store, "tools");
  assert.equal(store.abandonProvisioning(other.repositoryId), true);
  assert.equal(store.completeProvisioning(other.repositoryId, "tools"), false);
  assert.equal(store.canReadRepository(ALICE, { server: S1, repositoryId: other.repositoryId }, false), false);
});

test("limits count pending intents and owned LoreHub-created repositories; failures release all but the hourly rate", t => {
  const { store, clock } = open(t);
  store.allowCreator(ALICE, S1);
  store.allowCreator(BOB, S1);
  const a = reserve(store, "a"), b = reserve(store, "b");
  refused(() => reserve(store, "c"), "quota_exceeded", "pendingPerPrincipal");
  store.recordProvisioningCreate(a.repositoryId);
  store.completeProvisioning(a.repositoryId, "a");
  store.failProvisioning(b.repositoryId, "name_taken");
  const small = { ownedPerPrincipal: 2 };
  reserve(store, "c", { limits: small }); // owned a + pending c = 2
  refused(() => reserve(store, "d", { limits: small }), "quota_exceeded", "ownedPerPrincipal");
  refused(() => reserve(store, "d", { principal: BOB, limits: { perServer: 2 } }), "quota_exceeded", "perServer");
  refused(() => reserve(store, "d", { principal: BOB, limits: { pendingPerServer: 1 } }), "quota_exceeded", "pendingPerServer");

  // An admin transfer moves the owned repository to bob's count; alice can create again.
  store.transferOwnership({ server: S1, repositoryId: a.repositoryId, repositoryName: "a" }, BOB, ALICE);
  reserve(store, "d", { limits: small });

  // Hourly: every admission counts, whatever became of it; Retry-After from the oldest in the window.
  clock.advance(10 * 60_000);
  refused(() => reserve(store, "e", { limits: { admissionsPerHour: 4, pendingPerPrincipal: 10 } }), "quota_exceeded", "admissionsPerHour");
  try {
    reserve(store, "e", { limits: { admissionsPerHour: 4, pendingPerPrincipal: 10 } });
  } catch (e) {
    assert.equal((e as ProvisioningError).retryAfterMs, HOUR_MS - 10 * 60_000);
  }
  clock.advance(HOUR_MS);
  reserve(store, "e", { limits: { pendingPerPrincipal: 10 } });
});

test("the chosen id is one no intent, grant or community mark has used", t => {
  const used = Buffer.alloc(16, 0xaa), fresh = Buffer.alloc(16, 0xbb);
  const draws = [used, used, fresh];
  const { store } = open(t, () => draws.shift() ?? fresh);
  store.grantRepository(BOB, { server: S2, repositoryId: used.toString("hex"), repositoryName: "old" }); // a stale grant on a deleted id
  store.allowCreator(ALICE, S1);
  assert.equal(reserve(store, "game").repositoryId, fresh.toString("hex"));
});

test("denying a creator keeps its admitted intents pending and lists them; due intents follow the backoff and enabled servers", t => {
  const { store, clock } = open(t);
  store.allowCreator(ALICE, S1);
  store.allowCreator(ALICE, S2);
  const a = reserve(store, "a"), b = reserve(store, "b", { server: S2 });
  assert.deepEqual(store.dueProvisioning([S1], 10).map(i => i.repositoryId), [a.repositoryId], "only enabled servers");
  store.deferProvisioning(a.repositoryId, 60_000);
  assert.deepEqual(store.dueProvisioning([S1, S2], 10).map(i => i.repositoryId), [b.repositoryId]);
  clock.advance(60_000);
  assert.equal(store.dueProvisioning([S1, S2], 10).length, 2);

  const denied = store.denyCreator(ALICE, S1);
  assert.deepEqual([denied.removed, denied.pending.map(i => i.repositoryId)], [true, [a.repositoryId]]);
  assert.equal(store.provisioningIntent(a.repositoryId)!.state, "pending");
  refused(() => reserve(store, "c"), "not_creator");
  assert.deepEqual(store.denyCreator(ALICE, S1), { removed: false, pending: [store.provisioningIntent(a.repositoryId)!] });
});
