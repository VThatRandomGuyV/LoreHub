/**
 * `VACUUM INTO` backups (section 14.2): a consistent online copy, checked before it gets its
 * name, never overwriting anything, usable as a store; the `lorehub-jobs backup` command.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FakeClock, systemClock } from "@lorehub/jobs";
import { BackupError, SchemaError, SqliteJobStore, backupJobStore } from "@lorehub/jobs-sqlite";
import { loadSqlite } from "@lorehub/jobs-sqlite/testing";
import { SERVER, T0, keyOf, snapshot } from "./fixtures/ops.ts";

const HERE = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const ROOT = join(HERE, "..", "..", "..");
const CHILD = join(HERE, "fixtures", "child.ts");
const CLI = join(ROOT, "apps", "cli", "src", "lorehub-jobs.ts");
const EXEC_ARGV = ["--experimental-strip-types", "--no-warnings"];
const RUNNER = { id: "runner-a", servers: [SERVER], processorVersion: "1" };

let dir: string;
let n = 0;
const file = (name = "b") => join(dir, `${name}-${++n}.db`);

before(() => { dir = mkdtempSync(join(tmpdir(), "lorehub-jobs-backup-")); });
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

/** A store with a few jobs in several states. */
function populated(path: string, clock = new FakeClock(T0)) {
  const store = new SqliteJobStore({ path, clock });
  for (let i = 0; i < 5; i++) store.enqueue(keyOf(i));
  const a = store.claim(RUNNER, { lockExists: () => false })!;
  store.apply(a.job.id, { kind: "failure", runnerId: RUNNER.id, token: a.token, code: "timeout" });
  const b = store.claim(RUNNER, { lockExists: () => false })!;
  store.apply(b.job.id, { kind: "cancel" });
  store.claim(RUNNER, { lockExists: () => false });
  return store;
}

const leftovers = () => readdirSync(dir).filter(f => f.includes(".tmp-"));

describe("backup", () => {
  test("a copy of the store: same jobs, attempts and history; integrity checked; opens as a store", () => {
    const source = file("src");
    const store = populated(source);
    const target = file("copy");
    const result = backupJobStore(source, target);
    assert.equal(result.path, target);
    assert.deepEqual([result.schemaVersion, result.jobs], [1, 5]);
    assert.ok(result.attempts === 3 && result.events > 5 && result.bytes > 0);
    const copy = new SqliteJobStore({ path: target, clock: new FakeClock(T0) });
    assert.deepEqual(snapshot(copy), snapshot(store));
    copy.close();
    store.close();
    assert.deepEqual(leftovers(), []);
  });

  test("the store's own backup() from its open connection", () => {
    const store = populated(":memory:");
    const target = file("own");
    assert.equal(store.backup(target).jobs, 5);
    const copy = new SqliteJobStore({ path: target, clock: new FakeClock(T0) });
    assert.deepEqual(snapshot(copy), snapshot(store));
    copy.close();
    store.close();
  });

  test("never overwrites: an existing target (even an empty file) is refused and left as it was; nothing else is left behind", () => {
    const source = file("src");
    populated(source).close();
    const target = file("exists");
    writeFileSync(target, "");
    assert.throws(() => backupJobStore(source, target), BackupError);
    assert.equal(readFileSync(target, "utf8"), "");
    writeFileSync(target, "precious");
    assert.throws(() => backupJobStore(source, target), /target exists/);
    assert.equal(readFileSync(target, "utf8"), "precious");
    assert.deepEqual(leftovers(), []);
  });

  test("a missing source is refused and not created; a foreign database is refused; no target is left", () => {
    const missing = file("missing");
    const target = file("t");
    assert.throws(() => backupJobStore(missing, target), /no job store/);
    assert.equal(existsSync(missing), false);
    const foreign = file("foreign");
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(foreign);
    db.exec("CREATE TABLE notes (x TEXT)");
    db.close();
    assert.throws(() => backupJobStore(foreign, target), SchemaError);
    assert.equal(existsSync(target), false);
    assert.throws(() => backupJobStore(file("src"), join(dir, "no-such-dir", "x.db")));
    assert.deepEqual(leftovers(), []);
  });

  test("online: a backup taken while another process writes is a consistent snapshot", async () => {
    const source = file("live");
    new SqliteJobStore({ path: source, clock: systemClock }).close();
    const writer = spawn(process.execPath, [...EXEC_ARGV, CHILD, "writer", JSON.stringify({ path: source, server: SERVER })], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    writer.stdout!.on("data", d => { out += d; });
    writer.stderr!.on("data", d => { err += d; });
    try {
      await new Promise<void>((resolve, reject) => {
        const t = setInterval(() => { if (/wrote 100/.test(out)) { clearInterval(t); resolve(); } }, 20);
        writer.once("exit", code => { clearInterval(t); reject(new Error(`writer exited ${code}: ${err}`)); });
      });
      const copies = [file("snap"), file("snap")].map(target => backupJobStore(source, target));
      for (const c of copies) {
        const copy = new SqliteJobStore({ path: c.path, clock: systemClock });
        // Each job in the copy is whole: enqueued, claimed and failed in three transactions, so its
        // history is a prefix of T1, T3, T7, and the attempt records match the history.
        for (const job of copy.list()) {
          const rows = copy.history(job.id).map(h => h.row);
          assert.ok(["T1", "T1,T3", "T1,T3,T7"].includes(rows.join(",")), `job ${job.id}: ${rows}`);
          assert.equal(copy.attempts(job.id).length, rows.includes("T3") ? 1 : 0);
          assert.equal(job.state, rows.length === 1 ? "queued" : rows.length === 2 ? "running" : "failed");
        }
        copy.close();
      }
      assert.ok(copies[1].jobs >= copies[0].jobs, "the second copy is not older than the first");
    } finally {
      writer.kill("SIGKILL");
      await new Promise(resolve => writer.exitCode !== null || writer.signalCode !== null ? resolve(null) : writer.once("exit", resolve));
    }
  });

  test("a restored backup: start-up recovery (R0) ends every restored lease, so no restored token is current", () => {
    const source = file("src");
    const store = populated(source);
    // Two running jobs: one with a committed cancel, one with a valid lease.
    const running = store.list().filter(j => j.state === "running");
    assert.deepEqual(running.map(j => j.attempt!.cancelRequested), [true, false]);
    const target = file("restored");
    store.backup(target);
    store.close();
    const restored = new SqliteJobStore({ path: target, clock: new FakeClock(T0 + 1000) });
    try {
      const out = restored.beginStartup(new Map(), { hostname: "h", pid: 1, isAlive: () => false });
      assert.equal(out.kind, "started");
      assert.equal(restored.list().some(j => j.state === "running"), false);
      assert.deepEqual(running.map(j => restored.history(j.id).at(-1)!.row), ["R0.cancelled", "T16"]);
    } finally {
      restored.close();
    }
  });
});

describe("lorehub-jobs backup", () => {
  const cli = (...args: string[]) => spawnSync(process.execPath, [...EXEC_ARGV, CLI, ...args], { encoding: "utf8" });

  test("backs up and prints one JSON line (exit 0); refuses an existing target (exit 1); usage (exit 2)", () => {
    const source = file("src");
    populated(source).close();
    const target = file("cli");
    const ok = cli("backup", "--db", source, "--out", target);
    assert.equal(ok.status, 0, ok.stderr);
    const printed = JSON.parse(ok.stdout);
    assert.equal(printed.path, target);
    assert.equal(printed.jobs, 5);
    const again = cli("backup", "--db", source, "--out", target);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /target exists/);
    for (const args of [[], ["backup"], ["backup", "--db", source], ["backup", "--db", source, "--out"], ["restore", "--db", source, "--out", target], ["backup", "--db", source, "--db", source, "--out", target]]) {
      assert.equal(cli(...args).status, 2, args.join(" "));
    }
  });
});


