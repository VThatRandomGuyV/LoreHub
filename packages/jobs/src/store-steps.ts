/**
 * The steps every JobStore performs inside its transactions, shared so that the in-memory and
 * SQLite stores run one implementation (stage 3): rule E over the running jobs (the sweep and
 * the first part of a claim), and the claim loop (section 7) with T15 deferrals.
 *
 * Pure apart from the callbacks: `lockExists` (the caller's view of the report store) and
 * `random` (ids and the token). The store loads the jobs, calls these, and commits every
 * returned result in the same transaction, or none if anything throws.
 */
import { hashToken } from "./token.ts";
import { claimable, expire, transition, type RunnerInfo, type TransitionResult } from "./transition.ts";
import { attemptRecord, type AttemptRecord, type Job } from "./job.ts";
import type { JobKey } from "./key.ts";

/**
 * The attempt records (`job_attempts`) one result changes, in order. Normally the job's own
 * attempt; but when rule E ended an attempt and the event then started a new cycle (T23, T24,
 * T27 on an expired running job), the job no longer carries that attempt, and its end (lost or
 * cancelled, at `leaseExpiresAt`) is recorded from rule E's job. So the records are the same
 * whether a sweep wrote the expiry first or not (A33.3). `before`: the job as stored (null: T1).
 */
export function attemptRecordsOf(before: Job | null, result: TransitionResult): AttemptRecord[] {
  const records: AttemptRecord[] = [];
  const after = result.job.attempt;
  if (result.expired && before?.attempt) {
    const ended = expire(before, before.attempt.leaseExpiresAt).job;
    if (ended.attempt && ended.attempt.id !== after?.id) records.push(attemptRecord(ended)!);
  }
  if (after && after !== before?.attempt) records.push(attemptRecord(result.job)!);
  return records;
}

/** Rule E for each job given (in the order given): one result per job whose lease has ended. */
export function expireAll(jobs: readonly Job[], now: number): TransitionResult[] {
  const results: TransitionResult[] = [];
  for (const job of jobs) {
    const e = expire(job, now);
    if (e.row) results.push({ job: e.job, row: e.row, expired: e.row, answer: null, history: e.history, changed: true });
  }
  return results;
}

/** A new attempt's identity: the lease token (returned once) and what the job keeps of it. */
export interface AttemptIdentity {
  /** 256 bits, base64url. Never stored. */
  token: string;
  attemptId: string;
  /** 32 hex (section 5). */
  generation: string;
  /** SHA-256 of the token, the only form the store keeps. */
  tokenHash: string;
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** Draws the token, then the attempt id, then the generation, in that order. */
export function newAttemptIdentity(random: (bytes: number) => Uint8Array): AttemptIdentity {
  const token = Buffer.from(random(32)).toString("base64url");
  const attemptId = hex(random(16));
  const generation = hex(random(16));
  return { token, attemptId, generation, tokenHash: hashToken(token) };
}

export interface ClaimLoop {
  /** T15 deferrals, then the T3 claim if one was made, in the order they happened. */
  results: TransitionResult[];
  /** The claim (T3) and its token, or null when nothing could be claimed. */
  claimed: { result: TransitionResult; token: string } | null;
}

/**
 * The claim loop of section 7, after rule E. `jobs`: the store's jobs with rule E applied,
 * in creation order (only the `queued` ones matter). The claimable jobs (T3's guards) are
 * taken by `availableAt`, then creation order; for each, a held key lock defers it (T15) and
 * the loop moves on, otherwise it is claimed (T3) and the loop stops. `lockExists` is asked
 * only for jobs this runner could claim now.
 */
export function claimLoop(
  jobs: readonly Job[], runner: RunnerInfo, now: number,
  lockExists: (key: JobKey) => boolean, random: (bytes: number) => Uint8Array,
): ClaimLoop {
  const order = new Map(jobs.map((job, i) => [job.id, i]));
  const candidates = jobs.filter(job => claimable(job, runner, now))
    .sort((a, b) => a.availableAt - b.availableAt || order.get(a.id)! - order.get(b.id)!);
  const results: TransitionResult[] = [];
  for (const job of candidates) {
    if (lockExists(job.key)) {
      results.push(transition(job, { kind: "claim", runner, lockPresent: true }, now));
      continue;
    }
    const id = newAttemptIdentity(random);
    const claimed = transition(job, {
      kind: "claim", runner, lockPresent: false, attemptId: id.attemptId, generation: id.generation, tokenHash: id.tokenHash,
    }, now);
    if (claimed.row !== "T3") throw new Error(`claim of a claimable job gave ${claimed.row}`);
    results.push(claimed);
    return { results, claimed: { result: claimed, token: id.token } };
  }
  return { results, claimed: null };
}
