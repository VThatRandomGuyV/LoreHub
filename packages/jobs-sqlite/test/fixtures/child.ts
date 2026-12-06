/**
 * A child process for the multi-process and crash tests (not a test file itself):
 * `node --experimental-strip-types child.ts <mode> <json args>`. Each mode opens its own
 * connection to the database file named in its arguments.
 *
 * Output lines go to stdout with synchronous writes, so a line seen by the parent was written
 * before the process went on (the crash tests rely on it).
 */
import { existsSync, writeSync } from "node:fs";
import { FakeClock, systemClock, type Clock, type JobKey } from "@lorehub/jobs";
import { MIGRATIONS, SqliteJobStore } from "@lorehub/jobs-sqlite";
import { loadSqlite, migrateWith } from "@lorehub/jobs-sqlite/testing";
import { CountingRandom, Driver, T0, perform, snapshot, type Call } from "./ops.ts";

const [mode, raw] = process.argv.slice(2);
const args = JSON.parse(raw ?? "{}") as Record<string, unknown>;
const say = (line: string) => writeSync(1, `${line}\n`);
/** Blocks this thread for good: the parent kills the process here. */
const blockForever = (): never => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  throw new Error("unreachable");
};
/** Says "ready", then waits until the parent creates the go file (so that the processes start together). */
const waitForGo = () => {
  say("ready");
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(String(args.go))) Atomics.wait(sleep, 0, 0, 2);
};
/**
 * A pause of about 1 ms before each call, as a real runner or the API has between requests. SQLite's
 * locks are not fair: a process that loops on short write transactions re-takes the lock at once,
 * while a waiting process backs off (1, 2, 5, 10 ms …), so without a pause one claimer could do all
 * the work and the test would not exercise interleaving (seen on Linux).
 */
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
const open = (clock: Clock, random?: (n: number) => Uint8Array) =>
  new SqliteJobStore({ path: String(args.path), clock, random, busyTimeoutMs: Number(args.busyMs ?? 30_000) });

switch (mode) {
  /** Executes calls sent by the parent, on the parent's clock and random counter. */
  case "lockstep": {
    const clock = new FakeClock(T0);
    const random = new CountingRandom(Number(args.randomSeed));
    const store = open(clock, random.next);
    process.on("message", (msg: { call?: Call; now: number; count: number; snapshot?: boolean; exit?: boolean }) => {
      if (msg.exit) {
        store.close();
        process.disconnect();
        return;
      }
      clock.set(msg.now);
      random.count = msg.count;
      const result = msg.snapshot ? snapshot(store) : perform(store, msg.call!);
      process.send!({ result, count: random.count });
    });
    process.send!({ ready: true });
    break;
  }

  /** Runs the driver's stream of `count` calls; "ack <i>" after call i has returned. */
  case "stream": {
    const driver = new Driver(Number(args.seed));
    const random = new CountingRandom(Number(args.randomSeed));
    const store = open(driver.clock, random.next);
    say("open");
    for (let i = 0; i < Number(args.count); i++) {
      const call = driver.next();
      driver.observe(call, perform(store, call));
      say(`ack ${i}`);
    }
    store.close();
    say("done");
    break;
  }

  /** A claim that blocks inside its transaction, after rule E has written an expiry (not committed). */
  case "hold": {
    const store = open(new FakeClock(Number(args.now)));
    store.claim({ id: "runner-hold", servers: [String(args.server)], processorVersion: "1" }, {
      lockExists: () => {
        say("inside");
        return blockForever();
      },
    });
    break;
  }

  /** Waits for the write lock (held by "hold") and sweeps. */
  case "sweep": {
    const store = open(new FakeClock(Number(args.now)));
    say("ready");
    const changed = store.sweep();
    say(JSON.stringify({ changed, state: snapshot(store) }));
    store.close();
    break;
  }

  /** Claims and completes jobs until none is left; real clock and randomness. */
  case "claimer": {
    const store = open(systemClock);
    const runner = { id: String(args.runner), servers: [String(args.server)], processorVersion: "1" };
    waitForGo();
    const started = Date.now();
    const claimed: string[] = [];
    const outcomes: Record<string, string> = {};
    const times: number[] = [];
    let idle = 0;
    for (;;) {
      pause();
      const c = store.claim(runner, { lockExists: () => false });
      if (!c) {
        // Every job here is due at once, so a queued job left means another claim is in progress elsewhere.
        if (store.list().some(j => j.state === "queued") && ++idle < 1000) continue;
        break;
      }
      claimed.push(c.job.id);
      times.push(Date.now() - started);
      const id = c.job.id;
      const call = { runnerId: runner.id, token: c.token };
      pause();
      const hb = store.apply(id, { kind: "heartbeat", ...call });
      if (hb.answer?.status === 410) { outcomes[id] = "cancelled_at_heartbeat"; continue; }
      const key = c.job.key;
      pause();
      const commit = store.apply(id, {
        kind: "result_commit", ...call, digest: "d".repeat(64),
        verdict: { kind: "valid", computedDigest: "d".repeat(64), envelope: { key: { server: key.server, repositoryId: key.repositoryId, revision: key.revision, processorVersion: key.processorVersion }, generation: c.job.attempt!.generation, baseline: key.baseline } },
      });
      if (commit.answer?.status === 410) { outcomes[id] = "cancelled_at_commit"; continue; }
      if (commit.row !== "T6") throw new Error(`commit of ${id} gave ${commit.row}`);
      pause();
      store.apply(id, { kind: "published", generation: c.job.attempt!.generation });
      outcomes[id] = "published";
    }
    say(JSON.stringify({ claimed, outcomes, started, ended: Date.now(), idle, first: times[0], last: times.at(-1) }));
    store.close();
    break;
  }

  /** Cancels the given jobs, one transaction each. */
  case "canceller": {
    const store = open(systemClock);
    waitForGo();
    const answers: Record<string, string> = {};
    for (const id of args.ids as string[]) {
      pause();
      const r = store.apply(id, { kind: "cancel" });
      answers[id] = `${r.row}:${r.answer?.status}`;
    }
    say(JSON.stringify(answers));
    store.close();
    break;
  }

  /** Writes continuously (enqueue, claim, complete) until killed; for the online backup test. */
  case "writer": {
    const store = open(systemClock);
    const runner = { id: "runner-w", servers: [String(args.server)], processorVersion: "1" };
    say("open");
    for (let n = 0; ; n++) {
      const key: JobKey = { server: String(args.server), repositoryId: "b".repeat(32), revision: n.toString(16).padStart(64, "0"), baseline: "root", processorVersion: "1" };
      store.enqueue(key);
      const c = store.claim(runner, { lockExists: () => false });
      if (c) store.apply(c.job.id, { kind: "failure", runnerId: runner.id, token: c.token, code: "identity_mismatch" });
      if (n % 50 === 0) say(`wrote ${n}`);
    }
  }

  /** Migration 2 blocks inside its transaction, after creating a table and inserting a row. */
  case "migrate-block": {
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(String(args.path));
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    db.function("lorehub_test_block", () => {
      say("inside");
      return blockForever();
    });
    migrateWith(db, [...MIGRATIONS, { version: MIGRATIONS.length + 1, name: "blocks", sql: "CREATE TABLE extra (x INTEGER) STRICT; INSERT INTO extra VALUES (1); SELECT lorehub_test_block();" }]);
    break;
  }

  /**
   * One side of a controlled race (F049), round after round: "prepare" opens the store on the
   * round's file and time with this racer's random source; "go" spins until the given time (epoch
   * milliseconds, fractional: `performance.timeOrigin + performance.now()`, so that both racers
   * start within a fraction of a millisecond of what the parent chose), performs the call, closes
   * the store and reports the result and when the call ran.
   */
  case "racer": {
    let store: SqliteJobStore | null = null;
    let call: Call | null = null;
    process.on("message", (msg: { prepare?: { path: string; now: number; seed: number; call: Call }; go?: number; exit?: boolean }) => {
      if (msg.exit) {
        process.disconnect();
        return;
      }
      if (msg.prepare) {
        const random = new CountingRandom(msg.prepare.seed);
        store = new SqliteJobStore({ path: msg.prepare.path, clock: new FakeClock(msg.prepare.now), random: random.next, busyTimeoutMs: 30_000 });
        call = msg.prepare.call;
        process.send!({ ready: true });
        return;
      }
      if (msg.go !== undefined) {
        while (performance.timeOrigin + performance.now() < msg.go) { /* spin */ }
        const started = performance.timeOrigin + performance.now();
        const result = perform(store!, call!);
        const ended = performance.timeOrigin + performance.now();
        store!.close();
        store = null;
        process.send!({ result, started, ended });
      }
    });
    process.send!({ ready: true });
    break;
  }

  /** Holds the file exclusively (no other connection can even read it) for `ms`, then closes. */
  case "exclusive": {
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(String(args.path));
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    db.exec("BEGIN EXCLUSIVE");
    db.prepare("SELECT count(*) AS n FROM jobs").get();
    db.exec("COMMIT");
    say("locked");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(args.ms));
    db.close();
    break;
  }

  default:
    throw new Error(`unknown mode ${mode}`);
}
