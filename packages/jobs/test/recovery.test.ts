/**
 * Recovery decisions of section 10.3 as pure functions: A34.1 (every row of the crash table
 * and the F034 scenarios), A34.12 (the published report decides first), A34.14 (start-up:
 * R1 before R0; R0's precedence).
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  LEASE_MS, decidePublicationRecovery, planStartup, transition,
  type HostIdentity, type Job, type LockObservation, type PublicationObservation, type ReportObservation,
} from "../src/index.ts";
import { GEN, GEN2, GEN3, RUNNER, SEC, T0, TOKEN, deepFreeze, failure, heartbeat, newJob, publishingJob, runningJob, step } from "./helpers.ts";

const LOCK_PATH = "/store/.locks/key.lock";
const HOST: HostIdentity = { hostname: "api-host", pid: 1000, isAlive: pid => pid === 1000 || pid === 4242 };

function seen(report: ReportObservation, lock: LockObservation, temporaries: string[] = []): PublicationObservation {
  return { report, lock, lockPath: LOCK_PATH, temporaries };
}
const lockOf = (generation: string, pid = 4242, hostname = HOST.hostname): LockObservation => ({ kind: "record", generation, hostname, pid });
const MISSING = { kind: "missing" } as const;
const INVALID = { kind: "invalid" } as const;
const UNREADABLE = { kind: "unreadable" } as const;
const valid = (generation: string): ReportObservation => ({ kind: "valid", generation });

/** Applies a decision's event and returns the job, as the store would. */
function outcome(job: Job, observation: PublicationObservation) {
  const decision = decidePublicationRecovery(deepFreeze(job), deepFreeze(observation));
  const after = transition(job, decision.event, T0 + 10 * SEC).job;
  return { decision, after };
}

describe("A34.1 the crash table of section 10.3, one test per crash point", () => {
  test("before P1 commits (job running, spool file only): R0 interrupts and requeues", () => {
    const plan = planStartup([runningJob()], new Map(), HOST, T0 + 10 * SEC);
    assert.equal(plan.kind, "proceed");
    const [s] = plan.kind === "proceed" ? plan.steps : [];
    assert.equal(s.phase, "R0");
    assert.equal(s.transition.row, "T16");
    assert.equal(s.transition.job.state, "queued");
    assert.equal(s.transition.job.availableAt, T0 + 10 * SEC);
  });

  test("after P1, before P2 (no lock, no temporary file): interruption, nothing removed", () => {
    const { decision, after } = outcome(publishingJob(), seen(MISSING, MISSING));
    assert.equal(decision.case, "interrupted");
    assert.deepEqual(decision.actions, { removeLock: false, removeTemporaries: [], lockLeft: null });
    assert.equal(after.state, "queued");
    assert.equal(after.interruptions, 1);
  });

  test("inside P2 (empty or partial lock): recovery_blocked, the lock left in place", () => {
    const { decision, after } = outcome(publishingJob(), seen(MISSING, UNREADABLE));
    assert.equal(decision.case, "lock_unreadable");
    assert.deepEqual(decision.actions, { removeLock: false, removeTemporaries: [], lockLeft: null });
    assert.equal(after.state, "failed");
    assert.equal(after.code, "recovery_blocked");
  });

  test("after P2, before P3 (lock naming G): lock removed, interruption", () => {
    const { decision, after } = outcome(publishingJob(), seen(MISSING, lockOf(GEN)));
    assert.deepEqual(decision.actions, { removeLock: true, removeTemporaries: [], lockLeft: null });
    assert.equal(after.state, "queued");
  });

  test("inside P3, before the rename (lock G, temporary G; old report intact): both removed, interruption", () => {
    for (const report of [MISSING, valid(GEN2)]) {
      const { decision, after } = outcome(publishingJob(), seen(report, lockOf(GEN), [GEN]));
      assert.equal(decision.case, "interrupted");
      assert.deepEqual(decision.actions, { removeLock: true, removeTemporaries: [GEN], lockLeft: null });
      assert.equal(after.state, "queued");
    }
  });

  test("after the rename, before P4/P5 (report G, lock G): succeeded, lock removed", () => {
    const { decision, after } = outcome(publishingJob(), seen(valid(GEN), lockOf(GEN)));
    assert.equal(decision.case, "published_lock_removed");
    assert.deepEqual(decision.actions, { removeLock: true, removeTemporaries: [], lockLeft: null });
    assert.equal(after.state, "succeeded");
    assert.equal(after.publishedGeneration, GEN);
    assert.equal(after.external, false);
  });

  test("after the rename, lock made unreadable: succeeded, lock left and recorded (lockLeft)", () => {
    const { decision, after } = outcome(publishingJob(), seen(valid(GEN), UNREADABLE));
    assert.equal(decision.case, "published_lock_unreadable");
    assert.deepEqual(decision.actions, { removeLock: false, removeTemporaries: [], lockLeft: LOCK_PATH });
    assert.equal(after.state, "succeeded");
    assert.equal(after.lockLeft, LOCK_PATH);
  });

  test("after P4, before P5 (report G, no lock): succeeded", () => {
    const { decision, after } = outcome(publishingJob(), seen(valid(GEN), MISSING));
    assert.equal(decision.case, "published_lock_missing");
    assert.deepEqual(decision.actions, { removeLock: false, removeTemporaries: [], lockLeft: null });
    assert.equal(after.state, "succeeded");
  });

  test("power loss lost the rename (old or no report on disk): decided from what is on disk", () => {
    for (const report of [MISSING, valid(GEN2)]) {
      const { decision, after } = outcome(publishingJob(), seen(report, MISSING));
      assert.equal(decision.case, "interrupted");
      assert.equal(after.state, "queued");
    }
  });
});

describe("A34.1 F034 scenarios: only files naming G are ours", () => {
  test("a lock naming another generation is never removed, with or without report G", () => {
    for (const report of [MISSING, valid(GEN2), valid(GEN)]) {
      const { decision } = outcome(publishingJob(), seen(report, lockOf(GEN2), [GEN, GEN2, GEN3]));
      assert.equal(decision.actions.removeLock, false, report.kind);
      assert.ok(!decision.actions.removeTemporaries.includes(GEN2));
      assert.ok(!decision.actions.removeTemporaries.includes(GEN3));
    }
  });

  test("temporary files of other generations are never removed", () => {
    const { decision } = outcome(publishingJob(), seen(MISSING, MISSING, [GEN2, GEN3]));
    assert.deepEqual(decision.actions.removeTemporaries, []);
  });

  test("report unreadable or invalid: recovery_blocked, nothing touched (lock G and temporary G stay)", () => {
    for (const lock of [lockOf(GEN), MISSING, UNREADABLE, lockOf(GEN2)]) {
      const { decision, after } = outcome(publishingJob(), seen(INVALID, lock, [GEN]));
      assert.equal(decision.case, "report_invalid");
      assert.deepEqual(decision.actions, { removeLock: false, removeTemporaries: [], lockLeft: null });
      assert.equal(after.code, "recovery_blocked");
    }
  });

  test("an unreadable lock without report G blocks and touches nothing, not even temporary G", () => {
    const { decision } = outcome(publishingJob(), seen(valid(GEN2), UNREADABLE, [GEN]));
    assert.equal(decision.case, "lock_unreadable");
    assert.deepEqual(decision.actions.removeTemporaries, []);
  });

  test("a lock naming G with another host or pid is still ours to remove (R1 has excluded a live owner)", () => {
    const { decision } = outcome(publishingJob(), seen(MISSING, lockOf(GEN, 1, "elsewhere")));
    assert.equal(decision.actions.removeLock, true);
  });

  test("the third interruption by recovery ends failed publication_interrupted", () => {
    const { after } = outcome(publishingJob(T0, { interruptions: 2 }), seen(MISSING, lockOf(GEN)));
    assert.equal(after.state, "failed");
    assert.equal(after.code, "publication_interrupted");
  });

  test("only a job in publishing can be recovered", () => {
    for (const job of [newJob(), runningJob(), step(publishingJob(), { kind: "published", generation: GEN }, T0 + 2 * SEC).job]) {
      assert.throws(() => decidePublicationRecovery(job, seen(MISSING, MISSING)), TypeError);
    }
  });
});

describe("A34.12 a valid report G decides first; the lock never overrides it", () => {
  test("report G + unreadable lock → succeeded, lock left and listed", () => {
    const { decision, after } = outcome(publishingJob(), seen(valid(GEN), UNREADABLE, [GEN2]));
    assert.equal(after.state, "succeeded");
    assert.equal(decision.actions.removeLock, false);
    assert.equal(after.lockLeft, LOCK_PATH);
    assert.deepEqual(decision.actions.removeTemporaries, []);
  });
  test("report G + lock naming G → succeeded, lock removed", () => {
    const { decision, after } = outcome(publishingJob(), seen(valid(GEN), lockOf(GEN)));
    assert.equal(after.state, "succeeded");
    assert.equal(decision.actions.removeLock, true);
    assert.equal(after.lockLeft, null);
  });
  test("report G + lock of another generation → succeeded, that lock left (not ours, not recorded)", () => {
    const { decision, after } = outcome(publishingJob(), seen(valid(GEN), lockOf(GEN2)));
    assert.equal(after.state, "succeeded");
    assert.equal(decision.actions.removeLock, false);
    assert.equal(after.lockLeft, null);
  });
  test("report G invalid → recovery_blocked, nothing touched", () => {
    const { decision, after } = outcome(publishingJob(), seen(INVALID, lockOf(GEN), [GEN]));
    assert.equal(after.state, "failed");
    assert.equal(after.code, "recovery_blocked");
    assert.deepEqual(decision.actions, { removeLock: false, removeTemporaries: [], lockLeft: null });
  });
});

describe("A34.14 start-up: R1 refuses before anything; R0's precedence", () => {
  const now = T0 + 30 * SEC;
  const cancelRequested = () => step(runningJob(), { kind: "cancel" }, T0 + SEC).job;
  const withId = (job: Job, id: string): Job => ({ ...job, id });

  function plan(jobs: Job[], observations = new Map<string, PublicationObservation>(), at = now) {
    const p = planStartup(deepFreeze(jobs), observations, HOST, at);
    assert.equal(p.kind, "proceed");
    return p.kind === "proceed" ? p.steps : [];
  }

  test("running, cancel-requested, valid lease → cancelled; no counter changed", () => {
    const job = cancelRequested();
    const [s] = plan([job]);
    assert.equal(s.transition.row, "R0.cancelled");
    assert.equal(s.transition.job.state, "cancelled");
    assert.deepEqual([s.transition.job.failures, s.transition.job.interruptions, s.transition.job.deferrals], [0, 0, 0]);
  });

  test("running, cancel-requested, expired lease → cancelled (T8), never requeued", () => {
    const [s] = plan([cancelRequested()], new Map(), T0 + LEASE_MS + SEC);
    assert.equal(s.transition.expired, "T8");
    assert.equal(s.transition.job.state, "cancelled");
    assert.deepEqual([s.transition.job.failures, s.transition.job.interruptions], [0, 0]);
  });

  test("expired lease without cancel → lost: a failure with backoff, or failed at the third", () => {
    const [s] = plan([runningJob()], new Map(), T0 + LEASE_MS + SEC);
    assert.equal(s.transition.expired, "T9");
    assert.equal(s.transition.job.state, "queued");
    assert.equal(s.transition.job.failures, 1);
    assert.equal(s.transition.job.availableAt, T0 + LEASE_MS + 30 * SEC);
    const [last] = plan([runningJob(T0, { failures: 2 })], new Map(), T0 + LEASE_MS);
    assert.equal(last.transition.job.state, "failed");
    assert.equal(last.transition.job.code, "lost");
  });

  test("valid lease → interrupted (requeued at once; failed at the third)", () => {
    const [s] = plan([runningJob()]);
    assert.equal(s.transition.row, "T16");
    assert.equal(s.transition.job.availableAt, now);
    assert.equal(s.transition.job.failures, 0);
    const [last] = plan([runningJob(T0, { interruptions: 2 })]);
    assert.equal(last.transition.row, "T17");
  });

  test("queued and cancelled jobs are unchanged (no step); a queued job keeps availableAt", () => {
    const queued = { ...newJob(), availableAt: T0 + 5 * 60 * SEC };
    const cancelled = step(newJob(), { kind: "cancel" }, T0 + SEC).job;
    assert.deepEqual(plan([withId(queued, "q"), withId(cancelled, "c")]), []);
  });

  test("after R0, the ended attempt's token: 410 if R0 cancelled it, else 409 stale", () => {
    const [c] = plan([cancelRequested()]);
    const [i] = plan([runningJob()]);
    assert.equal(step(c.transition.job, heartbeat(), now + SEC).answer?.status, 410);
    assert.equal(step(i.transition.job, heartbeat(), now + SEC).answer?.status, 409);
    assert.equal(step(i.transition.job, failure("lore_error"), now + SEC).answer?.code, "stale");
  });

  test("a restored store within the lease: R0 ends the restored attempt; its token is never current again", () => {
    const restored = runningJob();
    const [s] = plan([restored], new Map(), T0 + 20 * SEC);
    for (const event of [heartbeat(), failure("lore_error")]) {
      assert.equal(step(s.transition.job, event, T0 + 21 * SEC).answer?.status, 409);
    }
  });

  test("R0 then R2: one step per changed job, in that order", () => {
    const pub = withId(publishingJob(), "p");
    const run = withId(runningJob(), "r");
    const steps = plan([pub, run, withId(newJob(), "q")], new Map([["p", seen(MISSING, lockOf(GEN, 7))]]));
    assert.deepEqual(steps.map(s => [s.jobId, s.phase]), [["r", "R0"], ["p", "R2"]]);
    assert.equal(steps[1].recovery?.actions.removeLock, true);
  });

  test("R1: a lock naming a publishing job's G, on this host, live pid, not this process → refuse; R0 is never computed", () => {
    const pub = withId(publishingJob(), "p");
    // A running job R0 could not process: if R0 were computed, planStartup would throw.
    const broken = withId({ ...runningJob(), attempt: null }, "broken");
    const cancel = withId(cancelRequested(), "c");
    const observations = new Map([["p", seen(MISSING, lockOf(GEN, 4242))]]);
    const jobs = deepFreeze([pub, broken, cancel]);
    const before = structuredClone(jobs);
    const p = planStartup(jobs, observations, HOST, now);
    assert.deepEqual(p, { kind: "refuse", owners: [{ jobId: "p", lockPath: LOCK_PATH, pid: 4242 }] });
    assert.deepEqual(jobs, before);
    // The same jobs without the live owner do reach R0 (and the broken job then throws).
    assert.throws(() => planStartup(jobs, new Map([["p", seen(MISSING, lockOf(GEN, 7))]]), HOST, now));
  });

  test("R1 does not refuse: this process's pid, a dead pid, another host, another generation, no lock, unreadable lock", () => {
    const pub = withId(publishingJob(), "p");
    for (const lock of [lockOf(GEN, HOST.pid), lockOf(GEN, 7), lockOf(GEN, 4242, "other-host"), lockOf(GEN2, 4242), MISSING, UNREADABLE]) {
      const p = planStartup([pub], new Map([["p", seen(MISSING, lock)]]), HOST, now);
      assert.equal(p.kind, "proceed", JSON.stringify(lock));
    }
  });

  test("a publishing job without an observation is an error, not a guess", () => {
    assert.throws(() => planStartup([publishingJob()], new Map(), HOST, now), TypeError);
  });

  test("the restored running job's old token, presented by its runner, after R0: 409; the job is requeued for a new attempt", () => {
    const [s] = plan([runningJob()]);
    assert.equal(s.transition.job.state, "queued");
    assert.equal(step(s.transition.job, { kind: "result_offer", runnerId: RUNNER.id, token: TOKEN, digest: "d".repeat(64), reserved: false }, now).answer?.code, "stale");
  });
});
