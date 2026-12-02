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
  /** Hash, from the server's branch list (location 1). */
  latestRevision: string;
  createdAt: number | null;
  isDefault: boolean;
}

/** The server's branches of one repository, default branch first. */
export interface BranchList { repositoryId: string; branches: BranchSummary[] }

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
  | "bad_request" | "forbidden_host" | "not_found" | "unknown_server" | "repository_not_found" | "branch_not_found"
  | "revision_not_found" | "path_not_found" | "not_a_directory" | "not_a_file" | "too_large"
  | "busy" | "lore_unavailable" | "lore_error" | "timeout" | "internal_error";

/** The response header on `/blob/{rev}` that carries the Lore repository id the bytes were read from. */
export type RepositoryIdHeader = "x-lorehub-repository-id";
