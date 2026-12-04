/**
 * The report store's filesystem contract: trust checks (criterion 13), bounded reads (7.2),
 * the per-key lock (criterion 9) and publication (criterion 10).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InvalidKeyError, KeyLock, LockHeldError, MAX_OTHER_VERSIONS, MAX_VERSION_ENTRIES, ReportExistsError, ReportStore, StoreError, keyDirSegments, lockFileName, publishReport, readBounded, readLock, reportFileName,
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

test("readBounded with skip: identified through the open file, content not read; a replacement has another identity", t => {
  const dir = temp(t);
  const path = join(dir, "r.json");
  writeFileSync(path, "0123456789");
  const identify = () => {
    const r = readBounded(path, 10, { skip: () => true });
    assert.equal(r.kind, "skipped");
    return r.kind === "skipped" ? r.identity : assert.fail();
  };
  const first = identify();
  assert.deepEqual(identify(), first, "stable while nothing changes");
  const read = readBounded(path, 10, { skip: () => false });
  assert.deepEqual(read.kind === "ok" && read.identity, first, "the same identity as a real read's");
  writeFileSync(`${path}.new`, "0123456789");
  renameSync(`${path}.new`, path);
  assert.notDeepEqual(identify(), first);
  let asked = 0;
  assert.deepEqual(readBounded(path, 9, { skip: () => { asked++; return true; } }).kind, "invalid", "the checks come first");
  assert.equal(asked, 0);
});

test("checkRoot sees a root that was removed or replaced after opening", t => {
  const dir = temp(t);
  const store = ReportStore.open(join(dir, "store"), { create: true });
  assert.equal(store.checkRoot(), true);
  rmSync(store.root, { recursive: true });
  assert.equal(store.checkRoot(), false);
  mkdirSync(join(dir, "elsewhere"));
  linkDir(join(dir, "elsewhere"), store.root);
  assert.throws(() => store.checkRoot(), (e: unknown) => e instanceof StoreError && e.reason === "store_link");
});

test("otherProcessorVersions: version files only, highest first, bounded, behind checked directories", t => {
  const dir = temp(t);
  const store = ReportStore.open(join(dir, "store"), { create: true });
  assert.deepEqual(store.otherProcessorVersions(KEY), []);
  const made = store.ensureDir(keyDirSegments(KEY));
  for (const name of ["1.json", "2.json", "10.json", "02.json", "x.json", "3.txt", "4.json.tmp-1"]) writeFileSync(join(made, name), "");
  mkdirSync(join(made, "7.json"));
  assert.deepEqual(store.otherProcessorVersions(KEY), ["10", "2"]);
  for (let v = 100; v < 100 + MAX_VERSION_ENTRIES; v++) writeFileSync(join(made, `${v}.json`), "");
  assert.equal(store.otherProcessorVersions(KEY).length, MAX_OTHER_VERSIONS);
  rmSync(join(store.root, KEY.server), { recursive: true });
  mkdirSync(join(dir, "elsewhere"));
  linkDir(join(dir, "elsewhere"), join(store.root, KEY.server));
  assert.throws(() => store.otherProcessorVersions(KEY), (e: unknown) => e instanceof StoreError && e.reason === "store_link");
  assert.throws(() => store.otherProcessorVersions({ ...KEY, revision: ".." }), InvalidKeyError);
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
  const { path, directorySync } = await publishReport(store, KEY, GEN1, Buffer.from("one"), { replace: false });
  assert.deepEqual(directorySync, { ok: true });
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

// ---------------------------------------------------------------- F027: the filesystem boundary

const BAD_SEGMENTS = ["..", ".", "", "../..", "a/b", "a\\b", "/etc", "C:\\x", "\0", ".locks", "A".repeat(32), `${"a".repeat(32)}\n`];
/** Every field of the key set to something that isn't of its form, including values that only look like a string. */
function badKeys(): [string, ReportKey][] {
  const out: [string, ReportKey][] = [];
  for (const field of ["server", "repositoryId", "revision", "processorVersion"] as const) {
    for (const bad of [...BAD_SEGMENTS, `${KEY[field]}/..`, `../${KEY[field]}`, undefined, null, 7, [KEY[field]]]) {
      out.push([`${field} ${JSON.stringify(bad)}`, { ...KEY, [field]: bad } as ReportKey]);
    }
  }
  out.push(["null", null as unknown as ReportKey], ["version 0", { ...KEY, processorVersion: "0" }], ["version 01", { ...KEY, processorVersion: "01" }]);
  return out;
}
const BAD_GENERATIONS = [...BAD_SEGMENTS, GEN1.slice(1), `${GEN1}0`, `${GEN1}/../x`, undefined, null, [GEN1]] as string[];

test("F027: every entry point refuses an invalid key and touches nothing", async t => {
  const dir = temp(t);
  const store = ReportStore.open(join(dir, "s"), { create: true });
  for (const [label, key] of badKeys()) {
    for (const call of [() => keyDirSegments(key), () => reportFileName(key), () => lockFileName(key), () => store.reportPath(key),
      () => store.reportExists(key), () => KeyLock.acquire(store, key, GEN1)]) {
      assert.throws(call, InvalidKeyError, `${label}: ${call}`);
    }
    await assert.rejects(publishReport(store, key, GEN1, Buffer.from("x"), { replace: true }), InvalidKeyError, label);
  }
  assert.deepEqual(readdirSync(store.root), [], "nothing was created in the store");
  assert.deepEqual(readdirSync(dir), ["s"], "nothing was created next to it");
});

test("F027: an invalid generation id is refused by the lock and by publication, and touches nothing", async t => {
  const dir = temp(t);
  const store = ReportStore.open(join(dir, "s"), { create: true });
  for (const generation of BAD_GENERATIONS) {
    assert.throws(() => KeyLock.acquire(store, KEY, generation), InvalidKeyError, JSON.stringify(generation));
    await assert.rejects(publishReport(store, KEY, generation, Buffer.from("x"), { replace: true }), InvalidKeyError, JSON.stringify(generation));
  }
  assert.deepEqual(readdirSync(store.root), []);
  assert.deepEqual(readdirSync(dir), ["s"]);
});

test("F027: only the store's own directories can be checked or created", t => {
  const dir = temp(t);
  const store = ReportStore.open(join(dir, "s"), { create: true });
  const bad: string[][] = [
    ...BAD_SEGMENTS.filter(s => s !== ".locks").map(s => [s]),
    ...BAD_SEGMENTS.map(s => [KEY.server, s]),
    ...BAD_SEGMENTS.map(s => [KEY.server, KEY.repositoryId, s]),
    ...BAD_GENERATIONS.map(g => [".work", g]),
    [".locks", GEN1], [".work", GEN1, GEN2], [...keyDirSegments(KEY), "x"], [KEY.repositoryId], [KEY.server, KEY.revision],
    "ab" as unknown as string[], new Array<string>(1),
  ];
  for (const segments of bad) {
    assert.throws(() => store.ensureDir(segments), InvalidKeyError, JSON.stringify(segments));
    assert.throws(() => store.checkExisting(segments), InvalidKeyError, JSON.stringify(segments));
  }
  assert.deepEqual(readdirSync(store.root), []);
  assert.deepEqual(readdirSync(dir), ["s"]);
  for (const ok of [[], [".locks"], [".work"], [".work", GEN1], [KEY.server], keyDirSegments(KEY)]) {
    assert.equal(store.ensureDir(ok), join(store.root, ...ok));
    assert.equal(store.checkExisting(ok), join(store.root, ...ok));
  }
});

// ---------------------------------------------------------------- F029: publication and durability

test("F029: a directory sync failure after the rename is part of the result; the new report is visible", async t => {
  const store = ReportStore.open(join(temp(t), "s"), { create: true });
  const { path } = await publishReport(store, KEY, GEN1, Buffer.from("one"), { replace: false });
  for (const [thrown, error] of [[Object.assign(new Error("secret path"), { code: "EIO" }), "EIO"], [new Error("secret path"), "error"], [undefined, "error"]] as const) {
    let atSync = "";
    const result = await publishReport(store, KEY, GEN2, Buffer.from("two"), {
      replace: true,
      syncDirectory: dir => {
        atSync = readFileSync(join(dir, "1.json"), "utf8");
        throw thrown;
      },
    });
    assert.deepEqual(result, { path, directorySync: { ok: false, error } });
    assert.equal(atSync, "two", "the sync comes after the rename");
    assert.equal(readFileSync(path, "utf8"), "two");
  }
  assert.deepEqual(readdirSync(join(store.root, ...keyDirSegments(KEY))), ["1.json"]);
});

test("F029: before the rename, publication throws, the old report stays and nothing is synced", async t => {
  const store = ReportStore.open(join(temp(t), "s"), { create: true });
  const { path } = await publishReport(store, KEY, GEN1, Buffer.from("one"), { replace: false });
  let synced = false;
  await assert.rejects(publishReport(store, KEY, GEN2, Buffer.from("two"), { replace: false, syncDirectory: () => { synced = true; } }), ReportExistsError);
  assert.equal(synced, false);
  assert.equal(readFileSync(path, "utf8"), "one");
});
