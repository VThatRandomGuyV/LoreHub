// Migration 7 (self-service S3; docs/discovery.md, "Enrolled repositories"): discovery
// enrollments by server key and repository id, within the one target limit shared with the
// configured targets; administrator decisions that automatic enrollment never overrides.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "@lorehub/jobs";
import { DEFAULT_PROVISIONING_LIMITS, MIGRATIONS, SqliteJobStore, backupJobStore, enrollmentKey, type DiscoveryCapacity } from "@lorehub/jobs-sqlite";
import { loadSqlite, migrateWith } from "@lorehub/jobs-sqlite/testing";

const T0 = Date.UTC(2026, 0, 1);
const ISS = "https://team.cloudflareaccess.com";
const ALICE = { issuer: ISS, subject: "alice-sub" };
const S1 = "0123456789abcdef";
const free = (limit: number, configured = 0, covered: string[] = [], resolved = true): DiscoveryCapacity => ({ limit, configured, covered: new Set(covered), resolved });

function open(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-enrollment-"));
  const path = join(dir, "jobs.db");
  const clock = new FakeClock(T0);
  const ref = { store: new SqliteJobStore({ path, clock }) };
  ref.store.seePrincipal({ ...ALICE, email: "alice@example.com" });
  ref.store.allowCreator(ALICE, S1);
  t.after(() => { ref.store.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    ref, dir, clock,
    reopen() { ref.store.close(); ref.store = new SqliteJobStore({ path, clock }); },
    /** A repository created through LoreHub: an intent completed with `capacity` (null: discovery off). */
    created(name: string, capacity: DiscoveryCapacity | null) {
      const intent = ref.store.reserveProvisioning({ principal: ALICE, server: S1, name, description: "", limits: { ...DEFAULT_PROVISIONING_LIMITS, admissionsPerHour: 1000, ownedPerPrincipal: 1000 } });
      ref.store.recordProvisioningCreate(intent.repositoryId);
      assert.equal(ref.store.completeProvisioning(intent.repositoryId, name, capacity), true);
      clock.advance(1000);
      return { server: S1, repositoryId: intent.repositoryId };
    },
  };
}

const state = (store: SqliteJobStore, r: { server: string; repositoryId: string }) => store.discoveryEnrollment(r)?.state ?? null;

test("a creation completes with its enrollment in the same transaction: enrolled (all revisions on first sight) while there is room, else not_enrolled; created either way", t => {
  const s = open(t);
  const capacity = free(3, 1); // one configured target: two slots
  const a = s.created("a", capacity), b = s.created("b", capacity), c = s.created("c", capacity);
  assert.deepEqual([state(s.ref.store, a), state(s.ref.store, b), state(s.ref.store, c)], ["enrolled", "enrolled", "not_enrolled"]);
  assert.deepEqual({ ...s.ref.store.discoveryEnrollment(a), decidedAt: 0 }, { ...a, repositoryName: "a", state: "enrolled", decidedBy: "creation", firstSight: "all", decidedAt: 0 });
  assert.equal(s.ref.store.provisioningIntent(c.repositoryId)!.state, "complete", "created and owned although not enrolled");
  assert.deepEqual(s.ref.store.readableRepositories(ALICE, false).length, 3);
  assert.deepEqual(s.ref.store.discoveryUsage(capacity), { limit: 3, configured: 1, enrolled: 2, coveredByConfiguration: 0, free: 0, notEnrolled: 1, unenrolled: 0, undecided: 0 });

  // Discovery off: nothing is decided at completion.
  const d = s.created("d", null);
  assert.equal(s.ref.store.discoveryEnrollment(d), null);
});

test("a repository a configured target follows is counted once: its enrollment takes no slot", t => {
  const s = open(t);
  const a = s.created("a", free(1, 1)); // full, and not covered
  assert.equal(state(s.ref.store, a), "not_enrolled");
  const b = s.created("b", free(1, 1, [enrollmentKey(S1, "f".repeat(32))]));
  assert.equal(state(s.ref.store, b), "not_enrolled");
  // The administrator enrolls a, which a configured target follows (the id discovery last saw for it): free.
  const covered = free(1, 1, [enrollmentKey(a.server, a.repositoryId)]);
  assert.equal(s.ref.store.enrollDiscovery({ ...a, repositoryName: "a" }, covered).outcome, "enrolled");
  assert.deepEqual(s.ref.store.discoveryUsage(covered), { limit: 1, configured: 1, enrolled: 0, coveredByConfiguration: 1, free: 0, notEnrolled: 1, unenrolled: 0, undecided: 0 });
});

test("the administrator's enroll is refused at the limit with nothing written; the last slot goes to exactly one decision", t => {
  const s = open(t);
  const capacity = free(2, 1);
  const a = s.created("a", null), b = s.created("b", null);
  assert.equal(s.ref.store.enrollDiscovery({ ...a, repositoryName: "a" }, capacity).outcome, "enrolled");
  const refused = s.ref.store.enrollDiscovery({ ...b, repositoryName: "b" }, capacity);
  assert.deepEqual([refused.outcome, refused.enrollment, state(s.ref.store, b)], ["full", null, null], "nothing written");
  assert.equal(s.ref.store.enrollDiscovery({ ...a, repositoryName: "a" }, capacity).outcome, "already");
  // A completion competing for the last slot after the administrator took it: not enrolled.
  s.ref.store.unenrollDiscovery(a);
  assert.equal(s.ref.store.enrollDiscovery({ ...b, repositoryName: "b" }, capacity).outcome, "enrolled");
  const c = s.created("c", capacity);
  assert.equal(state(s.ref.store, c), "not_enrolled");
  const usage = s.ref.store.discoveryUsage(capacity);
  assert.ok(usage.configured + usage.enrolled <= usage.limit);
});

test("unenrollment is kept: across a reopen, by later completions and by the backlog; only the administrator enrolls it again", t => {
  const s = open(t);
  const capacity = free(100, 0);
  const a = s.created("a", capacity);
  assert.deepEqual(s.ref.store.unenrollDiscovery(a).changed, true);
  assert.deepEqual(s.ref.store.unenrollDiscovery(a).changed, false);
  // An id unenrolled before LoreHub completes its creation keeps that decision too.
  const intent = s.ref.store.reserveProvisioning({ principal: ALICE, server: S1, name: "b", description: "", limits: DEFAULT_PROVISIONING_LIMITS });
  const b = { server: S1, repositoryId: intent.repositoryId };
  s.ref.store.unenrollDiscovery(b);
  s.ref.store.recordProvisioningCreate(intent.repositoryId);
  s.ref.store.completeProvisioning(intent.repositoryId, "b", capacity);
  s.reopen();
  assert.deepEqual(s.ref.store.enrollBacklog(capacity), []);
  assert.deepEqual([state(s.ref.store, a), state(s.ref.store, b)], ["unenrolled", "unenrolled"]);
  assert.equal(s.ref.store.discoveryEnrollment(a)!.decidedBy, "admin");
  assert.equal(s.ref.store.enrollDiscovery({ ...a, repositoryName: "a" }, capacity).outcome, "enrolled");
  assert.deepEqual([state(s.ref.store, a), s.ref.store.discoveryEnrollment(a)!.firstSight], ["enrolled", "head"]);
});

test("a version-6 store is upgraded to 7 with no enrollment; the backlog then decides its LoreHub-created repositories, oldest first, within the limit", t => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-enrollment-upgrade-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "jobs.db");
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(path);
  migrateWith(db, MIGRATIONS.slice(0, 6), () => T0);
  db.prepare("INSERT INTO principals (issuer, subject, email, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)").run(ISS, ALICE.subject, null, T0, T0);
  const intent = db.prepare(`INSERT INTO repository_provisioning (repository_id, server, name, description, principal_id, state, failure, listed_name, creates, next_attempt_at, requested_at, updated_at)
    VALUES (?, ?, ?, '', 1, ?, ?, ?, 1, ?, ?, ?)`);
  intent.run("1".repeat(32), S1, "old", "complete", null, "old", T0, T0, T0 + 2);
  intent.run("2".repeat(32), S1, "older", "complete", null, "older-renamed", T0, T0, T0 + 1);
  intent.run("3".repeat(32), S1, "failed", "failed", "name_taken", null, T0, T0, T0 + 1);
  db.close();
  const store = new SqliteJobStore({ path, clock: new FakeClock(T0 + 10) });
  try {
    assert.deepEqual(store.discoveryEnrollments(), [], "the migration decides nothing");
    const decided = store.enrollBacklog(free(2, 1));
    assert.deepEqual(decided.map(e => [e.repositoryId[0], e.repositoryName, e.state, e.decidedBy, e.firstSight]), [
      ["2", "older-renamed", "enrolled", "backlog", "head"],
      ["1", "old", "not_enrolled", "backlog", "head"],
    ]);
    assert.deepEqual(store.enrollBacklog(free(100, 0)), [], "decided once: a later start with room does not enroll the not_enrolled one");
  } finally {
    store.close();
  }
});

test("a backup keeps the enrollments and the administrator's decisions", t => {
  const s = open(t);
  const capacity = free(2, 0);
  const a = s.created("a", capacity), b = s.created("b", capacity), c = s.created("c", capacity);
  s.ref.store.unenrollDiscovery(b);
  const before = s.ref.store.discoveryEnrollments();
  const target = join(s.dir, "copy.db");
  backupJobStore(join(s.dir, "jobs.db"), target);
  const copy = new SqliteJobStore({ path: target, clock: new FakeClock(T0) });
  try {
    assert.deepEqual(copy.discoveryEnrollments(), before);
    assert.deepEqual([state(copy, a), state(copy, b), state(copy, c)], ["enrolled", "unenrolled", "not_enrolled"]);
  } finally {
    copy.close();
  }
});
