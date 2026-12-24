/**
 * The web app's only way to reach data: the LoreHub API under /api, same origin
 * (docs/browser-api.md). No Lore URL, credential or local path ever passes through here.
 *
 * Every response is checked before a page sees it:
 * - its shape (the fields pages read), so a malformed response becomes an error state
 *   rather than a crash;
 * - that it answers the request (the revision, anchor and path asked for);
 * - its repository id, against the first one seen for that server and name
 *   (RepositoryIdentities).
 *
 * Strings inside responses (names, paths, messages, file content) are untrusted
 * repository data: pages render them as text only.
 */
import type {
  AutomaticReports, BranchList, BranchSummary, BuildChange, BuildChanges, BuildSetup, BuildTarget, BuildTargetChange, ChangedPath, Collaborator, CollaboratorChange, CollaboratorList, CreatedRepository, ErrorCode, GameBuild, GameBuildPackage, GameBuildState, MutationHeader, RepositoryAccess, FileHistoryEntry, FileHistoryPage, HistoryPage, InvalidReason, JobCode, ProcessingCode, ProcessingLookup, ProcessingProgress,
  GraphCoverage, GraphEvent, GraphHeader, GraphIndex, GraphIndexEntry, GraphKind, GraphNodeView, GraphOmitReason, GraphPinView, GraphSideMarks, GraphSideView, GraphViewAnswer,
  ProcessingState, ProcessingStatus, ProvisioningSummary, ReportCoverage, ReportFile, ReportLookup, ReportProcessing, RepositoryBuilds, RepositoryDetail, RepositoryIdHeader, RepositorySummary, ResolvedBranch, ResolvedRevision, RevisionBuilds, RevisionDetail, RevisionReport, RevisionSummary, SemanticDiff,
  SemanticEvent, ServerSummary, TreeEntry, TreeListing, GitDate, ProjectedRecord, RecordSegment, RecordValue, GitOrigin, MergeAuthor, MergeDetail, MergeSummary, MergesPage, UnreadableCode,
} from "@lorehub/api-types";
import { IdentityMismatchError, REPOSITORY_ID, RepositoryIdentities, SupersededError } from "./identity.ts";
import { entryKey, UNREADABLE_WORDING, validLimitations } from "./report.ts";

/** API error codes, plus the client's own: the API unreachable, a malformed response. */
export type FailureCode = ErrorCode | "network" | "invalid_response";

export class ApiFailure extends Error {
  readonly code: FailureCode;
  /** HTTP status, or null when no response arrived. */
  readonly status: number | null;
  /** The error's `reason`, when the API gave one (graph routes: why no view; report_invalid: why). */
  readonly reason: string | null;
  constructor(code: FailureCode, message: string, status: number | null, reason: string | null = null) {
    super(message);
    this.name = "ApiFailure";
    this.code = code;
    this.status = status;
    this.reason = reason;
  }
}

export type AppError = ApiFailure | IdentityMismatchError | SupersededError;

export const REVISION_HASH = /^[0-9a-f]{64}$/;
export const isRevisionHash = (value: string): boolean => REVISION_HASH.test(value);
/** The start of a revision's id, long enough to look it up: LoreHub shows the first 12 characters. */
export const isShortRevision = (value: string): boolean => /^[0-9a-f]{12,63}$/.test(value);

const ERROR_CODES: ReadonlySet<string> = new Set<ErrorCode>([
  "bad_request", "unauthenticated", "forbidden_host", "not_found", "unknown_server", "repository_not_found", "branch_not_found", "branch_empty",
  "revision_not_found", "ambiguous_revision", "path_not_found", "not_a_directory", "not_a_file", "too_large",
  "busy", "identity_unavailable", "lore_unavailable", "lore_error", "timeout", "internal_error",
  "forbidden_origin", "principal_not_found", "ambiguous_email", "grant_not_found", "owner_change_admin_only",
  "forbidden", "invalid_name", "name_taken", "provisioning_pending", "quota_exceeded",
  "build_not_found", "build_active", "revision_not_trusted", "downloads_off", "package_unavailable", "setup_not_allowed", "setup_changed", "engine_unavailable",
  "report_missing", "report_invalid", "report_replaced", "graph_view_missing",
]);

const MUTATION_HEADER: MutationHeader = "x-lorehub-request";

const REPOSITORY_ID_HEADER: RepositoryIdHeader = "x-lorehub-repository-id";

// ---------------------------------------------------------------- URLs

const seg = encodeURIComponent;

/** `path` plus a query string of the given parameters, leaving out undefined and null ones. */
export function withQuery(path: string, params: Record<string, string | number | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.set(k, String(v));
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}

export const apiPaths = {
  servers: () => "/api/servers",
  repositories: (server: string) => `/api/servers/${seg(server)}/repositories`,
  repository: (server: string, repo: string) => `/api/repos/${seg(server)}/${seg(repo)}`,
  branches: (server: string, repo: string) => `${apiPaths.repository(server, repo)}/branches`,
  resolve: (server: string, repo: string, branch: string) => withQuery(`${apiPaths.repository(server, repo)}/resolve`, { branch }),
  resolveRevision: (server: string, repo: string, short: string) => withQuery(`${apiPaths.repository(server, repo)}/resolve`, { revision: short }),
  history: (server: string, repo: string, rev: string, cursor: string | null, limit: number) =>
    withQuery(`${apiPaths.repository(server, repo)}/history/${seg(rev)}`, { cursor, limit }),
  merges: (server: string, repo: string, rev: string, limit: number, commits: number) =>
    withQuery(`${apiPaths.repository(server, repo)}/merges/${seg(rev)}`, { limit, commits }),
  fileHistory: (server: string, repo: string, rev: string, path: string, limit: number) =>
    withQuery(`${apiPaths.repository(server, repo)}/file-history/${seg(rev)}`, { path, limit }),
  revision: (server: string, repo: string, rev: string) => `${apiPaths.repository(server, repo)}/revisions/${seg(rev)}`,
  report: (server: string, repo: string, rev: string) => `${apiPaths.revision(server, repo, rev)}/report`,
  /** Graph views (docs/report-api.md, "Graph views"): bound to the report's generation and the entry's index. */
  graphIndex: (server: string, repo: string, rev: string, generation: string, entry: number) =>
    withQuery(`${apiPaths.report(server, repo, rev)}/graphs`, { generation, entry }),
  graphView: (server: string, repo: string, rev: string, generation: string, entry: number, graphId: string) =>
    withQuery(`${apiPaths.report(server, repo, rev)}/graphs/${seg(graphId)}`, { generation, entry }),
  processing: (server: string, repo: string, rev: string, repositoryId: string) =>
    withQuery(`${apiPaths.revision(server, repo, rev)}/processing`, { repositoryId }),
  tree: (server: string, repo: string, rev: string, path: string) =>
    withQuery(`${apiPaths.repository(server, repo)}/tree/${seg(rev)}`, { path: path || undefined }),
  blob: (server: string, repo: string, rev: string, path: string) =>
    withQuery(`${apiPaths.repository(server, repo)}/blob/${seg(rev)}`, { path }),
  /** For a link, not `request`: the browser saves the answer to disk as it arrives. */
  download: (server: string, repo: string, rev: string, path: string) =>
    withQuery(`${apiPaths.repository(server, repo)}/download/${seg(rev)}`, { path }),
  /** Game builds (docs/builds.md): the repository id is what each request is authorized for. */
  revisionBuilds: (server: string, repo: string, rev: string, repositoryId: string) =>
    withQuery(`${apiPaths.revision(server, repo, rev)}/builds`, { repositoryId }),
  builds: (server: string, repo: string, repositoryId: string, before: string | null) =>
    withQuery(`${apiPaths.repository(server, repo)}/builds`, { repositoryId, before }),
  buildChanges: (server: string, repo: string, repositoryId: string, build: string) =>
    withQuery(`${apiPaths.repository(server, repo)}/builds/${seg(build)}/changes`, { repositoryId }),
  /** For links, like `download`. */
  buildLog: (server: string, repo: string, repositoryId: string, build: string) =>
    withQuery(`${apiPaths.repository(server, repo)}/builds/${seg(build)}/log`, { repositoryId }),
  buildPackage: (server: string, repo: string, repositoryId: string, build: string) =>
    withQuery(`${apiPaths.repository(server, repo)}/builds/${seg(build)}/package`, { repositoryId }),
  /** An owner's requests. */
  ownedBuilds: (server: string, repositoryId: string) => `${apiPaths.repositories(server)}/${seg(repositoryId)}/builds`,
  ownedTargets: (server: string, repositoryId: string) => `${apiPaths.repositories(server)}/${seg(repositoryId)}/build-targets`,
  /** Self-service S1: addressed by the repository id, never the name. */
  collaborators: (server: string, repositoryId: string) => `${apiPaths.repositories(server)}/${seg(repositoryId)}/collaborators`,
  /** Self-service S2: one of the person's own creation requests. */
  provisioning: (id: string) => `/api/provisioning/${seg(id)}`,
};

/** Lore compares branch names regardless of case; so does the check of a resolve answer. */
export const sameBranchName = (a: string, b: string): boolean => a === b || a.toLowerCase() === b.toLowerCase() || a.toUpperCase() === b.toUpperCase();

// ---------------------------------------------------------------- shape checks

class Shape extends Error {}

const fail = (what: string): never => { throw new Shape(what); };
const obj = (v: unknown, what: string): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : fail(`${what} is not an object`);
const arr = (v: unknown, what: string): unknown[] => Array.isArray(v) ? v : fail(`${what} is not a list`);
const str = (v: unknown, what: string): string => typeof v === "string" ? v : fail(`${what} is not a string`);
const num = (v: unknown, what: string): number => typeof v === "number" && Number.isFinite(v) ? v : fail(`${what} is not a number`);
const bool = (v: unknown, what: string): boolean => typeof v === "boolean" ? v : fail(`${what} is not a boolean`);
const nullableNum = (v: unknown, what: string): number | null => v === null ? null : num(v, what);
const nullableStr = (v: unknown, what: string): string | null => v === null ? null : str(v, what);
const hash = (v: unknown, what: string): string => REVISION_HASH.test(str(v, what)) ? v as string : fail(`${what} is not a revision hash`);
const repoId = (v: unknown, what: string): string => REPOSITORY_ID.test(str(v, what)) ? v as string : fail(`${what} is not a repository id`);
const oneOf = <T extends string>(v: unknown, values: readonly T[], what: string): T =>
  values.includes(v as T) ? v as T : fail(`${what} is not one of ${values.join(", ")}`);

function serverSummary(v: unknown): ServerSummary {
  const o = obj(v, "server");
  return { id: str(o.id, "server id"), label: str(o.label, "server label"), ...(o.canCreate !== undefined && { canCreate: bool(o.canCreate, "canCreate") }) };
}

const FAILURES = ["name_taken", "invalid_name", "refused", "id_taken", "retries_exhausted"] as const;
const AUTOMATIC_REPORTS: readonly AutomaticReports[] = ["on", "at_limit", "turned_off", "pending", "unavailable"];

function provisioningSummary(v: unknown): ProvisioningSummary {
  const o = obj(obj(v, "answer").provisioning, "provisioning");
  const state = oneOf(o.state, ["pending", "complete", "failed", "abandoned"] as const, "provisioning state");
  if ((state === "failed") !== (o.failure !== undefined)) fail("a failure reason outside a failed request");
  if (o.automaticReports !== undefined && state !== "complete") fail("automatic reports of a repository not created");
  return {
    id: repoId(o.id, "provisioning id"), server: str(o.server, "server"), name: str(o.name, "repository name"),
    requestedAt: num(o.requestedAt, "request time"), state, ...(o.failure !== undefined && { failure: oneOf(o.failure, FAILURES, "failure") }),
    ...(o.automaticReports !== undefined && { automaticReports: oneOf(o.automaticReports, AUTOMATIC_REPORTS, "automatic reports") }),
  };
}

/** What a creation request answered: created now (201), or still being created (202). */
export type CreateAnswer = { kind: "created"; repository: CreatedRepository["repository"]; automaticReports: AutomaticReports } | { kind: "pending"; provisioning: ProvisioningSummary };

const ACCESS: readonly RepositoryAccess[] = ["owner", "read", "community"];

function repositorySummary(v: unknown): RepositorySummary {
  const o = obj(v, "repository");
  return {
    server: str(o.server, "server"), name: str(o.name, "repository name"), id: repoId(o.id, "repository id"),
    ...(o.access !== undefined && { access: oneOf(o.access, ACCESS, "access") }),
  };
}

function collaborator(v: unknown): Collaborator {
  const o = obj(v, "collaborator");
  return { issuer: str(o.issuer, "issuer"), subject: str(o.subject, "subject"), email: nullableStr(o.email, "email"), role: oneOf(o.role, ["owner", "read"] as const, "role") };
}

function collaboratorList(v: unknown): CollaboratorList {
  const o = obj(v, "collaborators");
  return {
    repositoryId: repoId(o.repositoryId, "repository id"), name: str(o.name, "repository name"), community: bool(o.community, "community"),
    collaborators: arr(o.collaborators, "collaborators").map(collaborator),
    automaticReports: oneOf(o.automaticReports, AUTOMATIC_REPORTS, "automatic reports"),
  };
}

function collaboratorChange(v: unknown): CollaboratorChange {
  const o = obj(v, "change");
  return { repositoryId: repoId(o.repositoryId, "repository id"), collaborator: collaborator(o.collaborator) };
}

function repositoryDetail(v: unknown): RepositoryDetail {
  const o = obj(v, "repository");
  return {
    ...repositorySummary(o),
    description: str(o.description, "description"),
    defaultBranch: str(o.defaultBranch, "default branch"),
    createdAt: nullableNum(o.createdAt, "creation time"),
  };
}

function branchSummary(v: unknown): BranchSummary {
  const o = obj(v, "branch");
  return {
    name: str(o.name, "branch name"), id: str(o.id, "branch id"), latestRevision: hash(o.latestRevision, "latest revision"),
    createdAt: nullableNum(o.createdAt, "creation time"), isDefault: bool(o.isDefault, "isDefault"),
  };
}

function revisionSummary(v: unknown): RevisionSummary {
  const o = obj(v, "revision");
  return {
    revision: hash(o.revision, "revision"), number: num(o.number, "revision number"),
    parents: arr(o.parents, "parents").map(p => hash(p, "parent")),
    message: nullableStr(o.message, "message"), timestamp: nullableNum(o.timestamp, "timestamp"),
    // Recorded names and Git times (G1.5, design section 9). Optional for older servers; a value
    // of the wrong shape reads as absent ("Author unknown", Lore's timestamp), never as an error.
    author: typeof o.author === "string" ? o.author : null,
    committer: typeof o.committer === "string" ? o.committer : null,
    gitDates: lenient(() => gitDates(o.gitDates)),
    // Git provenance of an imported revision (docs/git-import.md, "Merges"): optional; a wrong shape reads as absent.
    git: lenient(() => gitOrigin(o.git)),
  };
}

const GIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const gitId = (v: unknown, what: string): string => GIT_ID.test(str(v, what)) ? v as string : fail(`${what} is not a Git commit id`);
const count = (v: unknown, what: string): number => Number.isSafeInteger(num(v, what)) && (v as number) >= 0 ? v as number : fail(`${what} is not a count`);

function mergeSummary(v: unknown): MergeSummary | null {
  if (v === null) return null;
  const o = obj(v, "merge");
  if (o.state === "not_recorded" || o.state === "unreadable") return { state: o.state };
  if (o.state !== "recorded") return fail("merge state");
  return {
    state: "recorded", commits: count(o.commits, "merged commits"), commitsListed: count(o.commitsListed, "merged commits listed"),
    authors: arr(o.authors, "merge authors").map(mergeAuthor),
  };
}

function mergeAuthor(v: unknown): MergeAuthor {
  const o = obj(v, "merge author");
  return { name: nullableStr(o.name, "author name"), commits: count(o.commits, "author commits") };
}

function gitOrigin(v: unknown): GitOrigin | null {
  if (v === undefined || v === null) return null;
  const o = obj(v, "git");
  return { commit: gitId(o.commit, "git commit"), parents: arr(o.parents, "git parents").map(p => gitId(p, "git parent")), merge: mergeSummary(o.merge) };
}

function mergeDetail(v: unknown): MergeDetail | null {
  if (v === undefined || v === null) return null;
  const o = obj(v, "merge detail");
  const commits = arr(o.commits, "merged commits").map(c => {
    const x = obj(c, "merged commit");
    return {
      commit: gitId(x.commit, "merged commit"), author: nullableStr(x.author, "author"), authored: x.authored === null ? null : gitDate(x.authored, "authored"),
      subject: str(x.subject, "subject"), merge: bool(x.merge, "merge"),
    };
  });
  const index = (i: unknown) => { const n = count(i, "commit index"); return n < commits.length ? n : fail("commit index out of range"); };
  return {
    commits,
    paths: arr(o.paths, "merged paths").map(p => {
      const x = obj(p, "merged path");
      const version = oneOf(x.version, ["one_commit", "several_commits", "branch_did_not_change", "not_established"] as const, "file version");
      // A source is kept only where the API says exactly one merged commit produced the version.
      return {
        path: str(x.path, "path"), origin: oneOf(x.origin, ["merged_branch", "combined_in_merge"] as const, "origin"), commits: arr(x.commits, "commits").map(index),
        source: version === "one_commit" && x.source !== null ? index(x.source) : null, version: version === "one_commit" && x.source === null ? "not_established" : version,
      };
    }),
    pathsTotal: count(o.pathsTotal, "files total"),
  };
}

/** A parse that yields null instead of failing: for optional sections that only add detail. */
function lenient<T>(parse: () => T): T | null {
  try {
    return parse();
  } catch (e) {
    if (e instanceof Shape) return null;
    throw e;
  }
}

function gitDate(v: unknown, what: string): GitDate {
  const o = obj(v, what);
  return { seconds: num(o.seconds, what), offset: str(o.offset, what) };
}

function gitDates(v: unknown): RevisionSummary["gitDates"] {
  if (v === undefined || v === null) return null;
  const o = obj(v, "git dates");
  return { authored: gitDate(o.authored, "authored"), committed: gitDate(o.committed, "committed") };
}

const CHANGE_KINDS = ["added", "removed", "modified", "moved", "copied"] as const;
function changedPath(v: unknown): ChangedPath {
  const o = obj(v, "change");
  const c: ChangedPath = { path: str(o.path, "changed path"), kind: oneOf(o.kind, CHANGE_KINDS, "change kind"), contentChanged: bool(o.contentChanged, "contentChanged") };
  if (o.previousPath !== undefined) c.previousPath = str(o.previousPath, "previous path");
  return c;
}

const ENTRY_KINDS = ["directory", "file", "link"] as const;
function treeEntry(v: unknown): TreeEntry {
  const o = obj(v, "entry");
  return { name: str(o.name, "entry name"), path: str(o.path, "entry path"), kind: oneOf(o.kind, ENTRY_KINDS, "entry kind"), size: num(o.size, "size"), contentId: str(o.contentId, "content id") };
}

// ---------------------------------------------------------------- semantic reports

// Records, so that a code added to the contract fails to compile until it is listed here.
const PROCESSING_OF: Record<ProcessingCode, Exclude<ProcessingStatus, "diffed">> = {
  added: "skipped", removed: "skipped", unchanged: "skipped",
  no_handler: "unsupported", handler_unsupported: "unsupported",
  no_content: "error", read_failed: "error", file_limit: "error", size_limit: "error", size_unknown: "error", download_limit: "error",
  handler_threw: "error", handler_error: "error", malformed_output: "error",
};
const CODES = Object.keys(PROCESSING_OF) as ProcessingCode[];
const INVALID_REASONS = Object.keys({
  too_large: 0, not_regular_file: 0, store_link: 0, store_untrusted: 0, changed_while_reading: 0, malformed_json: 0, wrong_schema: 0,
  key_mismatch: 0, baseline_mismatch: 0, status_not_storable: 0, inconsistent_entries: 0, too_large_to_show: 0, unreadable: 0,
} satisfies Record<InvalidReason, 0>) as InvalidReason[];
const SEMANTIC_STATUSES = ["ok", "partial", "unsupported", "error"] as const;

const strings = (v: unknown, what: string): string[] => arr(v, what).map(s => str(s, what));
const counted = (v: unknown, what: string): number => Number.isSafeInteger(num(v, what)) && (v as number) >= 0 ? v as number : fail(`${what} is not a count`);

function semanticEvent(v: unknown): SemanticEvent {
  const o = obj(v, "event");
  let graph: SemanticEvent["graph"] = null;
  if (o.graph !== null) {
    const g = obj(o.graph, "event graph");
    graph = { id: str(g.id, "graph id"), name: str(g.name, "graph name") };
  }
  return { op: str(o.op, "event op"), kind: str(o.kind, "event kind"), name: str(o.name, "event name"), graph, text: str(o.text, "event text") };
}

/**
 * `handler` decides how changes are sent (the API's report-projection.ts): uasset-diff as
 * structured events, so eventsShown counts the events; the other engines (godot-diff, unity-diff)
 * as summary lines with no events, so eventsShown counts the change lines sent, at most the
 * summary's length.
 */
function semanticDiff(v: unknown, handler: string | null): SemanticDiff {
  const o = obj(v, "semantic result");
  const s: SemanticDiff = {
    status: oneOf(o.status, SEMANTIC_STATUSES, "semantic status"),
    assetClass: nullableStr(o.assetClass, "asset class"),
    summary: strings(o.summary, "summary"),
    warnings: strings(o.warnings, "warnings"),
    events: arr(o.events, "events").map(semanticEvent),
    eventCount: counted(o.eventCount, "event count"),
    eventsShown: counted(o.eventsShown, "events shown"),
    eventsNotStored: counted(o.eventsNotStored, "events not stored"),
    graphIds: strings(o.graphIds, "graph ids"),
    identical: o.identical === null ? null : bool(o.identical, "identical"),
  };
  if (o.graphViews !== undefined) {
    const g = obj(o.graphViews, "graph views");
    s.graphViews = g.state === "invalid" ? { state: "invalid" }
      : g.state === "stored" ? { state: "stored", semantic: counted(g.semantic, "graph views"), layout: counted(g.layout, "graph views"), omitted: counted(g.omitted, "graph views") }
      : fail("graph views state is not stored or invalid");
  }
  // Version 14. Optional: a list that doesn't add up says nothing, and the count stands alone.
  if (o.notStoredByKind !== undefined) {
    const kinds = lenient(() => arr(o.notStoredByKind, "kinds not stored").map(v => {
      const k = obj(v, "kind not stored");
      return { op: str(k.op, "op"), kind: str(k.kind, "kind"), ...(k.class !== undefined && { class: str(k.class, "class") }), count: counted(k.count, "count") };
    }));
    if (kinds && kinds.reduce((n, k) => n + k.count, 0) === s.eventsNotStored) s.notStoredByKind = kinds;
  }
  // Limitations and records (processor version 7). Optional; a list that breaks any of the
  // server's rules reads as none, whole (F177: a partial file then reads as incomplete), and
  // records of the wrong shape as `invalid`.
  if (o.limitations !== undefined) s.limitations = o.limitations === null ? null : validLimitations(o.limitations, s.status);
  if (o.records !== undefined) s.records = lenient(() => records(o.records)) ?? { state: "invalid", shown: 0, items: [] };
  // Why a version could not be read (#77). A reason this page doesn't know is `other`.
  if (o.unreadable !== undefined) {
    const { before, after } = obj(o.unreadable, "unreadable");
    const code = (v: unknown) => (typeof v === "string" && Object.hasOwn(UNREADABLE_WORDING, v) ? v as UnreadableCode : "other");
    s.unreadable = { ...(before !== undefined && { before: code(before) }), ...(after !== undefined && { after: code(after) }) };
  }
  const shownFits = handler === "uasset-diff" || s.events.length > 0
    ? s.eventsShown === s.events.length
    : s.eventsShown <= s.summary.length;
  if (!shownFits || s.eventsShown > s.eventCount) fail("the event counts do not fit the events");
  const graphs = new Set(s.graphIds);
  if (s.events.some(e => e.graph !== null && !graphs.has(e.graph.id))) fail("an event names a graph that is not listed");
  return s;
}

const VALUE_TYPES = ["bool", "int", "float", "string", "vector", "color", "ref", "list", "map", "bytes", "other"] as const;
const flag = (v: unknown, what: string): true | undefined => v === undefined ? undefined : v === true ? true : fail(`${what} is not true`);

function recordValue(v: unknown): RecordValue | undefined {
  if (v === undefined) return undefined;
  const o = obj(v, "record value");
  const exact = flag(o.exact, "exact"), cut = flag(o.cut, "cut");
  if (exact && cut) fail("a record value is both exact and cut");
  return { type: oneOf(o.type, VALUE_TYPES, "value type"), text: str(o.text, "value text"), ...(exact && { exact }), ...(cut && { cut }) };
}

function segment(v: unknown): RecordSegment {
  const o = obj(v, "record segment");
  const cut = flag(o.cut, "segment cut");
  return { label: str(o.label, "segment label"), ...(o.id !== undefined && { id: str(o.id, "segment id") }), ...(cut && { cut }) };
}

function record(v: unknown): ProjectedRecord {
  const o = obj(v, "record");
  const r: ProjectedRecord = { op: str(o.op, "record op"), kind: str(o.kind, "record kind"), section: arr(o.section, "record section").map(segment) };
  if (o.parent !== undefined) r.parent = str(o.parent, "record parent");
  if (o.field !== undefined) r.field = strings(o.field, "record field");
  const before = recordValue(o.before), after = recordValue(o.after);
  if (before) r.before = before;
  if (after) r.after = after;
  for (const k of ["fieldCut", "textCut", "editorOnly", "rowCut"] as const) if (flag(o[k], k)) r[k] = true;
  return r;
}

function records(v: unknown): NonNullable<SemanticDiff["records"]> {
  const o = obj(v, "records");
  const state = oneOf(o.state, ["legacy", "stored", "invalid", "unavailable"] as const, "records state");
  const items = arr(o.items, "record items").map(record);
  const shown = counted(o.shown, "records shown");
  if (shown !== items.length) fail("records shown does not fit the items");
  return { state, shown, items };
}

function reportFile(v: unknown): ReportFile {
  const o = obj(v, "report entry");
  const change = changedPath(o);
  const processing = oneOf(o.processing, ["diffed", "skipped", "unsupported", "error"] as const, "processing status");
  const code = o.code === null ? null : oneOf(o.code, CODES, "processing code");
  const handler = nullableStr(o.handler, "handler");
  const semantic = o.semantic === null ? null : semanticDiff(o.semantic, handler);
  if (processing !== (code === null ? "diffed" : PROCESSING_OF[code])) fail("a processing code does not fit its status");
  // A complete comparison must have said so itself; otherwise "no changes" would be a guess.
  if (processing === "diffed" && semantic?.status !== "ok" && semantic?.status !== "partial") fail("a compared file has no comparison result");
  return { ...change, processing, code, handler, semantic };
}

const GENERATION = /^[0-9a-f]{32}$/;

function revisionReport(v: unknown): RevisionReport {
  const o = obj(v, "report");
  const processor = obj(o.processor, "processor");
  const limits = obj(o.limits, "limits");
  const c = obj(o.coverage, "coverage");
  const coverage: ReportCoverage = {
    diffed: counted(c.diffed, "coverage"), partial: counted(c.partial, "coverage"), skipped: counted(c.skipped, "coverage"),
    unsupported: counted(c.unsupported, "coverage"), error: counted(c.error, "coverage"), limited: counted(c.limited, "coverage"),
  };
  const files = arr(o.files, "report entries").map(reportFile);
  if (Object.values(coverage).reduce((a, n) => a + n, 0) !== files.length) fail("the coverage does not add up to the entries");
  if (new Set(files.map(entryKey)).size !== files.length) fail("the report lists an entry twice");
  return {
    generation: GENERATION.test(str(o.generation, "generation")) ? o.generation as string : fail("the generation is not an id"),
    base: o.base === null ? null : hash(o.base, "base"),
    processor: {
      version: str(processor.version, "processor version"), handlers: strings(processor.handlers, "handlers"),
      generatedAt: num(processor.generatedAt, "generation time"), durationMs: num(processor.durationMs, "duration"),
    },
    limits: { maxHandledFiles: num(limits.maxHandledFiles, "file limit"), maxFileBytes: num(limits.maxFileBytes, "size limit") },
    status: oneOf(o.status, ["ok", "partial"] as const, "report status"),
    warnings: strings(o.warnings, "warnings"),
    coverage,
    files,
    limited: bool(o.limited, "limited"),
  };
}

// ---------------------------------------------------------------- graph views
// docs/report-api.md, "Graph views". Every string in a view is repository content.

const GRAPH_GUID = /^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$/;
const guid = (v: unknown, what: string): string => GRAPH_GUID.test(str(v, what)) ? v as string : fail(`${what} is not a GUID`);
const nullableGuid = (v: unknown, what: string): string | null => v === null ? null : guid(v, what);
const GRAPH_KINDS = Object.keys({
  event_graph: 0, function: 0, macro: 0, delegate: 0, state_machine: 0, state: 0, transition: 0, conduit: 0, subgraph: 0,
} satisfies Record<GraphKind, 0>) as GraphKind[];
const OMIT_REASONS = Object.keys({
  ambiguous_identity: 0, no_identity: 0, max_views: 0, file_budget: 0, report_budget: 0, invalid_view: 0, withheld: 0,
} satisfies Record<GraphOmitReason, 0>) as GraphOmitReason[];
const NODE_MARKS = ["added", "removed", "modified", "rewired", "moved", "resized"] as const;
const WIRE_MARKS = ["added", "removed"] as const;
const LOCATED = ["located", "partial", "not_stored", "graph_level", "ambiguous"] as const;
const optional = <T>(v: unknown, parse: (v: unknown) => T): T | undefined => (v === undefined ? undefined : parse(v));
const point = (v: unknown, what: string): [number, number] => {
  const a = arr(v, what);
  return a.length === 2 ? [num(a[0], what), num(a[1], what)] : fail(`${what} is not a pair`);
};

function graphCoverage(v: unknown): GraphCoverage {
  const o = obj(v, "coverage");
  const part = (x: unknown, what: string) => {
    const p = obj(x, what);
    const total = counted(p.total, what), stored = counted(p.stored, what);
    return stored <= total ? { total, stored } : fail(`${what}: more stored than in all`);
  };
  const l = obj(o.links, "links");
  return {
    mode: oneOf(o.mode, ["full", "focused"] as const, "coverage mode"),
    nodes: part(o.nodes, "node coverage"), changed: part(o.changed, "changed coverage"), layout: part(o.layout, "layout coverage"),
    links: { total: counted(l.total, "links"), stored: counted(l.stored, "links"), outside: counted(l.outside, "links") },
  };
}

function graphHeader(o: Record<string, unknown>): GraphHeader {
  const parent = o.parent === null ? null : obj(o.parent, "graph parent");
  return {
    id: guid(o.id, "graph id"), name: str(o.name, "graph name"), label: nullableStr(o.label, "graph label"),
    kind: oneOf(o.kind, GRAPH_KINDS, "graph kind"),
    parent: parent === null ? null : { graph: guid(parent.graph, "parent graph"), node: guid(parent.node, "parent node") },
    complete: bool(o.complete, "complete"),
    eligibility: oneOf(o.eligibility, ["semantic", "layout"] as const, "eligibility"),
  };
}

function graphPin(v: unknown): GraphPinView {
  const o = obj(v, "pin");
  const t = o.pinType === undefined ? undefined : obj(o.pinType, "pin type");
  const typeOf = (x: Record<string, unknown>) => ({
    category: str(x.category, "pin category"), subCategory: str(x.subCategory, "pin sub-category"), subCategoryObject: str(x.subCategoryObject, "pin type object"),
  });
  const f = o.flags === undefined ? undefined : obj(o.flags, "pin flags");
  return {
    ...(o.id !== undefined && { id: guid(o.id, "pin id") }),
    name: str(o.name, "pin name"),
    ...(o.nameCut === true && { nameCut: true as const }),
    ...(o.friendlyName !== undefined && { friendlyName: str(o.friendlyName, "pin friendly name") }),
    direction: oneOf(o.direction, ["in", "out"] as const, "pin direction"),
    ...(t && {
      pinType: {
        ...typeOf(t), container: num(t.container, "pin container"), isReference: bool(t.isReference, "pin type"), isConst: bool(t.isConst, "pin type"),
        ...(t.value !== undefined && { value: typeOf(obj(t.value, "pin value type")) }),
      },
    }),
    defaultValue: str(o.defaultValue, "pin default"),
    ...(f && { flags: { hidden: bool(f.hidden, "pin flag"), notConnectable: bool(f.notConnectable, "pin flag"), advanced: bool(f.advanced, "pin flag"), orphaned: bool(f.orphaned, "pin flag") } }),
    links: arr(o.links, "pin links").map(l => { const x = obj(l, "pin link"); return { node: guid(x.node, "linked node"), pin: guid(x.pin, "linked pin") }; }),
    ...(o.outside !== undefined && { outside: counted(o.outside, "outside links") }),
    ...(o.cut === true && { cut: true as const }),
  };
}

function graphDisplay(v: unknown): GraphNodeView["display"] {
  const o = obj(v, "node display");
  const out: NonNullable<GraphNodeView["display"]> = {};
  for (const key of ["EventReference", "FunctionReference", "VariableReference", "DelegateReference"] as const) {
    if (o[key] === undefined) continue;
    const m = obj(o[key], "member reference");
    out[key] = {
      ...(m.MemberParent !== undefined && { MemberParent: str(m.MemberParent, "member") }),
      ...(m.MemberName !== undefined && { MemberName: str(m.MemberName, "member") }),
      ...(m.MemberGuid !== undefined && { MemberGuid: str(m.MemberGuid, "member") }),
      ...(m.bSelfContext !== undefined && { bSelfContext: bool(m.bSelfContext, "member") }),
    };
  }
  for (const key of ["CustomFunctionName", "DelegatePropertyName", "ComponentPropertyName", "OperationName", "StructType", "TargetType", "InputAction"] as const) {
    if (o[key] !== undefined) out[key] = str(o[key], "node setting");
  }
  for (const key of ["bIsPureFunc", "bDefaultsToPureFunc", "bOverrideFunction"] as const) {
    if (o[key] !== undefined) out[key] = bool(o[key], "node setting");
  }
  if (o.MacroGraphReference !== undefined) {
    const m = obj(o.MacroGraphReference, "macro reference");
    out.MacroGraphReference = {
      ...(m.MacroGraph !== undefined && { MacroGraph: str(m.MacroGraph, "macro") }),
      ...(m.GraphBlueprint !== undefined && { GraphBlueprint: str(m.GraphBlueprint, "macro") }),
      ...(m.GraphGuid !== undefined && { GraphGuid: str(m.GraphGuid, "macro") }),
    };
  }
  if (o.CommentColor !== undefined) {
    const c = obj(o.CommentColor, "comment colour");
    out.CommentColor = { R: num(c.R, "colour"), G: num(c.G, "colour"), B: num(c.B, "colour"), A: num(c.A, "colour") };
  }
  if (o.FontSize !== undefined) out.FontSize = num(o.FontSize, "font size");
  return out;
}

function graphNode(v: unknown): GraphNodeView {
  const o = obj(v, "node");
  return {
    ...(o.id !== undefined && { id: guid(o.id, "node id") }),
    ...(o.ambiguousId === true && { ambiguousId: true as const }),
    object: str(o.object, "node object"), class: str(o.class, "node class"),
    ...(o.classPath !== undefined && { classPath: str(o.classPath, "node class path") }),
    title: str(o.title, "node title"), pos: point(o.pos, "node position"),
    ...(o.size !== undefined && { size: point(o.size, "node size") }),
    comment: str(o.comment, "node comment"), enabled: bool(o.enabled, "node enabled"),
    ...(o.advancedPinDisplay !== undefined && { advancedPinDisplay: oneOf(o.advancedPinDisplay, ["NoPins", "Shown", "Hidden"] as const, "advanced pin display") }),
    ...(o.commentBubbleVisible !== undefined && { commentBubbleVisible: bool(o.commentBubbleVisible, "comment bubble") }),
    rank: counted(o.rank, "node rank"),
    ...(o.display !== undefined && { display: graphDisplay(o.display) }),
    pins: arr(o.pins, "pins").map(graphPin),
    ...(o.cut === true && { cut: true as const }),
  };
}

function graphSide(v: unknown): GraphSideView | null {
  if (v === null) return null;
  const o = obj(v, "graph side");
  const side = { coverage: graphCoverage(o.coverage), nodes: arr(o.nodes, "nodes").map(graphNode) };
  if (side.coverage.nodes.stored !== side.nodes.length) fail("the coverage does not count the stored nodes");
  return side;
}

function graphMarks(v: unknown, side: GraphSideView | null): GraphSideMarks {
  const o = obj(v, "marks");
  const nodes = arr(o.nodes, "node marks").map(m => {
    const a = arr(m, "node mark");
    return [guid(a[0], "marked node"), oneOf(a[1], NODE_MARKS, "node mark")] as [string, typeof NODE_MARKS[number]];
  });
  const wires = arr(o.wires, "wire marks").map(m => {
    const a = arr(m, "wire mark");
    const [fi, fp, ti, tp] = [0, 1, 2, 3].map(i => counted(a[i], "wire end")) as [number, number, number, number];
    // Indexes into this side's stored nodes and their pins.
    if (!side || side.nodes[fi]?.pins[fp] === undefined || side.nodes[ti]?.pins[tp] === undefined) fail("a wire mark names no stored pin");
    return [fi, fp, ti, tp, oneOf(a[4], WIRE_MARKS, "wire mark")] as [number, number, number, number, typeof WIRE_MARKS[number]];
  });
  return { nodes, wires };
}

function graphEvent(v: unknown): GraphEvent {
  const o = obj(v, "graph event");
  const t = obj(o.target, "event target");
  return {
    index: counted(o.index, "event index"), op: str(o.op, "event op"), kind: str(o.kind, "event kind"), name: str(o.name, "event name"), text: str(o.text, "event text"),
    located: oneOf(o.located, LOCATED, "event location"),
    target: { before: nullableGuid(t.before, "event target"), after: nullableGuid(t.after, "event target") },
  };
}

const graphIdentity = (o: Record<string, unknown>) => ({
  repositoryId: repoId(o.repositoryId, "repository id"), revision: hash(o.revision, "revision"),
  generation: GENERATION.test(str(o.generation, "generation")) ? o.generation as string : fail("the generation is not an id"),
  processorVersion: str(o.processorVersion, "processor version"), entry: counted(o.entry, "entry"), path: str(o.path, "path"),
});

function graphIndex(v: unknown): GraphIndex {
  const o = obj(v, "graph index");
  const eligible = obj(o.eligible, "eligible");
  return {
    ...graphIdentity(o),
    eligible: { semantic: counted(eligible.semantic, "eligible"), layout: counted(eligible.layout, "eligible") },
    views: arr(o.views, "views").map((x): GraphIndexEntry => {
      const e = obj(x, "view");
      const layout = obj(e.layout, "layout"), c = obj(e.coverage, "coverage");
      return {
        ...graphHeader(e), eventCount: counted(e.eventCount, "event count"),
        layout: { moved: counted(layout.moved, "moved"), resized: counted(layout.resized, "resized") },
        coverage: { before: c.before === null ? null : graphCoverage(c.before), after: c.after === null ? null : graphCoverage(c.after) },
      };
    }),
    omitted: arr(o.omitted, "omitted").map(x => { const m = obj(x, "omission"); return { reason: oneOf(m.reason, OMIT_REASONS, "omission reason"), count: counted(m.count, "omission count") }; }),
  };
}

function graphView(v: unknown): GraphViewAnswer {
  const o = obj(v, "graph view");
  const g = obj(o.graph, "graph");
  const layout = obj(g.layout, "layout");
  const before = graphSide(o.before), after = graphSide(o.after);
  if (!before && !after) fail("a graph view has no side");
  const marks = obj(o.marks, "marks");
  const answer: GraphViewAnswer = {
    ...graphIdentity(o),
    graph: { ...graphHeader(g), layout: { moved: arr(layout.moved, "moved").map(x => guid(x, "moved node")), resized: arr(layout.resized, "resized").map(x => guid(x, "resized node")) } },
    before, after,
    marks: { before: graphMarks(marks.before, before), after: graphMarks(marks.after, after) },
    events: arr(o.events, "events").map(graphEvent),
    eventsInGraph: counted(o.eventsInGraph, "events in graph"), eventsShown: counted(o.eventsShown, "events shown"),
    eventsNotStored: counted(o.eventsNotStored, "events not stored"), limited: bool(o.limited, "limited"),
  };
  if (answer.eventsShown !== answer.events.length || answer.eventsShown > answer.eventsInGraph) fail("the event counts do not fit the events");
  return answer;
}

// ---------------------------------------------------------------- report processing (stage 5)

const PROCESSING_STATES = Object.keys({
  queued: 0, running: 0, publishing: 0, succeeded: 0, failed: 0, cancelled: 0,
} satisfies Record<ProcessingState, 0>) as ProcessingState[];
export const JOB_CODES = Object.keys({
  lore_unavailable: 0, lore_error: 0, timeout: 0, worker_crashed: 0, internal_error: 0, operator_required: 0, lost: 0,
  store_locked: 0, store_busy: 0, publication_interrupted: 0,
  identity_mismatch: 0, repository_not_found: 0, revision_not_found: 0, baseline_mismatch: 0, report_too_large: 0, invalid_report: 0,
  forbidden_content: 0, digest_mismatch: 0, store_error: 0, store_conflict: 0, recovery_blocked: 0,
} satisfies Record<JobCode, 0>) as JobCode[];

/** Exactly the keys of `o`, so a response can't carry more than the page knows how to show. */
const exactKeys = (o: Record<string, unknown>, keys: string[], what: string) =>
  Object.keys(o).sort().join(",") === [...keys].sort().join(",") ? o : fail(`${what} has unexpected fields`);

function processingProgress(v: unknown): ProcessingProgress {
  const o = obj(v, "progress");
  const phase = oneOf(o.phase, ["cloning", "comparing"] as const, "progress phase");
  if (phase === "cloning") {
    exactKeys(o, ["phase"], "progress");
    return { phase };
  }
  exactKeys(o, ["phase", "filesDone", "filesTotal"], "progress");
  const p = { phase: "comparing" as const, filesDone: counted(o.filesDone, "files done"), filesTotal: counted(o.filesTotal, "files in all") };
  return p.filesDone <= p.filesTotal ? p : fail("more files done than there are");
}

function reportProcessing(v: unknown): ReportProcessing {
  const o = obj(v, "processing");
  exactKeys(o, ["state", "replacing", "cancelRequested", "claims", "failures", "maxAttempts", "retryAt", "code", "progress"], "processing");
  const p: ReportProcessing = {
    state: oneOf(o.state, PROCESSING_STATES, "processing state"),
    replacing: bool(o.replacing, "replacing"),
    cancelRequested: bool(o.cancelRequested, "cancelRequested"),
    claims: counted(o.claims, "claims"),
    failures: counted(o.failures, "failures"),
    maxAttempts: counted(o.maxAttempts, "attempts allowed"),
    retryAt: nullableNum(o.retryAt, "retry time"),
    code: o.code === null ? null : oneOf(o.code, JOB_CODES, "processing code"),
    progress: o.progress === null ? null : processingProgress(o.progress),
  };
  // What only belongs to one state, as the API sends it.
  if (p.progress !== null && p.state !== "running") fail("progress outside a running attempt");
  if (p.cancelRequested && p.state !== "running") fail("a cancel request outside a running attempt");
  if (p.retryAt !== null && p.state !== "queued") fail("a retry time outside the queue");
  return p;
}

function reportLookup(v: unknown): ReportLookup {
  const o = obj(v, "report lookup");
  const common = { repositoryId: repoId(o.repositoryId, "repository id"), revision: hash(o.revision, "revision") };
  const state = oneOf(o.state, ["available", "missing", "invalid"] as const, "lookup state");
  // Absent when the API doesn't process reports or no job exists for the report's key.
  const processing = o.processing === undefined ? {} : { processing: reportProcessing(o.processing) };
  switch (state) {
    case "available": return { state, ...common, report: revisionReport(o.report), ...processing };
    case "missing": return { state, ...common, otherProcessorVersions: strings(o.otherProcessorVersions, "processor versions"), ...processing };
    case "invalid": return { state, ...common, reason: oneOf(o.reason, INVALID_REASONS, "reason"), ...processing };
  }
}

// ---------------------------------------------------------------- game builds

const BUILD_STATES = Object.keys({ queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0, skipped: 0 } satisfies Record<GameBuildState, 0>) as GameBuildState[];

/** An owner's settings for a target. `version`: of the BuildSetup they were made from. */
export interface TargetSettings { version: string; engineVersion: string; projectDir: string; preset?: string }

function buildTarget(v: unknown): BuildTarget {
  const o = obj(v, "build target");
  return {
    id: str(o.id, "target id"), name: str(o.name, "target name"), branch: str(o.branch, "branch"),
    engine: str(o.engine, "engine"), engineVersion: str(o.engineVersion, "engine version"), platform: str(o.platform, "platform"), automatic: bool(o.automatic, "automatic"),
  };
}

function buildPackage(v: unknown): GameBuildPackage {
  const o = obj(v, "package");
  return { bytes: counted(o.bytes, "package size"), sha256: hash(o.sha256, "SHA-256"), state: oneOf(o.state, ["available", "expired", "missing"] as const, "package state") };
}

function gameBuild(v: unknown): GameBuild {
  const o = obj(v, "build");
  return {
    id: str(o.id, "build id"), targetId: str(o.targetId, "target id"), targetName: str(o.targetName, "target name"),
    engine: str(o.engine, "engine"), engineVersion: str(o.engineVersion, "engine version"), platform: str(o.platform, "platform"),
    earlierSettings: bool(o.earlierSettings, "earlierSettings"), revision: hash(o.revision, "revision"),
    trigger: oneOf(o.trigger, ["manual", "retry", "requeue", "automatic"] as const, "trigger"), retryOf: nullableStr(o.retryOf, "retried build"),
    state: oneOf(o.state, BUILD_STATES, "build state"), cancelRequested: bool(o.cancelRequested, "cancelRequested"),
    waiting: o.waiting === null ? null : oneOf(o.waiting, ["queued", "no_builder"] as const, "waiting"), phase: nullableStr(o.phase, "phase"),
    message: nullableStr(o.message, "message"), summary: nullableStr(o.summary, "summary"), warnings: nullableNum(o.warnings, "warnings"),
    queuedAt: num(o.queuedAt, "queue time"), startedAt: nullableNum(o.startedAt, "start time"), finishedAt: nullableNum(o.finishedAt, "end time"), durationMs: nullableNum(o.durationMs, "duration"),
    package: o.package === null ? null : buildPackage(o.package), hasLog: bool(o.hasLog, "hasLog"),
  };
}
const nullableBuild = (v: unknown): GameBuild | null => (v === null ? null : gameBuild(v));
const buildsAnswer = (o: Record<string, unknown>) => ({ repositoryId: repoId(o.repositoryId, "repository id"), downloads: bool(o.downloads, "downloads"), canManage: bool(o.canManage, "canManage") });

function revisionBuilds(v: unknown): RevisionBuilds {
  const o = obj(v, "revision builds");
  return {
    ...buildsAnswer(o), revision: hash(o.revision, "revision"),
    targets: arr(o.targets, "targets").map(t => { const x = obj(t, "target"); return { target: buildTarget(x.target), build: nullableBuild(x.build) }; }),
  };
}

function buildSetup(v: unknown): BuildSetup {
  const o = obj(v, "build setup"), strings = (x: unknown, what: string) => arr(x, what).map(s => str(s, what));
  return {
    version: str(o.version, "setup version"), branch: str(o.branch, "branch"), engine: str(o.engine, "engine"), engineVersions: strings(o.engineVersions, "engine versions"),
    automatic: bool(o.automatic, "automatic"), timeoutMinutes: num(o.timeoutMinutes, "time limit"), addable: strings(o.addable, "platforms"),
    editable: arr(o.editable, "editable targets").map(t => { const x = obj(t, "editable target"); return { target: str(x.target, "target id"), projectDir: str(x.projectDir, "project directory"), preset: nullableStr(x.preset, "preset") }; }),
  };
}

function repositoryBuilds(v: unknown): RepositoryBuilds {
  const o = obj(v, "builds"), kept = obj(o.kept, "kept");
  return {
    ...buildsAnswer(o), setup: o.setup === null ? null : buildSetup(o.setup),
    kept: { packagesPerTarget: counted(kept.packagesPerTarget, "packages kept"), packageBytes: counted(kept.packageBytes, "bytes kept"), logs: counted(kept.logs, "logs kept") },
    targets: arr(o.targets, "targets").map(t => {
      const x = obj(t, "target");
      return { target: buildTarget(x.target), lastSuccessful: nullableBuild(x.lastSuccessful), newest: nullableBuild(x.newest) };
    }),
    builds: arr(o.builds, "builds").map(gameBuild), next: nullableStr(o.next, "next"),
  };
}

function buildChanges(v: unknown): BuildChanges {
  const o = obj(v, "build changes");
  const c: BuildChanges = {
    repositoryId: repoId(o.repositoryId, "repository id"), build: str(o.build, "build"), revision: hash(o.revision, "revision"),
    state: oneOf(o.state, ["found", "not_in_history", "unknown", "none"] as const, "state"), previous: nullableBuild(o.previous), settingsChanged: bool(o.settingsChanged, "settingsChanged"),
    revisions: arr(o.revisions, "revisions").map(r => revisionSummary(obj(r, "revision"))), count: counted(o.count, "count"),
  };
  // Revisions are listed only for a build that is proven to come before this one.
  if (c.state !== "found" && c.revisions.length > 0) fail("revisions listed without a build they follow");
  if ((c.previous === null) !== (c.state === "none")) fail("the last successful build does not fit the state");
  return c;
}

const buildTargetChange = (v: unknown): BuildTargetChange => { const o = obj(v, "answer"); return { repositoryId: repoId(o.repositoryId, "repository id"), target: buildTarget(o.target), created: bool(o.created, "created") }; };
const buildChange = (v: unknown): BuildChange => { const o = obj(v, "answer"); return { build: gameBuild(o.build), created: bool(o.created, "created") }; };

// ---------------------------------------------------------------- client

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface FileBytes { repositoryId: string; bytes: Uint8Array }

export function createApi(fetchImpl: Fetch, identities: RepositoryIdentities) {
  async function request(path: string, signal: AbortSignal | undefined, accept: string): Promise<Response> {
    let res: Response;
    try {
      res = await fetchImpl(path, { signal, headers: { accept }, credentials: "same-origin", cache: "no-store", redirect: "error" });
    } catch (e) {
      if (signal?.aborted) throw e; // TanStack Query cancelled the request; not a failure
      throw new ApiFailure("network", "The LoreHub API could not be reached.", null);
    }
    if (!res.ok) throw await failure(res);
    return res;
  }

  /** The API's `{ error: { code, message } }`, or a generic failure for anything else. */
  async function failure(res: Response): Promise<ApiFailure> {
    let body: unknown;
    try {
      body = JSON.parse(await res.text());
    } catch {
      body = null;
    }
    const error = typeof body === "object" && body !== null ? (body as { error?: { code?: unknown; message?: unknown; reason?: unknown } }).error : undefined;
    if (error && typeof error.code === "string" && ERROR_CODES.has(error.code) && typeof error.message === "string") {
      return new ApiFailure(error.code as ErrorCode, error.message, res.status, typeof error.reason === "string" ? error.reason : null);
    }
    return new ApiFailure("invalid_response", `The API answered with HTTP ${res.status} and no LoreHub error.`, res.status);
  }

  async function json<T>(path: string, signal: AbortSignal | undefined, parse: (v: unknown) => T): Promise<T> {
    const res = await request(path, signal, "application/json");
    if (!(res.headers.get("content-type") ?? "").startsWith("application/json")) {
      throw new ApiFailure("invalid_response", "The API did not answer with JSON.", res.status);
    }
    try {
      return parse(JSON.parse(await res.text()));
    } catch (e) {
      if (e instanceof Shape || e instanceof SyntaxError) throw new ApiFailure("invalid_response", `Unexpected API response: ${e.message}.`, res.status);
      throw e;
    }
  }

  /**
   * A state-changing request (self-service S1): JSON, with the header the API requires of every
   * change. The browser adds the page's Origin, which the API compares with its public origin.
   */
  async function change<T>(method: "PUT" | "DELETE" | "POST", path: string, body: unknown, parse: (v: unknown, status: number) => T): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(path, {
        method, body: JSON.stringify(body), credentials: "same-origin", cache: "no-store", redirect: "error",
        headers: { accept: "application/json", "content-type": "application/json", [MUTATION_HEADER]: "1" },
      });
    } catch {
      throw new ApiFailure("network", "The LoreHub API could not be reached.", null);
    }
    if (!res.ok) throw await failure(res);
    try {
      return parse(JSON.parse(await res.text()), res.status);
    } catch (e) {
      if (e instanceof Shape || e instanceof SyntaxError) throw new ApiFailure("invalid_response", `Unexpected API response: ${e.message}.`, res.status);
      throw e;
    }
  }

  /** A response about another repository id than the one asked for. */
  const sameRepository = <T extends { repositoryId: string }>(repositoryId: string, answer: T): T => {
    if (answer.repositoryId !== repositoryId) throw mismatch("repository");
    return answer;
  };

  /** A response that answers a different question than the one asked. */
  const mismatch = (what: string) => new ApiFailure("invalid_response", `The API answered for a different ${what} than requested.`, null);

  // Every repository method takes a ticket before its request and records the repository id
  // only after the response passed every check (shape, content type, answers the request),
  // so a response that is refused for another reason never establishes an identity.
  return {
    servers: (signal?: AbortSignal) =>
      json(apiPaths.servers(), signal, v => arr(v, "servers").map(serverSummary)),

    repositories: async (server: string, signal?: AbortSignal) => {
      const ticket = identities.ticket(server);
      const list = await json(apiPaths.repositories(server), signal, v => arr(v, "repositories").map(repositorySummary));
      if (list.some(r => r.server !== server)) throw mismatch("server");
      if (new Set(list.map(r => r.name)).size !== list.length) throw new ApiFailure("invalid_response", "The repository list names a repository twice.", null);
      // The whole list is refused if the server was reset meanwhile, also when it is empty (F016).
      identities.assertCurrent(server, ticket);
      for (const r of list) identities.check(server, r.name, r.id, ticket);
      return list;
    },

    repository: async (server: string, repo: string, signal?: AbortSignal) => {
      const ticket = identities.ticket(server);
      const d = await json(apiPaths.repository(server, repo), signal, repositoryDetail);
      if (d.server !== server || d.name !== repo) throw mismatch("repository");
      identities.check(server, repo, d.id, ticket);
      return d;
    },

    branches: async (server: string, repo: string, signal?: AbortSignal): Promise<BranchList> => {
      const ticket = identities.ticket(server);
      const b = await json(apiPaths.branches(server, repo), signal, v => {
        const o = obj(v, "branch list");
        return { repositoryId: repoId(o.repositoryId, "repository id"), branches: arr(o.branches, "branches").map(branchSummary) };
      });
      identities.check(server, repo, b.repositoryId, ticket);
      return b;
    },

    /**
     * A branch's head on the server now: the authoritative answer for branch navigation (the
     * branch list's heads may be about a second old, F051). The server compares the name
     * regardless of case and answers with the branch's own spelling.
     */
    resolve: async (server: string, repo: string, branch: string, signal?: AbortSignal): Promise<ResolvedBranch> => {
      const ticket = identities.ticket(server);
      const r = await json(apiPaths.resolve(server, repo, branch), signal, v => {
        const o = obj(v, "resolved branch");
        return { repositoryId: repoId(o.repositoryId, "repository id"), branch: str(o.branch, "branch name"), revision: hash(o.revision, "revision") };
      });
      if (!sameBranchName(r.branch, branch)) throw mismatch("branch");
      identities.check(server, repo, r.repositoryId, ticket);
      return r;
    },

    /** The full id of the one revision whose id starts with `short` (12 to 63 characters). */
    resolveRevision: async (server: string, repo: string, short: string, signal?: AbortSignal): Promise<ResolvedRevision> => {
      const ticket = identities.ticket(server);
      const r = await json(apiPaths.resolveRevision(server, repo, short), signal, v => {
        const o = obj(v, "resolved revision");
        return { repositoryId: repoId(o.repositoryId, "repository id"), revision: hash(o.revision, "revision"), complete: bool(o.complete, "complete") };
      });
      if (!r.revision.startsWith(short)) throw mismatch("revision");
      identities.check(server, repo, r.repositoryId, ticket);
      return r;
    },

    history: async (server: string, repo: string, rev: string, cursor: string | null, limit: number, signal?: AbortSignal): Promise<HistoryPage> => {
      const ticket = identities.ticket(server);
      const page = await json(apiPaths.history(server, repo, rev, cursor, limit), signal, v => {
        const o = obj(v, "history page");
        return {
          repositoryId: repoId(o.repositoryId, "repository id"), anchor: hash(o.anchor, "anchor"),
          revisions: arr(o.revisions, "revisions").map(revisionSummary),
          nextCursor: o.nextCursor === null ? null : hash(o.nextCursor, "next cursor"),
          ...(o.previousCursor !== undefined && { previousCursor: o.previousCursor === null ? null : hash(o.previousCursor, "previous cursor") }),
        };
      });
      if (page.anchor !== rev) throw mismatch("revision");
      if (page.revisions[0] && page.revisions[0].revision !== (cursor ?? rev)) throw mismatch("starting revision");
      identities.check(server, repo, page.repositoryId, ticket);
      return page;
    },

    /** What the merges made in Lore brought in, among `rev` and the ones before it (`limit` in all). */
    merges: async (server: string, repo: string, rev: string, limit: number, commits: number, signal?: AbortSignal): Promise<MergesPage> => {
      const ticket = identities.ticket(server);
      const page = await json(apiPaths.merges(server, repo, rev, limit, commits), signal, v => {
        const o = obj(v, "merges");
        return {
          repositoryId: repoId(o.repositoryId, "repository id"), revision: hash(o.revision, "revision"),
          merges: arr(o.merges, "merges").map(m => {
            const x = obj(m, "merge");
            const listed = arr(x.listed, "merged commits").map(revisionSummary), commits = count(x.commits, "merged commits");
            if (listed.length > commits) fail("more merged commits listed than counted");
            return { revision: hash(x.revision, "merge"), commits, complete: bool(x.complete, "complete"), authors: arr(x.authors, "merge authors").map(mergeAuthor), listed };
          }),
        };
      });
      if (page.revision !== rev) throw mismatch("revision");
      identities.check(server, repo, page.repositoryId, ticket);
      return page;
    },

    fileHistory: async (server: string, repo: string, rev: string, path: string, limit: number, signal?: AbortSignal): Promise<FileHistoryPage> => {
      const ticket = identities.ticket(server);
      const page = await json(apiPaths.fileHistory(server, repo, rev, path, limit), signal, v => {
        const o = obj(v, "file history");
        const next = o.next === null ? null : obj(o.next, "next page");
        return {
          repositoryId: repoId(o.repositoryId, "repository id"), revision: hash(o.revision, "revision"), path: str(o.path, "path"),
          pathKind: o.pathKind === null ? null : oneOf(o.pathKind, ENTRY_KINDS, "path kind"),
          entries: arr(o.entries, "entries").map((e): FileHistoryEntry => {
            const x = obj(e, "entry");
            return {
              revision: revisionSummary(x.revision), path: str(x.path, "entry path"), kind: oneOf(x.kind, CHANGE_KINDS, "change kind"),
              ...(x.previousPath !== undefined && { previousPath: str(x.previousPath, "previous path") }),
            };
          }),
          next: next && { revision: hash(next.revision, "next revision"), path: str(next.path, "next path") },
          end: o.end === null ? null : oneOf(o.end, ["added", "search_limit", "copied", "unknown"] as const, "end"),
        };
      });
      if (page.revision !== rev) throw mismatch("revision");
      if (page.path !== path) throw mismatch("path");
      // Every page either goes on or says why it stops; one that does neither can't be shown as complete.
      if ((page.next === null) === (page.end === null)) throw mismatch("end of the history");
      identities.check(server, repo, page.repositoryId, ticket);
      return page;
    },

    revision: async (server: string, repo: string, rev: string, signal?: AbortSignal): Promise<RevisionDetail> => {
      const ticket = identities.ticket(server);
      const d = await json(apiPaths.revision(server, repo, rev), signal, v => {
        const o = obj(v, "revision");
        return {
          ...revisionSummary(o), repositoryId: repoId(o.repositoryId, "repository id"),
          base: o.base === null ? null : hash(o.base, "base"),
          changes: arr(o.changes, "changes").map(changedPath),
          warnings: arr(o.warnings, "warnings").map(w => str(w, "warning")),
          incomplete: bool(o.incomplete, "incomplete"),
          mergeDetail: lenient(() => mergeDetail(o.mergeDetail)),
          ...(o.sameAsBase === true && { sameAsBase: true as const }),
        };
      });
      if (d.revision !== rev) throw mismatch("revision");
      identities.check(server, repo, d.repositoryId, ticket);
      return d;
    },

    /** The stored semantic report. Mutable: it can appear, be replaced or become unusable (design 9.4). */
    report: async (server: string, repo: string, rev: string, signal?: AbortSignal): Promise<ReportLookup> => {
      const ticket = identities.ticket(server);
      const lookup = await json(apiPaths.report(server, repo, rev), signal, reportLookup);
      if (lookup.revision !== rev) throw mismatch("revision");
      identities.check(server, repo, lookup.repositoryId, ticket);
      return lookup;
    },

    /**
     * One report entry's stored graph views (docs/report-api.md, "Graph views"), for the report
     * generation the page holds. 409 report_replaced when the stored report changed since.
     */
    graphIndex: async (server: string, repo: string, rev: string, generation: string, entry: number, path: string, signal?: AbortSignal): Promise<GraphIndex> => {
      const ticket = identities.ticket(server);
      const g = await json(apiPaths.graphIndex(server, repo, rev, generation, entry), signal, graphIndex);
      if (g.revision !== rev) throw mismatch("revision");
      if (g.generation !== generation) throw mismatch("report generation");
      if (g.entry !== entry) throw mismatch("report entry");
      // F120: the entry must still be the file the page shows (the report's entry path).
      if (g.path !== path) throw mismatch("file");
      identities.check(server, repo, g.repositoryId, ticket);
      return g;
    },

    /** One stored graph view: its sides, the server's highlight marks, and its events. */
    graphView: async (server: string, repo: string, rev: string, generation: string, entry: number, path: string, graphId: string, signal?: AbortSignal): Promise<GraphViewAnswer> => {
      const ticket = identities.ticket(server);
      const g = await json(apiPaths.graphView(server, repo, rev, generation, entry, graphId), signal, graphView);
      if (g.revision !== rev) throw mismatch("revision");
      if (g.generation !== generation) throw mismatch("report generation");
      if (g.entry !== entry) throw mismatch("report entry");
      if (g.path !== path) throw mismatch("file");
      if (g.graph.id !== graphId) throw mismatch("graph");
      identities.check(server, repo, g.repositoryId, ticket);
      return g;
    },

    /**
     * The job state of the revision's report, from the API's job store only (no Lore call):
     * what the page polls while a job is active (stage 5, design 16.1). `repositoryId` is the
     * one the page already holds; the answer must be about it.
     */
    processing: async (server: string, repo: string, rev: string, repositoryId: string, signal?: AbortSignal): Promise<ProcessingLookup> => {
      const ticket = identities.ticket(server);
      const l = await json(apiPaths.processing(server, repo, rev, repositoryId), signal, v => {
        const o = obj(v, "processing lookup");
        exactKeys(o, ["repositoryId", "revision", "processing"], "processing lookup");
        return { repositoryId: repoId(o.repositoryId, "repository id"), revision: hash(o.revision, "revision"), processing: o.processing === null ? null : reportProcessing(o.processing) };
      });
      if (l.revision !== rev) throw mismatch("revision");
      if (l.repositoryId !== repositoryId) throw mismatch("repository");
      identities.check(server, repo, l.repositoryId, ticket);
      return l;
    },

    /** Game builds (docs/builds.md, "Builds in the browser"). `repositoryId` is the one the page already holds. */
    revisionBuilds: async (server: string, repo: string, rev: string, repositoryId: string, signal?: AbortSignal): Promise<RevisionBuilds> => {
      const ticket = identities.ticket(server);
      const b = sameRepository(repositoryId, await json(apiPaths.revisionBuilds(server, repo, rev, repositoryId), signal, revisionBuilds));
      if (b.revision !== rev) throw mismatch("revision");
      identities.check(server, repo, b.repositoryId, ticket);
      return b;
    },

    builds: async (server: string, repo: string, repositoryId: string, before: string | null, signal?: AbortSignal): Promise<RepositoryBuilds> => {
      const ticket = identities.ticket(server);
      const b = sameRepository(repositoryId, await json(apiPaths.builds(server, repo, repositoryId, before), signal, repositoryBuilds));
      identities.check(server, repo, b.repositoryId, ticket);
      return b;
    },

    buildChanges: async (server: string, repo: string, repositoryId: string, build: string, signal?: AbortSignal): Promise<BuildChanges> => {
      const ticket = identities.ticket(server);
      const c = sameRepository(repositoryId, await json(apiPaths.buildChanges(server, repo, repositoryId, build), signal, buildChanges));
      if (c.build !== build) throw mismatch("build");
      identities.check(server, repo, c.repositoryId, ticket);
      return c;
    },

    /** An owner's requests. Without a revision, `startBuild` builds the newest one of the target's branch. */
    startBuild: (server: string, repositoryId: string, target: string, revision?: string): Promise<BuildChange> =>
      change("POST", apiPaths.ownedBuilds(server, repositoryId), { target, ...(revision !== undefined && { revision }) }, buildChange),
    retryBuild: (server: string, repositoryId: string, build: string): Promise<BuildChange> =>
      change("POST", `${apiPaths.ownedBuilds(server, repositoryId)}/${seg(build)}/retry`, {}, buildChange),
    cancelBuild: (server: string, repositoryId: string, build: string): Promise<BuildChange> =>
      change("POST", `${apiPaths.ownedBuilds(server, repositoryId)}/${seg(build)}/cancel`, {}, buildChange),
    addBuildTarget: async (server: string, repositoryId: string, settings: TargetSettings & { platform: string }): Promise<BuildTargetChange> =>
      sameRepository(repositoryId, await change("POST", apiPaths.ownedTargets(server, repositoryId), settings, buildTargetChange)),
    changeBuildTarget: async (server: string, repositoryId: string, target: string, settings: TargetSettings): Promise<BuildTargetChange> => {
      const saved = sameRepository(repositoryId, await change("POST", `${apiPaths.ownedTargets(server, repositoryId)}/${seg(target)}`, settings, buildTargetChange));
      if (saved.target.id !== target) throw mismatch("build target");
      return saved;
    },

    tree: async (server: string, repo: string, rev: string, path: string, signal?: AbortSignal): Promise<TreeListing> => {
      const ticket = identities.ticket(server);
      const t = await json(apiPaths.tree(server, repo, rev, path), signal, v => {
        const o = obj(v, "listing");
        return {
          repositoryId: repoId(o.repositoryId, "repository id"), revision: hash(o.revision, "revision"),
          path: str(o.path, "path"), entries: arr(o.entries, "entries").map(treeEntry),
        };
      });
      if (t.revision !== rev) throw mismatch("revision");
      if (t.path !== path) throw mismatch("folder");
      identities.check(server, repo, t.repositoryId, ticket);
      return t;
    },

    collaborators: async (server: string, repositoryId: string, signal?: AbortSignal): Promise<CollaboratorList> =>
      sameRepository(repositoryId, await json(apiPaths.collaborators(server, repositoryId), signal, collaboratorList)),

    /** Lets the person who signed in with `email` view the repository in LoreHub. */
    addCollaborator: async (server: string, repositoryId: string, email: string): Promise<CollaboratorChange> =>
      sameRepository(repositoryId, await change("PUT", apiPaths.collaborators(server, repositoryId), { email }, collaboratorChange)),

    removeCollaborator: async (server: string, repositoryId: string, who: { issuer: string; subject: string }): Promise<CollaboratorChange> =>
      sameRepository(repositoryId, await change("DELETE", apiPaths.collaborators(server, repositoryId), { subject: who.subject, issuer: who.issuer }, collaboratorChange)),

    /**
     * Asks LoreHub to create a repository (self-service S2). Created: the person owns it, and only
     * they can view it in LoreHub. Pending: poll `provisioning(id)` until it ends.
     */
    createRepository: async (server: string, name: string, description: string): Promise<CreateAnswer> => {
      const answer = await change("POST", apiPaths.repositories(server), { name, ...(description !== "" && { description }) }, (v, status): CreateAnswer => {
        if (status === 202) return { kind: "pending", provisioning: provisioningSummary(v) };
        const o = obj(v, "answer");
        const repository = repositorySummary(obj(o.repository, "repository"));
        if (repository.access !== "owner") fail("a created repository that the person does not own");
        return { kind: "created", repository: { ...repository, access: "owner" }, automaticReports: oneOf(o.automaticReports, AUTOMATIC_REPORTS, "automatic reports") };
      });
      const about = answer.kind === "created" ? answer.repository : answer.provisioning;
      if (about.server !== server) throw mismatch("server");
      if (answer.kind === "pending" && answer.provisioning.name !== name) throw mismatch("repository");
      return answer;
    },

    /** One of the person's own creation requests (self-service S2). */
    provisioning: async (id: string, signal?: AbortSignal): Promise<ProvisioningSummary> => {
      const p = await json(apiPaths.provisioning(id), signal, provisioningSummary);
      if (p.id !== id) throw mismatch("request");
      return p;
    },

    blob: async (server: string, repo: string, rev: string, path: string, signal?: AbortSignal): Promise<FileBytes> => {
      const ticket = identities.ticket(server);
      const res = await request(apiPaths.blob(server, repo, rev, path), signal, "application/octet-stream");
      // The API always sends file bytes as application/octet-stream; anything else is not a LoreHub file response.
      if ((res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() !== "application/octet-stream") {
        throw new ApiFailure("invalid_response", "The file response is not application/octet-stream.", res.status);
      }
      const id = res.headers.get(REPOSITORY_ID_HEADER);
      if (!id || !REPOSITORY_ID.test(id)) throw new ApiFailure("invalid_response", "The file response carries no repository id.", res.status);
      const bytes = new Uint8Array(await res.arrayBuffer());
      identities.check(server, repo, id, ticket);
      return { repositoryId: id, bytes };
    },
  };
}

export type Api = ReturnType<typeof createApi>;
