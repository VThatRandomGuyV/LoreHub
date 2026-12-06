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
 * - Every response, errors included, is `Cache-Control: no-store`. URLs name
 *   repositories and servers by name and id, which can later point at a different
 *   repository (replaced under the same name) or server (reconfigured), so no
 *   response may be cached under its URL in this milestone, even for a fixed hash.
 *   Responses still carry the repository id they were read from.
 * - With `reports`, stored semantic reports are looked up (reports.ts). The route only reads:
 *   no request generates a report or parses an asset.
 * - With `processingStatus` (stage 5), `/revisions/{rev}/processing` answers a report job's
 *   status for the repository id the page already has: the job store only, no Lore call, so
 *   the page can poll it every few seconds. Nothing on this listener starts or changes a job.
 * - Header and request timeouts (stage 4, PD-16): headers within 10 s, the whole request within
 *   120 s (http-server.ts). Sending a response, such as a large download, is not limited.
 * - With `web`, every other GET serves the built web app (decision B-5; web.ts): a file of
 *   the build, or index.html for the app's own routes, under a strict CSP. The loopback
 *   checks apply to it too.
 */
import { fastify, type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import type {
  ApiError, BranchList, BranchSummary, ErrorCode, Health, HistoryPage, ProcessingLookup, ReportProcessing, RepositoryDetail, RepositoryIdHeader,
  RepositorySummary, ResolvedBranch, RevisionDetail, ServerSummary, TreeListing,
} from "@lorehub/api-types";
import { BrowseError, MAX_HISTORY_LIMIT, DEFAULT_HISTORY_LIMIT, isRevisionHash, validatePath, type BrowseErrorCode } from "@lorehub/lore-client";
import type { ConfiguredServer } from "./config.ts";
import { BROWSER_TIMEOUTS, serverFactory, type ListenerTimeouts } from "./http-server.ts";
import type { ReportLookups } from "./reports.ts";
import { resolveWebRequest, WEB_CSP, type WebApp } from "./web.ts";

/** What the API needs from Lore. lore-client's LoreBrowser implements it. */
export interface RepositoryBrowser {
  stats(): { running: number; queued: number; timedOutStillRunning: number };
  repositories(server: string): Promise<RepositorySummary[]>;
  repository(server: string, name: string): Promise<RepositoryDetail>;
  branches(server: string, name: string): Promise<BranchList>;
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
  /** Stored semantic reports; without it, the report endpoint doesn't exist. */
  reports?: ReportLookups | null;
  /**
   * Stage 5: a report key's job status, from the job store only (no Lore call, no report read).
   * With it, `/revisions/{rev}/processing` exists; the API passes it when processing is on.
   */
  processingStatus?: ((server: string, repositoryId: string, revision: string) => ReportProcessing | null) | null;
  /** The built web app to serve outside /api; without it, only the API is served. */
  web?: WebApp | null;
  /** The HTTP server's timeouts (default BROWSER_TIMEOUTS: headers 10 s, request 120 s; stage 4, PD-16). */
  timeouts?: ListenerTimeouts;
}

const REPOSITORY_ID_HEADER: RepositoryIdHeader = "x-lorehub-repository-id";
const REPOSITORY_ID = /^[0-9a-f]{32}$/;
const NO_STORE = "no-store";

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  forbidden_host: 403,
  not_found: 404,
  unknown_server: 404,
  repository_not_found: 404,
  branch_not_found: 404,
  branch_empty: 404,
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

/**
 * A `filename*` value per RFC 8187: `UTF-8''` then the name's UTF-8 bytes, with every
 * byte outside attr-char percent-encoded. encodeURIComponent leaves `'`, `(`, `)` and `*`
 * unencoded, which attr-char does not allow.
 */
export function rfc8187(name: string): string {
  return "UTF-8''" + encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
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
    serverFactory: serverFactory(options.timeouts ?? BROWSER_TIMEOUTS),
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

  const web = options.web ?? null;
  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split("?", 1)[0]!;
    // The runner and admin listeners' paths are never the web app's either: 404 here (A36.4).
    const isApi = ["/api", "/runner", "/admin"].some(prefix => path === prefix || path.startsWith(`${prefix}/`));
    const file = web && !isApi && (req.method === "GET" || req.method === "HEAD") ? resolveWebRequest(web, path) : null;
    if (!file) return sendError(reply, "not_found", isApi ? "no such API endpoint" : "no such page");
    reply.header("content-security-policy", WEB_CSP);
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    return reply.code(200).type(file.type).send(file.body);
  });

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

  app.get("/api/health", async (): Promise<Health> => {
    const s = browser.stats();
    return { ok: true, loreCallsRunning: s.running, loreCallsQueued: s.queued, timedOutStillRunning: s.timedOutStillRunning };
  });

  app.get("/api/servers", async (): Promise<ServerSummary[]> => servers);

  app.get("/api/servers/:server/repositories", async (req): Promise<RepositorySummary[]> =>
    browser.repositories(params(req).server));

  app.get("/api/repos/:server/:repo", async (req): Promise<RepositoryDetail> =>
    browser.repository(params(req).server, params(req).repo));

  app.get("/api/repos/:server/:repo/branches", async (req): Promise<BranchList> =>
    browser.branches(params(req).server, params(req).repo));

  app.get("/api/repos/:server/:repo/resolve", async (req): Promise<ResolvedBranch> => {
    const branch = stringParam(query(req).branch, "branch");
    return browser.resolveBranch(params(req).server, params(req).repo, branch);
  });

  app.get("/api/repos/:server/:repo/history/:rev", async (req): Promise<HistoryPage> => {
    const rev = hashParam(params(req).rev, "revision");
    const cursorValue = optionalString(query(req).cursor, "cursor");
    const cursor = cursorValue === undefined ? null : hashParam(cursorValue, "cursor");
    const limit = limitQuery(query(req).limit);
    const page = await browser.history(params(req).server, params(req).repo, rev, { cursor, limit });
    return page;
  });

  app.get("/api/repos/:server/:repo/revisions/:rev", async (req): Promise<RevisionDetail> => {
    const rev = hashParam(params(req).rev, "revision");
    const detail = await browser.revision(params(req).server, params(req).repo, rev);
    return detail;
  });

  const reports = options.reports ?? null;
  if (reports) {
    app.get("/api/repos/:server/:repo/revisions/:rev/report", async (req, reply) => {
      const rev = hashParam(params(req).rev, "revision");
      const { body } = await reports.lookup(params(req).server, params(req).repo, rev);
      return reply.type("application/json; charset=utf-8").send(body); // already serialized, within its byte budget
    });
  }

  const processingStatus = options.processingStatus ?? null;
  if (processingStatus) {
    const known = new Set(servers.map(s => s.id));
    app.get("/api/repos/:server/:repo/revisions/:rev/processing", async (req): Promise<ProcessingLookup> => {
      const rev = hashParam(params(req).rev, "revision");
      const repositoryId = stringParam(query(req).repositoryId, "repositoryId");
      if (!REPOSITORY_ID.test(repositoryId)) throw new HttpError("bad_request", "repositoryId must be a 32-character lower-case hex repository id");
      if (!known.has(params(req).server)) throw new HttpError("unknown_server", "unknown server");
      // The repository name in the path is not looked up: the id is what the page has reconciled.
      return { repositoryId, revision: rev, processing: processingStatus(params(req).server, repositoryId, rev) };
    });
  }

  app.get("/api/repos/:server/:repo/tree/:rev", async (req): Promise<TreeListing> => {
    const rev = hashParam(params(req).rev, "revision");
    const path = pathQuery(query(req).path, true);
    const listing = await browser.tree(params(req).server, params(req).repo, rev, path);
    return listing;
  });

  app.get("/api/repos/:server/:repo/blob/:rev", async (req, reply) => {
    const rev = hashParam(params(req).rev, "revision");
    const path = pathQuery(query(req).path, false);
    const blob = await browser.blob(params(req).server, params(req).repo, rev, path);
    // Repository content is untrusted: never let a browser interpret it.
    reply.header("content-security-policy", "default-src 'none'; sandbox");
    reply.header("content-disposition", `attachment; filename*=${rfc8187(fileName(path))}`);
    reply.header(REPOSITORY_ID_HEADER, blob.repositoryId);
    return reply.type("application/octet-stream").send(Buffer.from(blob.bytes.buffer, blob.bytes.byteOffset, blob.bytes.byteLength));
  });

  return app;
}
