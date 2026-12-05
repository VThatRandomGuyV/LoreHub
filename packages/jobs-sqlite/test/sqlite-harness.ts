/**
 * The SQLite store harness for the stage 2 suite (not a test file itself): `create` gives an
 * in-memory SQLite database (`:memory:`, same schema, constraints and code paths as a file;
 * the file-backed, durability and multi-process behaviour have their own tests).
 *
 * `checkStep` and `checkAdmission` run each transition the pure tests compute through a fresh
 * SQLite store seeded with the test's input job, and require the same outcome: the same result
 * (job, row, answer, history, or the same error), and the same job, history and attempt records
 * read back from the database. Claims are compared after mapping the store's random attempt
 * id, generation and token hash to the event's.
 */
import assert from "node:assert/strict";
import {
  FakeClock, attemptRecord, attemptRecordsOf, isGenerationId, isTokenHash, observe,
  type Admission, type AttemptRecord, type Job, type JobStore, type LifecycleEvent, type ResultOffer, type StoreEvent, type TransitionResult,
} from "@lorehub/jobs";
import { SqliteJobStore } from "@lorehub/jobs-sqlite";
import { seedJob } from "@lorehub/jobs-sqlite/testing";
import type { StepOutcome, StoreHarness, StoreOptions } from "../../jobs/test/harness.ts";

/** Counts of cross-checks performed and skipped, reported by the wrapper tests. */
export const crossChecks = { steps: 0, admissions: 0, skipped: [] as string[] };

const open: SqliteJobStore[] = [];
/** Stores stay open for the test that made them; the oldest are closed beyond this many. */
const WINDOW = 64;

function track(store: SqliteJobStore): SqliteJobStore {
  open.push(store);
  while (open.length > WINDOW) open.shift()!.close();
  return store;
}

export function closeAll(): void {
  while (open.length) open.shift()!.close();
}

function dump(store: JobStore, id: string) {
  return structuredClone({ job: store.get(id), history: store.history(id), attempts: store.attempts(id) });
}

function seeded(job: Job, now: number): SqliteJobStore | null {
  if (!/^[1-9][0-9]*$/.test(job.id)) return null;
  const store = new SqliteJobStore({ path: ":memory:", clock: new FakeClock(now) });
  seedJob(store, job);
  return store;
}

/** The attempt records expected after `result`: the seeded one, then those the result changes (attemptRecordsOf), by attempt id. */
function expectedAttempts(seed: Job, result: TransitionResult): AttemptRecord[] {
  const records: AttemptRecord[] = [];
  const first = attemptRecord(seed);
  if (first) records.push(first);
  for (const record of attemptRecordsOf(seed, result)) {
    const i = records.findIndex(r => r.attemptId === record.attemptId);
    if (i >= 0) records[i] = record;
    else records.push(record);
  }
  return records;
}

/** Replaces every occurrence of the store's generated identity strings with the event's. */
function mapIdentity<T>(value: T, from: { attemptId: string; generation: string; tokenHash: string }, to: typeof from): T {
  let json = JSON.stringify(value);
  for (const k of ["attemptId", "generation", "tokenHash"] as const) json = json.split(from[k]).join(to[k]);
  return JSON.parse(json) as T;
}

function checkStep(job: Job, event: LifecycleEvent, now: number, outcome: StepOutcome): void {
  const where = `${event.kind} on ${job.state} at ${now}`;
  if (event.kind === "restart" && job.state === "publishing") {
    // R0 leaves publishing jobs to R2, which needs observations of the disk; covered by the store suite.
    crossChecks.skipped.push(where);
    return;
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    // A store reads time from its clock, which never gives such a value (FakeClock refuses it).
    crossChecks.skipped.push(`${where} (time not representable by a clock)`);
    return;
  }
  if (event.kind === "claim" && !event.lockPresent && (!isGenerationId(event.generation) || !isTokenHash(event.tokenHash))) {
    // The store draws the generation and token itself; it can't be given malformed ones.
    crossChecks.skipped.push(`${where} (malformed claim fields the store generates itself)`);
    return;
  }
  const store = seeded(job, now);
  if (!store) {
    crossChecks.skipped.push(`${where} (job id ${job.id})`);
    return;
  }
  try {
    const before = dump(store, job.id);
    if ("error" in outcome) {
      const err = outcome.error as Error;
      assert.throws(() => run(store, job, event), (e: Error) => e.constructor === err.constructor && e.message === err.message, `${where}: the store must throw as the transition does`);
      assert.deepEqual(dump(store, job.id), before, `${where}: a refused event changed the store`);
      crossChecks.steps += 1;
      return;
    }
    const pure = outcome.result;
    const got = run(store, job, event);
    if (event.kind === "claim") {
      if (pure.row === "T3" && !event.lockPresent) {
        assert.ok(got, `${where}: the store made no claim where the transition gives T3`);
        const a = got.job.attempt!;
        const from = { attemptId: a.id, generation: a.generation, tokenHash: a.tokenHash };
        const to = { attemptId: event.attemptId, generation: event.generation, tokenHash: event.tokenHash };
        assert.deepEqual(mapIdentity(got, from, to), pure, `${where}: claim result`);
        assert.deepEqual(mapIdentity(dump(store, job.id), from, to),
          { job: observe(pure.job, now), history: pure.history, attempts: expectedAttempts(job, pure) }, `${where}: stored claim`);
        crossChecks.steps += 1;
        return;
      }
      assert.equal(got, null, `${where}: the store claimed where the transition gives ${pure.row}`);
    } else if (event.kind === "restart") {
      // beginStartup makes an R0 step for each running job only; any other job is left as it is.
      if (got) assert.deepEqual(got, pure, `${where}: R0`);
      else assert.equal(pure.row, "R0.unchanged", `${where}: no R0 step where the transition gives ${pure.row}`);
    } else {
      assert.deepEqual(got, pure, `${where}: result`);
    }
    assert.deepEqual(dump(store, job.id), { job: observe(pure.job, now), history: pure.history, attempts: expectedAttempts(job, pure) }, `${where}: stored state`);
    crossChecks.steps += 1;
  } finally {
    store.close();
  }
}

/** Runs one event through the store's method for it. Null: the method made no transition of its own to return. */
function run(store: SqliteJobStore, job: Job, event: LifecycleEvent): TransitionResult | null {
  switch (event.kind) {
    case "claim": {
      const claimed = store.claim(event.runner, { lockExists: () => event.lockPresent });
      return claimed ? claimed.transition : null;
    }
    case "enqueue": {
      const r = store.enqueue(job.key);
      assert.equal(r.created, false);
      return { job: r.job, row: "T2", expired: null, answer: r.answer, history: [], changed: false };
    }
    case "restart": {
      const out = store.beginStartup(new Map(), { hostname: "h", pid: 1, isAlive: () => false });
      assert.equal(out.kind, "started");
      if (out.kind !== "started") return null;
      return out.r0.find(s => s.jobId === job.id)?.transition ?? null;
    }
    default:
      return store.apply(job.id, event as StoreEvent);
  }
}

function checkAdmission(job: Job, offer: ResultOffer, now: number, admission: Admission): void {
  const store = seeded(job, now);
  if (!store) {
    crossChecks.skipped.push(`admission on ${job.state} (job id ${job.id})`);
    return;
  }
  try {
    const before = dump(store, job.id);
    assert.deepEqual(store.admitResult(job.id, offer), admission, `admission on ${job.state} at ${now}`);
    assert.deepEqual(dump(store, job.id), before, "admission wrote to the store");
    crossChecks.admissions += 1;
  } finally {
    store.close();
  }
}

export const sqliteHarness: StoreHarness = Object.freeze({
  name: "sqlite",
  create: (options: StoreOptions) => track(new SqliteJobStore({ path: ":memory:", ...options })),
  checkStep,
  checkAdmission,
});
