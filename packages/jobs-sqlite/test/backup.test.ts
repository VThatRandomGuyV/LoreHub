/**
 * `VACUUM INTO` backups (section 14.2): a consistent online copy, checked before it gets its
 * name, never overwriting anything, usable as a store; the `lorehub-jobs backup` command.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { FakeClock, systemClock } from "@lorehub/jobs";
import { BackupError, SCHEMA_VERSION, SchemaError, SqliteJobStore, backupJobStore } from "@lorehub/jobs-sqlite";
import { loadSqlite, setBackupFault, type BackupStep } from "@lorehub/jobs-sqlite/testing";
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
const POSIX = process.platform !== "win32";
const mode = (path: string) => statSync(path).mode & 0o777;
/** Every name in the target's directory that starts with the target's (the staging directory). */
const besideTarget = (target: string) => readdirSync(dirname(target)).filter(f => f.startsWith(basename(target))).map(f => join(dirname(target), f));
/** Every file in the staging directory (the staged backup, any journal SQLite made beside it). */
const staged = (temporary: string) => readdirSync(dirname(temporary)).map(f => join(dirname(temporary), f));
/**
 * Puts another file at the staged name without failing the step, the way another process could:
 * the staged file is moved aside and a new one created at its name. (Renaming over it is refused
 * on Windows while the backup holds its descriptor open.)
 */
function swapStaged(temporary: string, content: string | Buffer): void {
  renameSync(temporary, `${temporary}.moved`);
  writeFileSync(temporary, content);
}
const removeLeftovers = () => { for (const f of leftovers()) rmSync(join(dir, f), { recursive: true, force: true }); };

describe("backup", () => {
  test("a copy of the store: same jobs, attempts and history; integrity checked; opens as a store", () => {
    const source = file("src");
    const store = populated(source);
    const target = file("copy");
    const result = backupJobStore(source, target);
    assert.equal(result.path, target);
    assert.deepEqual([result.schemaVersion, result.jobs], [SCHEMA_VERSION, 5]);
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

describe("F046: backups are owner-only from the first byte (POSIX)", { skip: !POSIX && "POSIX permission bits only" }, () => {
  let saved: number;
  before(() => { saved = process.umask(0o022); });
  after(() => { process.umask(saved); setBackupFault(undefined); });

  test("under umask 0022 the temporary file is 0600 and empty before VACUUM INTO writes, and stays 0600; the backup is 0600 (backupJobStore)", () => {
    const source = file("src");
    populated(source).close();
    assert.equal(mode(source), 0o600);
    const target = file("private");
    const seen: string[] = [];
    setBackupFault((step, { temporary }) => {
      if (step === "vacuum") {
        assert.equal(statSync(temporary).size, 0, "nothing written yet");
        assert.equal(mode(temporary), 0o600, "private before the first byte");
        assert.equal(mode(dirname(temporary)), 0o700, "in a private staging directory");
        seen.push(step);
      }
      if (step === "verify" || step === "link") {
        assert.deepEqual(besideTarget(target), [dirname(temporary)], "only the staging directory beside the target");
        assert.equal(mode(dirname(temporary)), 0o700, step);
        for (const f of staged(temporary)) assert.equal(mode(f), 0o600, `${step}: ${f}`);
        assert.ok(statSync(temporary).size > 0);
        seen.push(step);
      }
    });
    try {
      backupJobStore(source, target);
    } finally {
      setBackupFault(undefined);
    }
    assert.deepEqual(seen, ["vacuum", "verify", "link"]);
    assert.equal(mode(target), 0o600);
  });

  test("the store's own backup() and the lorehub-jobs command make 0600 backups too", () => {
    const store = populated(file("src"));
    const own = file("own");
    store.backup(own);
    store.close();
    assert.equal(mode(own), 0o600);
    const source = file("src");
    populated(source).close();
    const target = file("cli");
    const run = spawnSync(process.execPath, [...EXEC_ARGV, CLI, "backup", "--db", source, "--out", target], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(mode(target), 0o600);
  });
});

describe("F047: publication (the hard link) is the commit point", () => {
  after(() => setBackupFault(undefined));
  const failAt = (at: BackupStep, effect?: (paths: { temporary: string; target: string }) => void) =>
    setBackupFault((step, paths) => {
      if (step !== at) return;
      effect?.(paths);
      throw new Error(`injected failure before ${step}`);
    });

  for (const at of ["create", "vacuum", "sync", "verify", "link"] as const) {
    test(`a failure before publication (at ${at}) throws; nothing at the target, no temporary file left`, () => {
      const source = file("src");
      populated(source).close();
      const target = file("pre");
      failAt(at);
      try {
        assert.throws(() => backupJobStore(source, target), new RegExp(`injected failure before ${at}`));
      } finally {
        setBackupFault(undefined);
      }
      assert.equal(existsSync(target), false);
      assert.deepEqual(leftovers(), []);
    });
  }

  test("another process's file appearing at the target name before the link: refused, and that file is left as it was", () => {
    const source = file("src");
    populated(source).close();
    const target = file("raced");
    setBackupFault((step, paths) => { if (step === "link") writeFileSync(paths.target, "theirs"); });
    try {
      assert.throws(() => backupJobStore(source, target), /appeared meanwhile \(left as it is\)/);
    } finally {
      setBackupFault(undefined);
    }
    assert.equal(readFileSync(target, "utf8"), "theirs");
    assert.deepEqual(leftovers(), []);
  });

  test("a temporary name that no longer names our file is never removed (before publication)", () => {
    const source = file("src");
    populated(source).close();
    const target = file("swapped");
    let temp = "";
    // The backup holds its file open, so the new file has another inode even where inodes are reused at once.
    setBackupFault((step, paths) => {
      if (step !== "verify") return;
      temp = paths.temporary;
      swapStaged(temp, "someone else's");
    });
    try {
      assert.throws(() => backupJobStore(source, target), /nothing was published, but .* is no longer the file this backup created; left as it is; the staging directory .* was left/);
    } finally {
      setBackupFault(undefined);
    }
    assert.equal(readFileSync(temp, "utf8"), "someone else's");
    assert.equal(existsSync(target), false);
    removeLeftovers();
  });

  test("a failure after publication (removing the temporary name) does not throw: the backup is published and valid, the problem is reported", () => {
    const store = populated(file("src"));
    const target = file("post-unlink");
    failAt("unlink-temporary");
    let result;
    try {
      result = backupJobStore(store.path, target);
    } finally {
      setBackupFault(undefined);
    }
    assert.equal(result.path, target);
    assert.equal(result.durability, "synced");
    assert.equal(result.problems.length, 2);
    assert.match(result.problems[0], /temporary name .* \(a second name of the backup\) could not be removed: injected failure/);
    assert.match(result.problems[1], /the staging directory .* was left/);
    assert.equal(leftovers().length, 1, "the staging directory with the second name is left, and reported");
    const copy = new SqliteJobStore({ path: target, clock: new FakeClock(T0) });
    assert.deepEqual(snapshot(copy), snapshot(store));
    copy.close();
    store.close();
    removeLeftovers();
  });

  test("a failed directory sync after publication: published, durability unconfirmed, reported (POSIX)", { skip: !POSIX && "no directory sync on Windows" }, () => {
    const source = file("src");
    populated(source).close();
    const target = file("post-dirsync");
    failAt("sync-directory");
    let result;
    try {
      result = backupJobStore(source, target);
    } finally {
      setBackupFault(undefined);
    }
    assert.equal(result.durability, "unconfirmed");
    assert.equal(result.problems.length, 1);
    assert.match(result.problems[0], /could not be synced, so the backup's name may not survive a power loss/);
    assert.ok(existsSync(target));
    assert.deepEqual(leftovers(), []);
    new SqliteJobStore({ path: target, clock: new FakeClock(T0) }).close();
  });

  test("a clean backup reports durability synced and no problems", () => {
    const source = file("src");
    populated(source).close();
    const result = backupJobStore(source, file("clean"));
    assert.deepEqual([result.durability, result.problems], ["synced", []]);
  });
});

describe("F050: publication is bound to the verified file", () => {
  after(() => setBackupFault(undefined));

  test("a file put at the staged name after verification, just before the link (the step does not fail): refused, nothing published", () => {
    const source = file("src");
    populated(source).close();
    const target = file("unverified");
    // A real job store, so that only identity (not content) can tell it apart.
    const decoy = file("decoy");
    populated(decoy).close();
    let temp = "";
    setBackupFault((step, paths) => {
      if (step !== "link") return;
      temp = paths.temporary;
      swapStaged(temp, readFileSync(decoy));
    });
    try {
      assert.throws(() => backupJobStore(source, target), /was replaced after it was verified; nothing was published/);
    } finally {
      setBackupFault(undefined);
    }
    assert.equal(existsSync(target), false, "nothing was published");
    assert.deepEqual(readFileSync(temp), readFileSync(decoy), "the other file is left as it is");
    removeLeftovers();
  });

  test("a swap in the instant between the identity check and the link is detected after the link: the backup fails, nothing is deleted", () => {
    const source = file("src");
    populated(source).close();
    const target = file("raced-swap");
    let temp = "";
    setBackupFault((step, paths) => {
      if (step !== "after-identity-check") return;
      temp = paths.temporary;
      swapStaged(temp, "unverified");
    });
    try {
      assert.throws(() => backupJobStore(source, target), /does not refer to the verified backup .*nothing was removed/);
    } finally {
      setBackupFault(undefined);
    }
    assert.equal(readFileSync(target, "utf8"), "unverified", "the name is left for the operator, not deleted");
    assert.equal(readFileSync(temp, "utf8"), "unverified");
    rmSync(target);
    removeLeftovers();
  });

  test("a clean backup leaves no staging directory, and the published file is the one that was verified", () => {
    const store = populated(file("src"));
    const target = file("clean-staging");
    let stagedIno = 0n;
    setBackupFault((step, paths) => { if (step === "after-identity-check") stagedIno = statSync(paths.temporary, { bigint: true }).ino; });
    try {
      backupJobStore(store.path, target);
    } finally {
      setBackupFault(undefined);
    }
    assert.equal(statSync(target, { bigint: true }).ino, stagedIno);
    assert.deepEqual(leftovers(), []);
    const copy = new SqliteJobStore({ path: target, clock: new FakeClock(T0) });
    assert.deepEqual(snapshot(copy), snapshot(store));
    copy.close();
    store.close();
  });
});
