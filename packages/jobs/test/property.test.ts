/**
 * A33.2 (invariants over random interleavings) and A33.3 (determinism with and without sweeps).
 *
 * Each sequence is a list of abstract operations generated from a seed (claim, heartbeat,
 * result admission (read-only) and commit, failure, cancel, retry, replace, publication
 * outcomes, restart (R1, R0, then R2 plans completed, or a crash before their completion),
 * sweep, clock advances that land on, just before and after lease expiries). They run
 * against the in-memory store with a fake clock. The checks use facts taken from the answers
 * (the lease each answer granted, cancels the API accepted, the latest token issued), not the
 * implementation's own view, so a wrong transition is caught by a disagreement.
 *
 * The store is the one the harness selects (harness.ts). When it is not the in-memory store, every
 * A33.2 sequence is also run on the in-memory store and the two traces (every answer, and each
 * job's final state, history and attempt records) must be equal.
 *
 * A failure names the seed; `JOBS_PROPERTY_SEED=<n>` replays one sequence.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  FakeClock, InvalidTransitionError, JOB_STATES, LIMITS, MAX_CLAIMS_PER_CYCLE, isCurrent, isTerminal,
  type Answer, type AttemptRecord, type HistoryEntry, type Job, type JobKey, type PublicationObservation, type RunnerInfo, type TransitionResult,
} from "../src/index.ts";
import { DIGEST, DIGEST2, GEN3, KEY, SEC, T0, validVerdict } from "./helpers.ts";
import { harness, memoryHarness, type StoreHarness } from "./harness.ts";

const SEQUENCES = Number(process.env.JOBS_PROPERTY_SEQUENCES ?? 10_000);
const DETERMINISM_SEQUENCES = Number(process.env.JOBS_DETERMINISM_SEQUENCES ?? 3_000);
const STEPS = 60;
const RUNNERS: RunnerInfo[] = [
  { id: "runner-a", servers: [KEY.server], processorVersion: "1" },
  { id: "runner-b", servers: [KEY.server], processorVersion: "1" },
];
const RUNNER_CODES = ["lore_unavailable", "lore_error", "timeout", "worker_crashed", "internal_error", "operator_required", "identity_mismatch", "report_too_large"];
const BAD_CODES = ["lost", "store_locked", "nonsense"];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Op =
  | { t: "advance"; mode: "small" | "expiry" | "before_expiry" | "after_expiry" | "available" | "large"; pick: number; ms: number }
  | { t: "claim"; runner: number; locked: boolean[] }
  | { t: "call"; call: "heartbeat" | "failure" | "offer" | "commit"; job: number; pick: number; wrongRunner: boolean; forged: boolean; code: string; reserved: boolean; verdict: "valid" | "refused" | "wrong_generation" | "wrong_digest"; otherDigest: boolean }
  | { t: "admin"; what: "cancel" | "retry" | "replace"; job: number; currentGeneration: string | null }
  | { t: "publication"; job: number; outcome: "published" | "kept" | "store_locked" | "store_busy" | "refused" | "interrupted" }
  | { t: "restart"; report: ("missing" | "g" | "other" | "invalid")[]; lock: ("missing" | "g" | "other" | "unreadable" | "live")[]; crash: boolean }
  | { t: "sweep" };

function generate(seed: number): { jobs: number; ops: Op[] } {
  const r = mulberry32(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const jobs = 1 + Math.floor(r() * 3);
  const ops: Op[] = [];
  for (let i = 0; i < STEPS; i++) {
    const x = r();
    const job = Math.floor(r() * jobs);
    if (x < 0.18) ops.push({ t: "advance", mode: pick(["small", "small", "expiry", "before_expiry", "after_expiry", "available", "large"] as const), pick: r(), ms: 1 + Math.floor(r() * 20 * SEC) });
    else if (x < 0.34) ops.push({ t: "claim", runner: Math.floor(r() * 2), locked: Array.from({ length: jobs }, () => r() < 0.2) });
    else if (x < 0.66) {
      ops.push({
        t: "call", call: pick(["heartbeat", "heartbeat", "failure", "offer", "commit", "commit"] as const), job, pick: r(),
        wrongRunner: r() < 0.08, forged: r() < 0.08, code: r() < 0.9 ? pick(RUNNER_CODES) : pick(BAD_CODES), reserved: r() < 0.2,
        verdict: pick(["valid", "valid", "valid", "refused", "wrong_generation", "wrong_digest"] as const), otherDigest: r() < 0.15,
      });
    } else if (x < 0.78) ops.push({ t: "admin", what: pick(["cancel", "retry", "replace"] as const), job, currentGeneration: r() < 0.5 ? null : GEN3 });
    else if (x < 0.92) ops.push({ t: "publication", job, outcome: pick(["published", "kept", "store_locked", "store_locked", "store_busy", "refused", "interrupted", "interrupted"] as const) });
    else if (x < 0.95) {
      ops.push({
        t: "restart",
        report: Array.from({ length: jobs }, () => pick(["missing", "g", "other", "invalid"] as const)),
        lock: Array.from({ length: jobs }, () => pick(["missing", "g", "g", "other", "unreadable", "live"] as const)),
        crash: r() < 0.3,
      });
    } else ops.push({ t: "sweep" });
  }
  return { jobs, ops };
}

/** What the answers have told the test about one issued token. */
interface Issued { token: string; runnerId: string; jobIndex: number; cycle: number; generation: string; lease: number; digest: string }
interface Model {
  ids: string[];
  issued: Issued[][];
  latest: (Issued | null)[];
  /** The cycle in which the API accepted a cancel (T19 or T20), per job. */
  cancelCycle: (number | null)[];
  maxClaims: number;
}

interface Trace { answers: (Answer | null | string)[]; final: { job: Job; history: readonly HistoryEntry[]; attempts: readonly AttemptRecord[] }[] }

function keyOf(i: number): JobKey {
  return { ...KEY, revision: (i + 1).toString(16).padStart(64, "0") };
}

function run(seed: number, ops: Op[], jobs: number, checks: boolean, on: StoreHarness = harness()): Trace {
  const clock = new FakeClock(T0);
  let n = 0;
  const store = on.create({
    clock,
    random: bytes => {
      n += 1;
      const out = new Uint8Array(bytes);
      for (let i = 0; i < bytes; i++) out[i] = (n * 31 + i * 7 + seed) & 0xff;
      out[0] = n & 0xff;
      out[1] = (n >> 8) & 0xff;
      return out;
    },
  });
  const model: Model = { ids: [], issued: [], latest: [], cancelCycle: [], maxClaims: 0 };
  for (let i = 0; i < jobs; i++) {
    model.ids.push(store.enqueue(keyOf(i)).job.id);
    model.issued.push([]);
    model.latest.push(null);
    model.cancelCycle.push(null);
  }
  const answers: Trace["answers"] = [];
  const fail = (index: number, message: string): never => assert.fail(`seed ${seed}, op ${index} (${JSON.stringify(ops[index])}): ${message}`);

  for (const [index, op] of ops.entries()) {
    const now = () => clock.now();
    switch (op.t) {
      case "sweep":
        store.sweep();
        break;
      case "advance": {
        const leases = model.latest.filter((x): x is Issued => x !== null).map(x => x.lease);
        const queued = store.list().filter(j => j.state === "queued").map(j => j.availableAt);
        const choose = (xs: number[]) => xs.length ? xs[Math.floor(op.pick * xs.length)] : now() + op.ms;
        let target: number;
        switch (op.mode) {
          case "small": target = now() + op.ms; break;
          case "large": target = now() + op.ms * 30; break;
          case "expiry": target = choose(leases); break;
          case "before_expiry": target = choose(leases) - 1; break;
          case "after_expiry": target = choose(leases) + 1; break;
          case "available": target = choose(queued); break;
        }
        if (target > now()) clock.set(target);
        break;
      }
      case "claim": {
        const runner = RUNNERS[op.runner];
        const claimed = store.claim(runner, { lockExists: key => op.locked[model.ids.findIndex((_, i) => keyOf(i).revision === key.revision)] });
        answers.push(claimed ? `claim:${claimed.job.id}:${claimed.job.attempt!.generation}` : "claim:none");
        if (claimed) {
          const i = model.ids.indexOf(claimed.job.id);
          const issued: Issued = {
            token: claimed.token, runnerId: runner.id, jobIndex: i, cycle: claimed.job.cycle,
            generation: claimed.job.attempt!.generation, lease: claimed.transition.answer!.leaseExpiresAt!, digest: DIGEST,
          };
          if (issued.lease !== now() + 60 * SEC) fail(index, "the claim's lease is not now + 60 s");
          model.issued[i].push(issued);
          model.latest[i] = issued;
        }
        break;
      }
      case "call": {
        const i = op.job;
        const id = model.ids[i];
        const tokens = model.issued[i];
        const chosen: Issued | undefined = tokens.length === 0 ? undefined : tokens[Math.min(tokens.length - 1, Math.floor(op.pick * tokens.length * 1.5))] ?? tokens.at(-1);
        const token = op.forged || !chosen ? "forged-token" : chosen.token;
        const runnerId = op.wrongRunner ? "runner-x" : chosen?.runnerId ?? "runner-a";
        const digest = op.otherDigest ? DIGEST2 : DIGEST;
        const before = store.get(id)!;
        const wasCurrent = isCurrent(before, runnerId, token, now());
        if (op.call === "offer") {
          // I3: admission from headers is read-only, whatever it answers.
          const stored = JSON.stringify(model.ids.map(x => [store.get(x), store.history(x), store.attempts(x)]));
          const a = store.admitResult(id, { runnerId, token, digest, reserved: op.reserved });
          answers.push(a.answer ?? (a.proceed ? "proceed" : null));
          if (checks) {
            if (JSON.stringify(model.ids.map(x => [store.get(x), store.history(x), store.attempts(x)])) !== stored) fail(index, "admission changed the store");
            const issued = tokens.find(x => x.token === token && x.runnerId === runnerId);
            if (a.proceed !== (a.answer === null)) fail(index, "admission proceeds with an answer, or refuses without one");
            if (a.proceed) {
              if (!issued || issued !== model.latest[i]) fail(index, "admission for a token that is not the latest issued");
              if (now() >= issued!.lease) fail(index, "admission at or after the lease expiry");
              if (model.cancelCycle[i] === before.cycle) fail(index, "admission after an accepted cancel");
              if (op.reserved) fail(index, "admission while a reservation is held");
            }
            if (a.answer?.status === 410 && (model.cancelCycle[i] === null || !issued || issued.cycle !== model.cancelCycle[i])) {
              fail(index, "410 from admission for a token whose cycle had no accepted cancel");
            }
          }
          break;
        }
        let r: TransitionResult;
        if (op.call === "heartbeat") r = store.apply(id, { kind: "heartbeat", runnerId, token });
        else if (op.call === "failure") r = store.apply(id, { kind: "failure", runnerId, token, code: op.code });
        else {
          const generation = op.verdict === "wrong_generation" ? GEN3 : chosen?.generation ?? GEN3;
          const verdict = op.verdict === "refused"
            ? { kind: "refused" as const, code: "invalid_report" as const }
            : validVerdict({ ...before, attempt: { ...before.attempt!, generation } } as Job, { generation, digest: op.verdict === "wrong_digest" ? (digest === DIGEST ? DIGEST2 : DIGEST) : digest });
          r = store.apply(id, { kind: "result_commit", runnerId, token, digest, verdict });
        }
        answers.push(r.answer);
        if (checks) {
          const after = store.get(id)!;
          const issued = tokens.find(x => x.token === token && x.runnerId === runnerId);
          // Only a current attempt may change a running job's attempt; a stale call changes nothing.
          if (!wasCurrent && r.row !== "T10" && r.changed && !r.expired) fail(index, `a call that was not current changed the job (${r.row})`);
          if (r.row === "T4") {
            if (!issued || issued !== model.latest[i]) fail(index, "heartbeat accepted for a token that is not the latest");
            if (now() >= issued!.lease) fail(index, "heartbeat accepted at or after the lease the answers granted");
            if (model.cancelCycle[i] === after.cycle) fail(index, "heartbeat accepted after an accepted cancel");
            issued!.lease = r.answer!.leaseExpiresAt!;
          }
          if (r.row === "T6") {
            // A33.2: nothing published from a token that is not current at commit.
            if (!issued || issued !== model.latest[i]) fail(index, "result committed from a token that is not the latest issued");
            if (now() >= issued!.lease) fail(index, "result committed at or after the lease expiry");
            if (model.cancelCycle[i] === after.cycle) fail(index, "result committed after an accepted cancel");
            if (issued!.cycle !== after.cycle) fail(index, "result committed from an older cycle");
            if (op.verdict !== "valid") fail(index, "a refused or mismatched result reached publishing");
            issued!.digest = digest;
          }
          if (r.answer?.status === 410) {
            if (after.state !== "cancelled" || !issued || issued.cycle !== after.cycle) fail(index, "410 for a job that did not end cancelled in the token's cycle");
          }
          if (r.answer?.status === 202 && r.row === "S9.publishing" && issued?.digest !== digest) fail(index, "202 for a digest other than the committed one");
        }
        break;
      }
      case "admin": {
        const id = model.ids[op.job];
        const r = op.what === "replace" ? store.apply(id, { kind: "replace", currentGeneration: op.currentGeneration }) : store.apply(id, { kind: op.what });
        answers.push(r.answer);
        if (r.row === "T19" || (r.row === "T20")) model.cancelCycle[op.job] = r.job.cycle;
        break;
      }
      case "publication": {
        const id = model.ids[op.job];
        const job = store.get(id)!;
        const g = job.attempt?.generation ?? GEN3;
        const event =
          op.outcome === "published" ? { kind: "published" as const, generation: g }
          : op.outcome === "kept" ? { kind: "kept_existing" as const, generation: GEN3 }
          : op.outcome === "refused" ? { kind: "publication_refused" as const, code: "store_error" as const }
          : op.outcome === "interrupted" ? { kind: "interrupted" as const }
          : { kind: "deferred" as const, code: op.outcome };
        if (job.state === "publishing") {
          answers.push(store.apply(id, event).row);
        } else {
          // F043: `interrupted` on a running job is refused too (R0 handles running jobs at start-up).
          const before = JSON.stringify([store.list(), store.history(id)]);
          assert.throws(() => store.apply(id, event), InvalidTransitionError, `seed ${seed}, op ${index}: ${event.kind} in ${job.state}`);
          if (checks && JSON.stringify([store.list(), store.history(id)]) !== before) fail(index, "a refused transition changed the store");
          answers.push("refused");
        }
        break;
      }
      case "restart": {
        const observations = new Map<string, PublicationObservation>();
        let live = false;
        for (const [i, id] of model.ids.entries()) {
          const job = store.get(id)!;
          if (job.state !== "publishing") continue;
          const g = job.attempt!.generation;
          const report = op.report[i] === "g" ? { kind: "valid" as const, generation: g }
            : op.report[i] === "other" ? { kind: "valid" as const, generation: GEN3 }
            : { kind: op.report[i] as "missing" | "invalid" };
          const l = op.lock[i];
          if (l === "live") live = true;
          const lock = l === "g" || l === "live" ? { kind: "record" as const, generation: g, hostname: "h", pid: l === "live" ? 4242 : 7 }
            : l === "other" ? { kind: "record" as const, generation: GEN3, hostname: "h", pid: 7 }
            : { kind: l as "missing" | "unreadable" };
          observations.set(id, { report, lock, lockPath: "/l", temporaries: [g] });
        }
        const state = () => JSON.stringify(model.ids.map(id => [store.get(id), store.history(id)]));
        const publishing = () => JSON.stringify(model.ids.map(id => [store.get(id)!, store.history(id)]).filter(([j]) => (j as Job).state === "publishing"));
        const before = state();
        const publishingBefore = publishing();
        const out = store.beginStartup(observations, { hostname: "h", pid: 1, isAlive: pid => pid === 4242 });
        answers.push(out.kind);
        if (checks) {
          if (out.kind === "refused" !== live) fail(index, `startup ${out.kind} with live=${live}`);
          if (out.kind === "refused" && state() !== before) fail(index, "a refused start changed something");
        }
        if (out.kind === "refused") break;
        if (checks) {
          if (store.list().some(j => j.state === "running")) fail(index, "a lease survived a start (R0)");
          // F044: R0 does not touch publishing jobs; R2 commits nothing before its actions are done.
          if (publishing() !== publishingBefore) fail(index, "beginStartup changed a publishing job");
        }
        // The process dies before completing R2: the next restart plans again from disk.
        if (op.crash) break;
        for (const plan of out.recoveries) {
          // The disk removes exactly the planned files (the mock disk tests cover failures and partial work).
          const c = store.completeRecovery(plan, plan.decision.actions, plan.decision.barrier);
          answers.push(c.kind === "committed" ? c.transition.row : c.kind);
          if (checks && c.kind !== "committed") fail(index, `recovery not committed: ${c.kind}`);
        }
        if (checks && store.list().some(j => j.state === "publishing")) fail(index, "a publishing job survived a completed start");
        break;
      }
    }

    if (!checks) continue;
    // Invariants after every operation (A33.2).
    const all = store.list();
    if (all.length !== jobs) fail(index, "a job was lost or duplicated");
    for (const [i, id] of model.ids.entries()) {
      const job = store.get(id)!;
      if (!JOB_STATES.includes(job.state)) fail(index, `unknown state ${job.state}`);
      for (const counter of ["failures", "deferrals", "interruptions"] as const) {
        if (job[counter] > LIMITS[counter]) fail(index, `${counter} ${job[counter]} above its limit`);
        if (job[counter] === LIMITS[counter] && job.state !== "failed") fail(index, `${counter} at its limit in state ${job.state}`);
      }
      if (job.claims > MAX_CLAIMS_PER_CYCLE) fail(index, `claims ${job.claims} > ${MAX_CLAIMS_PER_CYCLE} in one cycle`);
      model.maxClaims = Math.max(model.maxClaims, job.claims);
      if (job.state === "running" && (job.attempt?.outcome !== null || job.attempt.cycle !== job.cycle)) fail(index, "a running job without its cycle's attempt in progress");
      if (isTerminal(job.state) && job.attempt?.outcome === null) fail(index, "a terminal job with an attempt in progress");
      // At most one valid lease, and only the latest token, within the lease the answers granted.
      const current = model.issued[i].filter(x => isCurrent(job, x.runnerId, x.token, clock.now()));
      if (current.length > 1) fail(index, "more than one valid lease");
      if (current.length === 1) {
        const [c] = current;
        if (c !== model.latest[i]) fail(index, "an older token is current");
        if (clock.now() >= c.lease) fail(index, "a token is current at or after the lease the answers granted");
        // After T20 the attempt is still current (section 6.5) but carries the cancel: its next call ends T5.
        if (model.cancelCycle[i] === job.cycle && !job.attempt!.cancelRequested) fail(index, "an accepted cancel is not on the current attempt");
      }
      // A committed cancel is never turned into a requeue, a failure or an interruption.
      if (model.cancelCycle[i] === job.cycle) {
        const ok = job.state === "cancelled" || (job.state === "running" && job.attempt!.cancelRequested);
        if (!ok) fail(index, `accepted cancel, but the job is ${job.state}`);
      }
    }
  }
  store.sweep();
  const final = model.ids.map(id => ({ job: store.get(id)!, history: store.history(id), attempts: store.attempts(id) }));
  if (checks) maxClaimsSeen = Math.max(maxClaimsSeen, model.maxClaims);
  return { answers, final };
}

let maxClaimsSeen = 0;

function seeds(count: number, salt: number): number[] {
  const only = process.env.JOBS_PROPERTY_SEED;
  if (only) return [Number(only)];
  return Array.from({ length: count }, (_, i) => (i * 2654435761 + salt) >>> 0);
}

describe("A33.2 random interleavings keep the invariants", () => {
  test(`${SEQUENCES} sequences of ${STEPS} operations`, () => {
    let rows = 0;
    for (const seed of seeds(SEQUENCES, 17)) {
      const { jobs, ops } = generate(seed);
      const trace = run(seed, ops, jobs, true);
      rows += trace.final.reduce((n, f) => n + f.history.length, 0);
      if (harness() !== memoryHarness) {
        // checks=true as above: the model's lease tracking (which some clock advances target) is updated only then.
        const reference = run(seed, ops, jobs, true, memoryHarness);
        assert.deepEqual(trace.answers, reference.answers, `seed ${seed}: ${harness().name} and memory answers differ`);
        assert.deepEqual(trace.final, reference.final, `seed ${seed}: ${harness().name} and memory final states differ`);
      }
    }
    assert.ok(rows > SEQUENCES, "the sequences did something");
    assert.ok(maxClaimsSeen >= 4, `the generator reaches several claims per cycle (max seen ${maxClaimsSeen})`);
  });

  // T14 (the 10th deferral) needs ten deferrals in one cycle, which random sequences rarely reach;
  // the row tests and the 14-claim sequence below cover it.
  test("coverage: the random sequences reach every row of the table but T14", () => {
    const seen = new Set<string>();
    for (const seed of seeds(Math.min(SEQUENCES, 3000), 99)) {
      const { jobs, ops } = generate(seed);
      for (const f of run(seed, ops, jobs, false).final) for (const h of f.history) seen.add(h.row);
    }
    const expected = ["T1", "T3", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12", "T13", "T15", "T16", "T17", "T18", "T19", "T20", "T23", "T24", "T27", "T28", "R0.cancelled"];
    assert.deepEqual(expected.filter(r => !seen.has(r)), []);
  });
});

describe("A33.3 determinism: sweeps inserted anywhere change nothing", () => {
  test(`${DETERMINISM_SEQUENCES} sequences, with and without sweeps`, () => {
    for (const seed of seeds(DETERMINISM_SEQUENCES, 4242)) {
      const { jobs, ops } = generate(seed);
      const plain = ops.filter(op => op.t !== "sweep");
      const r = mulberry32(seed ^ 0x5eed);
      const swept: Op[] = [];
      for (const op of plain) {
        if (r() < 0.5) swept.push({ t: "sweep" });
        swept.push(op);
        // A sweep at a time between two operations: advance in two parts with a sweep between.
        if (op.t === "advance" && op.mode === "small" && r() < 0.5) swept.push({ t: "sweep" });
      }
      const a = run(seed, plain, jobs, false);
      const b = run(seed, swept, jobs, false);
      assert.deepEqual(b.answers, a.answers, `seed ${seed}: answers differ`);
      assert.deepEqual(b.final.map(f => f.job), a.final.map(f => f.job), `seed ${seed}: states differ`);
      assert.deepEqual(b.final.map(f => f.history), a.final.map(f => f.history), `seed ${seed}: histories differ`);
    }
  });

  test("a sweep at an intermediate time between two events changes nothing either", () => {
    for (const seed of seeds(Math.min(DETERMINISM_SEQUENCES, 1000), 777)) {
      const { jobs, ops } = generate(seed);
      const plain = ops.filter(op => op.t !== "sweep");
      const split: Op[] = [];
      for (const op of plain) {
        if (op.t === "advance" && op.mode === "small" && op.ms > 1) {
          const half = Math.floor(op.ms / 2);
          split.push({ ...op, ms: half }, { t: "sweep" }, { ...op, ms: op.ms - half });
        } else split.push(op);
      }
      const joined: Op[] = [];
      for (const op of plain) {
        if (op.t === "advance" && op.mode === "small" && op.ms > 1) {
          const half = Math.floor(op.ms / 2);
          joined.push({ ...op, ms: half }, { ...op, ms: op.ms - half });
        } else joined.push(op);
      }
      const a = run(seed, joined, jobs, false);
      const b = run(seed, split, jobs, false);
      assert.deepEqual(b.answers, a.answers, `seed ${seed}`);
      assert.deepEqual(b.final, a.final, `seed ${seed}`);
    }
  });
});

describe("the claims bound is reached exactly", () => {
  test("2 failures + 9 deferrals + 2 interruptions + 1 success = 14 claims in one cycle; every counter then at L − 1", () => {
    const clock = new FakeClock(T0);
    const store = harness().create({ clock });
    const { job } = store.enqueue(KEY);
    const claim = () => {
      clock.set(Math.max(clock.now(), store.get(job.id)!.availableAt));
      const c = store.claim(RUNNERS[0], { lockExists: () => false });
      assert.ok(c, "claimable");
      return c;
    };
    const commit = (c: NonNullable<ReturnType<typeof claim>>) => {
      const r = store.apply(job.id, { kind: "result_commit", runnerId: RUNNERS[0].id, token: c.token, digest: DIGEST, verdict: validVerdict(c.job) });
      assert.equal(r.row, "T6");
    };
    for (let i = 0; i < 2; i++) store.apply(job.id, { kind: "failure", runnerId: RUNNERS[0].id, token: claim().token, code: "lore_error" });
    for (let i = 0; i < 9; i++) {
      commit(claim());
      assert.equal(store.apply(job.id, { kind: "deferred", code: "store_locked" }).row, "T13");
    }
    for (let i = 0; i < 2; i++) {
      commit(claim());
      assert.equal(store.apply(job.id, { kind: "interrupted" }).row, "T16");
    }
    const last = claim();
    commit(last);
    store.apply(job.id, { kind: "published", generation: last.job.attempt!.generation });
    const done = store.get(job.id)!;
    assert.equal(done.state, "succeeded");
    assert.equal(done.claims, MAX_CLAIMS_PER_CYCLE);
    assert.deepEqual([done.failures, done.deferrals, done.interruptions], [2, 9, 2]);
    assert.equal(store.attempts(job.id).length, 14);
  });
});

void SEC;
