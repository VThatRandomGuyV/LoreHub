/**
 * Recovery decisions of section 10.3 as pure functions: A34.1 (every row of the crash table
 * and the F034 scenarios), A34.12 (the published report decides first), A34.14 (start-up:
 * R1 before R0; R0's precedence).
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  LEASE_MS, completePublicationRecovery, decidePublicationRecovery, planPublicationRecovery, planStartup, transition,
  type HostIdentity, type Job, type LockObservation, type PublicationObservation, type RecoveryAction, type RecoveryDecision, type RecoveryDirectory, type RecoveryPlan, type ReportObservation,
} from "../src/index.ts";
import { GEN, GEN2, GEN3, SEC, T0, admit, claimEvent, deepFreeze, failure, heartbeat, newJob, offer, publishingJob, runningJob, step } from "./helpers.ts";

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

/** The decision's actions, summarized: whether lock G is removed, which temporary files, the lock left. */
function summary(decision: RecoveryDecision) {
  return {
    removeLock: decision.actions.some(a => a.kind === "remove_lock"),
    removeTemporaries: decision.actions.flatMap(a => a.kind === "remove_temporary" ? [a.generation] : []),
    lockLeft: decision.lockLeft,
  };
}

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
    const [s] = plan.kind === "proceed" ? plan.r0 : [];
    assert.equal(s.transition.row, "T16");
    assert.equal(s.transition.job.state, "queued");
    assert.equal(s.transition.job.availableAt, T0 + 10 * SEC);
  });

  test("after P1, before P2 (no lock, no temporary file): interruption, nothing removed", () => {
    const { decision, after } = outcome(publishingJob(), seen(MISSING, MISSING));
    assert.equal(decision.case, "interrupted");
    assert.deepEqual(summary(decision), { removeLock: false, removeTemporaries: [], lockLeft: null });
    assert.equal(after.state, "queued");
    assert.equal(after.interruptions, 1);
  });

  test("inside P2 (empty or partial lock): recovery_blocked, the lock left in place", () => {
    const { decision, after } = outcome(publishingJob(), seen(MISSING, UNREADABLE));
    assert.equal(decision.case, "lock_unreadable");
    assert.deepEqual(summary(decision), { removeLock: false, removeTemporaries: [], lockLeft: null });
    assert.equal(after.state, "failed");
    assert.equal(after.code, "recovery_blocked");
  });

  test("after P2, before P3 (lock naming G): lock removed, interruption", () => {
    const { decision, after } = outcome(publishingJob(), seen(MISSING, lockOf(GEN)));
    assert.deepEqual(summary(decision), { removeLock: true, removeTemporaries: [], lockLeft: null });
    assert.equal(after.state, "queued");
  });

  test("inside P3, before the rename (lock G, temporary G; old report intact): both removed, interruption", () => {
    for (const report of [MISSING, valid(GEN2)]) {
      const { decision, after } = outcome(publishingJob(), seen(report, lockOf(GEN), [GEN]));
      assert.equal(decision.case, "interrupted");
      assert.deepEqual(summary(decision), { removeLock: true, removeTemporaries: [GEN], lockLeft: null });
      assert.deepEqual(decision.actions.map(a => a.kind), ["remove_temporary", "remove_lock"], "temporary G before lock G");
      assert.equal(after.state, "queued");
    }
  });

  test("after the rename, before P4/P5 (report G, lock G): succeeded, lock removed", () => {
    const { decision, after } = outcome(publishingJob(), seen(valid(GEN), lockOf(GEN)));
    assert.equal(decision.case, "published_lock_removed");
    assert.deepEqual(summary(decision), { removeLock: true, removeTemporaries: [], lockLeft: null });
    assert.equal(after.state, "succeeded");
    assert.equal(after.publishedGeneration, GEN);
    assert.equal(after.external, false);
  });

  test("after the rename, lock made unreadable: succeeded, lock left and recorded (lockLeft)", () => {
    const { decision, after } = outcome(publishingJob(), seen(valid(GEN), UNREADABLE));
    assert.equal(decision.case, "published_lock_unreadable");
    assert.deepEqual(summary(decision), { removeLock: false, removeTemporaries: [], lockLeft: LOCK_PATH });
    assert.equal(after.state, "succeeded");
    assert.equal(after.lockLeft, LOCK_PATH);
  });

  test("after P4, before P5 (report G, no lock): succeeded", () => {
    const { decision, after } = outcome(publishingJob(), seen(valid(GEN), MISSING));
    assert.equal(decision.case, "published_lock_missing");
    assert.deepEqual(summary(decision), { removeLock: false, removeTemporaries: [], lockLeft: null });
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
      assert.equal(summary(decision).removeLock, false, report.kind);
      assert.ok(!summary(decision).removeTemporaries.includes(GEN2));
      assert.ok(!summary(decision).removeTemporaries.includes(GEN3));
    }
  });

  test("temporary files of other generations are never removed", () => {
    const { decision } = outcome(publishingJob(), seen(MISSING, MISSING, [GEN2, GEN3]));
    assert.deepEqual(summary(decision).removeTemporaries, []);
  });

  test("report unreadable or invalid: recovery_blocked, nothing touched (lock G and temporary G stay)", () => {
    for (const lock of [lockOf(GEN), MISSING, UNREADABLE, lockOf(GEN2)]) {
      const { decision, after } = outcome(publishingJob(), seen(INVALID, lock, [GEN]));
      assert.equal(decision.case, "report_invalid");
      assert.deepEqual(summary(decision), { removeLock: false, removeTemporaries: [], lockLeft: null });
      assert.equal(after.code, "recovery_blocked");
    }
  });

  test("an unreadable lock without report G blocks and touches nothing, not even temporary G", () => {
    const { decision } = outcome(publishingJob(), seen(valid(GEN2), UNREADABLE, [GEN]));
    assert.equal(decision.case, "lock_unreadable");
    assert.deepEqual(summary(decision).removeTemporaries, []);
  });

  test("a lock naming G with another host or pid is still ours to remove (R1 has excluded a live owner)", () => {
    const { decision } = outcome(publishingJob(), seen(MISSING, lockOf(GEN, 1, "elsewhere")));
    assert.equal(summary(decision).removeLock, true);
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
    assert.equal(summary(decision).removeLock, false);
    assert.equal(after.lockLeft, LOCK_PATH);
    assert.deepEqual(summary(decision).removeTemporaries, []);
  });
  test("report G + lock naming G → succeeded, lock removed", () => {
    const { decision, after } = outcome(publishingJob(), seen(valid(GEN), lockOf(GEN)));
    assert.equal(after.state, "succeeded");
    assert.equal(summary(decision).removeLock, true);
    assert.equal(after.lockLeft, null);
  });
  test("report G + lock of another generation → succeeded, that lock left (not ours, not recorded)", () => {
    const { decision, after } = outcome(publishingJob(), seen(valid(GEN), lockOf(GEN2)));
    assert.equal(after.state, "succeeded");
    assert.equal(summary(decision).removeLock, false);
    assert.equal(after.lockLeft, null);
  });
  test("report G invalid → recovery_blocked, nothing touched", () => {
    const { decision, after } = outcome(publishingJob(), seen(INVALID, lockOf(GEN), [GEN]));
    assert.equal(after.state, "failed");
    assert.equal(after.code, "recovery_blocked");
    assert.deepEqual(summary(decision), { removeLock: false, removeTemporaries: [], lockLeft: null });
  });
});

describe("A34.14 start-up: R1 refuses before anything; R0's precedence", () => {
  const now = T0 + 30 * SEC;
  const cancelRequested = () => step(runningJob(), { kind: "cancel" }, T0 + SEC).job;
  const withId = (job: Job, id: string): Job => ({ ...job, id });

  function plan(jobs: Job[], observations = new Map<string, PublicationObservation>(), at = now) {
    const p = planStartup(deepFreeze(jobs), observations, HOST, at);
    assert.equal(p.kind, "proceed");
    return p.kind === "proceed" ? p.r0 : [];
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

  test("R0 transitions for running jobs; R2 only plans for publishing jobs (F044: nothing of R2 is a transition yet)", () => {
    const pub = withId(publishingJob(), "p");
    const run = withId(runningJob(), "r");
    const p = planStartup(deepFreeze([pub, run, withId(newJob(), "q")]), new Map([["p", seen(MISSING, lockOf(GEN, 7))]]), HOST, now);
    assert.equal(p.kind, "proceed");
    if (p.kind !== "proceed") return;
    assert.deepEqual(p.r0.map(s => s.jobId), ["r"]);
    assert.deepEqual(p.recoveries.map(r => [r.jobId, r.attemptId, r.generation]), [["p", pub.attempt!.id, GEN]]);
    assert.deepEqual(p.recoveries[0].decision.actions, [{ kind: "remove_lock", generation: GEN, lockPath: LOCK_PATH }]);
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
    const a = admit(s.transition.job, offer(), now);
    assert.equal(a.proceed, false);
    assert.equal(a.answer?.code, "stale");
  });
});

describe("F044: R2 is planned, acted on, then committed, fenced to its attempt and generation", () => {
  const LATER = T0 + 10 * SEC;
  const TEMP_G: RecoveryAction = { kind: "remove_temporary", generation: GEN };
  const LOCK_G: RecoveryAction = { kind: "remove_lock", generation: GEN, lockPath: LOCK_PATH };

  test("the plan names the job's attempt and generation and changes nothing", () => {
    const job = deepFreeze(publishingJob());
    const plan = planPublicationRecovery(job, seen(MISSING, lockOf(GEN), [GEN, GEN2]));
    assert.deepEqual([plan.jobId, plan.attemptId, plan.generation], [job.id, job.attempt!.id, GEN]);
    assert.deepEqual(plan.decision.actions, [TEMP_G, LOCK_G]);
    assert.equal(job.state, "publishing");
  });

  test("completion with exactly the planned actions commits the planned event", () => {
    const job = publishingJob();
    const plan = planPublicationRecovery(job, seen(MISSING, lockOf(GEN), [GEN]));
    const c = completePublicationRecovery(deepFreeze(job), plan, [TEMP_G, LOCK_G], ["key", "locks"], LATER);
    assert.equal(c.kind, "committed");
    if (c.kind !== "committed") return;
    assert.equal(c.transition.row, "T16");
    assert.equal(c.transition.job.interruptions, 1);
    const none = planPublicationRecovery(job, seen(valid(GEN), MISSING));
    const p = completePublicationRecovery(job, none, [], ["locks"], LATER);
    assert.equal(p.kind === "committed" && p.transition.job.state, "succeeded");
  });

  test("fail closed: any action missing, reordered, extra or naming something else → incomplete, nothing committed", () => {
    const job = publishingJob();
    const plan = planPublicationRecovery(job, seen(MISSING, lockOf(GEN), [GEN]));
    const wrong: RecoveryAction[][] = [
      [], [TEMP_G], [LOCK_G], [LOCK_G, TEMP_G], [TEMP_G, LOCK_G, LOCK_G],
      [{ kind: "remove_temporary", generation: GEN2 }, LOCK_G],
      [TEMP_G, { kind: "remove_lock", generation: GEN2, lockPath: LOCK_PATH }],
      [TEMP_G, { kind: "remove_lock", generation: GEN, lockPath: "/elsewhere.lock" }],
    ];
    for (const performed of wrong) {
      assert.deepEqual(completePublicationRecovery(job, plan, performed, plan.decision.barrier, LATER), { kind: "incomplete" }, JSON.stringify(performed));
    }
  });

  test("F053: every plan has a durability barrier, also with no removal; completion needs exactly its directories synced", () => {
    const job = publishingJob();
    const cases: Array<[string, RecoveryPlan, readonly string[]]> = [
      ["interrupted, files present", planPublicationRecovery(job, seen(MISSING, lockOf(GEN), [GEN])), ["key", "locks"]],
      ["interrupted, files already removed", planPublicationRecovery(job, seen(MISSING, MISSING)), ["key", "locks"]],
      ["published, lock present", planPublicationRecovery(job, seen(valid(GEN), lockOf(GEN))), ["locks"]],
      ["published, lock already removed", planPublicationRecovery(job, seen(valid(GEN), MISSING)), ["locks"]],
      ["blocked, report invalid", planPublicationRecovery(job, seen({ kind: "invalid" }, lockOf(GEN))), ["key", "locks"]],
    ];
    for (const [name, plan, barrier] of cases) {
      assert.deepEqual(plan.decision.barrier, barrier, name);
      const actions = plan.decision.actions;
      for (const synced of [[], barrier.slice(0, 1), [...barrier].reverse(), [...barrier, "locks"]] as RecoveryDirectory[][]) {
        if (synced.join() === barrier.join()) continue;
        assert.deepEqual(completePublicationRecovery(job, plan, actions, synced, LATER), { kind: "incomplete" }, `${name}: synced ${synced.join() || "nothing"}`);
      }
      assert.equal(completePublicationRecovery(job, plan, actions, plan.decision.barrier, LATER).kind, "committed", name);
    }
    assert.deepEqual(cases[1][1].decision.actions, [], "the case F053 is about: nothing left to remove");
    assert.deepEqual(cases[3][1].decision.actions, []);
  });

  test("stale: the job left publishing, or another attempt or generation publishes, or another job → nothing committed", () => {
    const job = publishingJob();
    const plan = planPublicationRecovery(job, seen(MISSING, lockOf(GEN), [GEN]));
    const recovered = transition(job, plan.decision.event, LATER).job;
    const published = transition(job, { kind: "published", generation: GEN }, LATER).job;
    const reclaimed = (() => {
      const again = transition(recovered, claimEvent({ attemptId: "attempt-2", generation: GEN2, token: "t2" }), LATER).job;
      return step(again, { kind: "result_commit", runnerId: "runner-a", token: "t2", digest: "d".repeat(64),
        verdict: { kind: "valid", envelope: { key: { server: job.key.server, repositoryId: job.key.repositoryId, revision: job.key.revision, processorVersion: job.key.processorVersion }, generation: GEN2, baseline: job.key.baseline }, computedDigest: "d".repeat(64) } }, LATER + SEC).job;
    })();
    assert.equal(reclaimed.state, "publishing");
    for (const other of [recovered, published, reclaimed, { ...job, id: "another" }]) {
      assert.deepEqual(completePublicationRecovery(other, plan, [TEMP_G, LOCK_G], plan.decision.barrier, LATER + 2 * SEC), { kind: "stale" }, other.state);
    }
  });

  test("a rerun after a crash at any point of the actions decides the same event; the remaining actions are the rest of the plan", () => {
    const job = publishingJob();
    const cases: [PublicationObservation, RecoveryAction[]][] = [
      [seen(MISSING, lockOf(GEN), [GEN, GEN2]), [TEMP_G, LOCK_G]],
      [seen(valid(GEN2), lockOf(GEN), [GEN]), [TEMP_G, LOCK_G]],
      [seen(valid(GEN), lockOf(GEN)), [LOCK_G]],
    ];
    for (const [first, actions] of cases) {
      const event = decidePublicationRecovery(job, first).event;
      for (let done = 0; done <= actions.length; done++) {
        // What is on disk after `done` actions: those files are gone, nothing else changed.
        const removed = actions.slice(0, done);
        const now = {
          ...first,
          lock: removed.some(a => a.kind === "remove_lock") ? MISSING : first.lock,
          temporaries: first.temporaries.filter(g => !removed.some(a => a.kind === "remove_temporary" && a.generation === g)),
        };
        const again = decidePublicationRecovery(job, now);
        assert.deepEqual(again.event, event, `after ${done} actions`);
        assert.deepEqual(again.actions, actions.slice(done), `after ${done} actions`);
      }
    }
  });

  test("a valid report G still decides first on a rerun, and an unreadable lock is still never removed", () => {
    const job = publishingJob();
    const d = decidePublicationRecovery(job, seen(valid(GEN), UNREADABLE, [GEN]));
    assert.equal(d.case, "published_lock_unreadable");
    assert.deepEqual(d.actions, []);
  });
});
