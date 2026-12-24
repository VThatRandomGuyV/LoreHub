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

/**
 * A configured server the signed-in person can see: one where they can read a repository, or
 * (self-service S2) one where they may create repositories (`canCreate`), even with nothing to
 * read there yet. Being able to create shows the server, never its repositories.
 */
export interface ServerSummary { id: string; label: string; canCreate?: boolean }

/**
 * Why the signed-in person may read a repository (self-service S1): `owner` (they own it in
 * LoreHub), `read` (shared with them) or `community` (a community repository). The strongest
 * applies. Only on repository lists, and only in cloudflare-access mode.
 */
export type RepositoryAccess = "owner" | "read" | "community";

export interface RepositorySummary { server: string; name: string; id: string; access?: RepositoryAccess }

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

/**
 * `GET /api/repos/{server}/{repo}/resolve?revision=`: the full id of the one revision whose id
 * starts with the 12 to 63 characters given, among the revisions the server's branches lead to.
 * `complete` is false when the search stopped at its limit (the newest 5,000): an older revision
 * may then start with the same characters, so a client asks before it goes on.
 */
export interface ResolvedRevision { repositoryId: string; revision: string; complete: boolean }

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
  /**
   * The name recorded in the revision's `created-by` metadata by whoever pushed it: a recorded
   * claim, not a verified identity (processor-independent; docs/design/replay-findings-bulk-plan.md,
   * section 9). null when absent, invalid or shaped like an email address ("Author unknown").
   */
  author: string | null;
  /** The name recorded in `committed-by`, by the same rules. Optional for older API servers. */
  committer?: string | null;
  /**
   * The Git author and committer times, when both are recorded and valid (an imported revision):
   * seconds since the epoch and the original offset (`+0100`). null otherwise. Optional for older
   * API servers.
   */
  gitDates?: { authored: GitDate; committed: GitDate } | null;
  /**
   * Where an imported revision came from in Git (docs/git-import.md, "Merges"): null for a
   * revision the Git importer did not make, or whose record can't be read. Optional for older
   * API servers.
   */
  git?: GitOrigin | null;
}

/** A time as Git recorded it. */
export interface GitDate { seconds: number; offset: string }

/**
 * The Git commit an imported revision was made from. Recorded by the importer in the revision's
 * metadata, by whoever pushed it: claims, like the author names.
 */
export interface GitOrigin {
  /** The Git commit id. */
  commit: string;
  /** All its Git parents. More than one: a merge, imported as one revision against the first. */
  parents: string[];
  /** For a merge: what is known about the commits it brought in. null for any other commit. */
  merge: MergeSummary | null;
}

/**
 * A merge's merged commits, in brief:
 * - `recorded`: the importer recorded the commits the merge brought in (reachable from a later
 *   parent, not from the first) and their authors. `commitsListed` < `commits` when only the
 *   first ones fitted; `authors` counts the listed ones.
 * - `not_recorded`: imported before LoreHub recorded merged commits. Who made the merged changes
 *   is unknown here: the revision's author is the person who made the merge.
 * - `unreadable`: a record is there but is not one LoreHub can read.
 */
export type MergeSummary =
  | { state: "recorded"; commits: number; commitsListed: number; authors: MergeAuthor[] }
  | { state: "not_recorded" }
  | { state: "unreadable" };

/** One author of a merge's merged commits. `name` null: not recorded or not shown (an email address, control characters). */
export interface MergeAuthor { name: string | null; commits: number }

/** One commit a merge brought in. */
export interface MergedCommit {
  commit: string;
  /** The recorded Git author name, by the same rules as a revision's author. */
  author: string | null;
  authored: GitDate | null;
  /** The first line of its message, shortened by the importer. */
  subject: string;
  /** The commit is itself a merge (on the merged branch). */
  merge: boolean;
}

/**
 * One file the merge changed against its first parent, and what Git shows about its new version.
 * These are facts about whole file versions, not about who wrote each line.
 * - `merged_branch`: the merge kept a later parent's version. `version` says what produced it:
 *   `one_commit` (`source`, an index into `MergeDetail.commits`, is the only merged commit that
 *   produced this exact version, all merged commits being listed), `several_commits` (more than one
 *   did, such as a version reintroduced), `branch_did_not_change` (no merged commit changed the
 *   file: the merge kept the branch's older version over the first parent's), or `not_established`
 *   (the record does not list every merged commit, or none is known to have produced it).
 * - `combined_in_merge`: the merge's version is none of its parents' versions. Git may have
 *   combined both sides' edits automatically, or the merge resolved a conflict or edited the file;
 *   the record does not tell these apart, nor who wrote the result (`version` is `not_established`).
 * `commits` lists the merged commits that changed the file, in either case.
 */
export interface MergedPath {
  path: string;
  origin: "merged_branch" | "combined_in_merge";
  commits: number[];
  source: number | null;
  version: "one_commit" | "several_commits" | "branch_did_not_change" | "not_established";
}

/** The full record of a merge's merged commits, on a revision's details when the summary is `recorded`. */
export interface MergeDetail {
  commits: MergedCommit[];
  /** The files the merge changed against its first parent, by path; the first ones when `pathsTotal` is larger. */
  paths: MergedPath[];
  pathsTotal: number;
}

/**
 * A page of history, newest first. `anchor` is the revision the history started from;
 * the page starts at the cursor (or the anchor), included. `nextCursor` continues it.
 * A cursor is not checked to be an ancestor of the anchor: the page is the history of
 * whatever revision the cursor names, and `anchor` is only echoed back.
 */
export interface HistoryPage {
  repositoryId: string; anchor: string; revisions: RevisionSummary[]; nextCursor: string | null;
  /**
   * With `cursor` only: where the page before this one starts (`limit` revisions newer), or the
   * anchor when that is the first page. Null: not known, because the cursor isn't in the anchor's
   * line of history or is more than 2,000 revisions back.
   */
  previousCursor?: string | null;
}

/**
 * `GET /api/repos/{server}/{repo}/merges/{rev}?limit=&commits=`: what the merges made in Lore
 * brought in, among `revision` and the ones before it: `limit` revisions in all, the line that
 * `HistoryPage` lists. That line follows first parents, so the merged commits aren't on it. One entry
 * for each revision with a second parent, newest first; none when there is no such merge. A merge
 * imported from Git has one parent in Lore and no entry here (`GitOrigin.merge` has its commits).
 */
export interface MergesPage { repositoryId: string; revision: string; merges: MergedRevisions[] }

/** The revisions that belong to a merge's history and not to its first parent's. */
export interface MergedRevisions {
  /** The merge. */
  revision: string;
  /** How many there are. 0 when `complete`: the second parent was part of the first one's history already. */
  commits: number;
  /** false: LoreHub reached a limit and stopped looking, so there are at least `commits` (0: nothing is known). */
  complete: boolean;
  /** Who recorded the counted commits, most first; names by the same rules as a revision's author. */
  authors: MergeAuthor[];
  /** The newest ones, at most the request's `commits` (3 unless given). */
  listed: RevisionSummary[];
}

export type ChangeKind = "added" | "removed" | "modified" | "moved" | "copied";

/** One revision that changed a file, against its first parent. `path` is the file's path as of that revision (a removed file's last path). */
export interface FileHistoryEntry { revision: RevisionSummary; path: string; previousPath?: string; kind: ChangeKind }

/**
 * `GET /api/repos/{server}/{repo}/file-history/{rev}?path=&limit=`: the revisions that changed one
 * file, or anything in one folder, newest first, up to `revision`. `revision` and `path` are the
 * request's, echoed. What is said of a file below holds for a folder too.
 *
 * - `pathKind`: what the path is at the newest entry (or was, right before its removal); null when
 *   that can't be told.
 * - Moves recorded in Lore are followed. An `added` entry that isn't the last one (or is followed
 *   by `next`) means an earlier, separate file had the same path: the older entries are that file's.
 * - A Lore merge that changed the file is one entry, and the merged branch's own revisions of it are
 *   not listed. A file the merged branch added is the opposite: the branch's revisions, not the
 *   merge. A merge imported from Git (`revision.git.merge`) is always the entry, additions included:
 *   its branch's commits are not in Lore.
 * - `next` continues the history: the same request with its revision and path. Without it, `end`
 *   says why the history stops: `added` (the first file at the path was added there),
 *   `search_limit` (added there, and no earlier file at the path within the 500 revisions searched
 *   before it, which don't reach the repository's first), `copied`
 *   (copied from `previousPath`, whose history isn't included) or `unknown` (Lore's history of the
 *   file stopped without its addition, so older changes may be missing).
 */
export interface FileHistoryPage {
  repositoryId: string;
  revision: string;
  path: string;
  pathKind: EntryKind | null;
  entries: FileHistoryEntry[];
  next: { revision: string; path: string } | null;
  end: "added" | "search_limit" | "copied" | "unknown" | null;
}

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
  /** A merge's full record when `git.merge.state` is `recorded`; null otherwise. Optional for older API servers. */
  mergeDetail?: MergeDetail | null;
  /**
   * Only on a merge: its files are the ones of its first parent, so it kept nothing of the merged
   * commits that wasn't there already. Proven by comparing the folders of both revisions. Absent:
   * not so, or not established (an empty `changes` alone doesn't say it).
   */
  sameAsBase?: true;
}

export type EntryKind = "directory" | "file" | "link";

export interface TreeEntry { name: string; path: string; kind: EntryKind; size: number; contentId: string }

/** Directories first, then by name. */
export interface TreeListing { repositoryId: string; revision: string; path: string; entries: TreeEntry[] }

/**
 * `GET /api/health`: liveness. The instance's Lore activity (the three counts) only in development
 * mode; with sign-in, a person gets `{ ok: true }` alone (item 4, F079). The admin listener's
 * status reports the counts in every mode.
 */
export interface Health { ok: true; loreCallsRunning?: number; loreCallsQueued?: number; timedOutStillRunning?: number }

/**
 * `GET /api/me` (item 4): who the API takes the request to be from. `principal` is the verified
 * identity (issuer and subject; the email for display only), null in development mode, where
 * there is no sign-in and every configured repository is readable.
 */
export interface Me {
  mode: "cloudflare-access" | "development";
  principal: { issuer: string; subject: string; email: string | null } | null;
  /** Self-service S2: the server ids where this person may create repositories (none in development mode). */
  capabilities: { createRepositoryOn: string[] };
}

/**
 * Repository creation through LoreHub (self-service S2; docs/repository-provisioning.md).
 *
 * - `POST /api/servers/{server}/repositories`, body `{ name, description? }` (CreateRepository):
 *   201 CreatedRepository (Lore listed it, and the person was made its owner, as of this answer);
 *   202 ProvisioningAnswer (still being created: poll `GET /api/provisioning/{id}`);
 *   400 `invalid_name` or `bad_request`; 403 `forbidden` (may not create here) or
 *   `forbidden_origin`; 404 `unknown_server`; 409 `name_taken` or `provisioning_pending`;
 *   429 `quota_exceeded` (with Retry-After for the hourly rate); 502 `lore_error`; 503 `busy`.
 * - `GET /api/provisioning`: the person's own requests, newest 20 (ProvisioningList).
 * - `GET /api/provisioning/{id}`: one of their own (ProvisioningAnswer); anyone else's is 404 `not_found`.
 *
 * Names: one segment of letters, digits, `.`, `_` and `-`, starting with a letter or digit, at
 * most 100 characters, and not 32 hexadecimal characters. Description: at most 1000 characters.
 */
export interface CreateRepository { name: string; description?: string }

export type ProvisioningState = "pending" | "complete" | "failed" | "abandoned";

/**
 * One creation request. `id` is the repository id LoreHub chose for it. `failure` only when
 * failed: `name_taken` (the server has a repository with this name), `invalid_name` (Lore refused
 * the name), `refused` (Lore refused LoreHub's request), `id_taken` or `retries_exhausted` (ask the
 * administrator). `name` is the name Lore lists it under once complete.
 */
export interface ProvisioningSummary {
  id: string;
  server: string;
  name: string;
  requestedAt: number;
  state: ProvisioningState;
  failure?: "name_taken" | "invalid_name" | "refused" | "id_taken" | "retries_exhausted";
  /** Only when complete (S3): whether revisions pushed to it get automatic reports. */
  automaticReports?: AutomaticReports;
}

/**
 * Self-service S3 (docs/discovery.md, "Enrolled repositories"): whether LoreHub makes reports
 * for a repository's new revisions automatically, as its owners are told.
 * - `on`: new revisions of its default branch (or the branches the administrator configured) are
 *   reported automatically.
 * - `at_limit`: not enrolled, because automatic discovery is at its limit; ask the administrator.
 * - `turned_off`: the administrator turned automatic reports off for it.
 * - `pending`: created through LoreHub and not decided yet: a coming discovery pass decides it
 *   (the shared limit is counted once every configured repository has been listed).
 * - `unavailable`: automatic discovery is not set up for it (or not on this LoreHub).
 */
export type AutomaticReports = "on" | "at_limit" | "turned_off" | "pending" | "unavailable";

export interface CreatedRepository { repository: RepositorySummary & { access: "owner" }; automaticReports: AutomaticReports }
export interface ProvisioningAnswer { provisioning: ProvisioningSummary }
export interface ProvisioningList { provisioning: ProvisioningSummary[] }

/**
 * Collaborators of a repository (self-service S1; docs/access-control.md), addressed by its
 * repository id, for its owners only: anyone else gets 404 `repository_not_found`. These change
 * who can view the repository in LoreHub only, not Lore CLI access.
 *
 * - `GET /api/servers/{server}/repositories/{id}/collaborators` → CollaboratorList
 * - `PUT` the same, body `{ email }` or `{ subject, issuer? }` → 201 (added) or 200 (could read
 *   already) CollaboratorChange; 404 `principal_not_found`; 409 `ambiguous_email` or
 *   `owner_change_admin_only`
 * - `DELETE` the same, body `{ subject, issuer? }` → 200 CollaboratorChange; 404
 *   `grant_not_found`; 409 `owner_change_admin_only`
 *
 * PUT and DELETE are refused with 403 `forbidden_origin` unless they carry
 * `Content-Type: application/json`, `X-LoreHub-Request: 1` and an `Origin` equal to the configured
 * public origin.
 */
export interface Collaborator { issuer: string; subject: string; email: string | null; role: "owner" | "read" }

export interface CollaboratorList {
  repositoryId: string;
  /** The repository's name when its owner's grant was recorded (display only). */
  name: string;
  /** Whether every signed-in person can read it anyway, as a community repository. */
  community: boolean;
  collaborators: Collaborator[];
  /** S3: whether its new revisions are reported automatically. */
  automaticReports: AutomaticReports;
}

export interface CollaboratorChange { repositoryId: string; collaborator: Collaborator }

/** The request header every state-changing browser request must carry, with the value "1". */
export type MutationHeader = "x-lorehub-request";

export interface ApiError {
  error: {
    code: ErrorCode;
    message: string;
    /**
     * graph_view_missing: GraphViewMissingReason; report_invalid: InvalidReason; too_large:
     * "too_large_to_show" (a graph view), or "downloadable" (a file that `/download/{rev}` still gives).
     */
    reason?: string;
  };
}

export type ErrorCode =
  | "bad_request" | "unauthenticated" | "forbidden_host" | "not_found" | "unknown_server" | "repository_not_found" | "branch_not_found" | "branch_empty"
  | "revision_not_found" | "ambiguous_revision" | "path_not_found" | "not_a_directory" | "not_a_file" | "too_large"
  | "busy" | "identity_unavailable" | "lore_unavailable" | "lore_error" | "timeout" | "internal_error"
  | "forbidden_origin" | "principal_not_found" | "ambiguous_email" | "grant_not_found" | "owner_change_admin_only"
  | "forbidden" | "invalid_name" | "name_taken" | "provisioning_pending" | "quota_exceeded"
  /** Game builds (docs/builds.md, "Builds in the browser"). */
  | "build_not_found" | "build_active" | "revision_not_trusted" | "downloads_off" | "package_unavailable"
  | "setup_not_allowed" | "setup_changed" | "engine_unavailable"
  /** Graph routes (docs/report-api.md, "Graph views"). */
  | "report_missing" | "report_invalid" | "report_replaced" | "graph_view_missing";

/** The response header on `/blob/{rev}` and `/download/{rev}` that carries the Lore repository id the bytes were read from. */
export type RepositoryIdHeader = "x-lorehub-repository-id";

// ---------------------------------------------------------------- game builds
// docs/builds.md, "Builds in the browser". A person sees the builds of a repository they can read.

/** `succeeded`, `failed`, `cancelled` and `skipped` are final: another run of a revision is another build. */
export type GameBuildState = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "skipped";

/**
 * What was set up to be built: one engine and platform, for one trusted branch. `engine`
 * and `platform` are the recipe's own words (`godot`, `windows-x86_64`); a client shows one it
 * doesn't know as it is.
 */
export interface BuildTarget {
  id: string;
  /** The operator's name for it; otherwise the platform. */
  name: string;
  branch: string;
  engine: string;
  engineVersion: string;
  platform: string;
  /** New heads of the branch are built without being asked for. */
  automatic: boolean;
}

export interface GameBuildPackage {
  bytes: number;
  sha256: string;
  /**
   * `expired`: removed to keep within the limits. `missing`: it should be there, but its file
   * isn't. Whether an `available` one can be downloaded is a setting of its own (`downloads`).
   */
  state: "available" | "expired" | "missing";
}

export interface GameBuild {
  id: string;
  /** The target it was queued for, which may have been changed or removed since. */
  targetId: string;
  targetName: string;
  /** What it was built with, which its package is for. The target may be set up differently now. */
  engine: string;
  engineVersion: string;
  platform: string;
  /**
   * The target it is shown for, or the one it was queued for in a plain list, is set up differently
   * now: another engine, version, platform, directory or option. Building the revision now makes
   * another package. False for a target that was removed.
   */
  earlierSettings: boolean;
  revision: string;
  /** `automatic`: a new head of the branch. `requeue`: again, because the builder of the one before stopped responding. */
  trigger: "manual" | "retry" | "requeue" | "automatic";
  retryOf: string | null;
  state: GameBuildState;
  /** Somebody asked it to stop; a running one takes a few seconds. */
  cancelRequested: boolean;
  /** Queued only: `queued` waits for its turn, `no_builder` for a builder that can build it. */
  waiting: "queued" | "no_builder" | null;
  /** Running only: the step it is at. */
  phase: string | null;
  /** Failed and skipped: why, in one sentence. */
  message: string | null;
  /** The lines of the engine's output that matter, bounded plain text without local paths; for a skipped build, what replaced it. */
  summary: string | null;
  /** Engine errors that did not stop the build. */
  warnings: number | null;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** From its start to its end, or to now. */
  durationMs: number | null;
  /** Null unless it succeeded. */
  package: GameBuildPackage | null;
  hasLog: boolean;
}

/** What the reader may do beyond looking. */
interface BuildsAnswer {
  repositoryId: string;
  /** The operator allows downloading packages in the browser. */
  downloads: boolean;
  /** The person owns the repository in LoreHub: they may start, cancel and retry builds. */
  canManage: boolean;
}

/**
 * `GET /api/repos/{server}/{repo}/revisions/{rev}/builds?repositoryId=`: how the revision was
 * built for each of the repository's targets. No targets when the repository isn't built, or when
 * LoreHub has builds turned off.
 */
export interface RevisionBuilds extends BuildsAnswer {
  revision: string;
  /**
   * `build`: the revision's newest one for the target that ran or still will, one with the target's
   * present settings before one with earlier ones; a cancelled or skipped one only when there is no other.
   */
  targets: Array<{ target: BuildTarget; build: GameBuild | null }>;
}

/**
 * What an owner may set up: the operator allowed it for this repository, and fixed the rest
 * (docs/builds.md, "Letting owners set up builds").
 */
export interface BuildSetup {
  /** Changes with the permission and with every target. A change sends the one it was made from. */
  version: string;
  /** The branch that new targets build. */
  branch: string;
  engine: string;
  /** The exact versions that connected builders have which may build this repository, newest first. */
  engineVersions: string[];
  /** New targets build every new head of the branch. */
  automatic: boolean;
  timeoutMinutes: number;
  /** Platforms a target can be added for. */
  addable: string[];
  /** The targets the person can change, with the settings that a BuildTarget leaves out. The others are the operator's. */
  editable: Array<{ target: string; projectDir: string; preset: string | null }>;
}

/** `GET /api/repos/{server}/{repo}/builds?repositoryId=&before=`. */
export interface RepositoryBuilds extends BuildsAnswer {
  /** Null unless the person owns the repository and the operator allowed its owners to set up builds. */
  setup: BuildSetup | null;
  /** How much is kept: packages for each target, bytes of packages and number of logs in this LoreHub altogether. */
  kept: { packagesPerTarget: number; packageBytes: number; logs: number };
  /**
   * `lastSuccessful`: the target's last successful build (docs/builds.md, "Last successful build"),
   * whose package is there whatever has failed since; null when there is none. `newest`: as in
   * RevisionBuilds, of all revisions.
   */
  targets: Array<{ target: BuildTarget; lastSuccessful: GameBuild | null; newest: GameBuild | null }>;
  /** Every build of the repository, newest first. */
  builds: GameBuild[];
  /** `before` for the page of older builds. */
  next: string | null;
}

/**
 * `GET /api/repos/{server}/{repo}/builds/{id}/changes?repositoryId=`: what came between a build and
 * the last successful one before it.
 *
 * - `found`: `previous` is the nearest earlier revision (or this one) that was built successfully
 *   for the target. `revisions` are those since, on the line of history that follows first
 *   parents: this build's first, `previous`'s left out, at most 50 of `count`.
 * - `not_in_history`: no revision on this build's line was. `previous` is the target's newest
 *   successful build, of a revision that isn't on it.
 * - `unknown`: the line is too long to say. `previous` as for `not_in_history`.
 * - `none`: the target has no other successful build.
 */
export interface BuildChanges {
  repositoryId: string;
  build: string;
  revision: string;
  state: "found" | "not_in_history" | "unknown" | "none";
  previous: GameBuild | null;
  /** What the target builds was changed between the two, so the revisions may not be the reason. */
  settingsChanged: boolean;
  revisions: RevisionSummary[];
  count: number;
}

/**
 * The answer to an owner's request (cloudflare-access mode only), all `POST` with JSON:
 * `/api/servers/{server}/repositories/{id}/builds` `{ target, revision? }`, and
 * `.../builds/{build}/retry` and `.../builds/{build}/cancel` `{}`. `created` is false when the
 * build was there already.
 */
export interface BuildChange { build: GameBuild; created: boolean }

/**
 * The answer to an owner's `POST` of a target's settings (cloudflare-access mode only):
 * `/api/servers/{server}/repositories/{id}/build-targets`
 * `{ version, platform, engineVersion, projectDir?, preset? }` adds one, and `.../{target}` with the
 * same without `platform` changes one. `projectDir` is the repository's root when left out, and a
 * preset that is left out is none.
 */
export interface BuildTargetChange { repositoryId: string; target: BuildTarget; created: boolean }

// ---------------------------------------------------------------- semantic reports
// docs/design/semantic-diff-integration.md, section 6.

export type ProcessingStatus = "diffed" | "skipped" | "unsupported" | "error";

/** Why a file was not diffed. The client words outcomes from this; no free-text reason is sent. */
export type ProcessingCode =
  | "added" | "removed" | "unchanged" | "no_handler" | "handler_unsupported"
  | "no_content" | "read_failed" | "file_limit" | "size_limit" | "size_unknown" | "download_limit" | "handler_threw" | "handler_error"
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
 *
 * `processing` (stage 5; docs/design/report-processing-pipeline.md, section 16): present only
 * when the API processes reports and a job exists for the report's key. It is read before the
 * report, so a `succeeded` job comes with its own report or a newer one. The report's state
 * and the job's state are separate: an available report stays available while a job replaces
 * it, and after the job failed or was cancelled.
 */
export type ReportLookup =
  | { state: "available"; repositoryId: string; revision: string; report: RevisionReport; processing?: ReportProcessing }
  /** `otherProcessorVersions`: highest first, at most 20, from a bounded directory listing. */
  | { state: "missing"; repositoryId: string; revision: string; otherProcessorVersions: string[]; processing?: ReportProcessing }
  | { state: "invalid"; repositoryId: string; revision: string; reason: InvalidReason; processing?: ReportProcessing };

// ---------------------------------------------------------------- report processing (stage 5)
// docs/design/report-processing-pipeline.md, sections 6.1, 8.1 and 16; docs/processing.md.

/** A report job's state (section 6.1). `queued`, `running` and `publishing` are active; the page polls only while active. */
export type ProcessingState = "queued" | "running" | "publishing" | "succeeded" | "failed" | "cancelled";

/** Why a job failed or was requeued (section 8.1). The client words these; no free text is sent. */
export type JobCode =
  | "lore_unavailable" | "lore_error" | "timeout" | "worker_crashed" | "internal_error" | "operator_required" | "lost"
  | "store_locked" | "store_busy" | "publication_interrupted"
  | "identity_mismatch" | "repository_not_found" | "revision_not_found" | "baseline_mismatch" | "report_too_large" | "invalid_report"
  | "forbidden_content" | "digest_mismatch" | "store_error" | "store_conflict" | "recovery_blocked";

/**
 * What the runner last reported of a running attempt, from the worker's own counts. `cloning`:
 * opening the revision (clone, identity checks, listing its changes). `comparing`: `filesDone`
 * of the revision's `filesTotal` changed files have been processed; files differ in cost, so
 * this is a count, not a share of the time.
 */
export type ProcessingProgress =
  | { phase: "cloning" }
  | { phase: "comparing"; filesDone: number; filesTotal: number };

export interface ReportProcessing {
  state: ProcessingState;
  /** This cycle replaces the key's existing report (an operator's replace request). */
  replacing: boolean;
  /** `running` only: an operator asked to cancel; the runner has not stopped yet. */
  cancelRequested: boolean;
  /** Attempts claimed in this cycle. */
  claims: number;
  /** Failures and lost leases in this cycle; the `maxAttempts`-th ends it as `failed`. */
  failures: number;
  maxAttempts: number;
  /** `queued` only: not before this time (ms since epoch, the API's clock), after a failure or a deferral. Null: as soon as a runner is free. */
  retryAt: number | null;
  /** The cycle's last code: why it failed, or why it was requeued. Null: none. */
  code: JobCode | null;
  /** `running` only: the attempt's latest progress, or null before the runner reported any. */
  progress: ProcessingProgress | null;
}

/**
 * `GET /api/repos/{server}/{repo}/revisions/{rev}/processing?repositoryId=`: the job state of
 * the report key that the server, `repositoryId` and `rev` name. Read from the job store only:
 * no Lore call, no report read. `processing` is null when no job exists for the key.
 */
export interface ProcessingLookup { repositoryId: string; revision: string; processing: ReportProcessing | null }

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
  /** `file_limit`, `size_limit` and `download_limit`: not compared because of the report's own limits. */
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
  /**
   * Changes in this response; less than eventCount when some were left out. events.length
   * for uasset-diff. Other engine handlers send no events (their change structures are
   * engine-specific): their summary starts with one line per change, and this counts those
   * lines sent, min(summary.length, eventCount).
   */
  eventsShown: number;
  /**
   * Changes the handler found but did not store, because of its own per-file limit (0 when it
   * stored all, or did not say). Found = eventCount + eventsNotStored; stored = eventCount;
   * in this response = eventsShown.
   */
  eventsNotStored: number;
  /**
   * What eventsNotStored counts, by kind, the most first; the counts add up to it (processor
   * version 14, the generic Unreal comparison, which then stores edits to existing objects first).
   * Display text, may be cut. Absent when the report does not say, or when it did not fit.
   */
  notStoredByKind?: NotStoredKind[];
  /** The distinct ids of every graph the stored events name, shown or not, in order of first use. Never cut. */
  graphIds: string[];
  /** Whether both sides are byte-identical, when the handler said so. */
  identical: boolean | null;
  /**
   * Blueprint graph views stored for this file (processor version 3 on). Absent: none were stored
   * (an older report, another handler, or views left out); that never means "no changes".
   * `invalid`: the stored views failed validation, so none is served; the semantic result above
   * is unaffected. Counts are stored views by eligibility, and graphs without a stored view.
   */
  graphViews?: { state: "stored"; semantic: number; layout: number; omitted: number } | { state: "invalid" };
  /**
   * Why the comparison is partial, as typed codes (processor version 7; docs/report-api.md,
   * "Limitations and records"). Never cut. null: none stored (a report before version 7) or the
   * stored list failed validation; a partial file then reads as incomplete. [] for a file that is
   * not partial. A partial file is "compared generically" only when every code is
   * `unverified_class`. Optional for older API servers.
   */
  limitations?: Limitation[] | null;
  /**
   * `unsupported` only: why each version of the file could not be read, as typed codes (#77). Never
   * cut. A side left out was read. Absent when the handler gave no reason.
   */
  unreadable?: { before?: UnreadableCode; after?: UnreadableCode };
  /**
   * Structured change records (processor version 7). `state` and `shown` are never cut:
   * - legacy: a report before version 7; stored: valid records; invalid: the stored records failed
   *   validation; unavailable: version 7, but none were stored for this file.
   * - `items`: record i annotates change row i (summary line i, or event i for uasset-diff). They
   *   are a prefix of the rows sent, so `shown` ≤ `eventsShown`; a row sent without its record is
   *   shown flat. Optional for older API servers.
   */
  records?: { state: "legacy" | "stored" | "invalid" | "unavailable"; shown: number; items: ProjectedRecord[] };
}

/** Changes of one op and kind, as in a SemanticEvent. `class`: of whole objects added or removed; absent for the rarest ones, added up. */
export interface NotStoredKind { op: string; kind: string; class?: string; count: number }

/** The closed list of limitation codes (docs/design/replay-findings-bulk-plan.md, section 6). */
export type LimitationCode =
  | "unverified_class" | "undecoded_properties" | "failed_objects" | "changes_truncated" | "field_not_compared"
  | "opaque_data_changed" | "unclaimed_bytes" | "class_changed" | "duplicate_identity" | "placeholder_unrecognized"
  | "tile_data_not_decoded" | "compared_as_whole" | "identity_unresolved";

export interface Limitation { code: LimitationCode; count: number }

/** The closed list of reasons a version of a file could not be read (docs/report-api.md, "Engine handlers"). */
export type UnreadableCode = "unity_binary" | "unity_old_prefab" | "godot_3" | "unreal_before_5_4" | "other";

/**
 * One section segment, outermost first. `id` is the exact identity the handler matched on (absent
 * when it was ambiguous or would be cut); only full chains of ids group rows. `label` is display
 * text; `cut`: the label was shortened or the id left out.
 */
export interface RecordSegment { id?: string; label: string; cut?: true }

/** A value on one side. `exact`: complete and canonical, so equal texts of one type are equal values. */
export interface RecordValue {
  type: "bool" | "int" | "float" | "string" | "vector" | "color" | "ref" | "list" | "map" | "bytes" | "other";
  text: string;
  exact?: true;
  cut?: true;
}

/**
 * A change record as sent. `before` / `after` absent: not saved on that side. `fieldCut`: a field
 * segment was shortened. `textCut`: the handler cut the row's text. `rowCut`: this response cut
 * the row's text. `editorOnly`: editor-only data (none yet). `parent`: on a whole object added or
 * removed, the section id of the object that directly holds it; absent at the top, when the file
 * does not prove it, and in reports from before processor version 13. A component never has it: its
 * section already names its GameObject.
 */
export interface ProjectedRecord {
  op: string;
  kind: string;
  section: RecordSegment[];
  parent?: string;
  field?: string[];
  fieldCut?: true;
  before?: RecordValue;
  after?: RecordValue;
  textCut?: true;
  editorOnly?: true;
  rowCut?: true;
}

// ---------------------------------------------------------------- graph views
// docs/design/blueprint-graph-visualization.md, sections 5.5–5.8; docs/report-api.md, "Graph views".

/** Why a graph route has no view to answer with (404 graph_view_missing, `reason`). */
export type GraphViewMissingReason =
  | "no_such_entry" | "not_eligible" | "malformed_output" | "no_views_in_report" | "not_stored" | "graph_views_invalid";

export type GraphKind = "event_graph" | "function" | "macro" | "delegate" | "state_machine" | "state" | "transition" | "conduit" | "subgraph";
export type GraphOmitReason = "ambiguous_identity" | "no_identity" | "max_views" | "file_budget" | "report_budget" | "invalid_view" | "withheld";

export interface GraphCoverage {
  /** full: every node of this side is stored; focused: a priority-ordered prefix (docs: "Focused views"). */
  mode: "full" | "focused";
  nodes: { total: number; stored: number };
  /** Nodes the stored events target. */
  changed: { total: number; stored: number };
  /** Nodes with only a position or size change. */
  layout: { total: number; stored: number };
  /** Wires on this side; `outside`: not stored, with one end stored. */
  links: { total: number; stored: number; outside: number };
}

/** Header of one stored view, the same in the index and in a view. Names are repository content. */
export interface GraphHeader {
  /** The graph GUID: never cut. */
  id: string;
  name: string;
  label: string | null;
  kind: GraphKind;
  parent: { graph: string; node: string } | null;
  /** False when a side's node list was not fully decoded: unmatched nodes are unknown, not added or removed. */
  complete: boolean;
  eligibility: "semantic" | "layout";
}

export interface GraphIndexEntry extends GraphHeader {
  /** Stored events of this graph. */
  eventCount: number;
  /** Stored nodes with only a position (moved) or size (resized) change. */
  layout: { moved: number; resized: number };
  coverage: { before: GraphCoverage | null; after: GraphCoverage | null };
}

/** Fields every graph answer carries, to check against the summary it came from. */
export interface GraphAnswerIdentity {
  repositoryId: string;
  revision: string;
  /** The report's generation; a route asked for another one answers 409 report_replaced. */
  generation: string;
  processorVersion: string;
  /** The file entry's index in the report (paths are not unique). */
  entry: number;
  path: string;
}

/** `GET /api/repos/{server}/{repo}/revisions/{rev}/report/graphs?generation=&entry=` */
export interface GraphIndex extends GraphAnswerIdentity {
  /** Eligible graphs with a usable identity, stored or omitted. */
  eligible: { semantic: number; layout: number };
  /** At most 64. */
  views: GraphIndexEntry[];
  omitted: { reason: GraphOmitReason; count: number }[];
}

export interface GraphPinView {
  /** PinId: meaningful within this side only, and unique among its node's pins. */
  id?: string;
  name: string;
  /** `name` was cut to its bound: it may not be the full name, so it never identifies the pin. */
  nameCut?: true;
  friendlyName?: string;
  direction: "in" | "out";
  pinType?: { category: string; subCategory: string; subCategoryObject: string; container: number; isReference: boolean; isConst: boolean; value?: { category: string; subCategory: string; subCategoryObject: string } };
  defaultValue: string;
  flags?: { hidden: boolean; notConnectable: boolean; advanced: boolean; orphaned: boolean };
  /** Stored links of this side: the linked node's GUID and pin's PinId. */
  links: { node: string; pin: string }[];
  /** Links not stored here (their other end is outside this view). */
  outside?: number;
  /** A string here was cut to its bound (see nameCut for the name). */
  cut?: true;
}

export interface GraphNodeView {
  id?: string;
  ambiguousId?: true;
  object: string;
  class: string;
  classPath?: string;
  title: string;
  pos: [number, number];
  size?: [number, number];
  comment: string;
  enabled: boolean;
  advancedPinDisplay?: "NoPins" | "Shown" | "Hidden";
  commentBubbleVisible?: boolean;
  rank: number;
  /** Allow-listed node settings. Repository content. */
  display?: GraphNodeDisplay;
  pins: GraphPinView[];
  cut?: true;
}

export interface GraphMemberReference { MemberParent?: string; MemberName?: string; MemberGuid?: string; bSelfContext?: boolean }
export interface GraphNodeDisplay {
  EventReference?: GraphMemberReference; FunctionReference?: GraphMemberReference; VariableReference?: GraphMemberReference; DelegateReference?: GraphMemberReference;
  CustomFunctionName?: string; DelegatePropertyName?: string; ComponentPropertyName?: string; OperationName?: string;
  StructType?: string; TargetType?: string; InputAction?: string;
  bIsPureFunc?: boolean; bDefaultsToPureFunc?: boolean; bOverrideFunction?: boolean;
  MacroGraphReference?: { MacroGraph?: string; GraphBlueprint?: string; GraphGuid?: string };
  CommentColor?: { R: number; G: number; B: number; A: number };
  FontSize?: number;
}

export interface GraphSideView { coverage: GraphCoverage; nodes: GraphNodeView[] }

export type GraphNodeMark = "added" | "removed" | "modified" | "rewired" | "moved" | "resized";
/** A rewired link: the new wire `added` on the after side, the old one `removed` on the before side. */
export type GraphWireMark = "added" | "removed";
/** [node GUID, mark]; [from node index, from pin index, to node index, to pin index, mark] into this side's `nodes`. */
export interface GraphSideMarks { nodes: [string, GraphNodeMark][]; wires: [number, number, number, number, GraphWireMark][] }

export type GraphEventLocated = "located" | "partial" | "not_stored" | "graph_level" | "ambiguous";
export interface GraphEvent {
  /** The event's index in the file's stored events. */
  index: number;
  /** Display text, may be cut. */
  op: string;
  kind: string;
  name: string;
  text: string;
  located: GraphEventLocated;
  /**
   * The node GUID a row of this event centres on, per side: one of the event's own targets that
   * is stored in that side's view, else null. A rewired link names its old end on the before
   * side and its new end on the after side.
   */
  target: { before: string | null; after: string | null };
}

/** `GET /api/repos/{server}/{repo}/revisions/{rev}/report/graphs/{graphId}?generation=&entry=` */
export interface GraphViewAnswer extends GraphAnswerIdentity {
  graph: GraphHeader & { layout: { moved: string[]; resized: string[] } };
  /** Null on a side without the graph. */
  before: GraphSideView | null;
  after: GraphSideView | null;
  marks: { before: GraphSideMarks; after: GraphSideMarks };
  /** This graph's events in stored order, while they fit the response limits. */
  events: GraphEvent[];
  eventsInGraph: number;
  eventsShown: number;
  /** Changes the handler found but did not store (its own per-file limit). */
  eventsNotStored: number;
  /** Some events or display text were left out to keep to the response limits. */
  limited: boolean;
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
