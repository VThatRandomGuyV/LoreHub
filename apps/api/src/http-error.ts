/** An error the browser API answers with: one of its codes, whose HTTP status server.ts knows. */
import type { ErrorCode } from "@lorehub/api-types";

export class HttpError extends Error {
  readonly code: ErrorCode;
  /** Seconds, for a Retry-After header. */
  readonly retryAfter: number | null;
  /** A machine-readable reason sent with the code. */
  readonly reason: string | null;
  constructor(code: ErrorCode, message: string, retryAfter: number | null = null, reason: string | null = null) {
    super(message);
    this.code = code;
    this.retryAfter = retryAfter;
    this.reason = reason;
  }
}
