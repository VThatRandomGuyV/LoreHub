// F053: publication's cleanup (lock release, staging and temporary files, directory syncs) on
// both sides of the rename. A rename that happened is `published` whatever the cleanup does; a
// cleanup that did not durably finish keeps G's files owned (`cleanup.ok` false, so P5 is not
// committed and recovery removes them). Also recovery's durability barrier at the level of
// `performActions` (the full observe → plan → perform → complete sequence, at start-up and in
// process, is in recovery.test.ts) and the lock ownership check right before the rename.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportKeyOf, type JobKey } from "@lorehub/jobs";
import { KeyLock, LOCKS_DIR, LockReleaseError, ReportStore, defaultLockEnvironment, forbiddenStrings, keyDirSegments, lockFileName, lockStagingName, type LockEnvironment, PROCESSOR_VERSION } from "@lorehub/report-store";
import { observePublication, performActions, publishResult, validateResult, type PublishHooks, type PublishOutcome } from "../../src/processing/publication.ts";
import { BASE, ID, REV, SERVERS, SERVER_KEYS, sha256 } from "./harness.ts";
import { envelope, event, diffed, gen, outcome, report } from "../report-fixtures.ts";

const KEY: JobKey = { server: SERVER_KEYS.local, repositoryId: ID, revision: REV, baseline: `first-parent:${BASE}`, processorVersion: PROCESSOR_VERSION };
const RK = reportKeyOf(KEY);
const G = gen(7), OLD = gen(6);
const ENV: LockEnvironment = { ...defaultLockEnvironment, pid: process.pid };
const fsError = (code: string) => Object.assign(new Error(`${code}: injected`), { code });

function setup(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-publication-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const store = ReportStore.open(join(dir, "reports"), { create: true });
  const bytes = Buffer.from(JSON.stringify(envelope(undefined, { key: RK, generation: G })));
  const spoolPath = join(dir, "result.part");
  writeFileSync(spoolPath, bytes);
  const keyDir = join(store.root, ...keyDirSegments(RK));
  const paths = {
    report: join(keyDir, `${PROCESSOR_VERSION}.json`), lock: join(store.root, LOCKS_DIR, lockFileName(RK)),
    temp: join(keyDir, `${PROCESSOR_VERSION}.json.tmp-${G}`), staging: join(store.root, LOCKS_DIR, lockStagingName(RK, G)),
  };
  const publish = (hooks: PublishHooks = {}, replace: { replace: boolean; replaceGeneration: string | null } = { replace: false, replaceGeneration: null }) =>
    publishResult(store, { key: KEY, generation: G, spoolPath, digest: sha256(bytes), ...replace, env: ENV }, hooks);
  const generationIn = (path: string) => (JSON.parse(readFileSync(path, "utf8")) as { generation: string }).generation;
  return { dir, store, bytes, paths, publish, generationIn };
}

test("F053: the lock can't be removed after the rename → still published, cleanup not ok, lock G kept for recovery", async t => {
  const s = setup(t);
  const outcome = await s.publish({ remove: path => { if (path === s.paths.lock) throw fsError("EPERM"); rmSync(path, { force: true }); } });
  assert.equal(outcome.event.kind, "published", "never downgraded to a deferral (F053)");
  assert.equal(outcome.cleanup.ok, false);
  assert.match((outcome.cleanup as { error: string }).error, /EPERM/);
  assert.equal(s.generationIn(s.paths.report), G, "report G is in place");
  assert.equal(s.generationIn(s.paths.lock), G, "lock G is still there, still owned by the publishing job");
  // What recovery (run instead of P5) sees, and its action: report G valid decides, lock G is removed.
  const seen = observePublication(s.store, RK, G);
  assert.deepEqual([seen.report, seen.lock.kind, (seen.lock as { generation?: string }).generation], [{ kind: "valid", generation: G }, "record", G]);
  const actions = [{ kind: "remove_lock" as const, generation: G, lockPath: s.paths.lock }];
  const synced: string[] = [];
  assert.deepEqual(performActions(s.store, RK, { actions, barrier: ["locks"] }, dir => synced.push(dir)), { performed: actions, synced: ["locks"], error: null });
  assert.equal(existsSync(s.paths.lock), false);
  assert.deepEqual(synced, [join(s.store.root, LOCKS_DIR), join(s.store.root, LOCKS_DIR)], "the removal is synced, then the barrier");
});

test("F053: the lock directory can't be synced after the rename → still published, cleanup not ok", async t => {
  const s = setup(t);
  const outcome = await s.publish({ syncDirectory: () => { throw fsError("EIO"); } });
  assert.equal(outcome.event.kind, "published");
  assert.deepEqual([outcome.cleanup.ok, /EIO/.test((outcome.cleanup as { error: string }).error)], [false, true]);
  assert.equal(s.generationIn(s.paths.report), G);
  assert.equal(existsSync(s.paths.lock), false, "removed, but not durably: recovery must sync before the job leaves publishing");
});

test("F053: a filesystem error at the rename (EPERM) → deferred store_busy; nothing of G left; cleanup ok", async t => {
  const s = setup(t);
  const synced: string[] = [];
  const outcome = await s.publish({ afterTemporary: () => { throw fsError("EPERM"); }, syncDirectory: dir => synced.push(dir) });
  assert.deepEqual([outcome.event.kind, (outcome.event as { code?: string }).code, outcome.cleanup.ok], ["deferred", "store_busy", true]);
  for (const path of Object.values(s.paths)) assert.equal(existsSync(path), false, path);
  assert.ok(synced.includes(join(s.store.root, LOCKS_DIR)), "the lock removal is synced");
});

test("F053: a filesystem error at the rename, then the lock can't be removed → deferred, cleanup not ok, lock G kept", async t => {
  const s = setup(t);
  const outcome = await s.publish({
    afterTemporary: () => { throw fsError("EBUSY"); },
    remove: path => { if (path === s.paths.lock) throw fsError("EPERM"); rmSync(path, { force: true }); },
  });
  assert.deepEqual([outcome.event.kind, outcome.cleanup.ok], ["deferred", false]);
  assert.equal(existsSync(s.paths.report), false);
  assert.equal(s.generationIn(s.paths.lock), G);
});

test("F053: a replacement whose cleanup fails is still published (the old report is gone)", async t => {
  const s = setup(t);
  writeFileSync(join(s.dir, "old.part"), "");
  const old = Buffer.from(JSON.stringify(envelope(undefined, { key: RK, generation: OLD })));
  const store = s.store;
  const lock = KeyLock.acquire(store, RK, OLD, ENV);
  const { publishReport } = await import("@lorehub/report-store");
  await publishReport(store, RK, OLD, old, { replace: false });
  lock.release();
  const outcome = await s.publish({ remove: path => { if (path === s.paths.lock) throw fsError("EPERM"); rmSync(path, { force: true }); } }, { replace: true, replaceGeneration: OLD });
  assert.deepEqual([outcome.event.kind, outcome.cleanup.ok, s.generationIn(s.paths.report)], ["published", false, G]);
});

test("F053: the lock stops naming G before the rename → deferred store_locked, nothing published, the other lock untouched", async t => {
  const s = setup(t);
  const other = JSON.stringify({ pid: 1, hostname: "elsewhere", startedAt: new Date().toISOString(), generation: OLD });
  const outcome: PublishOutcome = await s.publish({ afterTemporary: () => writeFileSync(s.paths.lock, other) });
  assert.deepEqual([outcome.event.kind, (outcome.event as { code?: string }).code, outcome.cleanup.ok], ["deferred", "store_locked", true]);
  assert.equal(existsSync(s.paths.report), false, "nothing published under a lock that is not ours");
  assert.equal(existsSync(s.paths.temp), false);
  assert.equal(readFileSync(s.paths.lock, "utf8"), other, "the other lock is left alone");
});

test("F053: a plan with no removal still syncs its barrier directories; a failed sync syncs nothing more and reports it", async t => {
  const s = setup(t);
  // An earlier attempt published G and removed lock G, then failed to sync: nothing left to remove.
  await s.publish();
  assert.equal(existsSync(s.paths.lock), false);
  const keyDir = join(s.paths.report, ".."), locks = join(s.store.root, LOCKS_DIR);
  const synced: string[] = [];
  assert.deepEqual(performActions(s.store, RK, { actions: [], barrier: ["key", "locks"] }, dir => synced.push(dir)), { performed: [], synced: ["key", "locks"], error: null });
  assert.deepEqual(synced, [keyDir, locks], "both directories synced, though no file was removed");
  let calls = 0;
  const failed = performActions(s.store, RK, { actions: [], barrier: ["key", "locks"] }, () => { calls++; throw fsError("EIO"); });
  assert.deepEqual([failed.performed, failed.synced, calls, /EIO/.test(failed.error ?? "")], [[], [], 1, true], "the barrier is not confirmed: completion is refused");
  const halfway = performActions(s.store, RK, { actions: [], barrier: ["key", "locks"] }, dir => { if (dir === locks) throw fsError("EIO"); });
  assert.deepEqual(halfway.synced, ["key"], "only what was synced is reported");
  // A barrier directory that does not exist counts as synced (nothing can have been removed from it).
  const other = { ...RK, revision: "f".repeat(64) };
  assert.deepEqual(performActions(s.store, other, { actions: [], barrier: ["key", "locks"] }, () => { throw fsError("EIO"); }).error, "EIO: injected", "locks exists: synced (and failing)");
  const none: string[] = [];
  assert.deepEqual(performActions(s.store, other, { actions: [], barrier: ["key"] }, dir => none.push(dir)), { performed: [], synced: ["key"], error: null });
  assert.deepEqual(none, [], "no key directory, no sync");
});

test("F053: KeyLock.release keeps the lock owned when the removal fails, and a later release removes it; an unreadable lock is left (throws)", t => {
  const s = setup(t);
  const lock = KeyLock.acquire(s.store, RK, G, ENV);
  assert.throws(() => lock.release({ remove: () => { throw fsError("EPERM"); } }), /EPERM/);
  assert.equal(lock.isHeld(), true, "still this run's lock");
  const synced: string[] = [];
  assert.equal(lock.release({ syncDirectory: dir => synced.push(dir) }), true);
  assert.deepEqual([existsSync(s.paths.lock), synced], [false, [join(s.store.root, LOCKS_DIR)]]);

  const other = KeyLock.acquire(s.store, RK, gen(8), ENV);
  writeFileSync(other.path, "{ trunc");
  assert.throws(() => other.release(), LockReleaseError);
  assert.equal(readFileSync(other.path, "utf8"), "{ trunc", "left in place");
});

test("#72: validation judges paths as the producer does: text of a game project passes, the API's own paths do not", t => {
  const s = setup(t);
  // The directories of a LoreHub on Linux that runs as root in a container, whatever this platform is.
  const forbidden = forbiddenStrings({ url: SERVERS[0]!.url, serverUrl: SERVERS[0]!.url, directories: ["/tmp", "/root", "/config"] });
  const judged = join(s.dir, "judged.part");
  const judge = (path: string, text: string) => {
    writeFileSync(judged, JSON.stringify(envelope([outcome(path, "added"), diffed("Main.tscn", [event(1, { text })])], { key: RK, generation: G })));
    const v = validateResult(judged, { key: KEY, forbidden });
    return v.kind === "refused" ? v.code : v.kind;
  };
  assert.equal(judge("Assets/TextMesh Pro/Resources/TMP Settings.asset", "Label: font changed from Assets/tmp/Old.asset to Assets/tmp/New.asset"), "valid");
  assert.equal(judge("Game/Config/DefaultEngine.ini", `Enemy: target changed from NodePath("/root/Global") to NodePath("/root/Main/Boss")`), "valid");
  for (const text of ["cannot read /tmp/lorehub-lore-a1/content-3", "open '/root/lorehub/jobs.db'", `cannot read "/root/private/backup"`, "at file:///config/runner.config.json", "connect to lore.example.test:41337"]) {
    assert.equal(judge("Content/a.uasset", text), "forbidden_content", text);
  }
});
