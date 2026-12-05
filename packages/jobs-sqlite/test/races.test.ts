/**
 * A33.9 under competing transactions (F049): two processes make conflicting calls on one database
 * file at the same instant, and the outcome must be one of the two serial orders.
 *
 * Each round builds the scenario's state in a fresh file, then two long-lived racer processes
 * open it, wait for the same instant and make their call. B's start is staggered by -0.5 to
 * +0.5 ms around A's, and the two processes swap roles every round, so that each order wins
 * some rounds (on the first runs without this, the same process won every round). The observed answers and the
 * file's final state (every job, its history and attempt records) must equal those of the
 * in-memory reference store running the same calls in the order A, B or in the order B, A. No
 * general linearizability checker is needed: each round is two calls, so there are exactly two
 * serializations.
 *
 * Each scenario also runs once in each forced order (B starts only after A has answered, then
 * the reverse), which shows that both references are reachable through the real processes.
 * How often each order won, and in how many rounds the two calls overlapped in time, is printed;
 * across the file, each order must have won at least once and some rounds must have overlapped.
 * `JOBS_SQLITE_RACE_ROUNDS` sets the rounds per scenario (default 20).
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { FakeClock, InMemoryJobStore, LEASE_MS, type Claimed, type EnqueueResult } from "@lorehub/jobs";
import { SqliteJobStore } from "@lorehub/jobs-sqlite";
import { connectionOf } from "@lorehub/jobs-sqlite/testing";
import { CountingRandom, RUNNERS, SERVER, T0, keyOf, perform, snapshot, type Call } from "./fixtures/ops.ts";

const HERE = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const CHILD = join(HERE, "fixtures", "child.ts");
const EXEC_ARGV = ["--experimental-strip-types", "--no-warnings"];
const ROUNDS = Number(process.env.JOBS_SQLITE_RACE_ROUNDS ?? 20);
const SETUP_SEED = 1;
const SEEDS = { A: 101, B: 202 } as const;
const D1 = "d".repeat(64);
const D2 = "e".repeat(64);
/** Past the lease and any backoff of a lost attempt, so the job can be claimed again. */
const RECLAIM_AT = T0 + LEASE_MS + 200_000;
/** B's start relative to A's, in ms, cycled through the rounds. */
const STAGGER = [0, 0.25, -0.25, 0.5, -0.5, 0.1, -0.1];
const now = () => performance.timeOrigin + performance.now();

type Run = (call: Call, at?: number) => unknown;
interface Scenario {
  name: string;
  /** Builds the state (with `run`, which may move the clock first) and returns the two racing calls. */
  setup(run: Run): [Call, Call];
  /** The time of the race. */
  now: number;
}

const claim = (runner: 0 | 1): Call => ({ m: "claim", runner: RUNNERS[runner], locked: false });
const cancel = (id: string): Call => ({ m: "apply", id, event: { kind: "cancel" } });
const heartbeat = (c: Claimed): Call => ({ m: "apply", id: c.job.id, event: { kind: "heartbeat", runnerId: c.job.attempt!.runnerId, token: c.token } });
const commit = (c: Claimed, digest = D1): Call => ({
  m: "apply", id: c.job.id, event: {
    kind: "result_commit", runnerId: c.job.attempt!.runnerId, token: c.token, digest,
    verdict: {
      kind: "valid", computedDigest: digest,
      envelope: { key: { server: SERVER, repositoryId: c.job.key.repositoryId, revision: c.job.key.revision, processorVersion: c.job.key.processorVersion }, generation: c.job.attempt!.generation, baseline: c.job.key.baseline },
    },
  },
});
const admit = (c: Claimed): Call => ({ m: "admit", id: c.job.id, offer: { runnerId: c.job.attempt!.runnerId, token: c.token, digest: D1, reserved: false } });
const enqueued = (run: Run, n: number) => (run({ m: "enqueue", key: keyOf(n) }) as EnqueueResult).job.id;
const claimed = (run: Run, runner: 0 | 1, at?: number) => {
  const c = run(claim(runner), at) as Claimed | null;
  if (!c?.token) throw new Error(`setup: the claim failed: ${JSON.stringify(c)}`);
  return c;
};

const SCENARIOS: Scenario[] = [
  { name: "cancel vs result commit (running job)", now: T0 + 1000, setup: run => { const id = enqueued(run, 0); const c = claimed(run, 0); return [cancel(id), commit(c)]; } },
  { name: "the same result committed twice (same digest)", now: T0 + 1000, setup: run => { enqueued(run, 0); const c = claimed(run, 0); return [commit(c), commit(c)]; } },
  { name: "two results with different digests for one attempt", now: T0 + 1000, setup: run => { enqueued(run, 0); const c = claimed(run, 0); return [commit(c, D1), commit(c, D2)]; } },
  { name: "heartbeat vs cancel", now: T0 + 1000, setup: run => { const id = enqueued(run, 0); const c = claimed(run, 0); return [heartbeat(c), cancel(id)]; } },
  { name: "claim vs cancel (queued job)", now: T0 + 1000, setup: run => { const id = enqueued(run, 0); return [claim(0), cancel(id)]; } },
  { name: "two runners claim the only job", now: T0 + 1000, setup: run => { enqueued(run, 0); return [claim(0), claim(1)]; } },
  { name: "the same key enqueued twice", now: T0 + 1000, setup: () => [{ m: "enqueue", key: keyOf(0) }, { m: "enqueue", key: keyOf(0) }] },
  { name: "two keys enqueued (which gets which id)", now: T0 + 1000, setup: run => { enqueued(run, 0); return [{ m: "enqueue", key: keyOf(1) }, { m: "enqueue", key: keyOf(2) }]; } },
  { name: "stale token: the old runner's result vs the reclaim after expiry", now: RECLAIM_AT, setup: run => { enqueued(run, 0); const old = claimed(run, 0); return [claim(1), commit(old)]; } },
  { name: "stale vs current token after a reclaim: both runners commit", now: RECLAIM_AT + 1000, setup: run => { enqueued(run, 0); const old = claimed(run, 0); const now = claimed(run, 1, RECLAIM_AT); return [commit(old), commit(now)]; } },
  { name: "expiry boundary: heartbeat vs sweep at leaseExpiresAt", now: T0 + LEASE_MS, setup: run => { enqueued(run, 0); const c = claimed(run, 0); return [heartbeat(c), { m: "sweep" }]; } },
  { name: "expiry boundary: heartbeat vs another runner's claim 1 ms before expiry", now: T0 + LEASE_MS - 1, setup: run => { enqueued(run, 0); const c = claimed(run, 0); return [heartbeat(c), claim(1)]; } },
  { name: "expiry boundary: result commit vs another runner's claim at leaseExpiresAt", now: T0 + LEASE_MS, setup: run => { enqueued(run, 0); const c = claimed(run, 0); return [commit(c), claim(1)]; } },
  { name: "admission (read-only) vs cancel", now: T0 + 1000, setup: run => { const id = enqueued(run, 0); const c = claimed(run, 0); return [admit(c), cancel(id)]; } },
];

interface Outcome { a: unknown; b: unknown; state: unknown }

/** The scenario on the in-memory store, the racing calls in `order`, each with its racer's random source. */
function reference(sc: Scenario, order: "AB" | "BA"): Outcome {
  const clock = new FakeClock(T0);
  const sources = { setup: new CountingRandom(SETUP_SEED), A: new CountingRandom(SEEDS.A), B: new CountingRandom(SEEDS.B) };
  let current: CountingRandom = sources.setup;
  const store = new InMemoryJobStore({ clock, random: n => current.next(n) });
  const calls = sc.setup((call, at) => { if (at !== undefined) clock.set(at); return perform(store, call); });
  clock.set(sc.now);
  const out: Record<"A" | "B", unknown> = { A: undefined, B: undefined };
  for (const who of order === "AB" ? (["A", "B"] as const) : (["B", "A"] as const)) {
    current = sources[who];
    out[who] = perform(store, calls[who === "A" ? 0 : 1]);
  }
  return { a: out.A, b: out.B, state: snapshot(store) };
}

let dir: string;
let n = 0;
const racers: ChildProcess[] = [];
const closed = new WeakMap<ChildProcess, Promise<void>>();

function ask<T>(p: ChildProcess, msg: object): Promise<T> {
  return new Promise((resolve, reject) => {
    const onExit = (code: number | null) => reject(new Error(`racer exited ${code}`));
    p.once("exit", onExit);
    p.once("message", m => { p.off("exit", onExit); resolve(m as T); });
    p.send(msg);
  });
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "lorehub-jobs-races-"));
  for (let i = 0; i < 2; i++) {
    const p = fork(CHILD, ["racer", "{}"], { execArgv: EXEC_ARGV, serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"] });
    closed.set(p, new Promise(resolve => p.once("close", () => resolve())));
    racers.push(p);
  }
  await Promise.all(racers.map(p => new Promise(resolve => p.once("message", resolve))));
});
after(async () => {
  for (const p of racers) if (p.connected) p.send({ exit: true });
  await Promise.all(racers.map(p => closed.get(p)));
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Builds the scenario's state in a new file; returns the file and the racing calls. */
function prepareFile(sc: Scenario): { path: string; calls: [Call, Call] } {
  const path = join(dir, `race-${++n}.db`);
  const clock = new FakeClock(T0);
  const random = new CountingRandom(SETUP_SEED);
  const store = new SqliteJobStore({ path, clock, random: random.next });
  const calls = sc.setup((call, at) => { if (at !== undefined) clock.set(at); return perform(store, call); });
  store.close();
  return { path, calls };
}

/** The file's state after the round, read at the race's time, after an integrity check. */
function readFile(path: string, now: number): unknown {
  const store = new SqliteJobStore({ path, clock: new FakeClock(now) });
  try {
    const db = connectionOf(store);
    assert.deepEqual(db.prepare("PRAGMA integrity_check").all().map(r => (r as { integrity_check: string }).integrity_check), ["ok"]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    return snapshot(store);
  } finally {
    store.close();
  }
}

type Report = { result: unknown; started: number; ended: number };

/** One round: both racers start together ("race"), or one after the other ("AB", "BA"). */
async function round(sc: Scenario, mode: "race" | "AB" | "BA", i = 0): Promise<{ observed: Outcome; overlapped: boolean }> {
  const { path, calls } = prepareFile(sc);
  const [A, B] = i % 2 === 0 ? racers : [racers[1], racers[0]];
  await Promise.all([
    ask(A, { prepare: { path, now: sc.now, seed: SEEDS.A, call: calls[0] } }),
    ask(B, { prepare: { path, now: sc.now, seed: SEEDS.B, call: calls[1] } }),
  ]);
  let ra: Report;
  let rb: Report;
  if (mode === "race") {
    const go = now() + 15;
    [ra, rb] = await Promise.all([ask<Report>(A, { go }), ask<Report>(B, { go: go + STAGGER[i % STAGGER.length] })]);
  } else if (mode === "AB") {
    ra = await ask<Report>(A, { go: 0 });
    rb = await ask<Report>(B, { go: 0 });
  } else {
    rb = await ask<Report>(B, { go: 0 });
    ra = await ask<Report>(A, { go: 0 });
  }
  const observed = { a: ra.result, b: rb.result, state: readFile(path, sc.now) };
  return { observed, overlapped: Math.max(ra.started, rb.started) < Math.min(ra.ended, rb.ended) };
}

describe("A33.9 under competing transactions: two processes, one file, the outcome of one serial order", () => {
  const totals = { rounds: 0, overlapped: 0, AB: 0, BA: 0 };
  for (const sc of SCENARIOS) {
    test(sc.name, async () => {
      const refs = { AB: reference(sc, "AB"), BA: reference(sc, "BA") };
      const commutes = isDeepStrictEqual(refs.AB, refs.BA);
      for (const order of ["AB", "BA"] as const) {
        const { observed } = await round(sc, order);
        assert.deepEqual(observed, refs[order], `forced order ${order}`);
      }
      const won = { AB: 0, BA: 0, either: 0 };
      let overlapped = 0;
      for (let i = 0; i < ROUNDS; i++) {
        const r = await round(sc, "race", i);
        const ab = isDeepStrictEqual(r.observed, refs.AB);
        const ba = isDeepStrictEqual(r.observed, refs.BA);
        if (!ab && !ba) {
          assert.fail(`round ${i}: the outcome is neither serial order.\nobserved: ${JSON.stringify(r.observed)}\nA then B: ${JSON.stringify(refs.AB)}\nB then A: ${JSON.stringify(refs.BA)}`);
        }
        if (ab && ba) won.either += 1;
        else if (ab) won.AB += 1;
        else won.BA += 1;
        if (r.overlapped) overlapped += 1;
      }
      totals.rounds += ROUNDS;
      totals.overlapped += overlapped;
      totals.AB += won.AB;
      totals.BA += won.BA;
      console.log(`# ${sc.name}: ${commutes ? "orders give the same outcome" : "orders differ"}; won ${JSON.stringify(won)}; calls overlapped in ${overlapped}/${ROUNDS} rounds`);
    });
  }

  test("the races were real: calls overlapped in time, and each order won some rounds", () => {
    console.log(`# races: calls overlapped in ${totals.overlapped}/${totals.rounds} rounds; A first won ${totals.AB}, B first won ${totals.BA} (where the orders differ)`);
    assert.ok(totals.overlapped > 0, "no round had both calls in flight at once");
    assert.ok(totals.AB > 0 && totals.BA > 0, "one order never won a contested round");
  });
});
