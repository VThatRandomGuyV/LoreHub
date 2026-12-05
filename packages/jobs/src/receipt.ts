/**
 * The runner's receipt rules for the answer to its `result` call (sections 7.1 and 10.4;
 * A33.11). A pure function: the runner (stage 4) acts on what it returns.
 *
 * A runner acts on the code of a 409, never on the status alone: `result_in_progress` is the
 * only retryable 409; any other or no code is treated as `stale` (discarding is always safe:
 * the lease expires and the job is retried).
 */

export type ResultReceipt =
  /** Done: clean up, claim the next job (202, 200, 422). */
  | "done"
  /** Resend the same bytes after Retry-After or backoff, keep heartbeating. */
  | "resend"
  /** Discard the result, kill the worker if it still runs, clean up. */
  | "discard"
  /** A runner bug (400, 411, 413): report `internal_error` through `failure`. */
  | "report_internal_error";

export type ResultAnswer =
  | { kind: "answer"; status: number; code?: string | null }
  /** No answer: a connection error or a timeout. */
  | { kind: "no_answer" };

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
