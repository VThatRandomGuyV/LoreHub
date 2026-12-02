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
  BranchList, BranchSummary, ChangedPath, ErrorCode, HistoryPage, RepositoryDetail, RepositoryIdHeader, RepositorySummary,
  RevisionDetail, RevisionSummary, ServerSummary, TreeEntry, TreeListing,
} from "@lorehub/api-types";
import { IdentityMismatchError, REPOSITORY_ID, RepositoryIdentities, SupersededError } from "./identity.ts";

/** API error codes, plus the client's own: the API unreachable, a malformed response. */
export type FailureCode = ErrorCode | "network" | "invalid_response";

export class ApiFailure extends Error {
  readonly code: FailureCode;
  /** HTTP status, or null when no response arrived. */
  readonly status: number | null;
  constructor(code: FailureCode, message: string, status: number | null) {
    super(message);
    this.name = "ApiFailure";
    this.code = code;
    this.status = status;
  }
}

export type AppError = ApiFailure | IdentityMismatchError | SupersededError;

export const REVISION_HASH = /^[0-9a-f]{64}$/;
export const isRevisionHash = (value: string): boolean => REVISION_HASH.test(value);

const ERROR_CODES: ReadonlySet<string> = new Set<ErrorCode>([
  "bad_request", "forbidden_host", "not_found", "unknown_server", "repository_not_found", "branch_not_found",
  "revision_not_found", "path_not_found", "not_a_directory", "not_a_file", "too_large",
  "busy", "lore_unavailable", "lore_error", "timeout", "internal_error",
]);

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
  history: (server: string, repo: string, rev: string, cursor: string | null, limit: number) =>
    withQuery(`${apiPaths.repository(server, repo)}/history/${seg(rev)}`, { cursor, limit }),
  revision: (server: string, repo: string, rev: string) => `${apiPaths.repository(server, repo)}/revisions/${seg(rev)}`,
  tree: (server: string, repo: string, rev: string, path: string) =>
    withQuery(`${apiPaths.repository(server, repo)}/tree/${seg(rev)}`, { path: path || undefined }),
  blob: (server: string, repo: string, rev: string, path: string) =>
    withQuery(`${apiPaths.repository(server, repo)}/blob/${seg(rev)}`, { path }),
};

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
  return { id: str(o.id, "server id"), label: str(o.label, "server label") };
}

function repositorySummary(v: unknown): RepositorySummary {
  const o = obj(v, "repository");
  return { server: str(o.server, "server"), name: str(o.name, "repository name"), id: repoId(o.id, "repository id") };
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
    message: nullableStr(o.message, "message"), timestamp: nullableNum(o.timestamp, "timestamp"), author: null,
  };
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
    const error = typeof body === "object" && body !== null ? (body as { error?: { code?: unknown; message?: unknown } }).error : undefined;
    if (error && typeof error.code === "string" && ERROR_CODES.has(error.code) && typeof error.message === "string") {
      return new ApiFailure(error.code as ErrorCode, error.message, res.status);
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

    history: async (server: string, repo: string, rev: string, cursor: string | null, limit: number, signal?: AbortSignal): Promise<HistoryPage> => {
      const ticket = identities.ticket(server);
      const page = await json(apiPaths.history(server, repo, rev, cursor, limit), signal, v => {
        const o = obj(v, "history page");
        return {
          repositoryId: repoId(o.repositoryId, "repository id"), anchor: hash(o.anchor, "anchor"),
          revisions: arr(o.revisions, "revisions").map(revisionSummary),
          nextCursor: o.nextCursor === null ? null : hash(o.nextCursor, "next cursor"),
        };
      });
      if (page.anchor !== rev) throw mismatch("revision");
      if (page.revisions[0] && page.revisions[0].revision !== (cursor ?? rev)) throw mismatch("starting revision");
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
        };
      });
      if (d.revision !== rev) throw mismatch("revision");
      identities.check(server, repo, d.repositoryId, ticket);
      return d;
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
