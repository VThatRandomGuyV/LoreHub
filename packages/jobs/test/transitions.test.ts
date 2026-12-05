/**
 * The transition table of section 6.5 (A33.1): one test per row, with its answer; the
 * precedence rules of 6.6 (A33.4, A33.5); counters and backoff (A33.6, A33.7); events with
 * no row (InvalidTransitionError).
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  FAILURE_BACKOFF_MS, InvalidTransitionError, LEASE_MS, LIMITS, VALIDATION_CODES, hashToken, isCurrent, transition,
  type Job, type LifecycleEvent, type ValidationCode,
} from "../src/index.ts";
import {
  DIGEST, DIGEST2, GEN, GEN2, GEN3, KEY, MIN, OTHER_RUNNER, RUNNER, SEC, T0, TOKEN,
  admit, assertAnswer, claimEvent, commitEvent, failure, heartbeat, newJob, offer, publishingJob, runningJob, step, validVerdict,
} from "./helpers.ts";

const TERMINAL_JOBS = (): Record<"succeeded" | "failed" | "cancelled", Job> => {
  const p = publishingJob();
  return {
    succeeded: step(p, { kind: "published", generation: GEN }, T0 + 2 * SEC).job,
    failed: step(runningJob(), failure("identity_mismatch"), T0 + SEC).job,
    cancelled: step(newJob(), { kind: "cancel" }, T0 + SEC).job,
  };
};

describe("A33.1 transition table, row by row", () => {
  test("T1: enqueue of a new key → queued, cycle 1, 201", async () => {
    const { createJob } = await import("../src/index.ts");
    const r = createJob("7", KEY, T0);
    assert.equal(r.row, "T1");
    assert.equal(r.job.state, "queued");
    assert.equal(r.job.cycle, 1);
    assert.equal(r.job.availableAt, T0);
    assert.deepEqual([r.job.claims, r.job.failures, r.job.deferrals, r.job.interruptions], [0, 0, 0, 0]);
    assertAnswer(r.answer, { status: 201, state: "queued" });
    assert.deepEqual(r.history.map(h => [h.row, h.from, h.to]), [["T1", null, "queued"]]);
  });

  test("T2: enqueue of an existing key, in every state → unchanged, 200 with the current state", () => {
    const jobs: Job[] = [newJob(), runningJob(), publishingJob(), ...Object.values(TERMINAL_JOBS())];
    for (const job of jobs) {
      const r = step(job, { kind: "enqueue" }, T0 + 3 * SEC);
      assert.equal(r.row, "T2");
      assert.equal(r.changed, false);
      assertAnswer(r.answer, { status: 200, state: job.state });
    }
  });

  test("T3: claim → running, claims + 1, new attempt with generation, token hash and a 60 s lease", () => {
    const r = step(newJob(), claimEvent(), T0 + 5 * SEC);
    assert.equal(r.row, "T3");
    assert.equal(r.job.state, "running");
    assert.equal(r.job.claims, 1);
    const a = r.job.attempt!;
    assert.equal(a.generation, GEN);
    assert.equal(a.tokenHash, hashToken(TOKEN));
    assert.equal(a.runnerId, RUNNER.id);
    assert.equal(a.leaseExpiresAt, T0 + 5 * SEC + LEASE_MS);
    assert.equal(a.cancelRequested, false);
    assert.equal(JSON.stringify(r.job).includes(TOKEN), false, "the token itself is never stored");
    assertAnswer(r.answer, { status: 200, state: "running", leaseExpiresAt: T0 + 5 * SEC + LEASE_MS });
  });

  test("T3 guards: not due, another server, another repository, another processor version, not queued", () => {
    const job = { ...newJob(), availableAt: T0 + 10 * SEC };
    assert.equal(step(job, claimEvent(), T0 + 10 * SEC - 1).row, "claim.not_due");
    assert.equal(step(job, claimEvent(), T0 + 10 * SEC).row, "T3", "availableAt <= now is due");
    const out = (runner: typeof RUNNER) => step(newJob(), claimEvent({ runner }), T0).row;
    assert.equal(out({ ...RUNNER, servers: ["fedcba9876543210"] }), "claim.out_of_scope");
    assert.equal(out({ ...RUNNER, repositories: ["f".repeat(32)] }), "claim.out_of_scope");
    assert.equal(out({ ...RUNNER, repositories: [KEY.repositoryId] }), "T3");
    assert.equal(out({ ...RUNNER, processorVersion: "2" }), "claim.out_of_scope");
    for (const job of [runningJob(), publishingJob(), ...Object.values(TERMINAL_JOBS())]) {
      const r = step(job, claimEvent({ token: "other" }), T0 + 3 * SEC);
      assert.equal(r.row, "claim.not_queued");
      assert.equal(r.changed, false);
    }
  });

  test("T4: heartbeat, current → lease = now + 60 s, 200", () => {
    const r = step(runningJob(), heartbeat(), T0 + 50 * SEC);
    assert.equal(r.row, "T4");
    assert.equal(r.job.state, "running");
    assert.equal(r.job.attempt!.leaseExpiresAt, T0 + 50 * SEC + LEASE_MS);
    assertAnswer(r.answer, { status: 200, state: "running", leaseExpiresAt: T0 + 50 * SEC + LEASE_MS });
    assert.deepEqual(r.history.map(h => [h.row, h.from, h.to]), [["T4", "running", "running"]], "every transition writes a history row (6.7)");
  });

  test("T5: heartbeat, failure or result of a cancel-requested attempt → cancelled, 410", () => {
    const requested = step(runningJob(), { kind: "cancel" }, T0 + SEC).job;
    const events: LifecycleEvent[] = [heartbeat(), failure("lore_error"), commitEvent(requested)];
    for (const event of events) {
      const r = step(requested, event, T0 + 2 * SEC);
      assert.equal(r.row, "T5", event.kind);
      assert.equal(r.job.state, "cancelled");
      assert.equal(r.job.attempt!.outcome, "cancelled");
      assert.equal(r.job.failures, 0);
      assertAnswer(r.answer, { status: 410, code: "cancelled", state: "cancelled" });
    }
    // Admission (I3) answers 410 from the headers but commits nothing: T5 is left to the transaction.
    const a = admit(requested, offer(), T0 + 2 * SEC);
    assert.equal(a.proceed, false);
    assert.equal(a.row, "T5.projected");
    assertAnswer(a.answer, { status: 410, code: "cancelled" });
    assert.equal(requested.state, "running");
  });

  test("T6: result committed, current, envelope matches → publishing with the digest, 202", () => {
    const job = runningJob();
    const r = step(job, commitEvent(job), T0 + SEC);
    assert.equal(r.row, "T6");
    assert.equal(r.job.state, "publishing");
    assert.equal(r.job.attempt!.resultDigest, DIGEST);
    assert.equal(r.job.attempt!.outcome, null);
    assertAnswer(r.answer, { status: 202, state: "publishing" });
  });

  test("T7: retryable failure → queued with backoff; the 3rd, or a final code → failed", () => {
    const first = step(runningJob(), failure("lore_unavailable"), T0 + SEC);
    assert.equal(first.row, "T7");
    assert.equal(first.job.state, "queued");
    assert.equal(first.job.failures, 1);
    assert.equal(first.job.availableAt, T0 + SEC + 30 * SEC);
    assert.equal(first.job.code, "lore_unavailable");
    assert.equal(first.job.attempt!.outcome, "failed");
    assertAnswer(first.answer, { status: 200, state: "queued" });

    const third = step(runningJob(T0, { failures: 2 }), failure("timeout"), T0 + SEC);
    assert.equal(third.job.state, "failed");
    assert.equal(third.job.failures, 3);
    assert.equal(third.job.code, "timeout");
    assertAnswer(third.answer, { status: 200, state: "failed" });

    for (const code of ["identity_mismatch", "repository_not_found", "revision_not_found", "baseline_mismatch", "report_too_large", "invalid_report", "forbidden_content"]) {
      const r = step(runningJob(), failure(code), T0 + SEC);
      assert.equal(r.job.state, "failed", code);
      assert.equal(r.job.failures, 0, `${code} is not counted as a retryable failure`);
      assert.equal(r.job.code, code);
    }
  });

  test("T7: a code the runner may not send (an API code, unknown) → 400, nothing changes", () => {
    for (const code of ["lost", "store_locked", "store_busy", "publication_interrupted", "digest_mismatch", "store_error", "recovery_blocked", "nonsense", ""]) {
      const job = runningJob();
      const r = step(job, failure(code), T0 + SEC);
      assert.equal(r.changed, false, code);
      assertAnswer(r.answer, { status: 400, code: "invalid_code" });
    }
  });

  test("T8: lease expired while cancel-requested → cancelled (rule E)", () => {
    const requested = step(runningJob(), { kind: "cancel" }, T0 + SEC).job;
    const r = step(requested, { kind: "expire" }, T0 + LEASE_MS);
    assert.equal(r.expired, "T8");
    assert.equal(r.job.state, "cancelled");
    assert.equal(r.job.failures, 0);
    assert.equal(r.history[0].at, T0 + LEASE_MS);
  });

  test("T9: lease expired → lost: requeued with backoff from the expiry, or failed at the 3rd", () => {
    const r = step(runningJob(), { kind: "expire" }, T0 + LEASE_MS + 5 * MIN);
    assert.equal(r.expired, "T9");
    assert.equal(r.job.state, "queued");
    assert.equal(r.job.failures, 1);
    assert.equal(r.job.code, "lost");
    assert.equal(r.job.attempt!.outcome, "lost");
    assert.equal(r.job.availableAt, T0 + LEASE_MS + 30 * SEC, "backoff counts from leaseExpiresAt, not from when the expiry is noticed");
    const last = step(runningJob(T0, { failures: 2 }), { kind: "expire" }, T0 + LEASE_MS);
    assert.equal(last.job.state, "failed");
    assert.equal(last.job.code, "lost");
    assert.equal(last.job.failures, 3);
  });

  test("T10: a runner call that is not current (other token, other runner) → 409 stale, unchanged, stale_call recorded", () => {
    const job = runningJob();
    const calls: LifecycleEvent[] = [
      heartbeat("wrong"), heartbeat(TOKEN, OTHER_RUNNER.id), failure("lore_error", "wrong"),
      commitEvent(job, { token: "wrong" }), commitEvent(job, { runnerId: OTHER_RUNNER.id }),
    ];
    for (const event of calls) {
      const r = step(job, event, T0 + SEC);
      assert.equal(r.row, "T10", event.kind);
      assert.equal(r.job, job, "unchanged");
      assertAnswer(r.answer, { status: 409, code: "stale" });
      assert.deepEqual(r.history.map(h => h.kind), ["stale_call"]);
    }
    // Admission of a stale offer: 409 from the headers, nothing recorded.
    for (const o of [offer({ token: "wrong" }), offer({ runnerId: OTHER_RUNNER.id })]) {
      const a = admit(job, o, T0 + SEC);
      assert.equal(a.row, "T10.projected");
      assertAnswer(a.answer, { status: 409, code: "stale" });
    }
  });

  test("T10b: heartbeat or failure with a finished attempt's token: 410 if it ended cancelled, else 409 stale", () => {
    const cancelledByT5 = step(step(runningJob(), { kind: "cancel" }, T0 + SEC).job, heartbeat(), T0 + 2 * SEC).job;
    const cancelledByT8 = step(step(runningJob(), { kind: "cancel" }, T0 + SEC).job, { kind: "expire" }, T0 + LEASE_MS).job;
    const requeued = step(runningJob(), failure("lore_error"), T0 + SEC).job;
    const lost = step(runningJob(), { kind: "expire" }, T0 + LEASE_MS).job;
    for (const [job, status] of [[cancelledByT5, 410], [cancelledByT8, 410], [requeued, 409], [lost, 409]] as const) {
      for (const event of [heartbeat(), failure("lore_error")]) {
        const r = step(job, event, T0 + 2 * MIN);
        assert.equal(r.row, "T10b");
        assert.equal(r.changed, false);
        assertAnswer(r.answer, status === 410 ? { status, code: "cancelled", state: job.state } : { status, code: "stale" });
      }
    }
    // Section 12: a heartbeat of the attempt whose result is being published gets 200 publishing;
    // its failure call gets 409 stale (a publishing job can't fail from the runner).
    const pub = publishingJob();
    const hb = step(pub, heartbeat(), T0 + 2 * SEC);
    assert.equal(hb.row, "S12.heartbeat_publishing");
    assert.equal(hb.job, pub);
    assertAnswer(hb.answer, { status: 200, state: "publishing" });
    assertAnswer(step(pub, failure("lore_error"), T0 + 2 * SEC).answer, { status: 409, code: "stale" });
    assertAnswer(step(pub, heartbeat("wrong"), T0 + 2 * SEC).answer, { status: 409, code: "stale" });
    // Another runner presenting the cancelled attempt's token is not "this attempt": 409.
    assertAnswer(step(cancelledByT5, heartbeat(TOKEN, OTHER_RUNNER.id), T0 + 3 * SEC).answer, { status: 409, code: "stale" });
  });

  test("T11: published (the attempt's generation) → succeeded, not external", () => {
    const r = step(publishingJob(), { kind: "published", generation: GEN }, T0 + 2 * SEC);
    assert.equal(r.row, "T11");
    assert.equal(r.job.state, "succeeded");
    assert.equal(r.job.publishedGeneration, GEN);
    assert.equal(r.job.external, false);
    assert.equal(r.job.attempt!.outcome, "succeeded");
    assert.equal(r.answer, null);
  });

  test("T12: an existing report that must not be replaced → succeeded with its generation, external", () => {
    const r = step(publishingJob(), { kind: "kept_existing", generation: GEN2 }, T0 + 2 * SEC);
    assert.equal(r.row, "T12");
    assert.equal(r.job.state, "succeeded");
    assert.equal(r.job.publishedGeneration, GEN2);
    assert.equal(r.job.external, true);
  });

  test("T13: lock held or rename busy at publication → queued + 30 s, deferrals + 1, result discarded", () => {
    for (const code of ["store_locked", "store_busy"] as const) {
      const r = step(publishingJob(), { kind: "deferred", code }, T0 + 2 * SEC);
      assert.equal(r.row, "T13");
      assert.equal(r.job.state, "queued");
      assert.equal(r.job.deferrals, 1);
      assert.equal(r.job.failures, 0);
      assert.equal(r.job.availableAt, T0 + 2 * SEC + 30 * SEC);
      assert.equal(r.job.attempt!.outcome, "deferred");
      assert.equal(r.job.code, code);
    }
  });

  test("T14: the 10th deferral → failed with its code, deferrals = 10", () => {
    for (const code of ["store_locked", "store_busy"] as const) {
      const r = step(publishingJob(T0, { deferrals: 9 }), { kind: "deferred", code }, T0 + 2 * SEC);
      assert.equal(r.row, "T14");
      assert.equal(r.job.state, "failed");
      assert.equal(r.job.code, code);
      assert.equal(r.job.deferrals, LIMITS.deferrals);
    }
  });

  test("T15: a claim that finds the key's lock file → deferral, no claim made; at the 10th → failed", () => {
    const r = step(newJob(), claimEvent({ lockPresent: true }), T0);
    assert.equal(r.row, "T15");
    assert.equal(r.job.state, "queued");
    assert.equal(r.job.claims, 0, "a claim-time deferral makes no claim");
    assert.equal(r.job.attempt, null);
    assert.equal(r.job.deferrals, 1);
    assert.equal(r.job.availableAt, T0 + 30 * SEC);
    assert.equal(r.answer, null, "the claim moves on to the next job");
    const last = step({ ...newJob(), deferrals: 9 }, claimEvent({ lockPresent: true }), T0);
    assert.equal(last.job.state, "failed");
    assert.equal(last.job.code, "store_locked");
    assert.equal(last.job.deferrals, 10);
  });

  test("T16: interrupted (publishing; running only through R0) → queued now, interruptions + 1", () => {
    for (const [job, event] of [[publishingJob(), { kind: "interrupted" }], [runningJob(), { kind: "restart" }]] as [Job, LifecycleEvent][]) {
      const r = step(job, event, T0 + 5 * SEC);
      assert.equal(r.row, "T16");
      assert.equal(r.job.state, "queued");
      assert.equal(r.job.availableAt, T0 + 5 * SEC);
      assert.equal(r.job.interruptions, 1);
      assert.equal(r.job.failures, 0);
      assert.equal(r.job.attempt!.outcome, "interrupted");
    }
  });

  test("T17: the 3rd interruption → failed publication_interrupted, interruptions = 3", () => {
    for (const [job, event] of [[publishingJob(T0, { interruptions: 2 }), { kind: "interrupted" }], [runningJob(T0, { interruptions: 2 }), { kind: "restart" }]] as [Job, LifecycleEvent][]) {
      const r = step(job, event, T0 + 5 * SEC);
      assert.equal(r.row, "T17");
      assert.equal(r.job.state, "failed");
      assert.equal(r.job.code, "publication_interrupted");
      assert.equal(r.job.interruptions, LIMITS.interruptions);
    }
  });

  test("T18: publication refused → failed with store_error, store_conflict or recovery_blocked", () => {
    for (const code of ["store_error", "store_conflict", "recovery_blocked"] as const) {
      const r = step(publishingJob(), { kind: "publication_refused", code }, T0 + 2 * SEC);
      assert.equal(r.row, "T18");
      assert.equal(r.job.state, "failed");
      assert.equal(r.job.code, code);
    }
  });

  test("T19: cancel while queued → cancelled, 200", () => {
    const r = step(newJob(), { kind: "cancel" }, T0 + SEC);
    assert.equal(r.row, "T19");
    assert.equal(r.job.state, "cancelled");
    assertAnswer(r.answer, { status: 200, state: "cancelled" });
  });

  test("T20: cancel while running → still running, cancelRequested, 202 (repeatable)", () => {
    const r = step(runningJob(), { kind: "cancel" }, T0 + SEC);
    assert.equal(r.row, "T20");
    assert.equal(r.job.state, "running");
    assert.equal(r.job.attempt!.cancelRequested, true);
    assertAnswer(r.answer, { status: 202, state: "running" });
    const again = step(r.job, { kind: "cancel" }, T0 + 2 * SEC);
    assert.equal(again.row, "T20");
    assert.equal(again.changed, false);
  });

  test("T21: cancel while publishing → unchanged, 409 publication_in_progress", () => {
    const job = publishingJob();
    const r = step(job, { kind: "cancel" }, T0 + 2 * SEC);
    assert.equal(r.row, "T21");
    assert.equal(r.job, job);
    assertAnswer(r.answer, { status: 409, code: "publication_in_progress", state: "publishing" });
  });

  test("T22: cancel of a terminal job → unchanged, 200 with its state", () => {
    for (const job of Object.values(TERMINAL_JOBS())) {
      const r = step(job, { kind: "cancel" }, T0 + 5 * SEC);
      assert.equal(r.row, "T22");
      assert.equal(r.changed, false);
      assertAnswer(r.answer, { status: 200, state: job.state });
    }
  });

  test("T23: retry of failed or cancelled → queued, new cycle, counters reset, replace kept", () => {
    const { failed, cancelled } = TERMINAL_JOBS();
    for (const base of [failed, cancelled]) {
      const job = { ...base, replace: true, replaceGeneration: GEN2, failures: 2, deferrals: 4, interruptions: 1, claims: 7 };
      const r = step(job, { kind: "retry" }, T0 + 10 * SEC);
      assert.equal(r.row, "T23");
      assert.equal(r.job.state, "queued");
      assert.equal(r.job.cycle, job.cycle + 1);
      assert.deepEqual([r.job.claims, r.job.failures, r.job.deferrals, r.job.interruptions], [0, 0, 0, 0]);
      assert.equal(r.job.availableAt, T0 + 10 * SEC);
      assert.equal(r.job.attempt, null);
      assert.equal(r.job.code, null);
      assert.equal(r.job.replace, true);
      assert.equal(r.job.replaceGeneration, GEN2);
      assertAnswer(r.answer, { status: 200, state: "queued" });
    }
  });

  test("T24: replace of succeeded → queued, new cycle, replace with the store's current generation", () => {
    const { succeeded } = TERMINAL_JOBS();
    for (const current of [GEN, null]) {
      const r = step(succeeded, { kind: "replace", currentGeneration: current }, T0 + 10 * SEC);
      assert.equal(r.row, "T24");
      assert.equal(r.job.state, "queued");
      assert.equal(r.job.cycle, 2);
      assert.equal(r.job.replace, true);
      assert.equal(r.job.replaceGeneration, current);
      assert.equal(r.job.publishedGeneration, null);
      assertAnswer(r.answer, { status: 200, state: "queued" });
    }
  });

  test("T25: retry or replace while active → 409 job_active", () => {
    for (const job of [newJob(), runningJob(), publishingJob()]) {
      for (const event of [{ kind: "retry" }, { kind: "replace", currentGeneration: null }] as LifecycleEvent[]) {
        const r = step(job, event, T0 + 2 * SEC);
        assert.equal(r.row, "T25");
        assert.equal(r.changed, false);
        assertAnswer(r.answer, { status: 409, code: "job_active", state: job.state });
      }
    }
  });

  test("T26: retry of succeeded → 409 (use replace)", () => {
    const r = step(TERMINAL_JOBS().succeeded, { kind: "retry" }, T0 + 5 * SEC);
    assert.equal(r.row, "T26");
    assert.equal(r.changed, false);
    assertAnswer(r.answer, { status: 409, code: "use_replace", state: "succeeded" });
  });

  test("T27: replace of failed or cancelled → as T24", () => {
    const { failed, cancelled } = TERMINAL_JOBS();
    for (const job of [failed, cancelled]) {
      const r = step(job, { kind: "replace", currentGeneration: GEN3 }, T0 + 5 * SEC);
      assert.equal(r.row, "T27");
      assert.equal(r.job.state, "queued");
      assert.equal(r.job.replace, true);
      assert.equal(r.job.replaceGeneration, GEN3);
      assert.equal(r.job.cycle, job.cycle + 1);
    }
  });

  test("T28: a result refused by the API's validation → failed with the code, 422; counters unchanged", () => {
    for (const code of VALIDATION_CODES) {
      const job = runningJob(T0, { failures: 1, deferrals: 3 });
      const r = step(job, commitEvent(job, { verdict: { kind: "refused", code } }), T0 + SEC);
      assert.equal(r.row, "T28", code);
      assert.equal(r.job.state, "failed");
      assert.equal(r.job.code, code);
      assert.equal(r.job.failures, 1);
      assert.equal(r.job.deferrals, 3);
      assertAnswer(r.answer, { status: 422, code, state: "failed" });
    }
  });

  test("T28: T6's envelope guards: digest, key, generation, base", () => {
    const job = runningJob();
    const cases: [ReturnType<typeof validVerdict>, ValidationCode][] = [
      [validVerdict(job, { digest: DIGEST2 }), "digest_mismatch"],
      [validVerdict(job, { key: { ...KEY, revision: "f".repeat(64) } }), "invalid_report"],
      [validVerdict(job, { key: { ...KEY, processorVersion: "2" } }), "invalid_report"],
      [validVerdict(job, { generation: GEN2 }), "invalid_report"],
      [validVerdict(job, { baseline: "root" }), "baseline_mismatch"],
    ];
    for (const [verdict, code] of cases) {
      const r = step(job, commitEvent(job, { verdict }), T0 + SEC);
      assert.equal(r.row, "T28", code);
      assert.equal(r.job.state, "failed");
      assertAnswer(r.answer, { status: 422, code, state: "failed" });
    }
  });
});

describe("events with no row in the table", () => {
  test("the API's publication events outside publishing throw and change nothing", () => {
    const { succeeded, failed, cancelled } = TERMINAL_JOBS();
    const events: LifecycleEvent[] = [
      { kind: "published", generation: GEN }, { kind: "kept_existing", generation: GEN2 },
      { kind: "deferred", code: "store_locked" }, { kind: "publication_refused", code: "store_error" },
    ];
    for (const job of [newJob(), runningJob(), succeeded, failed, cancelled]) {
      for (const event of events) assert.throws(() => step(job, event, T0 + 5 * SEC), InvalidTransitionError, `${event.kind} in ${job.state}`);
    }
  });

  test("interrupted outside publishing throws (a running attempt is interrupted only by R0)", () => {
    for (const job of [newJob(), runningJob(), ...Object.values(TERMINAL_JOBS())]) {
      assert.throws(() => step(job, { kind: "interrupted" }, T0 + 5 * SEC), InvalidTransitionError);
    }
  });

  test("published with another generation, kept_existing with the attempt's own: refused", () => {
    assert.throws(() => step(publishingJob(), { kind: "published", generation: GEN2 }, T0 + 2 * SEC), InvalidTransitionError);
    assert.throws(() => step(publishingJob(), { kind: "kept_existing", generation: GEN }, T0 + 2 * SEC), InvalidTransitionError);
  });

  test("malformed claim fields and times are refused", () => {
    assert.throws(() => step(newJob(), { ...claimEvent(), generation: "xyz" } as LifecycleEvent, T0), TypeError);
    assert.throws(() => step(newJob(), { ...claimEvent(), tokenHash: TOKEN } as LifecycleEvent, T0), TypeError);
    assert.throws(() => step(newJob(), claimEvent(), -1), RangeError);
    assert.throws(() => step(newJob(), claimEvent(), 1.5), RangeError);
  });
});

describe("A33.4 cancel against result: first commit wins", () => {
  test("cancel commits first → the result gets 410, cancelled, nothing to publish", () => {
    const job = runningJob();
    const afterCancel = step(job, { kind: "cancel" }, T0 + SEC);
    const result = step(afterCancel.job, commitEvent(job), T0 + 2 * SEC);
    assert.equal(result.row, "T5");
    assert.equal(result.job.state, "cancelled");
    assertAnswer(result.answer, { status: 410, code: "cancelled", state: "cancelled" });
    // A later resend is still 410, never 202.
    assertAnswer(step(result.job, commitEvent(job), T0 + 3 * SEC).answer, { status: 410, code: "cancelled", state: "cancelled" });
  });

  test("result commits first → publishing; the cancel gets 409 and publication completes", () => {
    const job = runningJob();
    const result = step(job, commitEvent(job), T0 + SEC);
    assert.equal(result.job.state, "publishing");
    const cancel = step(result.job, { kind: "cancel" }, T0 + 2 * SEC);
    assertAnswer(cancel.answer, { status: 409, code: "publication_in_progress", state: "publishing" });
    const done = step(cancel.job, { kind: "published", generation: GEN }, T0 + 3 * SEC);
    assert.equal(done.job.state, "succeeded");
  });
});

describe("A33.5 a call at or after leaseExpiresAt is refused, with and without a reclaim", () => {
  const expiry = T0 + LEASE_MS;
  const calls = (job: Job): LifecycleEvent[] => [heartbeat(), failure("lore_error"), commitEvent(job)];

  test("one millisecond before the expiry the attempt is still current", () => {
    const job = runningJob();
    assert.equal(isCurrent(job, RUNNER.id, TOKEN, expiry - 1), true);
    assert.equal(step(job, heartbeat(), expiry - 1).row, "T4");
    assert.equal(step(job, commitEvent(job), expiry - 1).row, "T6");
    assert.equal(admit(job, offer(), expiry - 1).proceed, true);
  });

  test("at the expiry, no sweep, no reclaim: 409 and the attempt is lost", () => {
    const job = runningJob();
    assert.equal(isCurrent(job, RUNNER.id, TOKEN, expiry), false);
    for (const event of calls(job)) {
      for (const now of [expiry, expiry + 1]) {
        const r = step(job, event, now);
        assert.equal(r.expired, "T9", `${event.kind} at +${now - expiry}`);
        assertAnswer(r.answer, { status: 409, code: "stale" });
        assert.equal(r.job.state, "queued");
        assert.equal(r.job.attempt!.outcome, "lost");
        // Admission projects the expiry (409) and writes nothing: the input is still running.
        const a = admit(job, offer(), now);
        assert.equal(a.proceed, false);
        assertAnswer(a.answer, { status: 409, code: "stale" });
        assert.equal(job.state, "running");
      }
    }
  });

  test("after a reclaim by another runner: 409, and the new attempt is unaffected", () => {
    const job = runningJob();
    const lost = step(job, { kind: "expire" }, expiry).job;
    const reclaimed = step(lost, claimEvent({ runner: OTHER_RUNNER, token: "token-2", generation: GEN2, attemptId: "attempt-2" }), lost.availableAt).job;
    for (const event of calls(job)) {
      const r = step(reclaimed, event, lost.availableAt + SEC);
      assert.equal(r.row, "T10", event.kind);
      assert.equal(r.job, reclaimed);
      assertAnswer(r.answer, { status: 409, code: "stale" });
    }
    assertAnswer(admit(reclaimed, offer(), lost.availableAt + SEC).answer, { status: 409, code: "stale" });
  });

  test("a heartbeat does not resurrect an expired lease", () => {
    const job = runningJob();
    const r = step(job, heartbeat(), expiry);
    assert.notEqual(r.row, "T4");
    assert.equal(r.job.state, "queued");
  });
});

describe("A33.6 three failures: exactly two delays (30 s, 2 min), then failed with the last code", () => {
  test("delays, claimability and the final code", () => {
    let job = newJob();
    let now = T0;
    const delays: number[] = [];
    const codes = ["lore_unavailable", "worker_crashed", "timeout"];
    for (const [i, code] of codes.entries()) {
      job = step(job, claimEvent({ token: `t${i}`, attemptId: `a${i}` }), now).job;
      now += 10 * SEC;
      job = step(job, failure(code, `t${i}`), now).job;
      if (job.state === "queued") {
        delays.push(job.availableAt - now);
        assert.equal(step(job, claimEvent({ token: "x" }), job.availableAt - 1).row, "claim.not_due");
        now = job.availableAt;
      }
    }
    assert.deepEqual(delays, [...FAILURE_BACKOFF_MS]);
    assert.deepEqual(delays, [30 * SEC, 2 * MIN]);
    assert.equal(job.state, "failed");
    assert.equal(job.code, "timeout");
    assert.equal(job.failures, 3);
  });

  test("lost leases count as failures with the same backoff", () => {
    let job = newJob();
    let now = T0;
    for (let i = 0; i < 3; i++) {
      job = step(job, claimEvent({ token: `t${i}`, attemptId: `a${i}` }), now).job;
      const lease = job.attempt!.leaseExpiresAt;
      job = step(job, { kind: "expire" }, lease + 7 * SEC).job;
      if (i < 2) assert.equal(job.availableAt - lease, FAILURE_BACKOFF_MS[i]);
      now = Math.max(job.availableAt, lease + 7 * SEC);
    }
    assert.equal(job.state, "failed");
    assert.equal(job.code, "lost");
  });
});

describe("A33.7 counters: outcome L − 1 requeues, outcome L is terminal", () => {
  const atCount = (counter: "failures" | "deferrals" | "interruptions", n: number) => ({ [counter]: n }) as Partial<Job>;
  const cases = {
    failures: (over: Partial<Job>) => step(runningJob(T0, over), failure("lore_error"), T0 + SEC),
    deferrals: (over: Partial<Job>) => step(publishingJob(T0, over), { kind: "deferred", code: "store_locked" }, T0 + 2 * SEC),
    interruptions: (over: Partial<Job>) => step(publishingJob(T0, over), { kind: "interrupted" }, T0 + 2 * SEC),
  } as const;
  const terminalCode = { failures: "lore_error", deferrals: "store_locked", interruptions: "publication_interrupted" } as const;

  for (const counter of ["failures", "deferrals", "interruptions"] as const) {
    const L = LIMITS[counter];
    test(`${counter}: limit ${L}, alone and mixed with the other kinds`, () => {
      const others = { failures: 0, deferrals: 0, interruptions: 0 };
      const mixed = { failures: LIMITS.failures - 1, deferrals: LIMITS.deferrals - 1, interruptions: LIMITS.interruptions - 1 };
      for (const base of [others, mixed]) {
        const before = { ...base, ...atCount(counter, L - 2) };
        const requeue = cases[counter](before);
        assert.equal(requeue.job.state, "queued", `outcome ${L - 1} requeues`);
        assert.equal(requeue.job[counter], L - 1);
        const final = cases[counter]({ ...base, ...atCount(counter, L - 1) });
        assert.equal(final.job.state, "failed", `outcome ${L} is terminal`);
        assert.equal(final.job[counter], L);
        assert.equal(final.job.code, terminalCode[counter]);
        for (const other of ["failures", "deferrals", "interruptions"] as const) {
          if (other !== counter) assert.equal(final.job[other], base[other], `${other} unchanged by a ${counter} outcome`);
        }
      }
    });
  }

  test("deferrals and interruptions never change failures; T15 makes no claim", () => {
    let job = runningJob(T0, { failures: 1 });
    job = step(job, commitEvent(job), T0 + SEC).job;
    job = step(job, { kind: "deferred", code: "store_busy" }, T0 + 2 * SEC).job;
    assert.equal(job.failures, 1);
    job = step(job, claimEvent({ lockPresent: true }), job.availableAt).job;
    assert.equal(job.failures, 1);
    assert.equal(job.claims, 1);
    assert.equal(job.deferrals, 2);
    job = step(job, claimEvent({ token: "t2", attemptId: "a2" }), job.availableAt).job;
    job = step(job, commitEvent(job, { token: "t2" }), job.availableAt + SEC).job;
    job = step(job, { kind: "interrupted" }, job.availableAt + 2 * SEC).job;
    assert.equal(job.failures, 1);
    assert.equal(job.interruptions, 1);
    assert.equal(job.claims, 2);
  });
});

describe("F043: a committed cancel is never turned into an interruption", () => {
  const requested = () => step(runningJob(), { kind: "cancel" }, T0 + SEC).job;

  test("claim → cancel (T20) → interrupted: refused before the expiry, at it and after it; the cancel stands", () => {
    const job = requested();
    for (const now of [T0 + 2 * SEC, T0 + LEASE_MS - 1, T0 + LEASE_MS, T0 + LEASE_MS + 1, T0 + 10 * MIN]) {
      assert.throws(() => step(job, { kind: "interrupted" }, now), InvalidTransitionError, `at +${now - T0}`);
    }
    // What the job becomes instead: still cancel-requested before the expiry, cancelled (T8) at it.
    assert.equal(step(job, { kind: "expire" }, T0 + LEASE_MS - 1).job.attempt!.cancelRequested, true);
    assert.equal(step(job, { kind: "expire" }, T0 + LEASE_MS).job.state, "cancelled");
  });

  test("R0 on a cancel-requested attempt: cancelled with a valid lease, at the expiry and after it; no counter changes", () => {
    const job = requested();
    for (const now of [T0 + 2 * SEC, T0 + LEASE_MS - 1, T0 + LEASE_MS, T0 + LEASE_MS + 1]) {
      const r = step(job, { kind: "restart" }, now);
      assert.equal(r.job.state, "cancelled", `at +${now - T0}`);
      assert.deepEqual([r.job.failures, r.job.deferrals, r.job.interruptions], [0, 0, 0]);
      assert.equal(r.job.attempt!.outcome, "cancelled");
    }
  });

  test("interrupted on a running attempt without a cancel is refused too: R0 is the only way", () => {
    assert.throws(() => step(runningJob(), { kind: "interrupted" }, T0 + 2 * SEC), InvalidTransitionError);
  });
});

describe("F045: history attribution", () => {
  test("a stale call names the caller, not the current attempt", () => {
    const job = runningJob();
    const r = step(job, heartbeat("old-token", OTHER_RUNNER.id), T0 + SEC);
    const [h] = r.history;
    assert.equal(h.kind, "stale_call");
    assert.equal(h.callerRunnerId, OTHER_RUNNER.id);
    assert.equal(h.attemptId, null, "the current attempt was not affected");
    assert.equal(h.runnerId, null);
    assert.equal(JSON.stringify(r.history).includes("old-token"), false, "never the token");
  });

  test("a current runner call names both the caller and the attempt it changed", () => {
    const r = step(runningJob(), heartbeat(), T0 + SEC);
    assert.deepEqual([r.history[0].callerRunnerId, r.history[0].attemptId, r.history[0].runnerId], [RUNNER.id, "attempt-1", RUNNER.id]);
    const claim = step(newJob(), claimEvent(), T0);
    assert.deepEqual([claim.history[0].callerRunnerId, claim.history[0].attemptId], [RUNNER.id, "attempt-1"]);
  });

  test("new cycles (T23, T24, T27) name no attempt: the new cycle has none yet", () => {
    const { succeeded, failed, cancelled } = TERMINAL_JOBS();
    const lost = step(step(runningJob(T0, { failures: 2 }), { kind: "expire" }, T0 + LEASE_MS).job, { kind: "retry" }, T0 + LEASE_MS + SEC);
    const cases: [Job, LifecycleEvent, string][] = [
      [failed, { kind: "retry" }, "T23"], [cancelled, { kind: "retry" }, "T23"],
      [succeeded, { kind: "replace", currentGeneration: GEN }, "T24"], [failed, { kind: "replace", currentGeneration: null }, "T27"],
    ];
    for (const [job, event, row] of cases) {
      const [h] = step(job, event, T0 + 10 * SEC).history;
      assert.equal(h.row, row);
      assert.equal(h.cycle, job.cycle + 1);
      assert.deepEqual([h.attemptId, h.runnerId, h.callerRunnerId], [null, null, null], row);
    }
    assert.equal(lost.history.at(-1)!.attemptId, null);
  });

  test("rows that leave the attempt untouched name none: T15, T19; rule E and the API's own events name no caller", () => {
    const failedOnce = step(runningJob(), failure("lore_error"), T0 + SEC).job;
    const t15 = step(failedOnce, claimEvent({ lockPresent: true }), failedOnce.availableAt);
    assert.deepEqual([t15.history[0].row, t15.history[0].attemptId, t15.history[0].callerRunnerId], ["T15", null, RUNNER.id]);
    const t19 = step(failedOnce, { kind: "cancel" }, T0 + 2 * SEC);
    assert.deepEqual([t19.history[0].row, t19.history[0].attemptId], ["T19", null]);
    const expired = step(runningJob(), heartbeat(), T0 + LEASE_MS);
    assert.deepEqual([expired.history[0].row, expired.history[0].attemptId, expired.history[0].callerRunnerId], ["T9", "attempt-1", null]);
    const published = step(publishingJob(), { kind: "published", generation: GEN }, T0 + 2 * SEC);
    assert.deepEqual([published.history[0].attemptId, published.history[0].callerRunnerId], ["attempt-1", null]);
  });
});
