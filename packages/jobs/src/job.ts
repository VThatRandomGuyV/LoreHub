/**
 * The job record (section 6.2; logical fields, the schema is stage 3) and its history
 * (section 6.7). Jobs are immutable values: a transition returns a new job.
 */
import type { JobKey } from "./key.ts";
import type { JobState } from "./states.ts";
import type { FailureCode } from "./policy.ts";

/**
 * How an attempt ended (section 6.7). The design's list also names `stale`; no transition of
 * section 6.5 ends an attempt that way (a stale call changes nothing), so it is not produced.
 */
export type AttemptOutcome = "succeeded" | "failed" | "lost" | "cancelled" | "deferred" | "interrupted";

export interface Attempt {
  id: string;
  cycle: number;
  runnerId: string;
  /** 32 hex, chosen by the API at claim time; the envelope must carry it (section 5). */
  generation: string;
  /** SHA-256 (hex) of the lease token. The token itself is never stored. */
  tokenHash: string;
  claimedAt: number;
  /** The lease is valid if and only if `now < leaseExpiresAt` (rule E). */
  leaseExpiresAt: number;
  cancelRequested: boolean;
  /** The digest of the accepted result (T6); kept for idempotent answers until the next cycle. */
  resultDigest: string | null;
  endedAt: number | null;
  outcome: AttemptOutcome | null;
  code: FailureCode | null;
}

export interface Job {
  id: string;
  key: JobKey;
  state: JobState;
  cycle: number;
  /** This cycle replaces exactly the report of generation `replaceGeneration` (null: none existed). */
  replace: boolean;
  replaceGeneration: string | null;
  /** A `queued` job is claimable from this time on. */
  availableAt: number;
  claims: number;
  failures: number;
  deferrals: number;
  interruptions: number;
  /** The cycle's current or last attempt; null before the cycle's first claim. */
  attempt: Attempt | null;
  /** Outcome of the cycle (cleared when a new cycle starts). */
  publishedGeneration: string | null;
  external: boolean;
  /** The last code of the cycle: the reason of a failure, or of a requeue. */
  code: FailureCode | null;
  /** A key lock recovery left in place because it was unreadable (section 10.3, `lockLeft`). */
  lockLeft: string | null;
  createdAt: number;
  updatedAt: number;
}

/** One row of the job's history (`job_events`, section 6.7). */
export interface HistoryEntry {
  /** When the transition took effect (rule E: the lease's expiry, not the time it was noticed). */
  at: number;
  jobId: string;
  cycle: number;
  /** The row of section 6.5 (or of sections 9, 10.3) that applied. */
  row: string;
  kind: "transition" | "stale_call";
  from: JobState | null;
  to: JobState;
  /** The attempt this transition created or changed, and its runner; null when no attempt was affected (T1, T10, T15, T19, new cycles). */
  attemptId: string | null;
  runnerId: string | null;
  /** The runner that made the call (claim, heartbeat, failure, result); null for admin requests, rule E and the API's own events. */
  callerRunnerId: string | null;
  code: FailureCode | null;
}

/** One row of `job_attempts` (section 6.7): never the token or its hash. */
export interface AttemptRecord {
  jobId: string;
  attemptId: string;
  cycle: number;
  runnerId: string;
  generation: string;
  claimedAt: number;
  endedAt: number | null;
  outcome: AttemptOutcome | null;
  code: FailureCode | null;
  resultDigest: string | null;
}

export function attemptRecord(job: Job): AttemptRecord | null {
  const a = job.attempt;
  if (!a) return null;
  return {
    jobId: job.id, attemptId: a.id, cycle: a.cycle, runnerId: a.runnerId, generation: a.generation,
    claimedAt: a.claimedAt, endedAt: a.endedAt, outcome: a.outcome, code: a.code, resultDigest: a.resultDigest,
  };
}
