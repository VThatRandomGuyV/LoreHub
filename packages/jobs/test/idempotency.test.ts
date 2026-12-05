/**
 * A33.8: every row of the result idempotency table (section 9), for the admission from
 * headers (`admitResult`, read-only, before the body is read) and, where the body was read,
 * for the commit transaction (`result_commit`). Nothing but the first row may proceed to read
 * a body, and admission never changes the job (I3).
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { LEASE_MS, type Answer, type Job, type LifecycleEvent } from "../src/index.ts";
import {
  DIGEST, DIGEST2, GEN, GEN2, MIN, OTHER_RUNNER, RUNNER, SEC, T0, TOKEN,
  admit, assertAnswer, claimEvent, commitEvent, failure, newJob, offer, publishingJob, runningJob, step,
} from "./helpers.ts";

interface Outcome { via: "admission" | "commit"; row: string; answer: Answer | null; proceed: boolean; changed: boolean }

/** A result sent both ways to a job: admitted from its headers, and committed after its body. */
function results(job: Job, digest: string, now: number, token = TOKEN, runnerId = RUNNER.id): Outcome[] {
  const a = admit(job, offer({ digest, token, runnerId }), now);
  const c = step(job, commitEvent(runningJob(), { digest, token, runnerId }), now);
  return [
    { via: "admission", row: a.row, answer: a.answer, proceed: a.proceed, changed: false },
    { via: "commit", row: c.row, answer: c.answer, proceed: false, changed: c.changed },
  ];
}

describe("A33.8 section 9: result idempotency per job state", () => {
  test("running, current, lease valid, no reservation → admitted (nothing changes); the commit then gives T6 or T28", () => {
    const job = runningJob();
    const a = admit(job, offer(), T0 + SEC);
    assert.equal(a.row, "S9.admit");
    assert.equal(a.proceed, true);
    assert.equal(a.answer, null);
    assert.equal(step(job, commitEvent(job), T0 + 2 * SEC).row, "T6");
    assert.equal(step(job, commitEvent(job, { verdict: { kind: "refused", code: "invalid_report" } }), T0 + 2 * SEC).row, "T28");
  });

  test("running, a request of this attempt holds the reservation → 409 result_in_progress, Retry-After 2, same or other digest", () => {
    const job = runningJob();
    for (const digest of [DIGEST, DIGEST2]) {
      const a = admit(job, offer({ digest, reserved: true }), T0 + SEC);
      assert.equal(a.row, "S9.result_in_progress");
      assert.equal(a.proceed, false);
      assertAnswer(a.answer, { status: 409, code: "result_in_progress", retryAfterSeconds: 2 });
    }
  });

  test("publishing with this attempt: same digest → 202 publishing, Retry-After 2; other digest → 409 digest_conflict; nothing changes", () => {
    const job = publishingJob();
    for (const r of results(job, DIGEST, T0 + 2 * SEC)) {
      assert.equal(r.row, "S9.publishing", r.via);
      assert.equal(r.proceed, false, "the body is not read");
      assert.equal(r.changed, false);
      assertAnswer(r.answer, { status: 202, state: "publishing", retryAfterSeconds: 2 });
    }
    for (const r of results(job, DIGEST2, T0 + 2 * SEC)) {
      assert.equal(r.row, "S9.digest_conflict");
      assert.equal(r.changed, false);
      assertAnswer(r.answer, { status: 409, code: "digest_conflict" });
    }
  });

  test("succeeded from this attempt: same digest → 200 published with the generation; other → 409 digest_conflict", () => {
    const job = step(publishingJob(), { kind: "published", generation: GEN }, T0 + 2 * SEC).job;
    for (const r of results(job, DIGEST, T0 + 3 * SEC)) {
      assert.equal(r.row, "S9.succeeded");
      assertAnswer(r.answer, { status: 200, state: "succeeded", published: "attempt", generation: GEN });
    }
    for (const r of results(job, DIGEST2, T0 + 3 * SEC)) assertAnswer(r.answer, { status: 409, code: "digest_conflict" });
  });

  test("succeeded external during this attempt: same digest → 200 external with that generation; other → 409 digest_conflict", () => {
    const job = step(publishingJob(), { kind: "kept_existing", generation: GEN2 }, T0 + 2 * SEC).job;
    for (const r of results(job, DIGEST, T0 + 3 * SEC)) {
      assert.equal(r.row, "S9.succeeded_external");
      assertAnswer(r.answer, { status: 200, state: "succeeded", published: "external", generation: GEN2 });
    }
    for (const r of results(job, DIGEST2, T0 + 3 * SEC)) assertAnswer(r.answer, { status: 409, code: "digest_conflict" });
  });

  describe("anything else → 409 stale (410 only if this attempt ended cancelled)", () => {
    const publishing = publishingJob();
    const cases: [string, Job, 409 | 410][] = [
      ["requeued after a deferral", step(publishing, { kind: "deferred", code: "store_locked" }, T0 + 2 * SEC).job, 409],
      ["requeued after an interruption", step(publishing, { kind: "interrupted" }, T0 + 2 * SEC).job, 409],
      ["requeued after expiry", step(runningJob(), { kind: "expire" }, T0 + LEASE_MS).job, 409],
      ["failed (final code)", step(runningJob(), failure("identity_mismatch"), T0 + SEC).job, 409],
      ["failed (refused at publication)", step(publishing, { kind: "publication_refused", code: "store_error" }, T0 + 2 * SEC).job, 409],
      ["cancelled by this attempt's cancel", step(step(runningJob(), { kind: "cancel" }, T0 + SEC).job, failure("lore_error"), T0 + 2 * SEC).job, 410],
      ["cancelled while queued (no attempt of ours)", step(newJob(), { kind: "cancel" }, T0 + SEC).job, 409],
    ];
    for (const [name, job, status] of cases) {
      test(name, () => {
        for (const digest of [DIGEST, DIGEST2]) {
          for (const r of results(job, digest, T0 + 10 * MIN)) {
            assert.equal(r.proceed, false);
            assert.equal(r.changed, false);
            assertAnswer(r.answer, status === 410 ? { status, code: "cancelled", state: job.state } : { status, code: "stale" });
          }
        }
      });
    }

    test("another attempt is current (reclaimed): the old token → 409 stale, the new attempt unaffected", () => {
      const lost = step(runningJob(), { kind: "expire" }, T0 + LEASE_MS).job;
      const reclaimed = step(lost, claimEvent({ runner: OTHER_RUNNER, token: "t2", generation: GEN2, attemptId: "a2" }), lost.availableAt).job;
      for (const r of results(reclaimed, DIGEST, lost.availableAt + SEC)) {
        assert.equal(r.changed, false);
        assertAnswer(r.answer, { status: 409, code: "stale" });
      }
    });

    test("an older cycle's token after a retry or replace → 409 stale", () => {
      const cancelled = step(step(runningJob(), { kind: "cancel" }, T0 + SEC).job, failure("lore_error"), T0 + 2 * SEC).job;
      const retried = step(cancelled, { kind: "retry" }, T0 + 3 * SEC).job;
      const succeeded = step(publishingJob(), { kind: "published", generation: GEN }, T0 + 2 * SEC).job;
      const replaced = step(succeeded, { kind: "replace", currentGeneration: GEN }, T0 + 3 * SEC).job;
      for (const job of [retried, replaced]) {
        for (const r of results(job, DIGEST, T0 + 4 * SEC)) assertAnswer(r.answer, { status: 409, code: "stale" });
        const heartbeat: LifecycleEvent = { kind: "heartbeat", runnerId: RUNNER.id, token: TOKEN };
        assertAnswer(step(job, heartbeat, T0 + 4 * SEC).answer, { status: 409, code: "stale" });
      }
    });
  });
});

describe("I3: admission is read-only, as section 10.4 specifies", () => {
  test("a cancel-requested attempt: admission answers 410 and commits nothing; the commit transaction ends it (T5)", () => {
    const job = step(runningJob(), { kind: "cancel" }, T0 + SEC).job;
    const a = admit(job, offer(), T0 + 2 * SEC);
    assertAnswer(a.answer, { status: 410, code: "cancelled" });
    assert.equal(job.state, "running", "admission did not commit T5");
    assert.equal(step(job, commitEvent(job), T0 + 2 * SEC).row, "T5");
  });

  test("an expired lease: admission projects rule E (409), the job is not written", () => {
    const job = runningJob();
    const a = admit(job, offer(), T0 + LEASE_MS);
    assertAnswer(a.answer, { status: 409, code: "stale" });
    assert.equal(job.state, "running");
    assert.equal(job.attempt!.outcome, null);
  });

  test("admission and the commit give the same answer whenever the job is not running", () => {
    const jobs = [publishingJob(), step(publishingJob(), { kind: "published", generation: GEN }, T0 + 2 * SEC).job, step(newJob(), { kind: "cancel" }, T0).job];
    for (const job of jobs) {
      for (const digest of [DIGEST, DIGEST2]) {
        const [a, c] = results(job, digest, T0 + 3 * SEC);
        assert.deepEqual([a.row, a.answer], [c.row, c.answer], job.state);
      }
    }
  });
});
