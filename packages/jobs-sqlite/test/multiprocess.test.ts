/**
 * Stage 3 acceptance on a real database file (WAL, synchronous=FULL) with several processes:
 *
 * - A33.9: two processes calling the store in turn, every answer and the whole state equal to
 *   the in-memory reference store fed the same calls;
 * - concurrent claims from independent processes: no job claimed twice, nothing lost;
 * - a process killed inside a transaction (after partial writes, while holding the write lock):
 *   nothing of that transaction remains, and a process waiting for the lock goes on;
 * - processes killed at random points of a stream of calls: the file holds exactly the state
 *   after the last acknowledged call or after the one in flight, never anything in between;
 * - a process killed inside a migration: the previous schema version, intact.
 *
 * Kills are SIGKILL on POSIX and TerminateProcess on Windows: no cleanup code runs.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fork, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock, InMemoryJobStore, systemClock } from "@lorehub/jobs";
import { MIGRATIONS, SqliteJobStore, backupJobStore } from "@lorehub/jobs-sqlite";
import { connectionOf, inspectSchema, loadSqlite } from "@lorehub/jobs-sqlite/testing";
import { CountingRandom, Driver, SERVER, T0, keyOf, perform, reference, snapshot, type Call } from "./fixtures/ops.ts";

const CHILD = new URL("./fixtures/child.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const EXEC_ARGV = ["--experimental-strip-types", "--no-warnings"];
const KILLS = Number(process.env.JOBS_SQLITE_KILLS ?? 12);

let dir: string;
const children = new Set<ChildProcess>();
let fileN = 0;
const dbPath = () => join(dir, `jobs-${++fileN}.db`);

before(() => { dir = mkdtempSync(join(tmpdir(), "lorehub-jobs-mp-")); });
after(async () => {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  await Promise.all([...children].map(exited));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/**
 * Resolves when the child has exited **and its stdout and stderr are closed**. Node may emit
 * "exit" before the last output written by the child has been read; waiting for "exit" alone lost
 * the last acknowledgements of a killed stream (seen on Linux), so the test then compared the file
 * with too short a prefix of calls.
 */
const closedOf = new WeakMap<ChildProcess, Promise<void>>();
function exited(child: ChildProcess): Promise<void> {
  const closed = closedOf.get(child);
  if (!closed) throw new Error("a child process not started through start() or registered in closedOf");
  return closed;
}

/** A child in `mode`, with stdout read as lines. */
function start(mode: string, args: Record<string, unknown>) {
  const child = spawn(process.execPath, [...EXEC_ARGV, CHILD, mode, JSON.stringify(args)], { stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  closedOf.set(child, new Promise(resolve => child.once("close", () => resolve())));
  const lines: string[] = [];
  const waiters: { test: (l: string) => boolean; resolve: (l: string) => void }[] = [];
  let buffered = "";
  let stderr = "";
  child.stderr!.on("data", d => { stderr += d; });
  child.stdout!.on("data", (d: Buffer) => {
    buffered += d.toString();
    const parts = buffered.split("\n");
    buffered = parts.pop()!;
    for (const line of parts) {
      lines.push(line);
      for (const w of [...waiters]) if (w.test(line)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(line); }
    }
  });
  const waitFor = (test: (l: string) => boolean, ms = 60_000) => new Promise<string>((resolve, reject) => {
    const found = lines.find(test);
    if (found !== undefined) return resolve(found);
    const timer = setTimeout(() => reject(new Error(`timed out waiting in ${mode}; stderr: ${stderr}`)), ms);
    waiters.push({ test, resolve: l => { clearTimeout(timer); resolve(l); } });
    child.once("close", code => { if (!lines.some(test)) { clearTimeout(timer); reject(new Error(`${mode} exited ${code} first; stderr: ${stderr}`)); } });
  });
  const finished = async () => {
    await exited(child);
    assert.equal(child.exitCode, 0, `${mode} failed: ${stderr}`);
    return lines;
  };
  return { child, lines, waitFor, finished, stderr: () => stderr };
}

async function kill(child: ChildProcess): Promise<void> {
  child.kill("SIGKILL");
  await exited(child);
}

/** Opens the file as a store at `now` (rule E projected at that time), checking the file's integrity first. */
function openChecked(path: string, now: number): SqliteJobStore {
  const store = new SqliteJobStore({ path, clock: new FakeClock(now), busyTimeoutMs: 30_000 });
  const db = connectionOf(store);
  assert.deepEqual(db.prepare("PRAGMA integrity_check").all().map(r => (r as { integrity_check: string }).integrity_check), ["ok"]);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  return store;
}

describe("A33.9: two processes calling one database file in turn equal the in-memory reference", () => {
  test("600 calls alternated between two processes; every answer and the state every 25 calls match", async () => {
    const path = dbPath();
    new SqliteJobStore({ path, clock: new FakeClock(T0) }).close();
    const SEED = 20261205;
    const procs = [0, 1].map(() => fork(CHILD, ["lockstep", JSON.stringify({ path, randomSeed: 7 })], { execArgv: EXEC_ARGV, serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"] }));
    procs.forEach(p => { children.add(p); closedOf.set(p, new Promise(resolve => p.once("close", () => resolve()))); });
    const ask = (p: ChildProcess, msg: object) => new Promise<{ result: unknown; count: number }>((resolve, reject) => {
      p.once("message", m => resolve(m as { result: unknown; count: number }));
      p.once("exit", code => reject(new Error(`lockstep child exited ${code}`)));
      p.send(msg);
    });
    await Promise.all(procs.map(p => new Promise(resolve => p.once("message", resolve))));
    const driver = new Driver(SEED);
    const random = new CountingRandom(7);
    const ref = new InMemoryJobStore({ clock: driver.clock, random: random.next });
    const kinds = new Map<string, number>();
    for (let i = 0; i < 600; i++) {
      const call: Call = driver.next();
      const countBefore = random.count;
      const expected = perform(ref, call);
      const got = await ask(procs[i % 2], { call, now: driver.clock.now(), count: countBefore });
      assert.deepEqual(got.result, expected, `call ${i} (${JSON.stringify(call)}) in process ${i % 2}`);
      assert.equal(got.count, random.count, `call ${i}: random draws`);
      driver.observe(call, expected);
      const kind = call.m === "apply" ? (call.event as { kind: string }).kind : call.m;
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
      if (i % 25 === 24) {
        const other = await ask(procs[(i + 1) % 2], { snapshot: true, now: driver.clock.now(), count: random.count });
        assert.deepEqual(other.result, snapshot(ref), `state after call ${i}, read by the other process`);
      }
    }
    for (const p of procs) { p.send({ exit: true }); await exited(p); }
    // The stream exercised every kind of call.
    for (const k of ["enqueue", "claim", "heartbeat", "failure", "result_commit", "admit", "cancel", "retry", "replace", "published", "deferred", "interrupted", "sweep", "restart"]) {
      assert.ok((kinds.get(k) ?? 0) > 0, `no ${k} call`);
    }
    const reread = openChecked(path, driver.clock.now());
    assert.deepEqual(snapshot(reread), snapshot(ref));
    reread.close();
  });
});

describe("concurrent claims from independent processes", () => {
  test("4 claimers and a canceller on 240 jobs: no job claimed twice, every job ends once, histories consistent", async () => {
    const path = dbPath();
    const setup = new SqliteJobStore({ path, clock: systemClock });
    const ids: string[] = [];
    for (let n = 0; n < 240; n++) ids.push(setup.enqueue(keyOf(n)).job.id);
    setup.close();
    const toCancel = ids.filter((_, i) => i % 3 === 0).reverse();
    // Every process opens its connection, then all start together when the go file appears.
    const go = join(dir, `go-${fileN}`);
    const claimers = [0, 1, 2, 3].map(i => start("claimer", { path, runner: `runner-${i}`, server: SERVER, go }));
    const canceller = start("canceller", { path, ids: toCancel, go });
    await Promise.all([...claimers, canceller].map(c => c.waitFor(l => l === "ready")));
    writeFileSync(go, "");
    const reports = await Promise.all(claimers.map(async c => JSON.parse((await c.finished()).at(-1)!) as { claimed: string[]; outcomes: Record<string, string>; started: number; ended: number; idle: number; first?: number; last?: number }));
    await canceller.finished();

    const claimedBy = new Map<string, number>();
    for (const r of reports) for (const id of r.claimed) claimedBy.set(id, (claimedBy.get(id) ?? 0) + 1);
    assert.deepEqual([...claimedBy.values()].filter(n => n > 1), [], "a job was claimed twice");
    const t0 = Math.min(...reports.map(r => r.started));
    const spread = JSON.stringify(reports.map(r => ({ n: r.claimed.length, start: r.started - t0, end: r.ended - t0, idle: r.idle, first: r.first, last: r.last })));
    assert.ok(reports.filter(r => r.claimed.length > 0).length >= 2, `at least two processes claimed jobs: ${spread}`);

    const store = openChecked(path, Date.now());
    for (const id of ids) {
      const job = store.get(id)!;
      const history = store.history(id);
      const attempts = store.attempts(id);
      // One cycle; each job ended exactly once.
      assert.ok(job.state === "succeeded" || job.state === "cancelled", `job ${id} ended ${job.state}`);
      assert.equal(job.cycle, 1);
      assert.equal(job.claims, claimedBy.get(id) ?? 0, `job ${id}: claims`);
      assert.equal(attempts.length, job.claims, `job ${id}: attempt records`);
      assert.equal(history.filter(h => h.row === "T3").length, job.claims, `job ${id}: T3 rows`);
      // The history is one chain: each row starts where the previous ended, at non-decreasing times.
      for (let i = 1; i < history.length; i++) {
        assert.equal(history[i].from, history[i - 1].to, `job ${id}: history ${history.map(h => h.row).join(",")}`);
        assert.ok(history[i].at >= history[i - 1].at, `job ${id}: time went back`);
      }
      assert.equal(history.at(-1)!.to, job.state);
      if (job.state === "succeeded") assert.deepEqual(history.map(h => h.row), ["T1", "T3", "T4", "T6", "T11"]);
      if (job.state === "cancelled") assert.ok(toCancel.includes(id), `job ${id} cancelled without a request`);
    }
    store.close();
  });
});

describe("opening while another process holds the file", () => {
  // Seen on Linux: a store opened while other processes were opening the same file failed at once
  // with "database is locked", because the first statement ran before the busy timeout was set.
  test("a store and a backup wait for the lock (the busy timeout applies from the first statement)", async () => {
    const path = dbPath();
    const setup = new SqliteJobStore({ path, clock: new FakeClock(T0) });
    setup.enqueue(keyOf(1));
    setup.close();
    for (const open of [
      () => { const s = new SqliteJobStore({ path, clock: new FakeClock(T0), busyTimeoutMs: 20_000 }); const n = s.list().length; s.close(); return n; },
      () => backupJobStore(path, join(dir, `held-${++fileN}.db`), { busyTimeoutMs: 20_000 }).jobs,
    ]) {
      const holder = start("exclusive", { path, ms: 400 });
      await holder.waitFor(l => l === "locked");
      const started = Date.now();
      assert.equal(open(), 1);
      assert.ok(Date.now() - started >= 200, "it waited for the holder");
      await holder.finished();
    }
  });

  test("past the busy timeout, opening fails with the busy error, and nothing is changed", async () => {
    const path = dbPath();
    new SqliteJobStore({ path, clock: new FakeClock(T0) }).close();
    const holder = start("exclusive", { path, ms: 1500 });
    await holder.waitFor(l => l === "locked");
    const started = Date.now();
    assert.throws(() => new SqliteJobStore({ path, clock: new FakeClock(T0), busyTimeoutMs: 300 }), /database is locked/);
    assert.ok(Date.now() - started >= 250, "it waited for the busy timeout before failing");
    await holder.finished();
    openChecked(path, T0).close();
  });
});

describe("a process killed inside a transaction", () => {
  test("killed in the claim transaction after rule E wrote an expiry: nothing of it remains; the waiting process goes on", async () => {
    const path = dbPath();
    const clock = new FakeClock(T0);
    const s = new SqliteJobStore({ path, clock });
    s.enqueue(keyOf(0));
    s.enqueue(keyOf(1));
    s.claim({ id: "runner-a", servers: [SERVER], processorVersion: "1" }, { lockExists: () => false });
    const before = snapshot(s);
    s.close();
    const later = T0 + 120_000;
    const holder = start("hold", { path, now: later, server: SERVER });
    await holder.waitFor(l => l === "inside");
    // The holder has written job 1's expiry (T9) and holds the write lock; a second process waits for it.
    const waiter = start("sweep", { path, now: later });
    await waiter.waitFor(l => l === "ready");
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(waiter.lines.length, 1, "the sweep waited for the write lock");
    await kill(holder.child);
    const out = JSON.parse((await waiter.finished()).at(-1)!) as { changed: number; state: ReturnType<typeof snapshot> };
    assert.equal(out.changed, 1, "the expiry was not committed by the killed process, so the sweep wrote it");
    const store = openChecked(path, later);
    assert.deepEqual(store.history("1").map(h => h.row), ["T1", "T3", "T9"]);
    assert.deepEqual(store.history("2").map(h => h.row), ["T1"], "no deferral or claim of job 2 survived");
    assert.deepEqual(snapshot(store).slice(1), before.slice(1));
    store.close();
  });

  test("killed inside a migration: the schema stays at the previous version, nothing of the migration remains", async () => {
    const path = dbPath();
    new SqliteJobStore({ path, clock: new FakeClock(T0) }).close();
    const child = start("migrate-block", { path });
    await child.waitFor(l => l === "inside");
    await kill(child.child);
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(path);
    assert.equal(inspectSchema(db)!.length, MIGRATIONS.length);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'extra'").get()!.n, 0);
    assert.deepEqual(db.prepare("PRAGMA integrity_check").all().map(r => (r as { integrity_check: string }).integrity_check), ["ok"]);
    db.close();
    openChecked(path, T0).close();
  });
});

describe("processes killed at random points of a stream of calls", () => {
  test(`${KILLS} kills: the file holds the state after the last acknowledged call or the one in flight, never a partial one`, async () => {
    const COUNT = 5000;
    const outcomes = { inFlightCommitted: 0, inFlightAbsent: 0, either: 0, restartPartial: 0 };
    for (let k = 0; k < KILLS; k++) {
      const path = dbPath();
      const seed = 1000 + k;
      const child = start("stream", { path, seed, randomSeed: k, count: COUNT });
      await child.waitFor(l => l === "open");
      // Let it run for a while, then kill it wherever it is.
      await new Promise(resolve => setTimeout(resolve, 30 + ((k * 7919) % 800)));
      await kill(child.child);
      const acks = child.lines.filter(l => l.startsWith("ack ")).map(l => Number(l.slice(4)));
      const last = acks.length ? acks.at(-1)! : -1;
      assert.ok(last < COUNT - 1, `kill ${k}: the stream finished before the kill; lengthen it`);
      // Candidates: calls 0..last committed, and call last+1 either committed or not.
      const candidates = [last + 1, last + 2].map(n => reference(seed, n, k));
      // A restart in flight is several transactions (R0, then one per R2 completion, F044): a kill
      // between them leaves R0 and the first j completions committed, for each j.
      const inFlight = candidates[1].calls.at(-1)!;
      const restarted = candidates[1].results.at(-1) as { outcome?: { kind: string; recoveries?: unknown[] } };
      const partials = inFlight.m === "restart" && restarted.outcome?.kind === "started"
        ? restarted.outcome.recoveries!.map((_, j) => reference(seed, last + 1, k, j))
        : [];
      const store = openChecked(path, candidates[1].clock.now());
      const got = snapshot(store);
      store.close();
      // Both candidates are read at the later time, so rule E projects alike.
      const matches = [...candidates, ...partials].map(c => {
        try {
          assert.deepEqual(got, snapshotAt(c.store, candidates[1].clock.now()));
          return true;
        } catch {
          return false;
        }
      });
      if (!matches.some(Boolean)) {
        // Diagnostics only: which nearby prefix, if any, the file does hold.
        const near = [];
        for (let n = Math.max(0, last - 3); n <= last + 8; n++) {
          const c = reference(seed, n, k);
          const at = Math.max(c.clock.now(), candidates[1].clock.now());
          const copy = openChecked(path, at);
          const same = JSON.stringify(snapshot(copy)) === JSON.stringify(snapshotAt(c.store, at));
          copy.close();
          if (same) near.push(n);
        }
        assert.fail(`kill ${k} after ack ${last}: the file matches neither ${last + 1} nor ${last + 2} calls (in flight: ${inFlight.m}, ${partials.length} partial states); nearby prefixes it matches: [${near}]`);
      }
      if (matches.slice(2).some(Boolean) && !matches[0] && !matches[1]) outcomes.restartPartial += 1;
      else if (matches[0] && matches[1]) outcomes.either += 1;
      else if (matches[1]) outcomes.inFlightCommitted += 1;
      else outcomes.inFlightAbsent += 1;
    }
    console.log(`# random kills: ${JSON.stringify(outcomes)}`);
  });
});

/** A snapshot of `store` as read at time `now` (rule E projected at `now`). */
function snapshotAt(store: { list(): unknown; clock: unknown } & Parameters<typeof snapshot>[0], now: number) {
  const clock = store.clock as FakeClock;
  if (clock.now() < now) clock.set(now);
  return snapshot(store);
}

