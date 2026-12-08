/**
 * lorehub-restore (F075): it holds the data directory's own lock, stages and checks the backup
 * before anything current is touched, moves the originals into an exclusive rollback directory,
 * and puts them back when the swap fails. Real job store, real tar; no API.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupJobStore, SqliteJobStore } from "@lorehub/jobs-sqlite";
import { DataDirLock } from "@lorehub/lore-client";
import { restoreState, RestoreError } from "../src/lorehub-restore.ts";

type Ctx = { after: (fn: () => void) => void };

function tempDir(t: Ctx): string {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-restore-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** A state directory with a job store and a report store holding `marker`. */
function makeState(dir: string, marker: string): string {
  mkdirSync(join(dir, "data"), { recursive: true });
  mkdirSync(join(dir, "reports", "shard"), { recursive: true });
  new SqliteJobStore({ path: join(dir, "data", "jobs.db"), clock: { now: () => Date.UTC(2026, 0, 1) } }).close();
  writeFileSync(join(dir, "reports", "shard", `${marker}.json`), marker);
  return dir;
}

/** What scripts/ops/backup.sh makes: jobs.db, reports.tar, SHA256SUMS. */
function makeBackup(state: string, out: string): string {
  mkdirSync(out);
  backupJobStore(join(state, "data", "jobs.db"), join(out, "jobs.db"));
  const fd = openSync(join(out, "reports.tar"), "w");
  try {
    const r = spawnSync("tar", ["-cf", "-", "reports"], { cwd: state, stdio: ["ignore", fd, "pipe"] });
    assert.equal(r.status, 0, String(r.stderr));
  } finally {
    closeSync(fd);
  }
  const sums = ["jobs.db", "reports.tar"].map(f => `${sha(readFileSync(join(out, f)))}  ${f}`).join("\n");
  writeFileSync(join(out, "SHA256SUMS"), `${sums}\n`);
  return out;
}

/** The target's current state: its marker, its job store bytes and a -wal file that must move with it. */
function snapshot(state: string) {
  return {
    reports: readdirSync(join(state, "reports", "shard")).sort(),
    db: sha(readFileSync(join(state, "data", "jobs.db"))),
    wal: existsSync(join(state, "data", "jobs.db-wal")) ? readFileSync(join(state, "data", "jobs.db-wal"), "utf8") : null,
    top: readdirSync(state).sort(),
  };
}

function setup(t: Ctx) {
  const root = tempDir(t);
  const backup = makeBackup(makeState(join(root, "source"), "from-backup"), join(root, "backup"));
  const target = makeState(join(root, "target"), "original");
  writeFileSync(join(target, "data", "jobs.db-wal"), "original wal");
  mkdirSync(join(target, ".config")); // the SDK's own directory beside data/: left alone
  return { root, backup, target, logs: [] as string[] };
}

test("F075: a restore swaps in the checked backup, keeps the originals in a new rollback directory, and releases the lock", t => {
  const { backup, target, logs } = setup(t);
  const result = restoreState({ backup, state: target, log: l => logs.push(l) });
  assert.deepEqual(readdirSync(join(target, "reports", "shard")), ["from-backup.json"]);
  assert.equal(existsSync(join(target, "data", "jobs.db-wal")), false, "the old -wal moved with its database");
  assert.equal(sha(readFileSync(join(target, "data", "jobs.db"))), sha(readFileSync(join(backup, "jobs.db"))));
  assert.ok(result.rollback && /pre-restore-\d{8}T\d{6}Z-/.test(result.rollback), String(result.rollback));
  assert.deepEqual(readdirSync(join(result.rollback, "reports", "shard")), ["original.json"]);
  assert.equal(readFileSync(join(result.rollback, "data", "jobs.db-wal"), "utf8"), "original wal");
  assert.equal(existsSync(join(target, "data", "lorehub.lock")), false, "the lock is released");
  assert.ok(existsSync(join(target, ".config")));
  assert.equal(readdirSync(target).some(n => n.startsWith(".restore-staging-")), false, "no staging left");
  assert.match(logs.join("\n"), /backup checked: 0 jobs/);
  // A second restore gets its own rollback directory.
  const again = restoreState({ backup, state: target, log: () => {} });
  assert.notEqual(again.rollback, result.rollback);
});

test("F075: while the data directory's lock is held (a running API, or a stale lock), the restore refuses and touches nothing", t => {
  const { backup, target } = setup(t);
  const before = snapshot(target);
  const lock = DataDirLock.acquire(join(target, "data"));
  try {
    assert.throws(() => restoreState({ backup, state: target, log: () => {} }), (e: Error) => e instanceof RestoreError && /in use/.test(e.message));
    assert.deepEqual(snapshot(target), before);
    assert.ok(existsSync(join(target, "data", "lorehub.lock")), "the lock is never removed");
  } finally {
    lock.release();
  }
});

test("F077: when the originals cannot all be put back, the staging and rollback directories and the lock are kept; the lock can't be taken again", t => {
  const { backup, target } = setup(t);
  // The swap fails after the originals were moved aside, and something now occupies reports/,
  // so putting the original report store back fails too.
  const blockRollback = () => {
    mkdirSync(join(target, "reports"));
    writeFileSync(join(target, "reports", "in-the-way"), "x");
    throw new Error("injected");
  };
  assert.throws(
    () => restoreState({ backup, state: target, log: () => {}, afterMoveAside: blockRollback }),
    (e: Error) => e instanceof RestoreError && /could not all be put back/.test(e.message) && /lorehub\.lock/.test(e.message),
  );
  const names = readdirSync(target);
  const rollback = names.find(n => n.startsWith("pre-restore-"));
  const staging = names.find(n => n.startsWith(".restore-staging-"));
  assert.ok(rollback, "the rollback directory is kept");
  assert.deepEqual(readdirSync(join(target, rollback, "reports", "shard")), ["original.json"], "it still holds the original report store");
  assert.ok(staging, "the staging directory is kept");
  assert.ok(existsSync(join(target, staging, "data", "jobs.db")), "it still holds the staged job store");
  assert.ok(existsSync(join(target, "data", "lorehub.lock")), "the lock is kept");
  assert.throws(() => DataDirLock.acquire(join(target, "data")), /lorehub\.lock|in use|held/i, "an API cannot take the data directory");
  assert.throws(() => restoreState({ backup, state: target, log: () => {} }), (e: Error) => e instanceof RestoreError && /in use/.test(e.message), "nor can another restore");
});

test("F075: a failure after the originals were moved aside puts them back; a damaged backup or a wrong directory is refused first", t => {
  const { root, backup, target } = setup(t);
  const before = snapshot(target);
  assert.throws(
    () => restoreState({ backup, state: target, log: () => {}, afterMoveAside: () => { throw new Error("injected"); } }),
    (e: Error) => e instanceof RestoreError && /nothing was changed/.test(e.message) && /injected/.test(e.message),
  );
  assert.deepEqual(snapshot(target), before);
  assert.equal(existsSync(join(target, "data", "lorehub.lock")), false);

  writeFileSync(join(backup, "reports.tar"), Buffer.concat([readFileSync(join(backup, "reports.tar")), Buffer.from("x")]));
  assert.throws(() => restoreState({ backup, state: target, log: () => {} }), /reports\.tar does not match SHA256SUMS/);
  assert.deepEqual(snapshot(target), before);

  const elsewhere = join(root, "home");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "notes.txt"), "not LoreHub");
  assert.throws(() => restoreState({ backup, state: elsewhere, log: () => {} }), /not a LoreHub state directory/);
  assert.deepEqual(readdirSync(elsewhere), ["notes.txt"]);
});

test("item 4: repository grants and community marks are in the backup and come back with a restore", t => {
  const root = tempDir(t);
  const clock = { now: () => Date.UTC(2026, 0, 1) };
  const source = makeState(join(root, "source"), "from-backup");
  const repository = { server: "0123456789abcdef", repositoryId: "a".repeat(32), repositoryName: "game" };
  const alice = { issuer: "https://team.cloudflareaccess.com", subject: "alice" };
  const store = new SqliteJobStore({ path: join(source, "data", "jobs.db"), clock });
  store.grantRepository(alice, repository, "owner");
  store.grantRepository({ ...alice, subject: "bob" }, repository);
  store.setCommunityRepository({ ...repository, repositoryId: "b".repeat(32), repositoryName: "sample" }, true);
  store.close();
  const backup = makeBackup(source, join(root, "backup"));
  const target = makeState(join(root, "target"), "original");
  restoreState({ backup, state: target, log: () => {} });
  const restored = new SqliteJobStore({ path: join(target, "data", "jobs.db"), clock });
  try {
    assert.equal(restored.canReadRepository(alice, repository, false), true);
    assert.deepEqual(restored.repositoryGrants(repository).map(g => [g.subject, g.role]), [["alice", "owner"], ["bob", "read"]], "S1: roles come back too");
    assert.deepEqual(restored.communityRepositories().map(r => r.repositoryName), ["sample"]);
  } finally {
    restored.close();
  }
});
