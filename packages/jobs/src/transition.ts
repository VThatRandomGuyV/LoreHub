/**
 * Rule E and the transition table (docs/design/report-processing-pipeline.md, sections
 * 6.3–6.6 and 9) as one pure function: `transition(job, event, now)`.
 *
 * - `now` is the API host's time, read once per transaction by the store.
 * - Rule E is applied first, in every call: a `running` job whose lease is no longer valid
 *   (`now >= leaseExpiresAt`) ends its attempt (T8 or T9) before the event is looked at.
 *   The expiry takes effect at `leaseExpiresAt`, not at the time it is noticed, so the
 *   result (state, counters, backoff) is the same whether a sweep ran before or not.
 * - Every result names the row of the table that applied (`row`), the answer for the caller
 *   (null for the API's own events), and the history rows to append.
 * - Inputs are never mutated. Events the API itself raises in a state where the table has no
 *   row (for example `published` while `queued`) throw InvalidTransitionError: they are
 *   programming errors, and nothing may be persisted. Runner and admin events always have a
 *   row (with a refusal answer where the table says so).
 */
import type { ReportKey } from "@lorehub/report-store";
import { checkJobKey, isGenerationId, normalizeJobKey, sameReportKey, type JobKey } from "./key.ts";
import type { Attempt, AttemptOutcome, HistoryEntry, Job } from "./job.ts";
import {
  DEFERRAL_DELAY_MS, INTERRUPTION_DELAY_MS, LEASE_MS, LIMITS, backoffAfterFailure, classifyCode, isRunnerCode, isValidationCode,
  type DeferralCode, type FailureCode, type RefusalCode, type ValidationCode,
} from "./policy.ts";
import { isTerminal, type JobState } from "./states.ts";
import { isTokenHash, tokenMatches } from "./token.ts";

/** What the API knows about the runner making a claim (its scope, section 12). */
export interface RunnerInfo {
  id: string;
  /** Server keys whose jobs this runner gets. */
  servers: readonly string[];
  /** Optional: only these repository ids. */
  repositories?: readonly string[] | null;
  processorVersion: string;
}

/** What the envelope of an uploaded result says about itself (checked against the job at T6). */
export interface EnvelopeIdentity {
  key: ReportKey;
  generation: string;
  baseline: string;
}

/** The publisher thread's verdict on an uploaded result (section 10.4). */
export type ResultVerdict =
  | { kind: "valid"; envelope: EnvelopeIdentity; /** SHA-256 of the received bytes. */ computedDigest: string }
  | { kind: "refused"; code: ValidationCode };

export type LifecycleEvent =
  /** T2: enqueue of a key that already has a job (T1 is `createJob`). */
  | { kind: "enqueue" }
  /** T15: the claim found the key's lock file; a deferral, no attempt. */
  | { kind: "claim"; runner: RunnerInfo; lockPresent: true }
  /** T3. The store generates the attempt id, generation and token; only the token's hash enters the job. */
  | { kind: "claim"; runner: RunnerInfo; lockPresent: false; attemptId: string; generation: string; tokenHash: string }
  | { kind: "heartbeat"; runnerId: string; token: string }
  | { kind: "failure"; runnerId: string; token: string; code: string }
  /** The commit transaction after the upload was received and checked: T6, T28 (or T5, stale). Admission before the body is `admitResult` (read-only). */
  | { kind: "result_commit"; runnerId: string; token: string; digest: string; verdict: ResultVerdict }
  | { kind: "cancel" }
  | { kind: "retry" }
  /** `currentGeneration`: the generation of the key's report in the store now (null if none). */
  | { kind: "replace"; currentGeneration: string | null }
  /** T11: the rename of the attempt's generation happened. */
  | { kind: "published"; generation: string; lockLeft?: string | null }
  /** T12: a report of another generation exists and must not be replaced (section 10.2). */
  | { kind: "kept_existing"; generation: string }
  /** T13/T14 */
  | { kind: "deferred"; code: DeferralCode }
  /** T18 */
  | { kind: "publication_refused"; code: RefusalCode }
  /**
   * T16/T17 from `publishing` only: a publication the API could not finish (recovery, section
   * 10.3). A `running` attempt is interrupted only by `restart` (R0), which honours a committed
   * cancel first (F043).
   */
  | { kind: "interrupted" }
  /** R0 for one job, at API start (section 10.3): no lease survives a start. */
  | { kind: "restart" }
  /**
   * Reconciliation (section 10.3, stage 4): a `succeeded` job's report is missing: a new cycle,
   * requeued. Fenced: applies only while the job is `succeeded` with `expectGeneration`, the
   * generation the reconciliation saw it with; otherwise nothing changes (row `RC.stale`).
   */
  | { kind: "report_missing"; expectGeneration: string | null }
  /**
   * Reconciliation: the key holds a valid report of another generation than the `succeeded` job
   * names (published by someone else): `publishedGeneration` updated, `external` true. Fenced as
   * `report_missing`.
   */
  | { kind: "report_replaced"; expectGeneration: string | null; generation: string }
  /** Rule E only (the sweep, a read). */
  | { kind: "expire" };

export type AnswerCode =
  | "stale" | "cancelled" | "digest_conflict" | "result_in_progress" | "publication_in_progress"
  | "job_active" | "use_replace" | "invalid_code" | ValidationCode;

export interface Answer {
  status: 200 | 201 | 202 | 400 | 409 | 410 | 422;
  code?: AnswerCode;
  /** The job's state after the transaction (where the answer reports it). */
  state?: JobState;
  leaseExpiresAt?: number;
  /** Results already published (section 9): which generation, and whether this attempt made it. */
  published?: "attempt" | "external";
  generation?: string;
  retryAfterSeconds?: number;
}

export interface TransitionResult {
  job: Job;
  /** The row that applied: "T1"–"T28", "T10b", "S9.*" (section 9), "S12.heartbeat_publishing", "R0.*", "RC.*" (reconciliation), "none". */
  row: string;
  /** Rule E's row if it fired first in this call ("T8" or "T9"). */
  expired: "T8" | "T9" | null;
  answer: Answer | null;
  history: HistoryEntry[];
  changed: boolean;
}

/** A result upload's headers, checked before the body is read (sections 9, 10.4). */
export interface ResultOffer {
  runnerId: string;
  token: string;
  digest: string;
  /** A request of this attempt already holds the attempt's reservation (kept on the API's main thread, stage 4). */
  reserved: boolean;
}

/** The answer to a result offer. Read-only: nothing is committed, not even rule E or T5. */
export interface Admission {
  /** The upload may be read (section 9's first row). */
  proceed: boolean;
  /** The rule that decided: "S9.*", or "T5.projected" / "T10.projected" (what the commit transaction would do). */
  row: string;
  /** Null when `proceed`. */
  answer: Answer | null;
}

export class InvalidTransitionError extends Error {
  readonly state: JobState;
  readonly event: string;
  constructor(state: JobState, event: string, detail = "the transition table has no row for it") {
    super(`event ${event} in state ${state}: ${detail}`);
    this.name = "InvalidTransitionError";
    this.state = state;
    this.event = event;
  }
}

function checkTime(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new RangeError(`not a time in milliseconds: ${now}`);
}

/**
 * A history row (F045). The attempt is named only when this transition created or changed it
 * (T3, T4, T5–T9, T11–T14, T16–T18, T20, T28, R0); rows that leave the attempt untouched (T1,
 * T10, T15, T19) or start a new cycle (T23, T24, T27) name none. Who made the call is
 * `callerRunnerId`, set by `transition` for runner events; never the token.
 */
function entry(before: Job, after: Job, row: string, at: number, code: FailureCode | null, kind: HistoryEntry["kind"] = "transition"): HistoryEntry {
  const attempt = after.attempt !== null && after.attempt !== before.attempt ? after.attempt : null;
  return {
    at, jobId: after.id, cycle: after.cycle, row, kind, from: before.state, to: after.state,
    attemptId: attempt?.id ?? null, runnerId: attempt?.runnerId ?? null, callerRunnerId: null, code,
  };
}

/** The runner that made the call, for runner events (the history's `callerRunnerId`). */
function callerOf(event: LifecycleEvent): string | null {
  switch (event.kind) {
    case "claim": return event.runner.id;
    case "heartbeat":
    case "failure":
    case "result_commit": return event.runnerId;
    default: return null;
  }
}

function runningAttempt(job: Job): Attempt {
  if (!job.attempt || job.attempt.outcome !== null) throw new InvalidTransitionError(job.state, "-", "the job has no attempt in progress");
  return job.attempt;
}

function endAttempt(attempt: Attempt, at: number, outcome: AttemptOutcome, code: FailureCode | null): Attempt {
  return { ...attempt, endedAt: at, outcome, code };
}

interface Step { job: Job; row: string; code: FailureCode | null }

/** A retryable failure or a lost lease (T7, T9): requeue with backoff, or `failed` at the limit-th. */
function failureOutcome(job: Job, at: number, code: FailureCode, outcome: AttemptOutcome): Job {
  const attempt = endAttempt(runningAttempt(job), at, outcome, code);
  if (classifyCode(code) !== "retryable") {
    return { ...job, state: "failed", attempt, code, updatedAt: at };
  }
  const failures = job.failures + 1;
  const delay = backoffAfterFailure(failures);
  if (failures < LIMITS.failures && delay !== null) {
    return { ...job, state: "queued", failures, availableAt: at + delay, attempt, code, updatedAt: at };
  }
  return { ...job, state: "failed", failures, attempt, code, updatedAt: at };
}

/** A deferral (T13/T14 at publication, T15 at claim): requeue 30 s ahead, or `failed` at the limit-th. */
function deferralOutcome(job: Job, at: number, code: DeferralCode, attempt: Attempt | null): Job {
  const deferrals = job.deferrals + 1;
  if (deferrals < LIMITS.deferrals) {
    return { ...job, state: "queued", deferrals, availableAt: at + DEFERRAL_DELAY_MS, attempt, code, updatedAt: at };
  }
  return { ...job, state: "failed", deferrals, attempt, code, updatedAt: at };
}

/** An interruption (T16/T17): requeue at once, or `failed` (`publication_interrupted`) at the limit-th. */
function interruptionOutcome(job: Job, at: number): Step {
  const code: FailureCode = "publication_interrupted";
  const attempt = endAttempt(runningAttempt(job), at, "interrupted", code);
  const interruptions = job.interruptions + 1;
  if (interruptions < LIMITS.interruptions) {
    return { job: { ...job, state: "queued", interruptions, availableAt: at + INTERRUPTION_DELAY_MS, attempt, code, updatedAt: at }, row: "T16", code };
  }
  return { job: { ...job, state: "failed", interruptions, attempt, code, updatedAt: at }, row: "T17", code };
}

function cancelled(job: Job, at: number): Job {
  return { ...job, state: "cancelled", attempt: endAttempt(runningAttempt(job), at, "cancelled", null), code: null, updatedAt: at };
}

/** A new cycle (section 6.4): counters reset, older tokens stale, the outcome cleared. */
function newCycle(job: Job, now: number, replace: boolean, replaceGeneration: string | null): Job {
  return {
    ...job, state: "queued", cycle: job.cycle + 1, replace, replaceGeneration, availableAt: now,
    claims: 0, failures: 0, deferrals: 0, interruptions: 0, attempt: null,
    publishedGeneration: null, external: false, code: null, lockLeft: null, updatedAt: now,
  };
}

/**
 * Rule E (section 6.3): ends a `running` attempt whose lease is no longer valid. T8 if a cancel
 * was requested, else T9 (T7 with `lost`). Takes effect at `leaseExpiresAt`.
 */
export function expire(job: Job, now: number): { job: Job; row: "T8" | "T9" | null; history: HistoryEntry[] } {
  checkTime(now);
  if (job.state !== "running") return { job, row: null, history: [] };
  const attempt = runningAttempt(job);
  if (now < attempt.leaseExpiresAt) return { job, row: null, history: [] };
  const at = attempt.leaseExpiresAt;
  if (attempt.cancelRequested) {
    const after = cancelled(job, at);
    return { job: after, row: "T8", history: [entry(job, after, "T8", at, null)] };
  }
  const after = failureOutcome(job, at, "lost", "lost");
  return { job: after, row: "T9", history: [entry(job, after, "T9", at, "lost")] };
}

/** What a read shows: rule E applied to a copy, nothing written (section 6.3). */
export function observe(job: Job, now: number): Job {
  return expire(job, now).job;
}

/** Whether the attempt's token and runner match (constant-time token comparison). */
function holds(job: Job, runnerId: string, token: string): boolean {
  const attempt = job.attempt;
  if (!attempt) return false;
  const tokenOk = tokenMatches(token, attempt.tokenHash);
  return tokenOk && attempt.runnerId === runnerId;
}

/** "Current" (section 6.5): after rule E, the job is `running` and the token and runner are the attempt's. */
export function isCurrent(job: Job, runnerId: string, token: string, now: number): boolean {
  const j = observe(job, now);
  return j.state === "running" && holds(j, runnerId, token);
}

/** T1: a new job for `key`, queued in cycle 1. */
export function createJob(id: string, key: JobKey, now: number): TransitionResult {
  checkTime(now);
  if (typeof id !== "string" || id.length === 0) throw new TypeError("a job needs an id");
  checkJobKey(key);
  const job: Job = {
    id, key: normalizeJobKey(key), state: "queued", cycle: 1, replace: false, replaceGeneration: null, availableAt: now,
    claims: 0, failures: 0, deferrals: 0, interruptions: 0, attempt: null,
    publishedGeneration: null, external: false, code: null, lockLeft: null, createdAt: now, updatedAt: now,
  };
  const history: HistoryEntry[] = [{ at: now, jobId: id, cycle: 1, row: "T1", kind: "transition", from: null, to: "queued", attemptId: null, runnerId: null, callerRunnerId: null, code: null }];
  return { job, row: "T1", expired: null, answer: { status: 201, state: "queued" }, history, changed: true };
}

interface Applied { job: Job; row: string; answer: Answer | null; history: HistoryEntry[] }

const unchanged = (job: Job, row: string, answer: Answer | null): Applied => ({ job, row, answer, history: [] });
const changedTo = (before: Job, step: Step, at: number, answer: Answer | null): Applied =>
  ({ job: step.job, row: step.row, answer, history: [entry(before, step.job, step.row, at, step.code)] });

/** Applies one event to one job, in one transaction. See the module comment. */
export function transition(job: Job, event: LifecycleEvent, now: number): TransitionResult {
  checkTime(now);
  const e = expire(job, now);
  const applied = applyEvent(e.job, event, now);
  const caller = callerOf(event);
  return {
    job: applied.job, row: applied.row, expired: e.row, answer: applied.answer,
    history: [...e.history, ...applied.history.map(h => ({ ...h, callerRunnerId: caller }))], changed: applied.job !== job,
  };
}

/**
 * Admission of a result upload from its headers, before the body is read (sections 9, 10.4;
 * I3). Read-only: rule E is applied to a copy (an expired lease answers 409 as the commit
 * would), a cancel-requested attempt answers 410 without committing T5, and a stale call is
 * not recorded. Only the commit transaction (`result_commit`) changes the job.
 */
export function admitResult(job: Job, offer: ResultOffer, now: number): Admission {
  checkTime(now);
  const j = observe(job, now);
  const refuse = (row: string, answer: Answer): Admission => ({ proceed: false, row, answer });
  if (j.state !== "running") {
    // The same answers as the commit transaction would give for a result in that state (section 9).
    const applied = resultOutsideRunning(j, offer.runnerId, offer.token, offer.digest);
    return refuse(applied.row, applied.answer!);
  }
  if (!holds(j, offer.runnerId, offer.token)) return refuse("T10.projected", { status: 409, code: "stale" });
  if (runningAttempt(j).cancelRequested) return refuse("T5.projected", { status: 410, code: "cancelled" });
  if (offer.reserved) return refuse("S9.result_in_progress", { status: 409, code: "result_in_progress", retryAfterSeconds: 2 });
  return { proceed: true, row: "S9.admit", answer: null };
}

function applyEvent(job: Job, event: LifecycleEvent, now: number): Applied {
  switch (event.kind) {
    case "expire":
      return unchanged(job, "none", null);
    case "enqueue":
      return unchanged(job, "T2", { status: 200, state: job.state });
    case "claim":
      return claim(job, event, now);
    case "heartbeat":
    case "failure":
    case "result_commit":
      return job.state === "running" ? runnerCallRunning(job, event, now) : runnerCallOther(job, event);
    case "cancel":
      return cancel(job, now);
    case "retry":
      if (job.state === "failed" || job.state === "cancelled") {
        return changedTo(job, { job: newCycle(job, now, job.replace, job.replaceGeneration), row: "T23", code: null }, now, { status: 200, state: "queued" });
      }
      if (job.state === "succeeded") return unchanged(job, "T26", { status: 409, code: "use_replace", state: job.state });
      return unchanged(job, "T25", { status: 409, code: "job_active", state: job.state });
    case "replace": {
      if (event.currentGeneration !== null && !isGenerationId(event.currentGeneration)) throw new TypeError("currentGeneration must be a generation id or null");
      if (isTerminal(job.state)) {
        const row = job.state === "succeeded" ? "T24" : "T27";
        return changedTo(job, { job: newCycle(job, now, true, event.currentGeneration), row, code: null }, now, { status: 200, state: "queued" });
      }
      return unchanged(job, "T25", { status: 409, code: "job_active", state: job.state });
    }
    case "published": {
      const attempt = publishingAttempt(job, event.kind);
      if (event.generation !== attempt.generation) throw new InvalidTransitionError(job.state, event.kind, "the published generation is not the attempt's");
      const after: Job = {
        ...job, state: "succeeded", publishedGeneration: attempt.generation, external: false, code: null,
        lockLeft: event.lockLeft ?? null, attempt: endAttempt(attempt, now, "succeeded", null), updatedAt: now,
      };
      return changedTo(job, { job: after, row: "T11", code: null }, now, null);
    }
    case "kept_existing": {
      const attempt = publishingAttempt(job, event.kind);
      if (!isGenerationId(event.generation) || event.generation === attempt.generation) {
        throw new InvalidTransitionError(job.state, event.kind, "the kept report must have another valid generation");
      }
      const after: Job = {
        ...job, state: "succeeded", publishedGeneration: event.generation, external: true, code: null,
        attempt: endAttempt(attempt, now, "succeeded", null), updatedAt: now,
      };
      return changedTo(job, { job: after, row: "T12", code: null }, now, null);
    }
    case "deferred": {
      const attempt = publishingAttempt(job, event.kind);
      if (event.code !== "store_locked" && event.code !== "store_busy") throw new TypeError("not a deferral code");
      const after = deferralOutcome(job, now, event.code, endAttempt(attempt, now, "deferred", event.code));
      return changedTo(job, { job: after, row: after.state === "queued" ? "T13" : "T14", code: event.code }, now, null);
    }
    case "publication_refused": {
      const attempt = publishingAttempt(job, event.kind);
      if (event.code !== "store_error" && event.code !== "store_conflict" && event.code !== "recovery_blocked") throw new TypeError("not a refusal code");
      const after: Job = { ...job, state: "failed", code: event.code, attempt: endAttempt(attempt, now, "failed", event.code), updatedAt: now };
      return changedTo(job, { job: after, row: "T18", code: event.code }, now, null);
    }
    case "interrupted":
      // Only from publishing (F043): a running attempt is interrupted only by R0 (`restart`).
      publishingAttempt(job, event.kind);
      return changedTo(job, interruptionOutcome(job, now), now, null);
    case "report_missing":
      // Reconciliation (section 10.3): fenced on what the reconciliation saw; a race is not an error.
      if (job.state !== "succeeded" || job.publishedGeneration !== event.expectGeneration) return unchanged(job, "RC.stale", null);
      return changedTo(job, { job: newCycle(job, now, false, null), row: "RC.report_missing", code: null }, now, null);
    case "report_replaced": {
      if (!isGenerationId(event.generation)) throw new TypeError("report_replaced needs a generation id");
      if (job.state !== "succeeded" || job.publishedGeneration !== event.expectGeneration || job.publishedGeneration === event.generation) {
        return unchanged(job, "RC.stale", null);
      }
      const after: Job = { ...job, publishedGeneration: event.generation, external: true, updatedAt: now };
      return changedTo(job, { job: after, row: "RC.external", code: null }, now, null);
    }
    case "restart":
      // R0 (section 10.3), after rule E: a committed cancel ends `cancelled` whatever the
      // lease; an expired lease was already `lost` (rule E); a valid lease is interrupted.
      if (job.state !== "running") return unchanged(job, "R0.unchanged", null);
      if (runningAttempt(job).cancelRequested) {
        return changedTo(job, { job: cancelled(job, now), row: "R0.cancelled", code: null }, now, null);
      }
      return changedTo(job, interruptionOutcome(job, now), now, null);
    default: {
      const never: never = event;
      throw new TypeError(`unknown event ${(never as { kind?: string }).kind}`);
    }
  }
}

function publishingAttempt(job: Job, kind: string): Attempt {
  if (job.state !== "publishing") throw new InvalidTransitionError(job.state, kind);
  return runningAttempt(job);
}

/** Whether the runner's scope and processor version cover the job (section 12). */
export function inScope(job: Job, runner: RunnerInfo): boolean {
  return runner.servers.includes(job.key.server)
    && (runner.repositories == null || runner.repositories.includes(job.key.repositoryId))
    && runner.processorVersion === job.key.processorVersion;
}

/** T3's guards before the lock check: `queued`, due (`availableAt <= now`), in the runner's scope. Rule E already applied. */
export function claimable(job: Job, runner: RunnerInfo, now: number): boolean {
  return job.state === "queued" && job.availableAt <= now && inScope(job, runner);
}

function claim(job: Job, event: Extract<LifecycleEvent, { kind: "claim" }>, now: number): Applied {
  const { runner } = event;
  if (job.state !== "queued") return unchanged(job, "claim.not_queued", null);
  if (job.availableAt > now) return unchanged(job, "claim.not_due", null);
  if (!inScope(job, runner)) return unchanged(job, "claim.out_of_scope", null);
  if (event.lockPresent) {
    // T15: a deferral, no claim made; the claim moves on to the next job.
    const after = deferralOutcome(job, now, "store_locked", job.attempt);
    return changedTo(job, { job: after, row: "T15", code: "store_locked" }, now, null);
  }
  if (typeof runner.id !== "string" || runner.id.length === 0) throw new TypeError("a claim needs a runner id");
  if (typeof event.attemptId !== "string" || event.attemptId.length === 0) throw new TypeError("a claim needs an attempt id");
  if (!isGenerationId(event.generation)) throw new TypeError("a claim needs a generation id (32 hex)");
  if (!isTokenHash(event.tokenHash)) throw new TypeError("a claim needs a token hash (64 hex)");
  const attempt: Attempt = {
    id: event.attemptId, cycle: job.cycle, runnerId: runner.id, generation: event.generation, tokenHash: event.tokenHash,
    claimedAt: now, leaseExpiresAt: now + LEASE_MS, cancelRequested: false, resultDigest: null,
    endedAt: null, outcome: null, code: null,
  };
  const after: Job = { ...job, state: "running", claims: job.claims + 1, attempt, updatedAt: now };
  return changedTo(job, { job: after, row: "T3", code: null }, now, { status: 200, state: "running", leaseExpiresAt: attempt.leaseExpiresAt });
}

type RunnerCall = Extract<LifecycleEvent, { kind: "heartbeat" | "failure" | "result_commit" }>;

function runnerCallRunning(job: Job, event: RunnerCall, now: number): Applied {
  if (!holds(job, event.runnerId, event.token)) {
    // T10: not current (another token, another runner, an older cycle).
    return { job, row: "T10", answer: { status: 409, code: "stale" }, history: [entry(job, job, "T10", now, null, "stale_call")] };
  }
  const attempt = runningAttempt(job);
  if (attempt.cancelRequested) {
    return changedTo(job, { job: cancelled(job, now), row: "T5", code: null }, now, { status: 410, code: "cancelled", state: "cancelled" });
  }
  switch (event.kind) {
    case "heartbeat": {
      const after: Job = { ...job, attempt: { ...attempt, leaseExpiresAt: now + LEASE_MS }, updatedAt: now };
      return changedTo(job, { job: after, row: "T4", code: null }, now, { status: 200, state: "running", leaseExpiresAt: now + LEASE_MS });
    }
    case "failure": {
      if (!isRunnerCode(event.code)) return unchanged(job, "failure.invalid_code", { status: 400, code: "invalid_code" });
      const after = failureOutcome(job, now, event.code, "failed");
      return changedTo(job, { job: after, row: "T7", code: event.code }, now, { status: 200, state: after.state });
    }
    case "result_commit": {
      const refusal = verdictRefusal(job, attempt, event);
      if (refusal) {
        const after: Job = { ...job, state: "failed", code: refusal, attempt: endAttempt(attempt, now, "failed", refusal), updatedAt: now };
        return changedTo(job, { job: after, row: "T28", code: refusal }, now, { status: 422, code: refusal, state: "failed" });
      }
      const after: Job = { ...job, state: "publishing", attempt: { ...attempt, resultDigest: event.digest }, updatedAt: now };
      return changedTo(job, { job: after, row: "T6", code: null }, now, { status: 202, state: "publishing" });
    }
  }
}

/** T6's guard on the envelope (section 10.4): digest, key, generation, base. Null: accepted. */
function verdictRefusal(job: Job, attempt: Attempt, event: Extract<LifecycleEvent, { kind: "result_commit" }>): ValidationCode | null {
  const { verdict } = event;
  if (verdict.kind === "refused") {
    if (!isValidationCode(verdict.code)) throw new TypeError("not a validation code");
    return verdict.code;
  }
  if (verdict.computedDigest !== event.digest) return "digest_mismatch";
  if (!verdict.envelope.key || !sameReportKey(verdict.envelope.key, job.key)) return "invalid_report";
  if (verdict.envelope.generation !== attempt.generation) return "invalid_report";
  if (verdict.envelope.baseline !== job.key.baseline) return "baseline_mismatch";
  return null;
}

/** Runner calls when the job is not `running` (T10b; section 9 for results; section 12 for a heartbeat during publication). */
function runnerCallOther(job: Job, event: RunnerCall): Applied {
  const attempt = job.attempt;
  const own = holds(job, event.runnerId, event.token);
  const endedCancelled = own && attempt!.outcome === "cancelled";
  const publishingOwn = own && job.state === "publishing" && attempt!.outcome === null;
  if (event.kind === "heartbeat" || event.kind === "failure") {
    if (event.kind === "heartbeat" && publishingOwn) return unchanged(job, "S12.heartbeat_publishing", { status: 200, state: "publishing" });
    if (endedCancelled) return unchanged(job, "T10b", { status: 410, code: "cancelled", state: job.state });
    return unchanged(job, "T10b", { status: 409, code: "stale" });
  }
  return resultOutsideRunning(job, event.runnerId, event.token, event.digest);
}

/** A result (offer or commit) when the job is not `running`: section 9. Changes nothing. */
function resultOutsideRunning(job: Job, runnerId: string, token: string, digest: string): Applied {
  const attempt = job.attempt;
  const own = holds(job, runnerId, token);
  const endedCancelled = own && attempt!.outcome === "cancelled";
  const publishingOwn = own && job.state === "publishing" && attempt!.outcome === null;
  if (!own) return unchanged(job, "S9.stale", { status: 409, code: "stale" });
  if (endedCancelled) return unchanged(job, "S9.cancelled", { status: 410, code: "cancelled", state: job.state });
  const sameDigest = attempt!.resultDigest !== null && attempt!.resultDigest === digest;
  if (publishingOwn) {
    return sameDigest
      ? unchanged(job, "S9.publishing", { status: 202, state: "publishing", retryAfterSeconds: 2 })
      : unchanged(job, "S9.digest_conflict", { status: 409, code: "digest_conflict" });
  }
  if (job.state === "succeeded" && attempt!.outcome === "succeeded") {
    if (!sameDigest) return unchanged(job, "S9.digest_conflict", { status: 409, code: "digest_conflict" });
    return job.external
      ? unchanged(job, "S9.succeeded_external", { status: 200, state: "succeeded", published: "external", generation: job.publishedGeneration! })
      : unchanged(job, "S9.succeeded", { status: 200, state: "succeeded", published: "attempt", generation: job.publishedGeneration! });
  }
  return unchanged(job, "S9.stale", { status: 409, code: "stale" });
}

function cancel(job: Job, now: number): Applied {
  switch (job.state) {
    case "queued": {
      const after: Job = { ...job, state: "cancelled", code: null, updatedAt: now };
      return changedTo(job, { job: after, row: "T19", code: null }, now, { status: 200, state: "cancelled" });
    }
    case "running": {
      const attempt = runningAttempt(job);
      const after: Job = attempt.cancelRequested ? job : { ...job, attempt: { ...attempt, cancelRequested: true }, updatedAt: now };
      return { job: after, row: "T20", answer: { status: 202, state: "running" }, history: after === job ? [] : [entry(job, after, "T20", now, null)] };
    }
    case "publishing":
      return unchanged(job, "T21", { status: 409, code: "publication_in_progress", state: "publishing" });
    default:
      return unchanged(job, "T22", { status: 200, state: job.state });
  }
}

export type { JobKey };
