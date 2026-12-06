/**
 * Stage 4a additions to the pure rules (docs/design/report-processing-pipeline.md, section
 * 10.3): PD-15 lock staging files in recovery (A34.10's decision half: a staging file is removed
 * only if it names G) and in R1, and the reconciliation of the two stores (A34.9's decision
 * half: every divergence row, fenced, never a report change).
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  decidePublicationRecovery, decideReconciliation, findLiveOwners, planStartup, transition, InMemoryJobStore, FakeClock,
  type HostIdentity, type Job, type LockObservation, type LockStagingObservation, type PublicationObservation, type ReportObservation,
} from "../src/index.ts";
import { GEN, GEN2, GEN3, KEY, SEC, T0, deepFreeze, publishingJob, runningJob, step } from "./helpers.ts";

const LOCK_PATH = "/store/.locks/key.lock";
const STAGING = (g: string) => `${LOCK_PATH}.tmp-${g}`;
const HOST: HostIdentity = { hostname: "api-host", pid: 1000, isAlive: pid => pid === 1000 || pid === 4242 };
const MISSING = { kind: "missing" } as const;
const lockOf = (generation: string, pid = 7, hostname = HOST.hostname): LockObservation => ({ kind: "record", generation, hostname, pid });
const staged = (generation: string, lock: LockObservation): LockStagingObservation => ({ generation, path: STAGING(generation), lock });

function seen(report: ReportObservation, lock: LockObservation, lockStaging: LockStagingObservation[], temporaries: string[] = []): PublicationObservation {
  return { report, lock, lockPath: LOCK_PATH, temporaries, lockStaging };
}

describe("PD-15: lock staging files in recovery (A34.10)", () => {
  test("killed between the staging write and the link: no lock, staging G removed, interruption", () => {
    for (const content of [lockOf(GEN), { kind: "unreadable" } as const]) {
      const d = decidePublicationRecovery(deepFreeze(publishingJob()), deepFreeze(seen(MISSING, MISSING, [staged(GEN, content)])));
      assert.equal(d.case, "interrupted");
      assert.deepEqual(d.actions, [{ kind: "remove_lock_staging", generation: GEN, path: STAGING(GEN) }], content.kind);
      assert.equal(transition(publishingJob(), d.event, T0 + SEC).row, "T16");
    }
  });

  test("killed after the link, before the staging name was removed: staging G, then lock G, in that order", () => {
    const d = decidePublicationRecovery(publishingJob(), seen(MISSING, lockOf(GEN), [staged(GEN, lockOf(GEN))], [GEN]));
    assert.deepEqual(d.actions, [
      { kind: "remove_temporary", generation: GEN },
      { kind: "remove_lock_staging", generation: GEN, path: STAGING(GEN) },
      { kind: "remove_lock", generation: GEN, lockPath: LOCK_PATH },
    ]);
  });

  test("a staging file of another generation, or one whose record names another generation, is never removed", () => {
    const d = decidePublicationRecovery(publishingJob(), seen(MISSING, MISSING, [staged(GEN2, lockOf(GEN2)), staged(GEN3, { kind: "unreadable" }), staged(GEN, lockOf(GEN2))]));
    assert.equal(d.case, "interrupted");
    assert.deepEqual(d.actions, []);
  });

  test("report G published: G's staging file goes too, before the lock; an unreadable lock is still left and listed", () => {
    const report = { kind: "valid", generation: GEN } as const;
    assert.deepEqual(decidePublicationRecovery(publishingJob(), seen(report, lockOf(GEN), [staged(GEN, lockOf(GEN))])).actions.map(a => a.kind),
      ["remove_lock_staging", "remove_lock"]);
    const unreadable = decidePublicationRecovery(publishingJob(), seen(report, { kind: "unreadable" }, [staged(GEN, lockOf(GEN))]));
    assert.equal(unreadable.case, "published_lock_unreadable");
    assert.deepEqual(unreadable.actions.map(a => a.kind), ["remove_lock_staging"]);
    assert.equal(unreadable.lockLeft, LOCK_PATH);
  });

  test("blocked cases touch nothing, staging files included (I5)", () => {
    const invalid = decidePublicationRecovery(publishingJob(), seen({ kind: "invalid" }, lockOf(GEN), [staged(GEN, lockOf(GEN))], [GEN]));
    assert.equal(invalid.case, "report_invalid");
    assert.deepEqual(invalid.actions, []);
    const unreadableLock = decidePublicationRecovery(publishingJob(), seen(MISSING, { kind: "unreadable" }, [staged(GEN, lockOf(GEN))], [GEN]));
    assert.equal(unreadableLock.case, "lock_unreadable");
    assert.deepEqual(unreadableLock.actions, []);
  });

  test("R1: a staging file of G with a live other pid on this host refuses the start, and nothing is planned", () => {
    const observations = new Map([["1", seen(MISSING, MISSING, [staged(GEN, lockOf(GEN, 4242))])]]);
    const job = publishingJob(T0, { id: "1" });
    assert.deepEqual(findLiveOwners([job], observations, HOST), [{ jobId: "1", lockPath: STAGING(GEN), pid: 4242 }]);
    const plan = planStartup([job, runningJob(T0, { id: "2" })], observations, HOST, T0 + SEC);
    assert.equal(plan.kind, "refuse");
    // Not a live owner: our own pid, a dead pid, another host, another generation.
    for (const lock of [lockOf(GEN, 1000), lockOf(GEN, 99), lockOf(GEN, 4242, "elsewhere"), lockOf(GEN2, 4242)]) {
      assert.deepEqual(findLiveOwners([job], new Map([["1", seen(MISSING, MISSING, [staged(GEN, lock)])]]), HOST), [], JSON.stringify(lock));
    }
  });

  test("an observation without lockStaging (older callers) behaves as before", () => {
    const d = decidePublicationRecovery(publishingJob(), { report: MISSING, lock: lockOf(GEN), lockPath: LOCK_PATH, temporaries: [GEN] });
    assert.deepEqual(d.actions.map(a => a.kind), ["remove_temporary", "remove_lock"]);
  });
});

describe("reconciliation of the two stores (section 10.3): decisions and fenced events", () => {
  const succeeded = (generation = GEN, over: Partial<Job> = {}): Job => {
    const pub = publishingJob();
    return { ...step(pub, { kind: "published", generation: pub.attempt!.generation }, T0 + SEC).job, publishedGeneration: generation, ...over };
  };

  test("succeeded, report missing: a new cycle, requeued at once, counters and outcome reset", () => {
    const job = succeeded();
    const d = decideReconciliation(job, MISSING);
    assert.deepEqual(d, { kind: "event", event: { kind: "report_missing", expectGeneration: GEN } });
    const r = transition(job, (d as Extract<typeof d, { kind: "event" }>).event, T0 + 2 * SEC);
    assert.equal(r.row, "RC.report_missing");
    assert.equal(r.job.state, "queued");
    assert.equal(r.job.cycle, job.cycle + 1);
    assert.equal(r.job.availableAt, T0 + 2 * SEC);
    assert.equal(r.job.publishedGeneration, null);
    assert.equal(r.job.replace, false);
    assert.equal(r.job.attempt, null, "the old attempt's token is stale");
    assert.equal(r.history.length, 1);
    assert.equal(r.history[0]!.from, "succeeded");
  });

  test("succeeded, another valid generation: external with that generation, state unchanged", () => {
    const job = succeeded();
    const d = decideReconciliation(job, { kind: "valid", generation: GEN3 });
    assert.deepEqual(d, { kind: "event", event: { kind: "report_replaced", expectGeneration: GEN, generation: GEN3 } });
    const r = transition(job, (d as Extract<typeof d, { kind: "event" }>).event, T0 + 2 * SEC);
    assert.equal(r.row, "RC.external");
    assert.equal(r.job.state, "succeeded");
    assert.equal(r.job.publishedGeneration, GEN3);
    assert.equal(r.job.external, true);
  });

  test("succeeded, same generation: nothing; invalid: listed, untouched; other states: nothing", () => {
    assert.deepEqual(decideReconciliation(succeeded(), { kind: "valid", generation: GEN }), { kind: "none" });
    assert.deepEqual(decideReconciliation(succeeded(), { kind: "invalid" }), { kind: "invalid" });
    for (const job of [runningJob(), publishingJob(), { ...succeeded(), state: "failed" } as Job, { ...succeeded(), state: "queued" } as Job]) {
      for (const report of [MISSING, { kind: "valid", generation: GEN3 } as const, { kind: "invalid" } as const]) {
        assert.deepEqual(decideReconciliation(job, report), { kind: "none" }, `${job.state} ${report.kind}`);
      }
    }
  });

  test("fenced: a job that changed since it was observed is left unchanged (RC.stale)", () => {
    const job = succeeded();
    for (const event of [{ kind: "report_missing", expectGeneration: GEN2 } as const, { kind: "report_replaced", expectGeneration: GEN2, generation: GEN3 } as const,
      { kind: "report_replaced", expectGeneration: GEN, generation: GEN } as const]) {
      const r = transition(job, event, T0 + 2 * SEC);
      assert.equal(r.row, "RC.stale");
      assert.equal(r.changed, false);
      assert.deepEqual(r.history, []);
    }
    for (const other of [runningJob(), publishingJob(), { ...succeeded(), state: "queued" } as Job]) {
      assert.equal(transition(other, { kind: "report_missing", expectGeneration: null }, T0 + 2 * SEC).row, "RC.stale", other.state);
    }
    assert.throws(() => transition(job, { kind: "report_replaced", expectGeneration: GEN, generation: "not-a-generation" }, T0), TypeError);
  });

  test("through a store: apply commits the reconciliation event and nothing else", () => {
    const store = new InMemoryJobStore({ clock: new FakeClock(T0) });
    const { job } = store.enqueue(KEY);
    assert.equal(store.apply(job.id, { kind: "report_missing", expectGeneration: null }).row, "RC.stale", "a queued job is not reconciled");
    assert.equal(store.get(job.id)!.state, "queued");
  });
});
