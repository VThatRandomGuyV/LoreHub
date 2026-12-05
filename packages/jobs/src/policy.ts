/**
 * Lifecycle constants, failure classification and backoff (sections 6.4, 7 and 8.1; PD-6).
 *
 * Counters count outcomes of their kind in the cycle, including the one being recorded. A
 * counter's limit is the number of such outcomes that ends the cycle: outcome n < limit
 * requeues, outcome n = limit is terminal. The guards are written `counter + 1 < limit`
 * (requeue) and `counter + 1 === limit` (terminal).
 */

/** Lease length: a claim or heartbeat sets `leaseExpiresAt = now + LEASE_MS`. */
export const LEASE_MS = 60_000;
/** The runner's heartbeat period (runner side, stage 4): three may be lost within a lease. */
export const HEARTBEAT_MS = 15_000;
/** The API's sweep period (stage 4). Correctness never depends on it (rule E). */
export const SWEEP_MS = 15_000;

export const LIMITS = Object.freeze({
  /** Retryable failures and lost leases (`maxAttempts`). */
  failures: 3,
  /** Publications that met the key's lock or a busy rename, and claims skipped on the key's lock. */
  deferrals: 10,
  /** Attempts the API ended without a verdict (publication interrupted, running at API start). */
  interruptions: 3,
});

/** Delay after the n-th failure (index n - 1). The LIMITS.failures-th failure is final, so there are LIMITS.failures - 1 delays. */
export const FAILURE_BACKOFF_MS: readonly number[] = Object.freeze([30_000, 120_000]);
/** A deferral requeues this far ahead. */
export const DEFERRAL_DELAY_MS = 30_000;
/** An interruption requeues at once. */
export const INTERRUPTION_DELAY_MS = 0;

/**
 * Every claim ends in a terminal outcome or in exactly one requeueing outcome (failure,
 * deferral at publication, interruption); so claims per cycle are bounded: 2 + 9 + 2 + 1 = 14.
 */
export const MAX_CLAIMS_PER_CYCLE = (LIMITS.failures - 1) + (LIMITS.deferrals - 1) + (LIMITS.interruptions - 1) + 1;

/** The delay before the next attempt after the n-th failure of a cycle, or null when the n-th failure is final. */
export function backoffAfterFailure(n: number): number | null {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`not a failure count: ${n}`);
  if (n >= LIMITS.failures) return null;
  return FAILURE_BACKOFF_MS[n - 1];
}

/**
 * What a code means (section 8.1). `source` says who may report it: a runner through its
 * `failure` call, or only the API itself. The runner reports a code; the API decides.
 */
export type CodeKind = "retryable" | "final" | "deferral" | "interruption";
export interface CodeInfo { kind: CodeKind; source: "runner" | "api" }

export const FAILURE_CODES = Object.freeze({
  lore_unavailable: { kind: "retryable", source: "runner" },
  lore_error: { kind: "retryable", source: "runner" },
  timeout: { kind: "retryable", source: "runner" },
  worker_crashed: { kind: "retryable", source: "runner" },
  internal_error: { kind: "retryable", source: "runner" },
  operator_required: { kind: "retryable", source: "runner" },
  lost: { kind: "retryable", source: "api" },
  store_locked: { kind: "deferral", source: "api" },
  store_busy: { kind: "deferral", source: "api" },
  publication_interrupted: { kind: "interruption", source: "api" },
  identity_mismatch: { kind: "final", source: "runner" },
  repository_not_found: { kind: "final", source: "runner" },
  revision_not_found: { kind: "final", source: "runner" },
  baseline_mismatch: { kind: "final", source: "runner" },
  report_too_large: { kind: "final", source: "runner" },
  invalid_report: { kind: "final", source: "runner" },
  forbidden_content: { kind: "final", source: "runner" },
  digest_mismatch: { kind: "final", source: "api" },
  store_error: { kind: "final", source: "api" },
  store_conflict: { kind: "final", source: "api" },
  recovery_blocked: { kind: "final", source: "api" },
} as const satisfies Record<string, CodeInfo>);

export type FailureCode = keyof typeof FAILURE_CODES;
export type DeferralCode = "store_locked" | "store_busy";
export type RefusalCode = "store_error" | "store_conflict" | "recovery_blocked";
/** Codes the API's validation of a result can give (T28, section 10.4). */
export const VALIDATION_CODES = Object.freeze(["invalid_report", "forbidden_content", "baseline_mismatch", "report_too_large", "digest_mismatch"] as const);
export type ValidationCode = typeof VALIDATION_CODES[number];

export function isFailureCode(value: unknown): value is FailureCode {
  return typeof value === "string" && Object.hasOwn(FAILURE_CODES, value);
}
/** A code a runner may send in its `failure` call. */
export function isRunnerCode(value: unknown): value is FailureCode {
  return isFailureCode(value) && FAILURE_CODES[value].source === "runner";
}
export function classifyCode(code: FailureCode): CodeKind {
  return FAILURE_CODES[code].kind;
}
export function isValidationCode(value: unknown): value is ValidationCode {
  return typeof value === "string" && (VALIDATION_CODES as readonly string[]).includes(value);
}
