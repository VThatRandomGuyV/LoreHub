/**
 * The report store's filesystem contract: trust checks (criterion 13), bounded reads (7.2),
 * the per-key lock (criterion 9) and publication (criterion 10).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KeyLock, LockHeldError, ReportExistsError, ReportStore, StoreError, keyDirSegments, publishReport, readBounded, readLock,
  type LockEnvironment, type ReportKey,
} from "../src/index.ts";

const POSIX = process.platform !== "win32";
const KEY: ReportKey = { server: "0123456789abcdef", repositoryId: "a".repeat(32), revision: "b".repeat(64), processorVersion: "1" };
const GEN1 = "1".repeat(32), GEN2 = "2".repeat(32);

function temp(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-store-test-"));
  t.after(() => {
    if (POSIX) {
      try { chmodSync(dir, 0o700); } catch { /* gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
/** A directory link: a junction on Windows (no privileges needed), a symlink elsewhere. */
const linkDir = (target: string, path: string) => symlinkSync(target, path, POSIX ? "dir" : "junction");

test("criterion 13: a store root that is a link is refused", t => {
  const dir = temp(t);
  mkdirSync(join(dir, "real"));
  linkDir(join(dir, "real"), join(dir, "link"));
  assert.throws(() => ReportStore.open(join(dir, "link")), (e: unknown) => e instanceof StoreError && e.reason === "store_link");
});

test("criterion 13: a link below the root on a used path is refused", t => {
  const dir = temp(t);
  const store = ReportStore.open(join(dir, "store"), { create: true });
  mkdirSync(join(dir, "elsewhere"));
  linkDir(join(dir, "elsewhere"), join(store.root, KEY.server));
  assert.throws(() => store.checkExisting(keyDirSegments(KEY)), (e: unknown) => e instanceof StoreError && e.reason === "store_link");
  assert.throws(() => store.ensureDir(keyDirSegments(KEY)), (e: unknown) => e instanceof StoreError && e.reason === "store_link");
  assert.equal(readdirSync(join(dir, "elsewhere")).length, 0, "nothing was created through the link");
});

test("criterion 13 (POSIX): a group-writable directory is refused", { skip: !POSIX && "POSIX permission bits only" }, t => {
  const dir = temp(t);
  const root = join(dir, "store");
  mkdirSync(root, { mode: 0o700 });
  chmodSync(root, 0o770);
  assert.throws(() => ReportStore.open(root), (e: unknown) => e instanceof StoreError && e.reason === "store_untrusted");
  chmodSync(root, 0o700);
  const store = ReportStore.open(root);
  mkdirSync(join(root, KEY.server));
  chmodSync(join(root, KEY.server), 0o777);
  assert.throws(() => store.checkExisting(keyDirSegments(KEY)), (e: unknown) => e instanceof StoreError && e.reason === "store_untrusted");
});

test("a missing root is created; directories are created one level at a time", t => {
  const dir = temp(t);
  const store = ReportStore.open(join(dir, "a", "store"), { create: true });
  const made = store.ensureDir(keyDirSegments(KEY));
  assert.equal(made, join(store.root, ...keyDirSegments(KEY)));
  assert.equal(store.reportExists(KEY), false);
});

test("readBounded reads a regular file within the limit through one descriptor", t => {
  const dir = temp(t);
  const path = join(dir, "r.json");
  writeFileSync(path, "0123456789");
  const r = readBounded(path, 10);
  assert.equal(r.kind, "ok");
  assert.equal(r.kind === "ok" && r.bytes.toString(), "0123456789");
  assert.deepEqual(readBounded(path, 9), { kind: "invalid", reason: "too_large", detail: "10 bytes, more than 9" });
  assert.deepEqual(readBounded(join(dir, "none.json"), 10), { kind: "missing" });
  assert.equal((readBounded(dir, 10) as { reason: string }).reason, "not_regular_file");
});

test("readBounded refuses a link", t => {
  const dir = temp(t);
  mkdirSync(join(dir, "d"));
  linkDir(join(dir, "d"), join(dir, "l"));
  assert.equal((readBounded(join(dir, "l"), 10) as { reason: string }).reason, "store_link");
});

test("criterion 9: the lock is exclusive, names its holder, and is never taken over", t => {
  const store = ReportStore.open(join(temp(t), "s"), { create: true });
  const env: LockEnvironment = { pid: 4242, hostname: "here", isAlive: () => false };
  const lock = KeyLock.acquire(store, KEY, GEN1, env);
  assert.throws(() => KeyLock.acquire(store, KEY, GEN2, env), (e: unknown) => e instanceof LockHeldError && e.holder?.generation === GEN1);
  // A stale lock (its process is gone) is reported as stale, not removed.
  const other = { ...env, pid: 1 };
  assert.throws(() => KeyLock.acquire(store, KEY, GEN2, other), (e: unknown) => e instanceof LockHeldError && e.stale && /no longer seems to run/.test(e.message));
  assert.equal((readLock(lock.path) as { generation: string }).generation, GEN1);
  assert.equal(lock.isHeld(), true);
  assert.equal(lock.release(), true);
  assert.equal(existsSync(lock.path), false);
});

test("criterion 9: a lock that now holds another generation is not released", t => {
  const store = ReportStore.open(join(temp(t), "s"), { create: true });
  const lock = KeyLock.acquire(store, KEY, GEN1);
  writeFileSync(lock.path, JSON.stringify({ pid: 1, hostname: "x", startedAt: "t", generation: GEN2 }));
  assert.equal(lock.isHeld(), false);
  assert.equal(lock.release(), false);
  assert.equal((readLock(lock.path) as { generation: string }).generation, GEN2);
});

test("criterion 10: publication never overwrites without replace; replace swaps atomically", async t => {
  const store = ReportStore.open(join(temp(t), "s"), { create: true });
  const path = await publishReport(store, KEY, GEN1, Buffer.from("one"), { replace: false });
  assert.equal(path, store.reportPath(KEY));
  await assert.rejects(publishReport(store, KEY, GEN2, Buffer.from("two"), { replace: false }), ReportExistsError);
  assert.equal(readFileSync(path, "utf8"), "one");
  await publishReport(store, KEY, GEN2, Buffer.from("two"), { replace: true });
  assert.equal(readFileSync(path, "utf8"), "two");
  assert.deepEqual(readdirSync(join(store.root, ...keyDirSegments(KEY))), ["1.json"], "no temporary files are left");
});

test("a link at the report path is refused, not replaced", async t => {
  const dir = temp(t);
  const store = ReportStore.open(join(dir, "s"), { create: true });
  const keyDir = store.ensureDir(keyDirSegments(KEY));
  mkdirSync(join(dir, "target"));
  linkDir(join(dir, "target"), join(keyDir, "1.json"));
  assert.throws(() => store.reportExists(KEY), (e: unknown) => e instanceof StoreError && e.reason === "store_link");
  await assert.rejects(publishReport(store, KEY, GEN1, Buffer.from("x"), { replace: true }), (e: unknown) => e instanceof StoreError);
});
