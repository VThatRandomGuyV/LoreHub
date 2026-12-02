/**
 * The LoreHub browser API: read-only JSON under /api (docs/browser-api.md;
 * docs/design/repository-browser.md, sections 4 and 5).
 *
 * - Reaches Lore only through RepositoryBrowser, which the caller passes in:
 *   lore-client's LoreBrowser in production, a fake in route tests.
 * - Loopback only. Every request, including unknown routes, must come from a
 *   loopback peer address and carry a Host header naming the loopback listen
 *   address and port; otherwise 403 forbidden_host. The Host check blocks DNS
 *   rebinding. The listen host itself is checked by the configuration.
 * - Errors are always `{ error: { code, message } }` with client-safe messages.
 *   Lore's diagnostic detail, which may contain local paths, goes to the log only.
 * - Responses for a fixed revision hash are immutable; everything else, and every
 *   error, is `no-store`.
 */
import { fastify, type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import type {
  ApiError, BranchSummary, ErrorCode, Health, HistoryPage, RepositoryDetail, RepositoryIdHeader, RepositorySummary,
  ResolvedBranch, RevisionDetail, ServerSummary, TreeListing,
} from "@lorehub/api-types";
import { BrowseError, MAX_HISTORY_LIMIT, DEFAULT_HISTORY_LIMIT, isRevisionHash, validatePath, type BrowseErrorCode } from "@lorehub/lore-client";
import type { ConfiguredServer } from "./config.ts";

/** What the API needs from Lore. lore-client's LoreBrowser implements it. */
export interface RepositoryBrowser {
  stats(): { running: number; queued: number; timedOutStillRunning: number };
  repositories(server: string): Promise<RepositorySummary[]>;
  repository(server: string, name: string): Promise<RepositoryDetail>;
  branches(server: string, name: string): Promise<{ repositoryId: string; branches: BranchSummary[] }>;
  resolveBranch(server: string, name: string, branch: string): Promise<ResolvedBranch>;
  history(server: string, name: string, anchor: string, page: { cursor?: string | null; limit?: number }): Promise<HistoryPage>;
  revision(server: string, name: string, revision: string): Promise<RevisionDetail>;
  tree(server: string, name: string, revision: string, path: string): Promise<TreeListing>;
  blob(server: string, name: string, revision: string, path: string): Promise<{ repositoryId: string; size: number; bytes: Uint8Array }>;
}

export interface ServerOptions {
  browser: RepositoryBrowser;
  servers: ConfiguredServer[];
  /** The configured listen port, which the Host header must name. */
  port: number;
  logger?: FastifyServerOptions["logger"];
}

const REPOSITORY_ID_HEADER: RepositoryIdHeader = "x-lorehub-repository-id";
const IMMUTABLE = "private, max-age=31536000, immutable";
const NO_STORE = "no-store";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  forbidden_host: 403,
  not_found: 404,
  unknown_server: 404,
  repository_not_found: 404,
  branch_not_found: 404,
  revision_not_found: 404,
  path_not_found: 404,
  not_a_directory: 409,
  not_a_file: 409,
  too_large: 413,
  busy: 503,
  lore_unavailable: 502,
  lore_error: 502,
  timeout: 504,
  internal_error: 500,
};

// lore-client's codes are a subset of the API's; this fails to compile if they drift apart.
const _codesMatch: Record<BrowseErrorCode, number> = STATUS;
void _codesMatch;

class HttpError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** 127.0.0.0/8 and ::1, also as IPv4-mapped IPv6. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const v4 = address.startsWith("::ffff:") ? address.slice(7) : address;
  return address === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/** Host header values the API answers to: the loopback names with the listen port. */
export function allowedHosts(port: number): Set<string> {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
}

function sendError(reply: FastifyReply, code: ErrorCode, message: string): FastifyReply {
  const body: ApiError = { error: { code, message } };
  reply.header("cache-control", NO_STORE);
  if (code === "busy") reply.header("retry-after", "1");
  return reply.code(STATUS[code]).type("application/json; charset=utf-8").send(body);
}

// ---------------------------------------------------------------- input

function stringParam(value: unknown, name: string): string {
  if (typeof value !== "string") throw new HttpError("bad_request", `${name} must be given once`);
  return value;
}

function optionalString(value: unknown, name: string): string | undefined {
  return value === undefined ? undefined : stringParam(value, name);
}

function hashParam(value: unknown, name: string): string {
  const v = stringParam(value, name);
  if (!isRevisionHash(v)) throw new HttpError("bad_request", `${name} must be a full 64-character lower-case revision hash`);
  return v;
}

function pathQuery(value: unknown, allowRoot: boolean): string {
  const v = optionalString(value, "path") ?? "";
  validatePath(v, allowRoot); // throws BrowseError bad_request
  return v;
}

function limitQuery(value: unknown): number {
  const v = optionalString(value, "limit");
  if (v === undefined) return DEFAULT_HISTORY_LIMIT;
  if (!/^\d{1,3}$/.test(v) || Number(v) < 1 || Number(v) > MAX_HISTORY_LIMIT) throw new HttpError("bad_request", `limit must be an integer from 1 to ${MAX_HISTORY_LIMIT}`);
  return Number(v);
}

type Params = { server: string; repo: string; rev: string };
type Query = Record<string, unknown>;
const params = (req: FastifyRequest) => req.params as Params;
const query = (req: FastifyRequest) => req.query as Query;

/** The last path segment, for a download's file name. */
function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

// ---------------------------------------------------------------- server

export function buildServer(options: ServerOptions): FastifyInstance {
  const { browser, port } = options;
  const hosts = allowedHosts(port);
  const servers: ServerSummary[] = options.servers.map(s => ({ id: s.id, label: s.label }));

  const app = fastify({
    logger: options.logger ?? false,
    trustProxy: false,
    bodyLimit: 1024, // read-only: no request needs a body
    maxParamLength: 300, // repository names may be up to 255 characters
  });

  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", NO_STORE);
    const peer = req.socket.remoteAddress;
    const host = req.headers.host?.toLowerCase();
    if (!isLoopbackAddress(peer) || !host || !hosts.has(host)) {
      req.log.warn({ peer, host }, "refused a request that is not from this machine's loopback address and port");
      return sendError(reply, "forbidden_host", "LoreHub answers only requests to its loopback address");
    }
  });

  app.setNotFoundHandler((_req, reply) => sendError(reply, "not_found", "no such API endpoint"));

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof HttpError) return sendError(reply, error.code, error.message);
    if (error instanceof BrowseError) {
      if (error.code === "lore_error" || error.code === "lore_unavailable" || error.code === "timeout") {
        req.log.warn({ code: error.code, loreCode: error.loreCode, detail: error.detail }, error.message);
      }
      return sendError(reply, error.code, error.message);
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return sendError(reply, "bad_request", "malformed request");
    req.log.error({ err: error }, "unexpected error");
    return sendError(reply, "internal_error", "unexpected server error");
  });

  const immutable = (reply: FastifyReply) => reply.header("cache-control", IMMUTABLE);

  app.get("/api/health", async (): Promise<Health> => {
    const s = browser.stats();
    return { ok: true, loreCallsRunning: s.running, loreCallsQueued: s.queued, timedOutStillRunning: s.timedOutStillRunning };
  });

  app.get("/api/servers", async (): Promise<ServerSummary[]> => servers);

  app.get("/api/servers/:server/repositories", async (req): Promise<RepositorySummary[]> =>
    browser.repositories(params(req).server));

  app.get("/api/repos/:server/:repo", async (req): Promise<RepositoryDetail> =>
    browser.repository(params(req).server, params(req).repo));

  app.get("/api/repos/:server/:repo/branches", async (req): Promise<BranchSummary[]> =>
    (await browser.branches(params(req).server, params(req).repo)).branches);

  app.get("/api/repos/:server/:repo/resolve", async (req): Promise<ResolvedBranch> => {
    const branch = stringParam(query(req).branch, "branch");
    return browser.resolveBranch(params(req).server, params(req).repo, branch);
  });

  app.get("/api/repos/:server/:repo/history/:rev", async (req, reply): Promise<HistoryPage> => {
    const rev = hashParam(params(req).rev, "revision");
    const cursorValue = optionalString(query(req).cursor, "cursor");
    const cursor = cursorValue === undefined ? null : hashParam(cursorValue, "cursor");
    const limit = limitQuery(query(req).limit);
    const page = await browser.history(params(req).server, params(req).repo, rev, { cursor, limit });
    immutable(reply);
    return page;
  });

  app.get("/api/repos/:server/:repo/revisions/:rev", async (req, reply): Promise<RevisionDetail> => {
    const rev = hashParam(params(req).rev, "revision");
    const detail = await browser.revision(params(req).server, params(req).repo, rev);
    immutable(reply);
    return detail;
  });

  app.get("/api/repos/:server/:repo/tree/:rev", async (req, reply): Promise<TreeListing> => {
    const rev = hashParam(params(req).rev, "revision");
    const path = pathQuery(query(req).path, true);
    const listing = await browser.tree(params(req).server, params(req).repo, rev, path);
    immutable(reply);
    return listing;
  });

  app.get("/api/repos/:server/:repo/blob/:rev", async (req, reply) => {
    const rev = hashParam(params(req).rev, "revision");
    const path = pathQuery(query(req).path, false);
    const blob = await browser.blob(params(req).server, params(req).repo, rev, path);
    immutable(reply);
    // Repository content is untrusted: never let a browser interpret it.
    reply.header("content-security-policy", "default-src 'none'; sandbox");
    reply.header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(fileName(path))}`);
    reply.header(REPOSITORY_ID_HEADER, blob.repositoryId);
    return reply.type("application/octet-stream").send(Buffer.from(blob.bytes.buffer, blob.bytes.byteOffset, blob.bytes.byteLength));
  });

  return app;
}
