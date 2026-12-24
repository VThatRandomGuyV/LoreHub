/**
 * Read-only repository browsing through Lore: repository list, details,
 * branches, hash-anchored history, revision details with changed paths, folder
 * listings and file content. See docs/design/repository-browser.md, sections 3
 * and 4, and docs/lore-browser-client.md.
 *
 * Every operation:
 * - runs through the Limiter (bounded concurrency, bounded queue, a deadline);
 * - stops starting Lore calls once its caller timed out, and still releases what
 *   it holds when its native call completes;
 * - reads by revision hash. A branch is resolved to a hash with `branchList`
 *   location 1 (the server's heads), so clones are never synced;
 * - makes only the Lore calls listed for it, and reads content only for the file
 *   requested.
 *
 * Results carry the Lore repository id they were read from, so a caller can tell
 * a repository apart from another one later created under the same name.
 */
import { randomBytes } from "node:crypto";
import { createReadStream, mkdirSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { FileChangeKind } from "@lorehub/core";
import { LoreFileAction } from "./classify.ts";
import { BrowseError, OperationAbandoned } from "./errors.ts";
import { Limiter, type LimiterEvent, type LimiterStats, type Operation } from "./limiter.ts";
import { authorTally, mergedRevisions } from "./merges.ts";
import { MirrorIdentityError, MirrorStore, canonicalServerUrl, type Cloner, type LockEnvironment, type Mirror, type ServerTarget } from "./mirrors.ts";
import { listChanges, sdkVersion } from "./revision.ts";
import {
  BranchLocation, LoreCallError, LoreErrorCodes, LoreSession, createRepository, listRepositories,
  type FileRevisionData, type RepositoryListing, type RepositorySpec, type RevisionWithMetadata, type TreeNode,
} from "./sdk.ts";
import { filesBelow, sameFiles, withRevisionTree } from "./tree.ts";

// ---------------------------------------------------------------- configuration

export interface BrowseLimits {
  /** Largest file the blob operation returns, checked before reading. */
  maxBlobBytes: number;
  /** Largest file the download operation gives as a stream, checked before reading. Never held in memory; on disk (tmp/) while it is sent. */
  maxDownloadBytes: number;
  /** Downloads at once, each counted until its last byte is sent; one more is refused with `busy`. */
  maxConcurrentDownloads: number;
  /** Most entries a folder listing returns. */
  maxTreeEntries: number;
  /** Lore operations running at once. */
  maxConcurrentLoreCalls: number;
  /** Lore operations waiting to start; one more is refused with `busy`. */
  maxQueuedLoreCalls: number;
  /** How long a caller waits for an operation, from arrival. */
  requestTimeoutMs: number;
  /** How long a repository name to id mapping is trusted before it is looked up again. */
  repositoryMapTtlMs: number;
}

/** Provisional defaults from the proposal; not benchmarks. */
export const DEFAULT_LIMITS: BrowseLimits = {
  maxBlobBytes: 5 * 1024 * 1024,
  maxDownloadBytes: 1024 * 1024 * 1024,
  maxConcurrentDownloads: 4,
  maxTreeEntries: 5000,
  maxConcurrentLoreCalls: 8,
  maxQueuedLoreCalls: 32,
  requestTimeoutMs: 30_000,
  repositoryMapTtlMs: 30_000,
};

export const MAX_HISTORY_LIMIT = 100;
export const DEFAULT_HISTORY_LIMIT = 30;
/** Merged commits listed for each merge unless asked otherwise, and the most in one answer (the merges asked about × the commits of each). */
export const DEFAULT_MERGED_COMMITS = 3;
export const MAX_MERGED_COMMITS = 300;
/** Merge lookups that run at once. One can take seconds, and holds one of `maxConcurrentLoreCalls`; the others wait without one. */
export const MAX_CONCURRENT_MERGE_LOOKUPS = 2;
/**
 * How many revisions back a file history looks for a path that has no file at the revision it
 * starts from: a removed file, or an earlier file at the same path. Lore reads each of them (about
 * 1 ms on a local server), and looks back only 10 unless told otherwise.
 */
export const FILE_SEARCH_REVISIONS = 500;
/** How far from its anchor a history page may start for the page before it to be looked up (HistoryPage.previousCursor). */
export const NEWER_SEARCH_REVISIONS = 2000;
/** The fewest characters of a revision id that are looked up: what LoreHub's pages show. */
export const SHORT_REVISION_LENGTH = 12;
/**
 * How many different revisions the lookup of a shortened id reads, over all branches, and for how
 * long. Lore has no such lookup, so LoreHub reads histories, at least one for each branch whose head
 * no other branch has.
 */
export const REVISION_SEARCH_LIMIT = 5000;
export const REVISION_SEARCH_MS = 5000;
/** Lookups of shortened ids that run at once. One holds one of `maxConcurrentLoreCalls` for up to REVISION_SEARCH_MS; the others wait without one. */
export const MAX_CONCURRENT_ID_LOOKUPS = 2;

export interface BrowserOptions {
  /** The server-owned data directory (clones, lock, temp files). Only one process may use it. */
  dataDir: string;
  /** Configured servers. Clients name a server by id; the URL never comes from a client. */
  servers: ServerTarget[];
  limits?: Partial<BrowseLimits>;
  /** Diagnostics for the server log. Messages may contain local paths; never send them to a client. */
  log?: (message: string) => void;
  /** Tests only: replaces the Lore clone. */
  cloner?: Cloner;
  /** Tests only: replaces the data directory lock's process checks. */
  lockEnvironment?: LockEnvironment;
  /** Tests only: replaces `repositoryList`. */
  lister?: (url: string, workingDirectory: string, guard: () => void) => Promise<RepositoryListing[]>;
  /** Tests only: replaces the Lore session on a clone. */
  session?: (clonePath: string, guard: () => void) => BrowseSession;
  /** Tests only: replaces `repositoryCreate` (createRepository). */
  creator?: (url: string, directory: string, spec: RepositorySpec, token: string) => Promise<RepositoryListing>;
}

/**
 * What one create call came to (self-service S2). `created`: Lore answered with the repository.
 * `refused`: Lore refused the call definitively (`invalid_arguments`: code 3; `unauthorized`: codes
 * 16 and 17). Anything else rejects `outcome` (a timeout, `busy`, an unreachable server, another
 * Lore error): the outcome is unknown, and only a listing can tell whether the repository exists.
 */
export type CreateOutcome =
  | { kind: "created"; id: string; name: string }
  | { kind: "refused"; reason: "invalid_arguments" | "unauthorized"; loreCode: number; detail: string };

/**
 * A create call: `outcome` as its caller sees it (it rejects at the limiter's deadline like any
 * operation), and `settled`, which resolves only once the native call has actually finished (or
 * when it never started): a native call cannot be cancelled and may finish after its deadline.
 */
export interface CreateCall { outcome: Promise<CreateOutcome>; settled: Promise<void> }

/** The LoreSession calls browsing makes on a clone. */
export type BrowseSession = Pick<LoreSession,
  | "repository" | "branches" | "resolveRemoteBranch" | "history" | "fileHistory" | "revisionWithMetadata" | "delta" | "diff" | "writeContent"
  | "storageOpen" | "storageClose" | "treeLoad" | "treeClose" | "treeResolve" | "treeNodeInfo" | "treeChildren" | "treeEntries">;

// ---------------------------------------------------------------- results

export interface RepositoryRef { server: string; id: string; name: string }

export interface RepositoryInfo extends RepositoryRef {
  description: string;
  defaultBranch: string;
  createdAt: number | null;
}

export interface Branch {
  name: string;
  id: string;
  /** From the server's branch list (location 1), never the clone's own pointer. */
  latestRevision: string;
  createdAt: number | null;
  isDefault: boolean;
}

/** The server's branches of one repository. */
export interface BranchList { repositoryId: string; branches: Branch[] }

export interface ResolvedBranch { repositoryId: string; branch: string; revision: string }

/** See @lorehub/api-types ResolvedRevision: the full id of the revision a shortened one names. */
export interface ResolvedRevision { repositoryId: string; revision: string; complete: boolean }

/**
 * A time as Git recorded it: seconds since the epoch and the original UTC offset (`+0100`).
 * Read from the importer's `git.author-date` / `git.committer-date` metadata.
 */
export interface GitDate { seconds: number; offset: string }

/**
 * One revision with its Lore metadata (docs/lore-sdk-browsing.md). `author` and `committer` are
 * the names recorded in the revision's `created-by` and `committed-by` metadata, by whoever
 * pushed it: recorded claims, not verified identities (docs/design/replay-findings-bulk-plan.md,
 * section 9). null when absent or not shown (see `recordedName`).
 */
export interface RevisionSummary {
  /** Full hash: the identifier. */
  revision: string;
  /** Position in its line of history; repeats across branches. For display only. */
  number: number;
  /** Zero hashes removed: 0, 1 or 2 entries. */
  parents: string[];
  message: string | null;
  timestamp: number | null;
  author: string | null;
  committer: string | null;
  /** Both Git times, when both are recorded and valid; otherwise null (the page shows `timestamp`). */
  gitDates: { authored: GitDate; committed: GitDate } | null;
  /** The Git commit an imported revision was made from (`git.commit`, `git.parents`, `git.merged`); null otherwise. */
  git: GitOrigin | null;
}

/** See @lorehub/api-types GitOrigin: the Git commit, its parents, and for a merge its merged commits in brief. */
export interface GitOrigin { commit: string; parents: string[]; merge: MergeSummary | null }
export type MergeSummary =
  | { state: "recorded"; commits: number; commitsListed: number; authors: Array<{ name: string | null; commits: number }> }
  | { state: "not_recorded" }
  | { state: "unreadable" };
export interface MergedCommit { commit: string; author: string | null; authored: GitDate | null; subject: string; merge: boolean }
export interface MergedPath {
  path: string; origin: "merged_branch" | "combined_in_merge"; commits: number[]; source: number | null;
  version: "one_commit" | "several_commits" | "branch_did_not_change" | "not_established";
}
export interface MergeDetail { commits: MergedCommit[]; paths: MergedPath[]; pathsTotal: number }

/**
 * A page of history, newest first. `anchor` is the revision the browsing started from;
 * the page itself starts at the cursor (or the anchor) and includes it. The cursor alone
 * determines the page: it is the hash of the next revision to show, not checked to be an
 * ancestor of the anchor. Any cursor still yields the true history of that revision.
 * `previousCursor`: see @lorehub/api-types HistoryPage; only when asked for (`newer`).
 */
export interface HistoryPage { repositoryId: string; anchor: string; revisions: RevisionSummary[]; nextCursor: string | null; previousCursor?: string | null }

/** See @lorehub/api-types MergedRevisions: what one merge brought in. */
export interface MergedRevisions {
  revision: string;
  commits: number;
  complete: boolean;
  authors: Array<{ name: string | null; commits: number }>;
  listed: RevisionSummary[];
}

/** See @lorehub/api-types MergesPage. */
export interface MergesPage { repositoryId: string; revision: string; merges: MergedRevisions[] }

/** See @lorehub/api-types FileHistoryEntry: one revision that changed the file, and what it did to it. */
export interface FileHistoryEntry { revision: RevisionSummary; path: string; previousPath?: string; kind: FileChangeKind }

/** See @lorehub/api-types FileHistoryPage. */
export interface FileHistoryPage {
  repositoryId: string;
  revision: string;
  path: string;
  pathKind: EntryKind | null;
  entries: FileHistoryEntry[];
  next: { revision: string; path: string } | null;
  end: "added" | "search_limit" | "copied" | "unknown" | null;
}

export interface ChangedPath { path: string; previousPath?: string; kind: FileChangeKind; contentChanged: boolean }

export interface RevisionDetail extends RevisionSummary {
  repositoryId: string;
  /** First parent: the side changes are listed against. Null for a first revision. */
  base: string | null;
  /** Sorted by path. */
  changes: ChangedPath[];
  warnings: string[];
  /** Some entry could not be classified. */
  incomplete: boolean;
  /** A merge's full record when `git.merge.state` is `recorded`; null otherwise. */
  mergeDetail: MergeDetail | null;
  /** On a merge: its files are proven to be its first parent's (sameFiles). Absent otherwise. */
  sameAsBase?: true;
}

export type EntryKind = "directory" | "file" | "link";

export interface TreeEntry { name: string; path: string; kind: EntryKind; size: number; contentId: string }

/** Directories first, then by name. */
export interface TreeListing { repositoryId: string; revision: string; path: string; entries: TreeEntry[] }

export interface Blob { repositoryId: string; revision: string; path: string; size: number; bytes: Uint8Array }

/** A file to send as it is read from disk. Whoever gets one reads `stream` to its end or destroys it: either frees its disk space and its place. */
export interface Download { repositoryId: string; revision: string; path: string; size: number; stream: Readable }

export interface BrowserStats extends LimiterStats {
  clones: Record<string, { state: string; inFlight: number }>;
}

// ---------------------------------------------------------------- validation

const HASH = /^[0-9a-f]{64}$/;
const ZERO_HASH = /^0+$/;

export function isRevisionHash(value: unknown): value is string {
  return typeof value === "string" && HASH.test(value) && !ZERO_HASH.test(value);
}

function requireHash(value: unknown, what: string): string {
  if (!isRevisionHash(value)) throw new BrowseError("bad_request", `${what} must be a full 64-character lower-case revision hash`);
  return value;
}

/**
 * A repository path: relative to the root, `/`-separated. "" (the root) only when
 * `allowRoot`. Refused: a leading `/`, `\`, NUL, empty, `.` or `..` segments.
 */
export function validatePath(path: unknown, allowRoot: boolean): string {
  if (typeof path !== "string") throw new BrowseError("bad_request", "path must be a string");
  if (path === "") {
    if (allowRoot) return path;
    throw new BrowseError("bad_request", "path must name a file");
  }
  if (path.includes("\\") || path.includes("\0")) throw new BrowseError("bad_request", "path must not contain a backslash or NUL");
  if (path.startsWith("/")) throw new BrowseError("bad_request", "path must be relative to the repository root");
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") throw new BrowseError("bad_request", "path must not contain empty, '.' or '..' segments");
  }
  return path;
}

function requireName(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "" || value.length > 255 || /[\0-\x1f]/.test(value)) {
    throw new BrowseError("bad_request", `${what} must be a non-empty name without control characters`);
  }
  return value;
}

// ---------------------------------------------------------------- mapping (pure)

const nonZero = (hashes: readonly string[]) => hashes.filter(h => !ZERO_HASH.test(h));

/** A size for a message, e.g. "5 MiB" or "1.3 GiB". Rounded up, so that a file just over a limit doesn't read as within it. */
function inUnits(bytes: number): string {
  const [unit, size] = bytes >= 1024 ** 3 ? ["GiB", 1024 ** 3] as const : bytes >= 1024 ** 2 ? ["MiB", 1024 ** 2] as const : ["KiB", 1024] as const;
  return `${Math.ceil((bytes / size) * 10) / 10} ${unit}`;
}
const timeOrNull = (t: number) => (t > 0 ? t : null);

// C0 and C1 controls; bidi embeddings, overrides and isolates.
const UNSHOWN_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const EMAIL_SHAPED = /[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+|<[^<>]*@[^<>]*>/;

/**
 * A recorded name as it may be shown (section 9, "Validation"): a string, trimmed, 1 to 256
 * characters, without control characters or bidi overrides, and not shaped like an email address.
 * Anything else is null ("Author unknown").
 */
export function recordedName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (name.length < 1 || name.length > 256 || UNSHOWN_CHARACTERS.test(name) || EMAIL_SHAPED.test(name)) return null;
  return name;
}

/** The largest |milliseconds| a JavaScript Date can hold (ECMAScript time value range). */
const MAX_DATE_MS = 8.64e15;
const representable = (ms: number) => Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS && !Number.isNaN(new Date(ms).getTime());

/**
 * `<seconds> <±hhmm>`, as the importer writes a parsed Git time; null otherwise. The time is
 * kept only when it is a date that can be shown (F172): both the instant itself and its local
 * time at the recorded offset are within the range of a JavaScript Date.
 */
export function gitDate(value: unknown): GitDate | null {
  if (typeof value !== "string") return null;
  const m = /^(-?[0-9]{1,15}) ([+-])([0-9]{2})([0-9]{2})$/.exec(value);
  if (!m || Number(m[3]) > 23 || Number(m[4]) > 59) return null;
  const seconds = Number(m[1]);
  if (!Number.isSafeInteger(seconds)) return null;
  const offsetSeconds = (m[2] === "-" ? -1 : 1) * (Number(m[3]) * 3600 + Number(m[4]) * 60);
  if (!representable(seconds * 1000) || !representable((seconds + offsetSeconds) * 1000)) return null;
  return { seconds, offset: `${m[2]}${m[3]}${m[4]}` };
}

// ---------------------------------------------------------------- Git provenance (docs/git-import.md, "Merges")

const GIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** A `git.merged` value longer than this is not read (the importer writes at most 48 KiB). */
const MAX_MERGED_CHARS = 256 * 1024;
const MAX_SUBJECT_CHARS = 200;
const UNSHOWN_GLOBAL = new RegExp(UNSHOWN_CHARACTERS.source, "g");

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** A merged commit's subject as it may be shown: control and bidi characters replaced, at most 200 characters. */
function shownSubject(v: string): string {
  const s = v.replace(UNSHOWN_GLOBAL, "\uFFFD");
  return s.length > MAX_SUBJECT_CHARS ? `${s.slice(0, MAX_SUBJECT_CHARS - 1)}…` : s;
}

/** The importer's `git.merged` record, checked field by field; null when any part is not what the importer writes. */
export function parseMergeRecord(raw: unknown): MergeDetail & { total: number } | null {
  if (typeof raw !== "string" || raw.length > MAX_MERGED_CHARS) return null;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (typeof v !== "object" || v === null) return null;
  const r = v as Record<string, unknown>;
  if (r.v !== 1 || !isCount(r.total) || !isCount(r.pathsTotal) || !Array.isArray(r.commits) || !Array.isArray(r.paths)) return null;
  if (r.commits.length > r.total || r.paths.length > r.pathsTotal) return null;
  const commits: MergedCommit[] = [];
  for (const c of r.commits as unknown[]) {
    if (!Array.isArray(c) || c.length !== 6) return null;
    const [commit, name, seconds, offset, subject, parents] = c as unknown[];
    if (typeof commit !== "string" || !GIT_ID.test(commit) || typeof name !== "string" || typeof seconds !== "number" || typeof offset !== "string" || typeof subject !== "string" || !isCount(parents)) return null;
    commits.push({ commit, author: recordedName(name), authored: seconds === 0 ? null : gitDate(`${seconds} ${offset}`), subject: shownSubject(subject), merge: parents > 1 });
  }
  const paths: MergedPath[] = [];
  for (const p of r.paths as unknown[]) {
    if (!Array.isArray(p) || p.length !== 4) return null;
    const [path, how, by, source] = p as unknown[];
    if (typeof path !== "string" || path === "" || path.length > 4096 || path.includes("\0") || (how !== "b" && how !== "m")) return null;
    if (!Array.isArray(by) || !by.every(i => isCount(i) && i < commits.length)) return null;
    // source: a merged commit's index, -1 (none established) or -2 (several produced the version); "m" files have none.
    if (typeof source !== "number" || !Number.isSafeInteger(source) || source < -2 || source >= commits.length || (how === "m" && source !== -1)) return null;
    const complete = commits.length === r.total;
    if (how === "m") { paths.push({ path, origin: "combined_in_merge", commits: by as number[], source: null, version: "not_established" }); continue; }
    // A single source is claimed only when every merged commit is listed: an unlisted one may have produced the version too.
    const version = source >= 0 ? (complete ? "one_commit" : "not_established") : source === -2 ? "several_commits"
      : complete && by.length === 0 ? "branch_did_not_change" : "not_established";
    paths.push({ path, origin: "merged_branch", commits: by as number[], source: version === "one_commit" ? source : null, version });
  }
  return { total: r.total, commits, paths, pathsTotal: r.pathsTotal };
}

/**
 * Where an imported revision came from in Git, from the importer's metadata: null when there is
 * no valid `git.commit` (not imported, or not by LoreHub). For a merge, `detail` is the record of
 * its merged commits when one was recorded and can be read.
 */
export function gitOrigin(metadata: Record<string, unknown>): { origin: GitOrigin | null; detail: MergeDetail | null } {
  const commit = metadata["git.commit"], parentsRaw = metadata["git.parents"];
  if (typeof commit !== "string" || !GIT_ID.test(commit) || typeof parentsRaw !== "string") return { origin: null, detail: null };
  const parents = parentsRaw === "" ? [] : parentsRaw.split(" ");
  if (!parents.every(p => GIT_ID.test(p))) return { origin: null, detail: null };
  if (parents.length < 2) return { origin: { commit, parents, merge: null }, detail: null };
  if (metadata["git.merged"] === undefined) return { origin: { commit, parents, merge: { state: "not_recorded" } }, detail: null };
  const record = parseMergeRecord(metadata["git.merged"]);
  if (record === null) return { origin: { commit, parents, merge: { state: "unreadable" } }, detail: null };
  const authors = authorTally(record.commits.map(c => c.author));
  const { total, ...detail } = record;
  return { origin: { commit, parents, merge: { state: "recorded", commits: total, commitsListed: record.commits.length, authors } }, detail };
}

export function toRevisionSummary(r: RevisionWithMetadata): RevisionSummary {
  const message = r.metadata.message;
  const timestamp = r.metadata.timestamp;
  const authored = gitDate(r.metadata["git.author-date"]), committed = gitDate(r.metadata["git.committer-date"]);
  return {
    revision: r.revision,
    number: r.revisionNumber,
    parents: nonZero(r.parents),
    message: typeof message === "string" ? message : null,
    timestamp: typeof timestamp === "number" ? timestamp : null,
    // Only these names, the two times and the importer's Git provenance are read from the metadata; no other key is exposed.
    author: recordedName(r.metadata["created-by"]),
    committer: recordedName(r.metadata["committed-by"]),
    gitDates: authored && committed ? { authored, committed } : null,
    git: gitOrigin(r.metadata).origin,
  };
}

/** A history page from `limit + 1` entries starting at the cursor: `limit` shown, the extra one's hash the next cursor. */
export function toHistoryPage(repositoryId: string, anchor: string, entries: RevisionWithMetadata[], limit: number): HistoryPage {
  return {
    repositoryId,
    anchor,
    revisions: entries.slice(0, limit).map(toRevisionSummary),
    nextCursor: entries.length > limit ? entries[limit].revision : null,
  };
}

const FILE_ACTIONS: Record<number, FileChangeKind> = {
  [LoreFileAction.KEEP]: "modified", [LoreFileAction.ADD]: "added", [LoreFileAction.DELETE]: "removed", [LoreFileAction.MOVE]: "moved", [LoreFileAction.COPY]: "copied",
};

export function toFileHistoryEntry(r: FileRevisionData): FileHistoryEntry {
  const kind = FILE_ACTIONS[r.action];
  if (kind === undefined) throw new BrowseError("lore_error", "Lore returned an unknown file action", { detail: `action: ${r.action}` });
  return { revision: toRevisionSummary(r), path: r.path, ...((kind === "moved" || kind === "copied") && r.fromPath !== "" && { previousPath: r.fromPath }), kind };
}

const ENTRY_KINDS: Record<number, EntryKind> = { 0: "directory", 1: "file", 2: "link" };

export function toTreeEntries(parentPath: string, children: TreeNode[]): TreeEntry[] {
  const entries = children.map((c): TreeEntry => ({
    name: c.name,
    path: parentPath ? `${parentPath}/${c.name}` : c.name,
    kind: ENTRY_KINDS[c.kind] ?? "link",
    size: c.size,
    contentId: `${c.address.hash}-${c.address.context}`,
  }));
  const rank = (k: EntryKind) => (k === "directory" ? 0 : 1);
  // Code-unit order: deterministic and locale-independent.
  return entries.sort((a, b) => rank(a.kind) - rank(b.kind) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** A Lore failure as a client-safe BrowseError. Lore's message goes into `detail` only. */
export function toBrowseError(e: unknown): BrowseError {
  if (e instanceof BrowseError) return e;
  if (e instanceof OperationAbandoned) return new BrowseError("timeout", "the operation timed out");
  if (e instanceof MirrorIdentityError) return new BrowseError("repository_not_found", "the repository was replaced by another one with the same name", { detail: e.message });
  if (e instanceof BranchUnresolved) return new BrowseError("branch_not_found", "branch not found", { loreCode: e.lore.code, detail: e.lore.message });
  if (e instanceof LoreCallError) {
    const extra = { loreCode: e.code, detail: e.message };
    switch (e.code) {
      case LoreErrorCodes.DISCONNECTED: return new BrowseError("lore_unavailable", "could not connect to the Lore server", extra);
      case LoreErrorCodes.REPOSITORY_NOT_FOUND: return new BrowseError("repository_not_found", "repository not found", extra);
      case LoreErrorCodes.BRANCH_NOT_FOUND: return new BrowseError("branch_not_found", "branch not found", extra);
      case LoreErrorCodes.NOT_FOUND:
        return e.operation === "repository clone"
          ? new BrowseError("repository_not_found", "repository not found", extra)
          : new BrowseError("revision_not_found", "revision not found", extra);
      default: return new BrowseError("lore_error", `Lore ${e.operation} failed (code ${e.code})`, extra);
    }
  }
  return new BrowseError("lore_error", "unexpected error while reading from Lore", { detail: e instanceof Error ? e.stack ?? e.message : String(e) });
}

/**
 * A branch lookup answered BRANCH_NOT_FOUND, which Lore also answers for an unknown repository
 * id: the branch is missing, unless the repository name now maps to another repository.
 */
class BranchUnresolved extends Error {
  readonly lore: LoreCallError;
  constructor(cause: LoreCallError) {
    super(cause.message);
    this.name = "BranchUnresolved";
    this.lore = cause;
  }
}

/**
 * Called with the repository id an operation resolved a name to, before that repository's clone is
 * opened or made, and again for each id a retry resolves to (item 4, F078). Throw to refuse: the
 * operation ends with that error (throw a BrowseError for a client-safe answer).
 */
export type RepositoryGuard = (repositoryId: string) => void;

/** Errors that mean the name no longer maps to the repository id LoreHub had for it (or may). */
function repositoryGone(e: unknown): boolean {
  if (e instanceof MirrorIdentityError || e instanceof BranchUnresolved) return true;
  if (!(e instanceof LoreCallError)) return false;
  return e.code === LoreErrorCodes.REPOSITORY_NOT_FOUND || (e.code === LoreErrorCodes.NOT_FOUND && e.operation === "repository clone");
}

// ---------------------------------------------------------------- lookups in a line of history

/**
 * Where the history page before the one starting at `first` starts: `limit` revisions nearer to
 * `anchor`, or the anchor itself. Null when `first` isn't in the anchor's line of history, or is
 * more than NEWER_SEARCH_REVISIONS back.
 *
 * Lore knows a revision's parents, not its children, so the place of `first` is found from the
 * anchor: `<anchor>~<count>` steps back along first parents. Each step lowers the revision number,
 * by one, or by more past a merge whose branch was longer. So the difference of the two numbers is
 * the place itself in most histories and at least a bound in all, and the rest is a binary search.
 */
async function newerPage(session: BrowseSession, anchor: string, first: RevisionWithMetadata, limit: number): Promise<string | null> {
  const back = async (count: number) => {
    try {
      return await session.revisionWithMetadata(`${anchor}~${count}`);
    } catch (e) {
      if (e instanceof LoreCallError) return null; // before the first revision, or Lore can't tell: the page itself was read
      throw e;
    }
  };
  let low = 1, high = ((await back(0))?.revisionNumber ?? 0) - first.revisionNumber;
  if (high > NEWER_SEARCH_REVISIONS) return null;
  for (let count = high; low <= high; count = (low + high) >> 1) {
    const at = await back(count);
    if (at?.revision === first.revision) return count <= limit ? anchor : (await back(count - limit))?.revision ?? null;
    if (at !== null && at.revisionNumber > first.revisionNumber) low = count + 1;
    else high = count - 1;
  }
  return null;
}

/**
 * The revisions whose id starts with `short`, among those the branch `heads` lead to: their own
 * lines of history and, at a merge, the merged one's. The first head's line, the default branch's, is
 * read first, up to half of REVISION_SEARCH_LIMIT: the others mostly start in it, and end where they
 * meet a revision read before. The rest is read in turn, newest first, so a limit that cuts the
 * search short leaves out the oldest revisions rather than a whole branch. `searched`: how many
 * different revisions were read; `complete`: these were all.
 */
async function revisionsStartingWith(session: BrowseSession, heads: string[], short: string): Promise<{ found: string[]; searched: number; complete: boolean }> {
  const seen = new Set<string>(), found: string[] = [], until = performance.now() + REVISION_SEARCH_MS;
  const lines = heads.map((at, i) => ({ at, length: i === 0 ? 64 : 2, first: i === 0 }));
  for (let line = lines.shift(); line !== undefined; line = lines.shift()) {
    if (seen.has(line.at)) continue;
    if (seen.size >= REVISION_SEARCH_LIMIT || performance.now() >= until) return { found, searched: seen.size, complete: false };
    const page = await session.history(line.at, Math.min(line.length, REVISION_SEARCH_LIMIT - seen.size));
    let next: string | undefined;
    for (const { revision, parents } of page) {
      next = undefined;
      if (seen.has(revision)) break; // from here on, another line has it
      seen.add(revision);
      if (revision.startsWith(short)) found.push(revision);
      const [parent, ...merged] = nonZero(parents);
      next = parent;
      lines.push(...merged.map(at => ({ at, length: 2, first: false })));
    }
    if (next === undefined) continue;
    const rest = { ...line, at: next, length: Math.min(line.length * 2, 256) };
    if (line.first && seen.size < REVISION_SEARCH_LIMIT / 2) lines.unshift(rest);
    else lines.push(rest);
  }
  return { found, searched: seen.size, complete: true };
}

// ---------------------------------------------------------------- the browser

interface RepositoryMap { byName: Map<string, string>; fetchedAt: number }

interface RepoContext { session: BrowseSession; mirror: Mirror; repositoryId: string; serverUrl: string }

export class LoreBrowser {
  readonly limits: BrowseLimits;
  private readonly servers: Map<string, ServerTarget>;
  private readonly mirrors: MirrorStore;
  private readonly limiter: Limiter;
  /** In front of `limiter`, for merge lookups. */
  private readonly mergeLookups: Limiter;
  /** In front of `limiter`, for lookups of shortened ids. */
  private readonly idLookups: Limiter;
  private readonly maps = new Map<string, RepositoryMap>();
  private readonly log: (message: string) => void;
  private readonly lister: NonNullable<BrowserOptions["lister"]>;
  private readonly session: NonNullable<BrowserOptions["session"]>;
  private readonly creator: NonNullable<BrowserOptions["creator"]>;
  /** Downloads being written or sent. */
  private downloads = 0;

  private closing: Promise<void> | null = null;

  private constructor(options: BrowserOptions, limits: BrowseLimits, limiter: Limiter, mirrors: MirrorStore) {
    this.limits = limits;
    this.limiter = limiter;
    this.mergeLookups = new Limiter({ maxConcurrent: MAX_CONCURRENT_MERGE_LOOKUPS, maxQueued: limits.maxQueuedLoreCalls });
    this.idLookups = new Limiter({ maxConcurrent: MAX_CONCURRENT_ID_LOOKUPS, maxQueued: limits.maxQueuedLoreCalls });
    this.mirrors = mirrors;
    this.log = options.log ?? (() => {});
    this.lister = options.lister ?? listRepositories;
    this.session = options.session ?? ((path, guard) => new LoreSession(path, guard));
    this.creator = options.creator ?? createRepository;
    this.servers = new Map(options.servers.map(s => [s.id, s]));
  }

  /**
   * Validates the whole configuration first, then takes the data directory (throws if
   * another process holds it). Call close() on shutdown.
   */
  static open(options: BrowserOptions): LoreBrowser {
    const limits = validateOptions(options);
    const log = options.log ?? (() => {});
    const limiter = new Limiter(
      { maxConcurrent: limits.maxConcurrentLoreCalls, maxQueued: limits.maxQueuedLoreCalls },
      event => log(describe(event)),
    );
    const mirrors = MirrorStore.open(options.dataDir, { cloner: options.cloner, lockEnvironment: options.lockEnvironment, sdkVersion: sdkVersion(), log });
    return new LoreBrowser(options, limits, limiter, mirrors);
  }

  /**
   * Shuts down. New operations are refused at once (`busy`) and queued ones are
   * rejected without starting. The data directory stays locked until every running
   * operation has settled, including those whose callers already timed out and whose
   * native Lore calls are still running, and until any clone creation has finished.
   * Idempotent: every call returns the same promise.
   */
  close(): Promise<void> {
    if (!this.closing) {
      this.closing = (async () => {
        try {
          await Promise.all([this.mergeLookups.close(), this.idLookups.close(), this.limiter.close()]);
        } finally {
          await this.mirrors.close();
        }
      })();
    }
    return this.closing;
  }

  stats(): BrowserStats {
    const calls = this.limiter.stats();
    const queued = calls.queued + this.mergeLookups.stats().queued + this.idLookups.stats().queued;
    return { ...calls, queued, clones: this.mirrors.usage() };
  }

  serverIds(): string[] {
    return [...this.servers.keys()];
  }

  /** `repositoryList`: the server's repositories, sorted by name. Also refreshes the name to id map. */
  async repositories(serverId: string): Promise<RepositoryRef[]> {
    const server = this.server(serverId);
    return this.run("repository list", async op => {
      const list = await this.refreshMap(server, op);
      return list.map(r => ({ server: server.id, id: r.id, name: r.name }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    });
  }

  /**
   * Self-service S2: creates repository `spec` on server `serverId` with the provisioning `token`
   * (that server's own; never the browsing token), through the same limiter and deadline as every
   * browsing operation. The SDK's local instance goes in a private directory under the data
   * directory's tmp/, removed afterwards (tmp/ is also emptied at start). Only the provisioning
   * path calls this; it is LoreHub's one write to Lore.
   */
  createRepository(serverId: string, spec: RepositorySpec, token: string): CreateCall {
    let started = false;
    let markSettled!: () => void;
    const settled = new Promise<void>(resolve => { markSettled = resolve; });
    const outcome = (async () => this.server(serverId))().then(server => this.limiter.run(async (op): Promise<CreateOutcome> => {
      started = true;
      const directory = join(this.mirrors.tempDir, `create-${spec.id}-${randomBytes(4).toString("hex")}`);
      try {
        op.check();
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const created = await this.creator(canonicalServerUrl(server.url), directory, spec, token);
        return { kind: "created", id: created.id, name: created.name };
      } catch (e) {
        if (e instanceof LoreCallError && e.code === LoreErrorCodes.INVALID_ARGUMENTS) return { kind: "refused", reason: "invalid_arguments", loreCode: e.code, detail: e.detail };
        if (e instanceof LoreCallError && (e.code === LoreErrorCodes.UNAUTHENTICATED || e.code === LoreErrorCodes.NOT_AUTHORIZED)) {
          return { kind: "refused", reason: "unauthorized", loreCode: e.code, detail: e.detail };
        }
        throw toBrowseError(e);
      } finally {
        try {
          rmSync(directory, { recursive: true, force: true });
        } catch (e) {
          this.log(`repository create: could not remove its local instance (${(e as Error).message}); tmp/ is emptied at the next start`);
        }
        markSettled();
      }
    }, this.limits.requestTimeoutMs, "repository create"));
    outcome.catch(() => { if (!started) markSettled(); });
    return { outcome, settled };
  }

  /** `repositoryInfo` on the clone (made on first use). */
  async repository(serverId: string, name: string, guard?: RepositoryGuard): Promise<RepositoryInfo> {
    return this.run("repository info", op => this.withRepository(op, serverId, name, guard, async ({ session, repositoryId }) => {
      const info = await session.repository();
      if (info.id !== repositoryId) throw new MirrorIdentityError(repositoryId, info.id);
      return {
        server: serverId, id: info.id, name: info.name, description: info.description,
        defaultBranch: info.defaultBranchName, createdAt: timeOrNull(info.created),
      };
    }));
  }

  /**
   * Branch enumeration, for choosing a branch: `branchList`, server entries (location 1) only,
   * archived excluded, default branch first; `repositoryInfo` on the clone gives the default
   * branch's name. A Lore 0.15 server may answer the list from a shared read up to its
   * `branch_list_share_window_millis` old (default 1000 ms), so a just-pushed head or a
   * just-created branch can be missing: the heads here are not authoritative. Navigation to a
   * branch's head goes through resolveBranch.
   */
  async branches(serverId: string, name: string, guard?: RepositoryGuard): Promise<BranchList> {
    return this.run("branch list", op => this.withRepository(op, serverId, name, guard, async ({ session, repositoryId }) => {
      const info = await session.repository();
      const branches = (await session.branches())
        .filter(b => b.location === BranchLocation.REMOTE && !b.archived)
        .map(b => ({ name: b.name, id: b.id, latestRevision: b.latest, createdAt: timeOrNull(b.created), isDefault: b.name === info.defaultBranchName }));
      branches.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return { repositoryId, branches };
    }));
  }

  /**
   * Authoritative branch resolution: the branch's head on the server now, by a single-branch
   * lookup (`revisionGraphBranchResolve` with `remote`, through a storage handle on the clone)
   * that is independent of the branch list and its sharing window. The name compares
   * regardless of case and the result carries the branch's own spelling. A missing or archived
   * branch is `branch_not_found`; a branch without revisions is `branch_empty`.
   *
   * Lore reports an unknown repository id the same way as a missing branch, so on that answer
   * the repository name is looked up again; if it now maps to another repository, the lookup
   * runs once more against that one (withRepository), otherwise the branch is missing.
   */
  async resolveBranch(serverId: string, name: string, branch: string, guard?: RepositoryGuard): Promise<ResolvedBranch> {
    requireName(branch, "branch");
    return this.run("branch resolve", op => this.withRepository(op, serverId, name, guard, async ({ session, mirror, repositoryId, serverUrl }) => {
      const store = await session.storageOpen(serverUrl);
      let found;
      try {
        found = await session.resolveRemoteBranch(store, repositoryId, branch);
      } catch (e) {
        if (e instanceof LoreCallError && e.code === LoreErrorCodes.BRANCH_NOT_FOUND) throw new BranchUnresolved(e);
        throw e;
      } finally {
        try {
          await session.storageClose(store);
        } catch (e) {
          mirror.markSuspect(`storage close: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (found.archived) throw new BrowseError("branch_not_found", "branch not found");
      if (typeof found.latest === "string" && ZERO_HASH.test(found.latest)) throw new BrowseError("branch_empty", "the branch has no revisions yet");
      if (!isRevisionHash(found.latest)) throw new BrowseError("lore_error", "Lore returned an invalid head for the branch", { detail: `latest: ${String(found.latest)}` });
      return { repositoryId, branch: found.name, revision: found.latest };
    }));
  }

  /**
   * The full id of the revision whose id starts with `short` (12 to 63 characters), among the
   * revisions the server's branches lead to (revisionsStartingWith). Never guessed: two such
   * revisions are `ambiguous_revision`, none is `revision_not_found`, and one found by a search that
   * a limit cut short is not `complete`. The text goes to no Lore call, which would read one of
   * digits only as a revision number. The list of branches may be a second old (`branches`), so a
   * revision pushed just now may need another try. At most MAX_CONCURRENT_ID_LOOKUPS at once; the
   * request's time limit counts from the call, waiting included.
   */
  async resolveRevision(serverId: string, name: string, short: string, guard?: RepositoryGuard): Promise<ResolvedRevision> {
    if (typeof short !== "string" || !/^[0-9a-f]*$/.test(short) || short.length < SHORT_REVISION_LENGTH || short.length > 63) {
      throw new BrowseError("bad_request", `a shortened revision id has ${SHORT_REVISION_LENGTH} to 63 lower-case hex characters`);
    }
    const label = "revision lookup", deadline = performance.now() + this.limits.requestTimeoutMs;
    return this.idLookups.run(() => this.run(label, op => this.withRepository(op, serverId, name, guard, async ({ session, repositoryId }) => {
      const main = (await session.repository()).defaultBranchName;
      const branches = (await session.branches()).filter(b => b.location === BranchLocation.REMOTE && !b.archived);
      const heads = [...branches.filter(b => b.name === main), ...branches.filter(b => b.name !== main)].map(b => b.latest);
      const { found, searched, complete } = await revisionsStartingWith(session, nonZero(heads), short);
      if (found.length > 1) throw new BrowseError("ambiguous_revision", `more than one revision id starts with ${short}`);
      if (found.length === 0) {
        throw new BrowseError("revision_not_found", complete ? `no revision on this repository's branches has an id that starts with ${short}`
          : `none of the ${searched} revisions searched has an id that starts with ${short}; this repository has more, which were not searched`);
      }
      return { repositoryId, revision: found[0]!, complete };
    }), deadline - performance.now()), this.limits.requestTimeoutMs, label);
  }

  /**
   * `revisionHistory({ revision: cursor ?? anchor, length: limit + 1 })`. See HistoryPage for the
   * cursor's meaning. `newer`: also look up where the page before it starts (newerPage).
   */
  async history(serverId: string, name: string, anchor: string, page: { cursor?: string | null; limit?: number; newer?: boolean } = {}, guard?: RepositoryGuard): Promise<HistoryPage> {
    requireHash(anchor, "revision");
    const cursor = page.cursor == null ? null : requireHash(page.cursor, "cursor");
    const limit = page.limit ?? DEFAULT_HISTORY_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) throw new BrowseError("bad_request", `limit must be an integer from 1 to ${MAX_HISTORY_LIMIT}`);
    return this.run("revision history", op => this.withRepository(op, serverId, name, guard, async ({ session, repositoryId }) => {
      const entries = await session.history(cursor ?? anchor, limit + 1);
      if (entries.length === 0) throw new BrowseError("revision_not_found", "revision not found");
      return { ...toHistoryPage(repositoryId, anchor, entries, limit), ...(page.newer && cursor !== null && { previousCursor: await newerPage(session, anchor, entries[0]!, limit) }) };
    }));
  }

  /**
   * What the merges among `revision` and the ones before it (`limit` in all, the line `history`
   * lists) brought in: the revisions that a history along first parents leaves out (merges.ts),
   * counted, with their authors and the newest `commits` of each merge.
   *
   * Lore calls: `revisionHistory` for that line, then for the merged sides within MERGE_LIMITS. At most
   * MAX_CONCURRENT_MERGE_LOOKUPS at once; the time limit counts from the call, waiting included.
   */
  async merges(serverId: string, name: string, revision: string, options: { limit?: number; commits?: number } = {}, guard?: RepositoryGuard): Promise<MergesPage> {
    requireHash(revision, "revision");
    const limit = options.limit ?? DEFAULT_HISTORY_LIMIT, commits = options.commits ?? DEFAULT_MERGED_COMMITS;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) throw new BrowseError("bad_request", `limit must be an integer from 1 to ${MAX_HISTORY_LIMIT}`);
    if (!Number.isInteger(commits) || commits < 0 || limit * commits > MAX_MERGED_COMMITS) {
      throw new BrowseError("bad_request", `commits must be a whole number, and limit times commits at most ${MAX_MERGED_COMMITS}`);
    }
    const label = "merged revisions", deadline = performance.now() + this.limits.requestTimeoutMs;
    return this.mergeLookups.run(() => this.run(label, op => this.withRepository(op, serverId, name, guard, async ({ session, repositoryId }) => {
      const line = await session.history(revision, limit + 1);
      if (line.length === 0) throw new BrowseError("revision_not_found", "revision not found");
      const found = await mergedRevisions(line, limit, (from, length) => session.history(from, length));
      return {
        repositoryId, revision,
        merges: found.map(m => ({
          revision: m.revision, commits: m.merged.length, complete: m.complete,
          authors: authorTally(m.merged.map(r => recordedName(r.metadata["created-by"]))), listed: m.merged.slice(0, commits).map(toRevisionSummary),
        })),
      };
    }), deadline - performance.now()), this.limits.requestTimeoutMs, label);
  }

  /**
   * The revisions that changed one file, or anything in one folder, newest first, up to `revision`
   * (included): `fileHistory`. `path` is its path at `revision`, or one it had before (Lore follows moves).
   *
   * Lore's answer ends at the file's latest addition. When an earlier file had the same path, the
   * page goes on with that one's history, read from the addition's first parent, so a file that was
   * removed and added again isn't cut short without a word. That search is bounded
   * (FILE_SEARCH_REVISIONS); `search_limit` says it found nothing without reaching the first
   * revision. `next` continues the page (this call again, with that revision and path); without
   * it, `end` says why the history stops.
   */
  async fileHistory(serverId: string, name: string, revision: string, path: string, options: { limit?: number } = {}, guard?: RepositoryGuard): Promise<FileHistoryPage> {
    requireHash(revision, "revision");
    validatePath(path, false);
    const limit = options.limit ?? DEFAULT_HISTORY_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) throw new BrowseError("bad_request", `limit must be an integer from 1 to ${MAX_HISTORY_LIMIT}`);
    return this.run("file history", op => this.withRepository(op, serverId, name, guard, async repo => {
      const { session, repositoryId } = repo;
      const read = async (at: string, where: string, length: number) => {
        try {
          // Lore gives no path for a folder that was moved away: it is the one asked for.
          return (await session.fileHistory(where, at, length, FILE_SEARCH_REVISIONS)).map(e => (e.path === "" ? { ...e, path: where } : e));
        } catch (e) {
          if (e instanceof LoreCallError && e.code === LoreErrorCodes.FILE_NOT_FOUND) return [];
          throw e;
        }
      };
      const found = await read(revision, path, limit + 1);
      if (found.length === 0) throw new BrowseError("path_not_found", `nothing has this path at this revision or in the ${FILE_SEARCH_REVISIONS} before it`);
      // One read per earlier file at the path, each adding at least one entry: at most `limit` reads.
      let end: FileHistoryPage["end"] = null;
      while (found.length <= limit) {
        const last = found.at(-1)!;
        if (last.action !== LoreFileAction.ADD) { end = last.action === LoreFileAction.COPY ? "copied" : "unknown"; break; }
        const [parent] = nonZero(last.parents);
        const earlier = parent === undefined ? [] : await read(parent, last.path, limit + 1 - found.length);
        // A revision's number is at least its distance from the first one, so a small one was searched whole.
        if (earlier.length === 0) { end = last.revisionNumber <= FILE_SEARCH_REVISIONS ? "added" : "search_limit"; break; }
        found.push(...earlier);
      }
      // Lore's history doesn't say whether this is a file or a folder. The newest revision that has it
      // does, which is the one before its removal.
      const newest = found[0]!;
      const holder = newest.action === LoreFileAction.DELETE ? nonZero(newest.parents)[0] : newest.revision;
      const node = holder === undefined ? null : await this.nodeAt(repo, holder, newest.path);
      const extra = found[limit];
      return {
        repositoryId, revision, path, pathKind: node && (ENTRY_KINDS[node.kind] ?? null), entries: found.slice(0, limit).map(toFileHistoryEntry),
        next: extra === undefined ? null : { revision: extra.revision, path: extra.path }, end,
      };
    }));
  }

  /**
   * `revisionInfo` with metadata, then the changed paths against the first parent
   * (`revisionDiff`, or `revisionInfo` with delta for a first revision; the revision's tree too
   * when a folder moved, see listChanges). A merge without any is compared with its first parent
   * folder by folder (sameFiles): an empty list alone doesn't prove that nothing changed. No
   * content is read.
   */
  async revision(serverId: string, name: string, revision: string, guard?: RepositoryGuard): Promise<RevisionDetail> {
    requireHash(revision, "revision");
    return this.run("revision detail", op => this.withRepository(op, serverId, name, guard, async ({ session, mirror, repositoryId, serverUrl }) => {
      const r = await session.revisionWithMetadata(revision);
      if (ZERO_HASH.test(r.revision)) throw new BrowseError("revision_not_found", "revision not found");
      const summary = toRevisionSummary(r);
      const base = summary.parents[0] ?? null;
      const warnings: string[] = [];
      if (summary.parents.length > 1) warnings.push(`merge revision: changes are listed against the first parent ${base}`);
      const listed = await listChanges(session, r.revision, base, folders =>
        withRevisionTree(session, { serverUrl, repositoryId, revision: r.revision }, tree => filesBelow(session, tree, folders), detail => mirror.markSuspect(detail)));
      warnings.push(...listed.warnings);
      const changes = listed.changes.map((c): ChangedPath => c.type === "root"
        ? { path: c.path, kind: "added", contentChanged: true }
        : { path: c.path, ...(c.previousPath !== undefined && { previousPath: c.previousPath }), kind: c.kind, contentChanged: c.contentChanged });
      changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const merge = summary.parents.length > 1 || !!summary.git?.merge;
      const sameAsBase = merge && base !== null && changes.length + listed.warnings.length === 0 && !listed.incomplete
        && await this.sameTrees(session, { serverUrl, repositoryId }, base, r.revision, detail => mirror.markSuspect(detail));
      return { ...summary, repositoryId, base, changes, warnings, incomplete: listed.incomplete, mergeDetail: gitOrigin(r.metadata).detail, ...(sameAsBase && { sameAsBase }) };
    }));
  }

  /** A folder of `revision`: resolve the path, check it is a directory, list its children. "" is the root. */
  async tree(serverId: string, name: string, revision: string, path = "", guard?: RepositoryGuard): Promise<TreeListing> {
    requireHash(revision, "revision");
    validatePath(path, true);
    return this.run("tree listing", op => this.withRepository(op, serverId, name, guard, ({ session, mirror, repositoryId, serverUrl }) =>
      withRevisionTree(session, { serverUrl, repositoryId, revision }, async tree => {
        const node = await session.treeResolve(tree, path);
        if (node === null) throw new BrowseError("path_not_found", "path not found in this revision");
        if (path !== "" && (await session.treeNodeInfo(tree, node)).kind !== 0) throw new BrowseError("not_a_directory", "path is not a directory");
        const children = await session.treeChildren(tree, node);
        if (children.length > this.limits.maxTreeEntries) {
          throw new BrowseError("too_large", `the folder has ${children.length} entries, more than the limit of ${this.limits.maxTreeEntries}`);
        }
        return { repositoryId, revision, path, entries: toTreeEntries(path, children) };
      }, detail => mirror.markSuspect(detail))));
  }

  /** One file of `revision`, up to `maxBlobBytes` (withFile). */
  async blob(serverId: string, name: string, revision: string, path: string, guard?: RepositoryGuard): Promise<Blob> {
    requireHash(revision, "revision");
    validatePath(path, false);
    return this.run("file content", op => this.withRepository(op, serverId, name, guard, repo => this.withFile(op, repo, revision, path, this.limits.maxBlobBytes, out => {
      const bytes = new Uint8Array(readFileSync(out));
      return { repositoryId: repo.repositoryId, revision, path, size: bytes.length, bytes };
    })));
  }

  /**
   * One file of `revision`, up to `maxDownloadBytes`, for files too large for `blob`. Lore writes it
   * to the temp file in pieces and the caller streams it from there, so its bytes are never in
   * memory as a whole (writing 300 MiB took about 40 MiB). The Lore part is an operation like any
   * other. Sending can take far longer, so a download counts against `maxConcurrentDownloads` until
   * its stream closes. That also bounds the disk space: the temp file has no name any more by then,
   * and the system frees it with the stream, or with the process.
   */
  async download(serverId: string, name: string, revision: string, path: string, guard?: RepositoryGuard): Promise<Download> {
    requireHash(revision, "revision");
    validatePath(path, false);
    return this.run("file download", async op => {
      if (this.downloads >= this.limits.maxConcurrentDownloads) throw new BrowseError("busy", "too many large files are being downloaded; try again shortly");
      this.downloads++;
      try {
        return await this.withRepository(op, serverId, name, guard, repo => this.withFile(op, repo, revision, path, this.limits.maxDownloadBytes, (out, size) => {
          const stream = createReadStream(out, { fd: openSync(out, "r") }).once("close", () => { this.downloads--; });
          return { repositoryId: repo.repositoryId, revision, path, size, stream };
        }));
      } catch (e) {
        this.downloads--;
        throw e;
      }
    });
  }

  // ------------------------------------------------------------ internals

  /** Whether both revisions are proven to hold the same files. A failure proves nothing, and doesn't cost the page. */
  private async sameTrees(session: BrowseSession, at: { serverUrl: string; repositoryId: string }, first: string, second: string, onReleaseFailure: (detail: string) => void): Promise<boolean> {
    try {
      return await withRevisionTree(session, { ...at, revision: first }, a =>
        withRevisionTree(session, { ...at, revision: second }, b => sameFiles(session, a, b), onReleaseFailure), onReleaseFailure) === true;
    } catch (e) {
      this.log(`revision detail: a merge could not be compared with its first parent (${e instanceof Error ? e.message : String(e)})`);
      return false;
    }
  }

  /** The node at `path` in `revision`, or null. The tree is released before this returns. */
  private nodeAt({ session, mirror, repositoryId, serverUrl }: RepoContext, revision: string, path: string): Promise<TreeNode | null> {
    return withRevisionTree(session, { serverUrl, repositoryId, revision }, async tree => {
      const id = await session.treeResolve(tree, path);
      return id === null ? null : session.treeNodeInfo(tree, id);
    }, detail => mirror.markSuspect(detail));
  }

  /**
   * One file of `revision`, on disk: resolve the path and check it is a file of at most `max` bytes
   * (before reading), close the tree, then `fileWrite` by the node's content address into a temp file
   * in the data directory, for `use`. The temp file is removed as soon as `use` returns; one that
   * `use` left open keeps its content until it is closed. `use` is not called once the caller has
   * timed out, so nothing it opens is left without a reader.
   */
  private async withFile<T>(op: Operation, repo: RepoContext, revision: string, path: string, max: number, use: (out: string, size: number) => T): Promise<T> {
    const node = await this.nodeAt(repo, revision, path);
    if (node === null) throw new BrowseError("path_not_found", "path not found in this revision");
    if (node.kind !== 1) throw new BrowseError("not_a_file", "path is not a file");
    const check = (size: number) => { if (size > max) throw this.tooLarge(size); };
    check(node.size);
    const out = join(this.mirrors.tempDir, `blob-${randomBytes(8).toString("hex")}`);
    try {
      await repo.session.writeContent(`${node.address.hash}-${node.address.context}`, out);
      const { size } = statSync(out);
      check(size);
      op.check();
      return use(out, size);
    } finally {
      rmSync(out, { force: true });
    }
  }

  private tooLarge(size: number): BrowseError {
    const { maxBlobBytes, maxDownloadBytes } = this.limits;
    const downloadable = size <= maxDownloadBytes;
    // An operator turns downloads off with a limit no file here can meet: nothing to say of it then.
    const downloads = downloadable || maxDownloadBytes <= maxBlobBytes ? "" : ` and downloads files up to ${inUnits(maxDownloadBytes)}`;
    return new BrowseError("too_large", `This file is ${inUnits(size)}. LoreHub shows files up to ${inUnits(maxBlobBytes)}${downloads}.`,
      { ...(downloadable && { reason: "downloadable" }) });
  }

  private server(id: string): ServerTarget {
    const server = typeof id === "string" ? this.servers.get(id) : undefined;
    if (!server) throw new BrowseError("unknown_server", "no server is configured with this id");
    return server;
  }

  private run<T>(label: string, fn: (op: Operation) => Promise<T>, timeoutMs = this.limits.requestTimeoutMs): Promise<T> {
    return this.limiter.run(async op => {
      try {
        return await fn(op);
      } catch (e) {
        const error = toBrowseError(e);
        if (error.code === "lore_error" || error.code === "lore_unavailable") this.log(`${label}: ${error.message}${error.detail ? ` (${error.detail})` : ""}`);
        throw error;
      }
    }, timeoutMs, label);
  }

  /** `repositoryList`; replaces the server's name to id map. */
  private async refreshMap(server: ServerTarget, op: Operation): Promise<RepositoryListing[]> {
    const list = await this.lister(canonicalServerUrl(server.url), this.mirrors.tempDir, () => op.check());
    this.maps.set(server.id, { byName: new Map(list.map(r => [r.name, r.id])), fetchedAt: performance.now() });
    return list;
  }

  /** The repository id for `name`, from the map while it is fresh, otherwise from a new `repositoryList`. */
  private async idFor(server: ServerTarget, name: string, op: Operation, forceRefresh: boolean): Promise<string> {
    const map = this.maps.get(server.id);
    const fresh = map && performance.now() - map.fetchedAt < this.limits.repositoryMapTtlMs;
    if (!forceRefresh && fresh && map.byName.has(name)) return map.byName.get(name)!;
    await this.refreshMap(server, op);
    const id = this.maps.get(server.id)!.byName.get(name);
    if (!id) throw new BrowseError("repository_not_found", "repository not found");
    return id;
  }

  /**
   * Runs `fn` on the clone of repository `name`. If the clone or a call says the repository
   * is gone, or the clone turns out to be another repository, the name is looked up once more
   * and, if it now maps to a different id, `fn` runs again on that repository's clone.
   *
   * `guard` (item 4, F078) is called with every id this resolves to, the retry's included,
   * before that repository's clone is opened or made; a throw ends the operation, unretried.
   */
  private async withRepository<T>(op: Operation, serverId: string, name: string, guard: RepositoryGuard | undefined, fn: (ctx: RepoContext) => Promise<T>): Promise<T> {
    const server = this.server(serverId);
    requireName(name, "repository");
    let id = await this.idFor(server, name, op, false);
    for (let attempt = 0; ; attempt++) {
      op.check();
      guard?.(id);
      try {
        return await this.mirrors.use(server, { id, name }, mirror =>
          fn({ session: this.session(mirror.path, () => op.check()), mirror, repositoryId: id, serverUrl: canonicalServerUrl(server.url) }),
        () => op.check());
      } catch (e) {
        if (attempt > 0 || !repositoryGone(e)) throw e;
        const next = await this.idFor(server, name, op, true);
        if (next === id) throw e;
        this.log(`repository name now maps to a different id; retrying with the new repository`);
        id = next;
      }
    }
  }
}

/** Checks the whole configuration and returns the effective limits. Throws before anything touches the disk. */
function validateOptions(options: BrowserOptions): BrowseLimits {
  if (!options || typeof options !== "object") throw new Error("browser options are required");
  if (typeof options.dataDir !== "string" || options.dataDir.trim() === "") throw new Error("dataDir must be a non-empty path");
  if (!Array.isArray(options.servers)) throw new Error("servers must be a list");
  const ids = new Set<string>();
  for (const s of options.servers) {
    if (!s || typeof s.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(s.id)) throw new Error(`server id "${s?.id}" must be 1 to 64 letters, digits, '-' or '_'`);
    if (ids.has(s.id)) throw new Error(`server id "${s.id}" is configured twice`);
    ids.add(s.id);
    if (typeof s.url !== "string") throw new Error(`server "${s.id}" needs a url`);
    canonicalServerUrl(s.url); // throws on an invalid URL
  }
  const limits: BrowseLimits = { ...DEFAULT_LIMITS, ...options.limits };
  for (const key of Object.keys(limits) as (keyof BrowseLimits)[]) {
    if (!(key in DEFAULT_LIMITS)) throw new Error(`unknown limit "${key}"`);
    const v = limits[key];
    const min = key === "maxQueuedLoreCalls" || key === "repositoryMapTtlMs" ? 0 : 1;
    if (!Number.isSafeInteger(v) || v < min) throw new Error(`limit ${key} must be an integer of at least ${min} (got ${String(v)})`);
  }
  return limits;
}

function describe(event: LimiterEvent): string {
  return event.type === "timed_out_running"
    ? `${event.label}: caller timed out after ${event.elapsedMs} ms; the operation keeps its slot until its Lore call completes`
    : `${event.label}: timed-out operation settled after ${event.elapsedMs} ms (${event.ok ? "ok" : `failed: ${String(event.error)}`}); slot released`;
}
