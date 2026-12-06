/**
 * The runner's receipt rules for the API's answers (sections 7.1, 8.3 and 10.4; A33.11; I10).
 * Pure functions: the runner (stage 4b) acts on what they return.
 *
 * A runner acts on the code of a 409, never on the status alone: `result_in_progress` is the
 * only retryable 409; any other or no code is treated as `stale` (discarding is always safe:
 * the lease expires and the job is retried).
 *
 * I10 (owner decision, stage 4a): a 429 is the runner listener's rate limit (one waiting claim
 * per runner, at most 4 requests in progress per runner). It is transient. For `result` the
 * runner resends the same bytes with the same digest after `Retry-After` (or a bounded backoff
 * when the header is absent), keeps heartbeating, and stops once its lease can no longer be
 * valid. A 429 never extends the lease, locally or otherwise. Every other answer the tables
 * below don't list is still discarded (fail closed), as before.
 */
import { LEASE_MS } from "./policy.ts";

export type ResultReceipt =
  /** Done: clean up, claim the next job (202, 200, 422). */
  | "done"
  /** Resend the same bytes (same digest) after Retry-After or backoff, keep heartbeating. */
  | "resend"
  /** Discard the result, kill the worker if it still runs, clean up. */
  | "discard"
  /** A runner bug (400, 411, 413): report `internal_error` through `failure`. */
  | "report_internal_error";

/** An answer to any runner call. */
export type CallAnswer =
  | { kind: "answer"; status: number; code?: string | null; /** For heartbeats: the job's state in a 200. */ state?: string | null; retryAfterSeconds?: number | null }
  /** No answer: a connection error or a timeout. */
  | { kind: "no_answer" };

export type ResultAnswer = CallAnswer;

/**
 * `leaseValid`: the runner's own view (less than a lease since its last successful heartbeat).
 * A resend is only made while it holds; afterwards the attempt is discarded (section 8.3).
 * Statuses the receipt table does not list are treated as discard.
 */
export function classifyResultAnswer(answer: ResultAnswer, leaseValid: boolean): ResultReceipt {
  const resend: ResultReceipt = leaseValid ? "resend" : "discard";
  if (answer.kind === "no_answer") return resend;
  switch (answer.status) {
    case 200:
    case 202:
    case 422:
      return "done";
    case 409:
      return answer.code === "result_in_progress" ? resend : "discard";
    case 410:
      return "discard";
    case 429: // I10: the listener's rate limit, transient
    case 503:
      return resend;
    case 400:
    case 411:
    case 413:
      return "report_internal_error";
    default:
      return "discard";
  }
}

export type HeartbeatReceipt =
  /** 200 with a new `leaseExpiresAt`: the lease is renewed (by the API, never locally). */
  | "renewed"
  /** 200 `{ state: "publishing" }` (I2): the API owns the job now; nothing renewed, nothing to do. */
  | "publishing"
  /** 429, 503 or no answer: transient. The lease is NOT renewed; heartbeat again while it can still be valid. */
  | "retry"
  /** 410: cancelled. Kill the worker, discard, clean up. */
  | "cancelled"
  /** 409 (any code), 401, or anything else: the attempt is not current. Kill the worker, discard, clean up. */
  | "discard";

/** The receipt rules for a heartbeat answer (sections 7.1, 8.3; I2, I10). */
export function classifyHeartbeatAnswer(answer: CallAnswer): HeartbeatReceipt {
  if (answer.kind === "no_answer") return "retry";
  switch (answer.status) {
    case 200:
      return answer.state === "publishing" ? "publishing" : "renewed";
    case 410:
      return "cancelled";
    case 429:
    case 503:
      return "retry";
    default:
      return "discard";
  }
}

export type FailureReceipt =
  /** 200: the API recorded the failure (it decides what the code means, section 8.1). */
  | "recorded"
  /** 429, 503 or no answer: transient. Send it again while the runner's lease can still be valid (I10). */
  | "retry"
  /** 409 (any code), 410, 401 or anything else: the attempt is not current any more; nothing to record. */
  | "discard";

/**
 * The receipt rules for the answer to a `failure` call (stage 4b). Sending a failure again is
 * idempotent for the API (a second one for an ended attempt is 409), so a transient answer is
 * retried, but only while the lease can still be valid: past it the API has ended the attempt
 * itself (rule E).
 */
export function classifyFailureAnswer(answer: CallAnswer): FailureReceipt {
  if (answer.kind === "no_answer") return "retry";
  switch (answer.status) {
    case 200:
      return "recorded";
    case 429:
    case 503:
      return "retry";
    default:
      return "discard";
  }
}

/** Backoff between resends when the answer has no Retry-After, by resend number (the last value repeats). */
export const RESEND_BACKOFF_MS: readonly number[] = Object.freeze([1000, 2000, 4000, 8000, 15_000]);

export interface ResendTiming {
  /** 1 for the first resend of this result. */
  attempt: number;
  /** The answer's Retry-After in seconds, when it had one. */
  retryAfterSeconds?: number | null;
  /** The runner's clock, ms. */
  now: number;
  /**
   * The runner's own, conservative end of the lease on its clock: the time it *sent* the last
   * call that renewed the lease (the claim or a heartbeat answered 200) plus LEASE_MS. The API's
   * `leaseExpiresAt` is on the API's clock and is never compared with the runner's.
   */
  leaseValidUntil: number;
}

/**
 * How long to wait before resending a result (I10): `Retry-After` when the answer gave one (never
 * earlier: it is respected, not shortened), otherwise the bounded backoff. Null when the resend
 * would not happen before `leaseValidUntil`: the runner then stops resending and discards
 * (section 8.3), and no retry is ever made past the lease.
 */
export function resendDelayMs(timing: ResendTiming): number | null {
  if (!Number.isInteger(timing.attempt) || timing.attempt < 1) throw new RangeError(`not a resend number: ${timing.attempt}`);
  const retryAfter = timing.retryAfterSeconds;
  const delay = typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter >= 0
    ? Math.ceil(retryAfter * 1000)
    : RESEND_BACKOFF_MS[Math.min(timing.attempt, RESEND_BACKOFF_MS.length) - 1]!;
  return timing.now + delay < timing.leaseValidUntil ? delay : null;
}

/** The longest a runner can consider its lease valid after sending a renewing call (its own clock). */
export const LOCAL_LEASE_MS = LEASE_MS;
