import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataDirLock, MirrorIdentityError, MirrorStore, canonicalServerUrl, serverKey, type Cloner, type LockEnvironment } from "../src/mirrors.ts";

const ID_A = "01a22fa2fca773059f7dec58cbf7d177";
const ID_B = "01a2c0ffee0000000000000000000000";
const SERVER = { id: "local", url: "lore://LoreHost.example:41337" };

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-mirrors-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A cloner that makes a directory, as Lore would, and reports `id` (default: the id in the URL map). */
function fakeCloner(ids: Record<string, string>, opts: { delayMs?: number; fail?: boolean } = {}) {
  const calls: string[] = [];
  const cloner: Cloner = async (url, path) => {
    calls.push(url);
    if (existsSync(path)) throw new Error("clone target exists");
    mkdirSync(path);
    writeFileSync(join(path, "data"), "clone");
    if (opts.delayMs) await new Promise(r => setTimeout(r, opts.delayMs));
    if (opts.fail) throw new Error("clone failed");
    return { repositoryId: ids[url.split("/").pop()!] };
  };
  return { cloner, calls };
}

const env = (over: Partial<LockEnvironment> = {}): LockEnvironment => ({ pid: 1000, hostname: "this-host", isAlive: () => true, ...over });

// ---------------------------------------------------------------- identity

test("server URLs are canonical (scheme, lower-case host, port) and name only a server", () => {
  assert.equal(canonicalServerUrl("lore://LoreHost.example:41337"), "lore://lorehost.example:41337");
  assert.equal(canonicalServerUrl("lore://192.0.2.1:41337/"), "lore://192.0.2.1:41337");
  assert.equal(serverKey("lore://LoreHost.example:41337"), serverKey("lore://lorehost.example:41337"));
  assert.notEqual(serverKey("lore://lorehost.example:41337"), serverKey("lore://lorehost.example:41338"));
  assert.match(serverKey("lore://h:1"), /^[0-9a-f]{16}$/);
  for (const bad of ["http://h:1", "lore://h:1/repo", "lore://user:pw@h:1", "lore://h:1?x=1", "not a url", "lore://"]) {
    assert.throws(() => canonicalServerUrl(bad), Error, bad);
  }
});

// ---------------------------------------------------------------- lock

test("the data directory lock refuses a second owner and is released on close", t => {
  const dir = tempDir(t);
  const lock = DataDirLock.acquire(dir, env());
  assert.throws(() => DataDirLock.acquire(dir, env({ pid: 2000 })), /in use by process 1000 on this-host/);
  lock.release();
  DataDirLock.acquire(dir, env({ pid: 2000 })).release();
});

test("a lock left by a process that no longer runs on this host is recovered", t => {
  const dir = tempDir(t);
  DataDirLock.acquire(dir, env({ pid: 1000 })); // never released: the process "crashed"
  const lock = DataDirLock.acquire(dir, env({ pid: 2000, isAlive: pid => pid !== 1000 }));
  assert.equal(JSON.parse(readFileSync(lock.path, "utf8")).pid, 2000);
  lock.release();
  assert.equal(existsSync(lock.path), false);
});

test("a lock from another host or a live process is never taken over", t => {
  const dir = tempDir(t);
  const held = DataDirLock.acquire(dir, env({ hostname: "other-host" }));
  assert.throws(() => DataDirLock.acquire(dir, env({ pid: 2000, isAlive: () => false })), /other-host/);
  held.release();
  DataDirLock.acquire(dir, env({ pid: 1000 }));
  assert.throws(() => DataDirLock.acquire(dir, env({ pid: 2000, isAlive: () => true })), /process 1000/);
});

test("an unreadable lock file is stale only once it is old", t => {
  const dir = tempDir(t);
  const path = join(dir, "lorehub.lock");
  writeFileSync(path, "");
  assert.throws(() => DataDirLock.acquire(dir, env()), /in use by another process/);
  const old = new Date(Date.now() - 60_000);
  utimesSync(path, old, old);
  DataDirLock.acquire(dir, env()).release();
});

test("releasing does not remove a lock another process has taken since", t => {
  const dir = tempDir(t);
  const mine = DataDirLock.acquire(dir, env({ pid: 1000 }));
  const theirs = DataDirLock.acquire(dir, env({ pid: 2000, isAlive: () => false })); // recovered mine as stale
  mine.release();
  assert.equal(JSON.parse(readFileSync(theirs.path, "utf8")).pid, 2000);
});

// ---------------------------------------------------------------- clones

test("clones live at clones/<serverKey>/<repositoryId>, never under a name, and are reused", async t => {
  const dir = tempDir(t);
  const { cloner, calls } = fakeCloner({ "lorehub-test": ID_A });
  const store = MirrorStore.open(dir, { cloner, lockEnvironment: env() });
  t.after(() => store.close());
  const path = await store.use(SERVER, { id: ID_A, name: "lorehub-test" }, async m => m.path);
  assert.equal(path, join(dir, "clones", serverKey(SERVER.url), ID_A));
  assert.deepEqual(calls, ["lore://lorehost.example:41337/lorehub-test"]);
  const record = JSON.parse(readFileSync(join(path, "lorehub-clone.json"), "utf8"));
  assert.deepEqual([record.serverUrl, record.repositoryId, record.repositoryName], ["lore://lorehost.example:41337", ID_A, "lorehub-test"]);
  await store.use(SERVER, { id: ID_A, name: "lorehub-test" }, async () => {});
  assert.equal(calls.length, 1);
});

test("a complete clone from an earlier run is reused without cloning", async t => {
  const dir = tempDir(t);
  const first = fakeCloner({ r: ID_A });
  const s1 = MirrorStore.open(dir, { cloner: first.cloner, lockEnvironment: env() });
  await s1.use(SERVER, { id: ID_A, name: "r" }, async () => {});
  s1.close();
  const second = fakeCloner({ r: ID_A });
  const s2 = MirrorStore.open(dir, { cloner: second.cloner, lockEnvironment: env() });
  t.after(() => s2.close());
  await s2.use(SERVER, { id: ID_A, name: "r" }, async () => {});
  assert.deepEqual(second.calls, []);
});

test("concurrent first uses share one clone", async t => {
  const dir = tempDir(t);
  const { cloner, calls } = fakeCloner({ r: ID_A }, { delayMs: 30 });
  const store = MirrorStore.open(dir, { cloner, lockEnvironment: env() });
  t.after(() => store.close());
  const paths = await Promise.all(Array.from({ length: 5 }, () => store.use(SERVER, { id: ID_A, name: "r" }, async m => m.path)));
  assert.equal(new Set(paths).size, 1);
  assert.equal(calls.length, 1);
});

test("a directory without a completion file is left from an interrupted creation and is recreated", async t => {
  const dir = tempDir(t);
  const path = join(dir, "clones", serverKey(SERVER.url), ID_A);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "partial"), "interrupted");
  const { cloner, calls } = fakeCloner({ r: ID_A });
  const store = MirrorStore.open(dir, { cloner, lockEnvironment: env() });
  t.after(() => store.close());
  await store.use(SERVER, { id: ID_A, name: "r" }, async () => {});
  assert.equal(calls.length, 1);
  assert.equal(existsSync(join(path, "partial")), false);
  assert.equal(existsSync(join(path, "lorehub-clone.json")), true);
});

test("a clone of a different repository than expected is deleted and refused", async t => {
  const dir = tempDir(t);
  const { cloner } = fakeCloner({ r: ID_B }); // the name now belongs to another repository
  const store = MirrorStore.open(dir, { cloner, lockEnvironment: env() });
  t.after(() => store.close());
  await assert.rejects(store.use(SERVER, { id: ID_A, name: "r" }, async () => "never"),
    (e: unknown) => e instanceof MirrorIdentityError && e.expected === ID_A && e.actual === ID_B);
  assert.equal(existsSync(join(dir, "clones", serverKey(SERVER.url), ID_A)), false);
  assert.deepEqual(store.usage(), {});
});

test("a failed clone is removed and retried on the next use", async t => {
  const dir = tempDir(t);
  const failing = fakeCloner({ r: ID_A }, { fail: true });
  let cloner: Cloner = failing.cloner;
  const store = MirrorStore.open(dir, { cloner: (u, p) => cloner(u, p), lockEnvironment: env() });
  t.after(() => store.close());
  await assert.rejects(store.use(SERVER, { id: ID_A, name: "r" }, async () => {}), /clone failed/);
  assert.equal(existsSync(join(dir, "clones", serverKey(SERVER.url), ID_A)), false);
  cloner = fakeCloner({ r: ID_A }).cloner;
  await store.use(SERVER, { id: ID_A, name: "r" }, async () => {});
});

test("ids that are not 32 hex characters are refused before touching the filesystem", async t => {
  const dir = tempDir(t);
  const { cloner, calls } = fakeCloner({});
  const store = MirrorStore.open(dir, { cloner, lockEnvironment: env() });
  t.after(() => store.close());
  for (const id of ["../../etc", ID_A.toUpperCase(), ID_A + "0", ""]) {
    await assert.rejects(store.use(SERVER, { id, name: "r" }, async () => {}), /unexpected repository id/);
  }
  assert.deepEqual(calls, []);
});

test("a suspect clone starts no new work, and is recreated once its operations finish", async t => {
  const dir = tempDir(t);
  const { cloner, calls } = fakeCloner({ r: ID_A });
  const logs: string[] = [];
  const store = MirrorStore.open(dir, { cloner, lockEnvironment: env(), log: m => logs.push(m) });
  t.after(() => store.close());
  const repo = { id: ID_A, name: "r" };
  const path = join(dir, "clones", serverKey(SERVER.url), ID_A);

  let finishOther!: () => void;
  const other = store.use(SERVER, repo, () => new Promise<void>(r => { finishOther = r; }));
  await new Promise(r => setImmediate(r));
  await store.use(SERVER, repo, async m => m.markSuspect("tree close failed"));
  assert.equal(existsSync(join(path, "lorehub-clone.json")), false, "a restart would recreate it");
  assert.equal(existsSync(path), true, "still in use by the other operation");
  await assert.rejects(store.use(SERVER, repo, async () => "new work"), /being recovered/);

  finishOther();
  await other;
  assert.equal(existsSync(path), false, "removed once idle");
  await store.use(SERVER, repo, async () => {});
  assert.equal(calls.length, 2, "recreated on next use");
  assert.ok(logs.some(l => l.includes("is suspect: tree close failed")));
});

test("opening the store empties its temp directory and takes the lock", t => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "tmp"), { recursive: true });
  writeFileSync(join(dir, "tmp", "leftover"), "x");
  const store = MirrorStore.open(dir, { lockEnvironment: env() });
  assert.equal(existsSync(join(dir, "tmp", "leftover")), false);
  assert.throws(() => MirrorStore.open(dir, { lockEnvironment: env({ pid: 2000 }) }), /in use/);
  store.close();
});
