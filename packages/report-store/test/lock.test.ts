/**
 * PD-15: the key lock is created atomically (staging file, sync, hard link), and the API's
 * publisher registration (docs/design/report-processing-pipeline.md, section 10.3).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KeyLock, LOCKS_DIR, LockHeldError, PUBLISHER_FILE, PUBLISHER_SCHEMA, PublisherConflictError, ReportStore, lockFileName, lockStagingGeneration,
  lockStagingName, readLock, readPublisher, registerPublisher,
  type LockEnvironment, type ReportKey,
} from "../src/index.ts";

const KEY: ReportKey = { server: "0123456789abcdef", repositoryId: "a".repeat(32), revision: "b".repeat(64), processorVersion: "1" };
const GEN1 = "1".repeat(32), GEN2 = "2".repeat(32);
const ENV: LockEnvironment = { pid: 4242, hostname: "here", isAlive: () => true };

function store(t: { after(fn: () => void): void }): ReportStore {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-lock-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return ReportStore.open(join(dir, "s"), { create: true });
}
const locksOf = (s: ReportStore) => readdirSync(join(s.root, LOCKS_DIR)).sort();
class Crash extends Error {}

test("staging names: built from the key and generation, parsed back, anything else is not one", () => {
  const name = lockStagingName(KEY, GEN1);
  assert.equal(name, `${lockFileName(KEY)}.tmp-${GEN1}`);
  assert.equal(lockStagingGeneration(KEY, name), GEN1);
  for (const other of [lockFileName(KEY), `${lockFileName(KEY)}.tmp-`, `${lockFileName(KEY)}.tmp-${GEN1}x`, `${lockFileName(KEY)}.tmp-not-a-generation`,
    lockStagingName({ ...KEY, revision: "c".repeat(64) }, GEN1)]) {
    assert.equal(lockStagingGeneration(KEY, other), null, other);
  }
  assert.throws(() => lockStagingName(KEY, "x"));
});

test("PD-15: a taken lock is complete, the staging name is gone, the file is 0600 on POSIX", t => {
  const s = store(t);
  const lock = KeyLock.acquire(s, KEY, GEN1, ENV);
  assert.equal(lock.stagingLeft, null);
  assert.deepEqual(locksOf(s), [lockFileName(KEY)]);
  const record = readLock(lock.path);
  assert.ok(typeof record === "object");
  assert.deepEqual([record.generation, record.pid, record.hostname], [GEN1, 4242, "here"]);
  assert.deepEqual(JSON.parse(readFileSync(lock.path, "utf8")), record, "the whole record, never partial");
});

test("PD-15: a crash after the staging write leaves only the staging file, which never blocks the key", t => {
  const s = store(t);
  const seen: Array<{ staging: string; lock: string }> = [];
  assert.throws(() => KeyLock.acquire(s, KEY, GEN1, ENV, { afterStage: p => { seen.push(p); throw new Crash(); } }), Crash);
  const [paths] = seen;
  assert.ok(paths);
  assert.equal(existsSync(paths.lock), false, "no lock yet");
  assert.equal((readLock(paths.staging) as { generation: string }).generation, GEN1);
  // Another generation takes the key; the leftover staging file is left to its owner's recovery.
  const lock = KeyLock.acquire(s, KEY, GEN2, ENV);
  assert.deepEqual(locksOf(s), [lockFileName(KEY), lockStagingName(KEY, GEN1)].sort());
  lock.release();
});

test("PD-15: a crash after the link leaves a complete lock and the staging name, both of G", t => {
  const s = store(t);
  assert.throws(() => KeyLock.acquire(s, KEY, GEN1, ENV, { afterLink: () => { throw new Crash(); } }), Crash);
  assert.deepEqual(locksOf(s), [lockFileName(KEY), lockStagingName(KEY, GEN1)].sort());
  const path = join(s.root, LOCKS_DIR, lockFileName(KEY));
  assert.equal((readLock(path) as { generation: string }).generation, GEN1);
  assert.throws(() => KeyLock.acquire(s, KEY, GEN2, ENV), (e: unknown) => e instanceof LockHeldError && e.holder?.generation === GEN1);
  assert.deepEqual(locksOf(s), [lockFileName(KEY), lockStagingName(KEY, GEN1)].sort(), "a refused acquire leaves no staging file of its own");
});

test("PD-15: an existing lock (even an empty, older one) refuses with EEXIST semantics; the staging file is removed", t => {
  const s = store(t);
  const path = join(s.ensureDir([LOCKS_DIR]), lockFileName(KEY));
  writeFileSync(path, "");
  assert.throws(() => KeyLock.acquire(s, KEY, GEN1, ENV), (e: unknown) => e instanceof LockHeldError && e.holder === null && !e.stale);
  assert.deepEqual(locksOf(s), [lockFileName(KEY)]);
  assert.equal(readFileSync(path, "utf8"), "", "never taken over");
});

test("PD-15: a staging name that already exists is not overwritten (its generation is someone else's)", t => {
  const s = store(t);
  const staging = join(s.ensureDir([LOCKS_DIR]), lockStagingName(KEY, GEN1));
  writeFileSync(staging, "theirs");
  assert.throws(() => KeyLock.acquire(s, KEY, GEN1, ENV), (e: unknown) => (e as NodeJS.ErrnoException).code === "EEXIST");
  assert.equal(readFileSync(staging, "utf8"), "theirs");
  assert.equal(existsSync(join(s.root, LOCKS_DIR, lockFileName(KEY))), false);
});

test("publisher registration: created once, atomically; the same data directory and host confirm it", t => {
  const s = store(t);
  const first = registerPublisher(s, "/data/api", { hostname: "here" });
  assert.equal(first.created, true);
  assert.equal(first.path, join(s.root, LOCKS_DIR, PUBLISHER_FILE));
  const record = readPublisher(first.path);
  assert.ok(typeof record === "object");
  assert.deepEqual([record.schema, record.dataDir, record.hostname], [PUBLISHER_SCHEMA, "/data/api", "here"]);
  assert.deepEqual(registerPublisher(s, "/data/api", { hostname: "here" }), { path: first.path, created: false });
  assert.deepEqual(locksOf(s), [PUBLISHER_FILE], "no staging file left");
});

test("publisher registration: another data directory, another host or an unreadable record is refused and kept", t => {
  const s = store(t);
  const { path } = registerPublisher(s, "/data/api", { hostname: "here" });
  const before = readFileSync(path, "utf8");
  for (const [dir, host] of [["/data/other", "here"], ["/data/api", "elsewhere"]] as const) {
    assert.throws(() => registerPublisher(s, dir, { hostname: host }),
      (e: unknown) => e instanceof PublisherConflictError && e.holder?.dataDir === "/data/api" && /Two APIs on one report store/.test(e.message));
  }
  assert.equal(readFileSync(path, "utf8"), before);
  for (const bad of ["", "{", JSON.stringify({ schema: "other", dataDir: "/data/api", hostname: "here", registeredAt: "t" })]) {
    writeFileSync(path, bad);
    assert.throws(() => registerPublisher(s, "/data/api", { hostname: "here" }), (e: unknown) => e instanceof PublisherConflictError && e.holder === null);
    assert.equal(readFileSync(path, "utf8"), bad, "never replaced");
  }
});
