/**
 * Errors of the browsing operations. Each carries a stable code that a caller
 * (the future HTTP API) maps to a status; see docs/design/repository-browser.md,
 * section 4. Messages are safe to show to a client: they never contain local
 * paths. Lore's own message, which may, is kept in `detail` for server logs.
 */

export type BrowseErrorCode =
  | "bad_request"
  | "unknown_server"
  | "repository_not_found"
  | "branch_not_found"
  | "branch_empty"
  | "revision_not_found"
  | "path_not_found"
  | "not_a_directory"
  | "not_a_file"
  | "too_large"
  | "busy"
  | "timeout"
  | "lore_unavailable"
  | "lore_error";

export class BrowseError extends Error {
  readonly code: BrowseErrorCode;
  /** Lore's error code, when the error came from a Lore call. */
  readonly loreCode?: number;
  /** Diagnostic detail for server logs only; may contain local paths. */
  readonly detail?: string;
  constructor(code: BrowseErrorCode, message: string, extra: { loreCode?: number; detail?: string } = {}) {
    super(message);
    this.name = "BrowseError";
    this.code = code;
    if (extra.loreCode !== undefined) this.loreCode = extra.loreCode;
    if (extra.detail !== undefined) this.detail = extra.detail;
  }
}

/**
 * Thrown by an operation's guard when the operation was abandoned (its caller timed out).
 * The operation stops starting new Lore calls and unwinds, releasing what it holds.
 */
export class OperationAbandoned extends Error {
  constructor() {
    super("operation abandoned after its caller timed out");
    this.name = "OperationAbandoned";
  }
}
