/**
 * @lorehub/api-types: the JSON contract of the LoreHub browser API
 * (docs/design/repository-browser.md, section 4; docs/browser-api.md).
 * Types only: no runtime code, no imports.
 *
 * Identifiers: `server` is a configured server id, never a URL. `repo` is a
 * repository name on that server. `rev` is a full 64-character revision hash;
 * revision numbers repeat across branches and are for display only.
 *
 * Responses about one repository carry its Lore repository id (`id` or
 * `repositoryId`). URLs name repositories by name, and a name can later belong
 * to another repository, so a client can check which repository it got. The API
 * sends every response with `Cache-Control: no-store`.
 */

export interface ServerSummary { id: string; label: string }

export interface RepositorySummary { server: string; name: string; id: string }

export interface RepositoryDetail extends RepositorySummary {
  /** "" when none. */
  description: string;
  /** Default branch name. */
  defaultBranch: string;
  /** ms since epoch. */
  createdAt: number | null;
}

export interface BranchSummary {
  name: string;
  id: string;
  /**
   * Hash, from the server's branch list (location 1). Enumeration only, not authoritative: a
   * Lore 0.15 server may answer the list from a read up to about a second old. Navigate to a
   * branch's head through `ResolvedBranch` (`/resolve`).
   */
  latestRevision: string;
  createdAt: number | null;
  isDefault: boolean;
}

/** The server's branches of one repository, default branch first. */
export interface BranchList { repositoryId: string; branches: BranchSummary[] }

/**
 * A branch's head on the server now, from a single-branch lookup (authoritative). `branch` is
 * the branch's own spelling; the lookup compares names regardless of case.
 */
export interface ResolvedBranch { repositoryId: string; branch: string; revision: string }

/** One revision with its Lore metadata. `author` is null: Lore returned no author (docs/lore-sdk-browsing.md). */
export interface RevisionSummary {
  /** Full hash: the identifier. */
  revision: string;
  /** Position in its line of history; repeats across branches; for display only. */
  number: number;
  /** Zero hashes removed; 0, 1 or 2 entries. */
  parents: string[];
  /** Metadata "message"; null if absent. */
  message: string | null;
  /** Metadata "timestamp", ms; null if absent. */
  timestamp: number | null;
  /** Widened to a type only when Lore provides one. */
  author: null;
}

/**
 * A page of history, newest first. `anchor` is the revision the history started from;
 * the page starts at the cursor (or the anchor), included. `nextCursor` continues it.
 * A cursor is not checked to be an ancestor of the anchor: the page is the history of
 * whatever revision the cursor names, and `anchor` is only echoed back.
 */
export interface HistoryPage { repositoryId: string; anchor: string; revisions: RevisionSummary[]; nextCursor: string | null }

export type ChangeKind = "added" | "removed" | "modified" | "moved" | "copied";

export interface ChangedPath { path: string; previousPath?: string; kind: ChangeKind; contentChanged: boolean }

export interface RevisionDetail extends RevisionSummary {
  repositoryId: string;
  /** First parent, the side changes are listed against. */
  base: string | null;
  /** Sorted by path. */
  changes: ChangedPath[];
  /** E.g. merge revision, directory entries, linked repositories. */
  warnings: string[];
  /** Some entry could not be classified. */
  incomplete: boolean;
}

export type EntryKind = "directory" | "file" | "link";

export interface TreeEntry { name: string; path: string; kind: EntryKind; size: number; contentId: string }

/** Directories first, then by name. */
export interface TreeListing { repositoryId: string; revision: string; path: string; entries: TreeEntry[] }

export interface Health { ok: true; loreCallsRunning: number; loreCallsQueued: number; timedOutStillRunning: number }

export interface ApiError { error: { code: ErrorCode; message: string } }

export type ErrorCode =
  | "bad_request" | "forbidden_host" | "not_found" | "unknown_server" | "repository_not_found" | "branch_not_found" | "branch_empty"
  | "revision_not_found" | "path_not_found" | "not_a_directory" | "not_a_file" | "too_large"
  | "busy" | "lore_unavailable" | "lore_error" | "timeout" | "internal_error";

/** The response header on `/blob/{rev}` that carries the Lore repository id the bytes were read from. */
export type RepositoryIdHeader = "x-lorehub-repository-id";

// ---------------------------------------------------------------- semantic reports
// docs/design/semantic-diff-integration.md, section 6.

export type ProcessingStatus = "diffed" | "skipped" | "unsupported" | "error";

/** Why a file was not diffed. The client words outcomes from this; no free-text reason is sent. */
export type ProcessingCode =
  | "added" | "removed" | "unchanged" | "no_handler" | "handler_unsupported"
  | "no_content" | "read_failed" | "file_limit" | "size_limit" | "size_unknown" | "handler_threw" | "handler_error"
  /** Set by the API only: the stored handler output for this file failed validation. */
  | "malformed_output";

/** Why a stored report can't be used. */
export type InvalidReason =
  | "too_large" | "not_regular_file" | "store_link" | "store_untrusted" | "changed_while_reading"
  | "malformed_json" | "wrong_schema" | "key_mismatch" | "baseline_mismatch" | "status_not_storable"
  | "inconsistent_entries" | "too_large_to_show" | "unreadable";

/**
 * A lookup of the stored semantic report of one revision. All three states are normal (200).
 * `repositoryId` is the id the repository's name had in a listing made for this lookup; a
 * client must check it against the id of the other data it shows.
 */
export type ReportLookup =
  | { state: "available"; repositoryId: string; revision: string; report: RevisionReport }
  /** `otherProcessorVersions`: highest first, at most 20, from a bounded directory listing. */
  | { state: "missing"; repositoryId: string; revision: string; otherProcessorVersions: string[] }
  | { state: "invalid"; repositoryId: string; revision: string; reason: InvalidReason };

export interface RevisionReport {
  /** 32 hex; changes when the report is replaced. */
  generation: string;
  /** The revision compared against (first parent), or null. */
  base: string | null;
  processor: { version: string; handlers: string[]; generatedAt: number; durationMs: number };
  limits: { maxHandledFiles: number; maxFileBytes: number };
  /** `partial` also when the API downgraded a file to `malformed_output`. */
  status: "ok" | "partial";
  /** Repository content; display text, may be cut. */
  warnings: string[];
  coverage: ReportCoverage;
  /** Sorted by path. Every stored file is present. */
  files: ReportFile[];
  /** Some display text or events were left out to keep to the response limits. */
  limited: boolean;
}

/** Each file is counted exactly once, so the counts add up to `files.length`. */
export interface ReportCoverage {
  /** Diffed completely. */
  diffed: number;
  /** Diffed, with something left out (the handler's status is `partial`). */
  partial: number;
  skipped: number;
  unsupported: number;
  /** Errors other than `limited`, including `malformed_output` and `size_unknown`. */
  error: number;
  /** `file_limit` and `size_limit`: not compared because of the report's own limits. */
  limited: number;
}

export interface ReportFile {
  /** Never cut. */
  path: string;
  /** Never cut. */
  previousPath?: string;
  kind: ChangeKind;
  contentChanged: boolean;
  processing: ProcessingStatus;
  /** null only for `diffed`. */
  code: ProcessingCode | null;
  handler: string | null;
  /** null when no handler ran, or its stored output was malformed. */
  semantic: SemanticDiff | null;
}

export interface SemanticDiff {
  status: "ok" | "partial" | "unsupported" | "error";
  /** Display text, may be cut or (when the response is limited) null. */
  assetClass: string | null;
  /** Display text, may be cut. */
  summary: string[];
  /** Display text, may be cut. */
  warnings: string[];
  events: SemanticEvent[];
  /** Events in the stored report for this file. */
  eventCount: number;
  /** events.length; less than eventCount when events were left out. */
  eventsShown: number;
  /** The distinct ids of every graph the stored events name, shown or not, in order of first use. Never cut. */
  graphIds: string[];
  /** Whether both sides are byte-identical, when the handler said so. */
  identical: boolean | null;
}

export interface SemanticEvent {
  op: string;
  kind: string;
  /** Display text, may be cut. */
  name: string;
  /** `id` groups events and is never cut; `name` labels the group and may be cut. */
  graph: { id: string; name: string } | null;
  /** Display text, may be cut. */
  text: string;
}
