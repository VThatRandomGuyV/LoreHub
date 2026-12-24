/**
 * The LoreHub browser API: read-only JSON under /api (docs/browser-api.md;
 * docs/design/repository-browser.md, sections 4 and 5).
 *
 * - Reaches Lore only through RepositoryBrowser, which the caller passes in:
 *   lore-client's LoreBrowser in production, a fake in route tests.
 * - Identity and authorization (item 4, D031; access.ts, docs/access-control.md): after the
 *   loopback checks, every request (web app files and unknown routes too) is authenticated by
 *   `options.access`. In cloudflare-access mode, a request without a valid Access token is 401
 *   and nothing else runs. Each repository route then authorizes the repository by its id
 *   before it reads anything of it: lore-client calls the route's guard with every id it
 *   resolves the name to, retries included, before opening that repository (F078). An unreadable
 *   repository answers exactly like a missing one, and a server with nothing readable like an
 *   unknown one. The answer's id is checked again after the read (defence in depth).
 *   Listings are filtered. Grants are read from the job store per request: revocation applies
 *   to the next one. Reports are authorized before the report cache is consulted.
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
 *   120 s (http-server.ts). Sending a response is not limited in time, but a download
 *   (`/download/{rev}`) whose reader takes nothing for DOWNLOAD_IDLE_MS ends.
 * - With `web`, every other GET serves the built web app (decision B-5; web.ts): a file of
 *   the build, or index.html for the app's own routes, under a strict CSP. The loopback
 *   checks apply to it too.
 * - Ownership (self-service S1; docs/access-control.md): repository lists say why each
 *   repository is readable (`access`). In cloudflare-access mode, owners manage read
 *   collaborators at `/api/servers/{server}/repositories/{id}/collaborators`, addressed by the
 *   repository id: the job store only, no Lore call and no name, one transaction that checks the
 *   owner grant on exactly that id. A non-owner gets the answer of a missing repository. These
 *   routes never change an owner. Development mode has no such route.
 * - In cloudflare-access mode, state-changing requests (anything but GET and HEAD) are refused with 403 forbidden_origin,
 *   before authentication and before anything is read or written, unless they carry
 *   `Content-Type: application/json`, `X-LoreHub-Request: 1` and an `Origin` equal to the
 *   configured `auth.publicOrigin` (none configured: all refused). Cloudflare Access adds its
 *   token from a cookie, so a cross-site request would otherwise arrive signed in.
 * - Creation (self-service S2; docs/repository-provisioning.md): with `provisioner`, in
 *   cloudflare-access mode, `POST /api/servers/{server}/repositories` asks the provisioner to
 *   create a repository the person will own, on a server where the administrator allowed them
 *   (`access.createServers`). Such a server is listed with `canCreate`, and its repository list is
 *   `[]` with no Lore call while they can read nothing there. A server they can neither read nor
 *   create on stays concealed (unknown_server). `/api/provisioning[/{id}]` shows the person's own
 *   requests only, from the job store.
 * - Game builds (docs/builds.md, "Builds in the browser"): `/revisions/{rev}/builds`, `/builds` and
 *   `/builds/{id}/...` are addressed by the repository id the page has, and authorized for it on
 *   every request, a log and a package too. They read the job store and the builds directory; only
 *   `/changes` calls Lore. Packages are sent only with `builds.downloads` on. An owner starts,
 *   retries and cancels builds at `/api/servers/{server}/repositories/{id}/builds...`, and sets up
 *   targets at `.../build-targets` within what the operator allowed for the repository, under the
 *   same rules as collaborators: not in development mode, and to a non-owner the repository is missing.
 */
import { Socket } from "node:net";
import type { Readable } from "node:stream";
import { fastify, type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import type {
  ApiError, AutomaticReports, BranchList, BranchSummary, BuildChange, BuildChanges, BuildTargetChange, CollaboratorChange, CollaboratorList, CreatedRepository, ErrorCode, FileHistoryPage, Health, HistoryPage, Me, MergesPage, MutationHeader, ProcessingLookup,
  ProvisioningAnswer, ProvisioningList, ProvisioningSummary, ReportProcessing, RepositoryBuilds, RepositoryDetail, RepositoryIdHeader, RepositorySummary, ResolvedBranch, ResolvedRevision, RevisionBuilds, RevisionDetail,
  ServerSummary, TreeListing,
} from "@lorehub/api-types";
import { GrantError, type PrincipalLookup, type PrincipalRef, type ProvisioningIntent } from "@lorehub/jobs-sqlite";
import { BrowseError, MAX_HISTORY_LIMIT, DEFAULT_HISTORY_LIMIT, isRevisionHash, validatePath, type BrowseErrorCode, type RepositoryGuard } from "@lorehub/lore-client";
import { ACCESS_JWT_HEADER, AccessError, type Access, type Viewer } from "./access.ts";
import type { ConfiguredServer } from "./config.ts";
import { noBuild, type BuildPages, type BuildRepositoryRef, type TargetSettings } from "./builds/pages.ts";
import { HttpError } from "./http-error.ts";
import { MAX_DESCRIPTION_LENGTH, ProvisioningRefused, validRepositoryName, type Provisioner } from "./provisioning.ts";
import { BROWSER_TIMEOUTS, serverFactory, type ListenerTimeouts } from "./http-server.ts";
import type { ReportLookups } from "./reports.ts";
import { resolveWebRequest, WEB_CSP, type WebApp } from "./web.ts";
import { LoreHubMcp } from "./mcp/tools.ts";
import type { McpLimits } from "./mcp/limits.ts";

/** The read-only MCP endpoint (docs/mcp.md). */
export const MCP_PATH = "/api/mcp";

/**
 * Why a request to the MCP endpoint is refused as possibly cross-site, or null. MCP clients are
 * not browsers: they send no Origin and no LoreHub header. A browser always sends Origin with a
 * cross-site POST, and can't send JSON cross-site without a CORS preflight, which LoreHub never
 * answers. So: JSON only, and an Origin, when present, must be LoreHub's own (the MCP
 * specification's Origin check). Every tool is read-only besides.
 */
export function mcpCrossSiteRefusal(headers: Record<string, string | string[] | undefined>, publicOrigin: string | null): string | null {
  const type = headers["content-type"];
  if (typeof type !== "string" || !/^application\/json\s*(;|$)/i.test(type)) return "MCP requests must be sent as application/json";
  if (headers.origin !== undefined && headers.origin !== publicOrigin) return "MCP requests from web pages other than LoreHub's own are refused";
  return null;
}

/**
 * What the API needs from Lore. lore-client's LoreBrowser implements it. `guard` (item 4, F078):
 * called with every repository id the operation resolves the name to, retries included, before
 * that repository is opened or read; its throw ends the operation.
 */
export interface RepositoryBrowser {
  stats(): { running: number; queued: number; timedOutStillRunning: number };
  repositories(server: string): Promise<RepositorySummary[]>;
  repository(server: string, name: string, guard?: RepositoryGuard): Promise<RepositoryDetail>;
  branches(server: string, name: string, guard?: RepositoryGuard): Promise<BranchList>;
  resolveBranch(server: string, name: string, branch: string, guard?: RepositoryGuard): Promise<ResolvedBranch>;
  resolveRevision(server: string, name: string, short: string, guard?: RepositoryGuard): Promise<ResolvedRevision>;
  history(server: string, name: string, anchor: string, page: { cursor?: string | null; limit?: number; newer?: boolean }, guard?: RepositoryGuard): Promise<HistoryPage>;
  merges(server: string, name: string, revision: string, options: { limit?: number; commits?: number }, guard?: RepositoryGuard): Promise<MergesPage>;
  fileHistory(server: string, name: string, revision: string, path: string, options: { limit?: number }, guard?: RepositoryGuard): Promise<FileHistoryPage>;
  revision(server: string, name: string, revision: string, guard?: RepositoryGuard): Promise<RevisionDetail>;
  tree(server: string, name: string, revision: string, path: string, guard?: RepositoryGuard): Promise<TreeListing>;
  blob(server: string, name: string, revision: string, path: string, guard?: RepositoryGuard): Promise<{ repositoryId: string; size: number; bytes: Uint8Array }>;
  download(server: string, name: string, revision: string, path: string, guard?: RepositoryGuard): Promise<{ repositoryId: string; size: number; stream: Readable }>;
}

export interface ServerOptions {
  browser: RepositoryBrowser;
  servers: ConfiguredServer[];
  /** Who may read what (access.ts). Required: development mode must be chosen explicitly. */
  access: Access;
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
  /** Ends a download whose reader takes nothing for this long (default DOWNLOAD_IDLE_MS). */
  downloadIdleMs?: number;
  /** Self-service S2: repository creation, when `provisioning` is configured (cloudflare-access mode only). */
  provisioner?: Provisioner | null;
  /**
   * Self-service S3: what owners are told of a repository's automatic reports (server key,
   * repository id; the job store and discovery's own state, no Lore call). Default `unavailable`
   * (no automatic discovery).
   */
  automaticReports?: ((server: string, repositoryId: string) => AutomaticReports) | null;
  /**
   * Read-only MCP (docs/mcp.md): with it, `/api/mcp` serves the six tools as the signed-in person.
   * Absent (the default): the route does not exist.
   */
  mcp?: { limits?: Partial<McpLimits>; cursorKey?: Buffer } | null;
  /** Game builds; null while they are off (then no repository has any). Asked per request: builds are opened after this server is made. */
  builds?: (() => BuildPages | null) | null;
}

const REPOSITORY_ID_HEADER: RepositoryIdHeader = "x-lorehub-repository-id";
const REPOSITORY_ID = /^[0-9a-f]{32}$/;
const GENERATION = /^[0-9a-f]{32}$/;
const BUILD_ID = /^[1-9][0-9]{0,15}$/;
/** A graph id as stored views have it (the snapshot's GUID text form). */
const GRAPH_ID = /^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$/;
const NO_STORE = "no-store";
/** A download whose reader takes nothing for this long ends: it holds one of few places, and disk space. */
export const DOWNLOAD_IDLE_MS = 60_000;

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthenticated: 401,
  forbidden_host: 403,
  not_found: 404,
  unknown_server: 404,
  repository_not_found: 404,
  branch_not_found: 404,
  branch_empty: 404,
  revision_not_found: 404,
  ambiguous_revision: 409,
  path_not_found: 404,
  not_a_directory: 409,
  not_a_file: 409,
  too_large: 413,
  busy: 503,
  identity_unavailable: 503,
  lore_unavailable: 502,
  lore_error: 502,
  timeout: 504,
  internal_error: 500,
  forbidden_origin: 403,
  principal_not_found: 404,
  ambiguous_email: 409,
  grant_not_found: 404,
  owner_change_admin_only: 409,
  forbidden: 403,
  invalid_name: 400,
  name_taken: 409,
  provisioning_pending: 409,
  quota_exceeded: 429,
  build_not_found: 404,
  build_active: 409,
  revision_not_trusted: 409,
  downloads_off: 403,
  package_unavailable: 404,
  setup_not_allowed: 403,
  setup_changed: 409,
  engine_unavailable: 409,
  report_missing: 404,
  report_invalid: 422,
  report_replaced: 409,
  graph_view_missing: 404,
};

// lore-client's codes are a subset of the API's; this fails to compile if they drift apart.
const _codesMatch: Record<BrowseErrorCode, number> = STATUS;
void _codesMatch;

const MUTATION_HEADER: MutationHeader = "x-lorehub-request";

/**
 * Why a state-changing request is refused as possibly cross-site, or null when it may proceed
 * (design section 8): JSON content type (a cross-site form can't send it without a CORS
 * preflight, which LoreHub never answers), the custom header, and an Origin equal to the
 * configured public origin (null: none configured, so every such request is refused).
 */
export function crossSiteRefusal(headers: Record<string, string | string[] | undefined>, publicOrigin: string | null): string | null {
  if (publicOrigin === null) return "changes are turned off: the administrator has not configured auth.publicOrigin";
  const type = headers["content-type"];
  if (typeof type !== "string" || !/^application\/json\s*(;|$)/i.test(type)) return "a change must be sent as application/json";
  if (headers[MUTATION_HEADER] !== "1") return `a change must carry ${MUTATION_HEADER}: 1`;
  if (headers.origin !== publicOrigin) return "a change must come from LoreHub's own pages";
  return null;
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

function sendError(reply: FastifyReply, code: ErrorCode, message: string, reason: string | null = null): FastifyReply {
  const body: ApiError = { error: { code, message, ...(reason !== null && { reason }) } };
  reply.header("cache-control", NO_STORE);
  if (code === "busy" || code === "identity_unavailable") reply.header("retry-after", "1");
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

/** The headers of a file's bytes. Repository content is untrusted: a browser saves it and never interprets it. */
function asAttachment(reply: FastifyReply, path: string, repositoryId: string): FastifyReply {
  return reply
    .header("content-security-policy", "default-src 'none'; sandbox")
    .header("content-disposition", `attachment; filename*=${rfc8187(fileName(path))}`)
    .header(REPOSITORY_ID_HEADER, repositoryId)
    .type("application/octet-stream");
}

// ---------------------------------------------------------------- server

/**
 * What an unreadable repository answers: the same as a missing one (lore-client's code and
 * wording). A BrowseError, so that it passes through lore-client unchanged when a guard throws it.
 */
const NO_REPOSITORY = () => new BrowseError("repository_not_found", "repository not found");
/** What a server with nothing readable answers: the same as an unconfigured one. */
const NO_SERVER = () => new HttpError("unknown_server", "no server is configured with this id");

export function buildServer(options: ServerOptions): FastifyInstance {
  const { browser, port, access } = options;
  const hosts = allowedHosts(port);
  const servers: ServerSummary[] = options.servers.map(s => ({ id: s.id, label: s.label }));
  const reportsOf = (server: string, repositoryId: string): AutomaticReports => options.automaticReports?.(server, repositoryId) ?? "unavailable";
  let mcp: LoreHubMcp | null = null;
  if (options.mcp) {
    const reports = options.reports;
    if (!reports?.resolveId || !reports.lookupById) throw new Error("read-only MCP needs the report service");
    mcp = new LoreHubMcp({
      browser, reports, access, servers: options.servers, linkOrigin: access.publicOrigin ?? `http://127.0.0.1:${port}`,
      ...(options.mcp.limits && { limits: options.mcp.limits }), ...(options.mcp.cursorKey && { cursorKey: options.mcp.cursorKey }),
    });
  }

  const app = fastify({
    logger: options.logger ?? false,
    trustProxy: false,
    bodyLimit: 8192, // collaborator changes (a principal by email or subject) and repository creation (a name and a description of at most 1000 characters)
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
    const isMcp = mcp !== null && req.url.split("?", 1)[0] === MCP_PATH;
    if (isMcp && req.method === "POST") {
      // Read-only MCP, in both modes: its own rule instead of the browser's mutation marks, before authentication.
      const refusal = mcpCrossSiteRefusal(req.headers, access.publicOrigin);
      if (refusal !== null) {
        req.log.warn({ origin: req.headers.origin }, "refused an MCP request that may be cross-site");
        return sendError(reply, "forbidden_origin", refusal);
      }
    } else if (access.mode === "cloudflare-access" && req.method !== "GET" && req.method !== "HEAD") {
      // Development mode has no state-changing route at all (404). Before authentication: a refused request reads and writes nothing, not even the principal's last sign-in.
      const refusal = crossSiteRefusal(req.headers, access.publicOrigin);
      if (refusal !== null) {
        req.log.warn({ method: req.method, origin: req.headers.origin }, "refused a state-changing request that may be cross-site");
        return sendError(reply, "forbidden_origin", refusal);
      }
    }
    try {
      viewers.set(req, await access.authenticate(req.headers[ACCESS_JWT_HEADER]));
    } catch (e) {
      if (e instanceof AccessError) return sendError(reply, e.code, e.message);
      throw e;
    }
  });

  // ---------------------------------------------------------------- authorization (access.ts)

  const viewers = new WeakMap<FastifyRequest, Viewer>();
  const viewerOf = (req: FastifyRequest): Viewer => {
    const viewer = viewers.get(req);
    if (!viewer) throw new Error("a request reached a route without an identity"); // unreachable: the hook sets one or answers
    return viewer;
  };
  /**
   * For a repository route: refuses a server with nothing readable at once, and returns the guard
   * lore-client calls with every id it resolves the name to (retries included) before it opens or
   * reads that repository (F078). Undefined in development mode: no check.
   */
  const authorize = (req: FastifyRequest, server: string): RepositoryGuard | undefined => {
    const viewer = viewerOf(req);
    const readable = access.readableIds(viewer, server);
    if (readable === null) return undefined;
    if (readable.size === 0) throw NO_SERVER();
    return repositoryId => {
      if (!access.canRead(viewer, server, repositoryId)) throw NO_REPOSITORY();
    };
  };
  /** After the read, as defence in depth: the id the answer came from must be readable too. */
  const answered = <T>(guard: RepositoryGuard | undefined, repositoryId: string, answer: T): T => {
    guard?.(repositoryId);
    return answer;
  };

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
    if (error instanceof HttpError) {
      if (error.retryAfter !== null) reply.header("retry-after", String(error.retryAfter));
      return sendError(reply, error.code, error.message, error.reason);
    }
    if (error instanceof BrowseError) {
      if (error.code === "lore_error" || error.code === "lore_unavailable" || error.code === "timeout") {
        req.log.warn({ code: error.code, loreCode: error.loreCode, detail: error.detail }, error.message);
      }
      return sendError(reply, error.code, error.message, error.reason ?? null);
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return sendError(reply, "bad_request", "malformed request");
    req.log.error({ err: error }, "unexpected error");
    return sendError(reply, "internal_error", "unexpected server error");
  });

  // Liveness for a signed-in person; the instance's Lore activity only in development mode (F079).
  // The admin listener's status carries it in every mode.
  app.get("/api/health", async (req): Promise<Health> => {
    if (viewerOf(req).kind !== "development") return { ok: true };
    const s = browser.stats();
    return { ok: true, loreCallsRunning: s.running, loreCallsQueued: s.queued, timedOutStillRunning: s.timedOutStillRunning };
  });

  app.get("/api/me", async (req): Promise<Me> => {
    const viewer = viewerOf(req);
    return {
      mode: access.mode, principal: viewer.kind === "principal" ? viewer.principal : null,
      capabilities: { createRepositoryOn: [...access.createServers(viewer)] },
    };
  });

  // The servers where the viewer can read something, and (S2, F093) those where they may create.
  app.get("/api/servers", async (req): Promise<ServerSummary[]> => {
    const viewer = viewerOf(req);
    const visible = access.visibleServers(viewer);
    const creatable = access.createServers(viewer);
    return servers.filter(s => visible === null || visible.has(s.id) || creatable.has(s.id))
      .map(s => (creatable.has(s.id) ? { ...s, canCreate: true } : s));
  });

  app.get("/api/servers/:server/repositories", async (req): Promise<RepositorySummary[]> => {
    const { server } = params(req);
    const viewer = viewerOf(req);
    const readable = access.readableAccess(viewer, server);
    if (readable !== null && readable.size === 0) {
      // S2 (F093): a person who may create here but reads nothing yet gets an empty list, with no Lore call.
      if (access.createServers(viewer).has(server)) return [];
      throw NO_SERVER();
    }
    const list = await browser.repositories(server);
    if (readable === null) return list;
    // Readability is read from the job store before the listing is awaited. A grant revoked while the
    // listing is in flight may still appear in this one answer (its name, id and access); the next
    // request reads the grants again and enforces the revocation.
    return list.flatMap(r => {
      const why = readable.get(r.id);
      return why === undefined ? [] : [{ ...r, access: why }];
    });
  });

  // ---------------------------------------------------------------- owners

  /**
   * For an owner's request, the caller and the repository, by its id. First a concealment gate
   * (F099): a server that is not configured, or where the caller can read nothing, answers
   * `unknown_server` before the id or the body is validated, so a malformed request can't tell a
   * hidden server from a missing one. It decides only the answer; the owner check itself comes
   * after it, on the exact server key and repository id.
   */
  const ownerTarget = (req: FastifyRequest) => {
    const { server, id } = req.params as { server: string; id: string };
    const viewer = viewerOf(req);
    if (viewer.kind !== "principal") throw new Error("owners' routes exist only with identities"); // unreachable
    const key = access.serverKey(server);
    if (key === undefined || !access.visibleServers(viewer)?.has(server)) throw NO_SERVER();
    if (!REPOSITORY_ID.test(id)) throw new HttpError("bad_request", "the repository id must be 32 lower-case hex characters");
    return { server, principal: viewer.principal as PrincipalRef, repository: { server: key, repositoryId: id } };
  };
  const ref = (p: PrincipalRef) => ({ issuer: p.issuer, subject: p.subject });
  /** Who asked, for the log. */
  const actorOf = (req: FastifyRequest) => {
    const viewer = viewerOf(req);
    return viewer.kind === "principal" ? { actor: ref(viewer.principal) } : {};
  };

  // ---------------------------------------------------------------- collaborators (self-service S1)

  if (access.mode === "cloudflare-access") {
    const issuer = access.issuer!;
    const collaboratorsPath = "/api/servers/:server/repositories/:id/collaborators";
    /** A store refusal as the API's answer. Not an owner: like a missing repository (or server, when nothing on it is readable). */
    const refusal = (e: unknown, req: FastifyRequest, server: string): unknown => {
      if (!(e instanceof GrantError)) return e;
      if (e.code === "not_owner") return access.visibleServers(viewerOf(req))?.has(server) ? NO_REPOSITORY() : NO_SERVER();
      if (e.code === "last_owner") return new Error(`unexpected last_owner on a browser route: ${e.message}`); // browser routes never change owners
      return new HttpError(e.code, e.message);
    };
    const bodyOf = (req: FastifyRequest, allowEmail: boolean): PrincipalLookup => {
      const b = req.body;
      if (typeof b !== "object" || b === null || Array.isArray(b)) throw new HttpError("bad_request", "send a JSON object");
      const o = b as Record<string, unknown>;
      const keys = Object.keys(o);
      const text = (v: unknown, max: number) => typeof v === "string" && v.length >= 1 && v.length <= max;
      if (allowEmail && keys.length === 1 && keys[0] === "email") {
        if (!text(o.email, 320)) throw new HttpError("bad_request", "email must be 1 to 320 characters");
        return { email: o.email as string, issuer };
      }
      if (keys.every(k => k === "subject" || k === "issuer") && text(o.subject, 255) && (o.issuer === undefined || text(o.issuer, 255))) {
        return { subject: o.subject as string, issuer: (o.issuer as string | undefined) ?? issuer };
      }
      throw new HttpError("bad_request", allowEmail ? "name the person by { email } or { subject, issuer? }" : "name the person by { subject, issuer? }");
    };

    app.get(collaboratorsPath, async (req): Promise<CollaboratorList> => {
      const { server, principal, repository } = ownerTarget(req);
      try {
        const found = access.store.collaborators(principal, repository, access.community);
        return {
          repositoryId: repository.repositoryId, name: found.repositoryName, community: found.community, collaborators: found.collaborators,
          automaticReports: reportsOf(repository.server, repository.repositoryId),
        };
      } catch (e) {
        throw refusal(e, req, server);
      }
    });

    app.put(collaboratorsPath, async (req, reply) => {
      const { server, principal, repository } = ownerTarget(req);
      const target = bodyOf(req, true);
      try {
        const added = access.store.addCollaborator(principal, repository, target);
        req.log.info({ actor: ref(principal), target: ref(added.collaborator), server: repository.server, repositoryId: repository.repositoryId, role: "read", created: added.created },
          "an owner added a read collaborator");
        const body: CollaboratorChange = { repositoryId: repository.repositoryId, collaborator: added.collaborator };
        return reply.code(added.created ? 201 : 200).send(body);
      } catch (e) {
        throw refusal(e, req, server);
      }
    });

    app.delete(collaboratorsPath, async (req): Promise<CollaboratorChange> => {
      const { server, principal, repository } = ownerTarget(req);
      const target = bodyOf(req, false) as PrincipalRef;
      try {
        const removed = access.store.removeCollaborator(principal, repository, target);
        req.log.info({ actor: ref(principal), target: ref(removed.collaborator), server: repository.server, repositoryId: repository.repositoryId, role: removed.collaborator.role },
          "an owner removed a read collaborator");
        return { repositoryId: repository.repositoryId, collaborator: removed.collaborator };
      } catch (e) {
        throw refusal(e, req, server);
      }
    });
  }

  // ---------------------------------------------------------------- repository creation (self-service S2)

  if (access.mode === "cloudflare-access") {
    const provisioner = options.provisioner ?? null;
    const principalOf = (req: FastifyRequest): PrincipalRef => {
      const viewer = viewerOf(req);
      if (viewer.kind !== "principal") throw new Error("creation routes exist only with identities"); // unreachable
      return { issuer: viewer.principal.issuer, subject: viewer.principal.subject };
    };
    const summaryOf = (i: ProvisioningIntent): ProvisioningSummary => ({
      id: i.repositoryId, server: provisioner?.serverIdOf(i.server) ?? i.server, name: i.listedName ?? i.name, requestedAt: i.requestedAt, state: i.state,
      ...(i.failure !== null && { failure: i.failure }),
      ...(i.state === "complete" && { automaticReports: reportsOf(i.server, i.repositoryId) }),
    });
    const REFUSED: Record<ProvisioningRefused["code"], ErrorCode> = {
      not_creator: "forbidden", name_pending: "provisioning_pending", quota_exceeded: "quota_exceeded", stopped: "busy",
      not_found: "not_found", not_pending: "bad_request", disabled: "forbidden", active: "busy",
    };

    app.post("/api/servers/:server/repositories", async (req, reply) => {
      const { server } = params(req);
      const viewer = viewerOf(req);
      const principal = principalOf(req);
      // Concealment first, before the body is read: a server the person can neither read nor create on is missing.
      const creatable = access.createServers(viewer);
      if (access.serverKey(server) === undefined || (!creatable.has(server) && !access.visibleServers(viewer)?.has(server))) throw NO_SERVER();
      if (!creatable.has(server) || !provisioner) throw new HttpError("forbidden", "you may not create repositories on this server; ask a LoreHub administrator");
      const b = req.body;
      if (typeof b !== "object" || b === null || Array.isArray(b) || !Object.keys(b).every(k => k === "name" || k === "description")) {
        throw new HttpError("bad_request", "send { name, description? }");
      }
      const { name, description = "" } = b as { name?: unknown; description?: unknown };
      if (!validRepositoryName(name)) {
        throw new HttpError("invalid_name", "a repository name is 1 to 100 letters, digits, '.', '_' or '-', starting with a letter or digit, and not 32 hexadecimal characters");
      }
      if (typeof description !== "string" || description.length > MAX_DESCRIPTION_LENGTH) throw new HttpError("bad_request", `the description must be text of at most ${MAX_DESCRIPTION_LENGTH} characters`);
      let intent: ProvisioningIntent;
      try {
        intent = await provisioner.request(principal, server, name, description);
      } catch (e) {
        if (e instanceof ProvisioningRefused) throw new HttpError(REFUSED[e.code], e.message, e.retryAfterMs === null ? null : Math.ceil(e.retryAfterMs / 1000));
        throw e;
      }
      switch (intent.state) {
        case "complete": {
          const body: CreatedRepository = {
            repository: { server, name: intent.listedName!, id: intent.repositoryId, access: "owner" }, automaticReports: reportsOf(intent.server, intent.repositoryId),
          };
          return reply.code(201).send(body);
        }
        case "pending": {
          const body: ProvisioningAnswer = { provisioning: summaryOf(intent) };
          return reply.code(202).send(body);
        }
        case "failed":
          if (intent.failure === "name_taken") throw new HttpError("name_taken", "this server already has a repository with this name");
          if (intent.failure === "invalid_name") throw new HttpError("invalid_name", "Lore refused this repository name");
          throw new HttpError("lore_error", "Lore did not create the repository; ask a LoreHub administrator");
        default:
          throw new HttpError("lore_error", "the request was ended by a LoreHub administrator");
      }
    });

    app.get("/api/provisioning", async (req): Promise<ProvisioningList> => ({
      provisioning: provisioner ? provisioner.intentsOf(principalOf(req), 20).map(summaryOf) : [],
    }));

    app.get("/api/provisioning/:id", async (req): Promise<ProvisioningAnswer> => {
      const { id } = req.params as { id: string };
      const intent = provisioner && REPOSITORY_ID.test(id) ? provisioner.intentOf(principalOf(req), id) : null;
      if (!intent) throw new HttpError("not_found", "no such repository request");
      return { provisioning: summaryOf(intent) };
    });
  }

  app.get("/api/repos/:server/:repo", async (req): Promise<RepositoryDetail> => {
    const { server, repo } = params(req);
    const guard = authorize(req, server);
    const detail = await browser.repository(server, repo, guard);
    return answered(guard, detail.id, detail);
  });

  app.get("/api/repos/:server/:repo/branches", async (req): Promise<BranchList> => {
    const { server, repo } = params(req);
    const guard = authorize(req, server);
    const list = await browser.branches(server, repo, guard);
    return answered(guard, list.repositoryId, list);
  });

  app.get("/api/repos/:server/:repo/resolve", async (req): Promise<ResolvedBranch | ResolvedRevision> => {
    const { server, repo } = params(req);
    const short = optionalString(query(req).revision, "revision");
    if (short !== undefined) {
      if (query(req).branch !== undefined) throw new HttpError("bad_request", "resolve either a branch or a revision");
      const guard = authorize(req, server);
      const found = await browser.resolveRevision(server, repo, short, guard);
      return answered(guard, found.repositoryId, found);
    }
    const branch = stringParam(query(req).branch, "branch");
    const guard = authorize(req, server);
    const resolved = await browser.resolveBranch(server, repo, branch, guard);
    return answered(guard, resolved.repositoryId, resolved);
  });

  app.get("/api/repos/:server/:repo/history/:rev", async (req): Promise<HistoryPage> => {
    const rev = hashParam(params(req).rev, "revision");
    const cursorValue = optionalString(query(req).cursor, "cursor");
    const cursor = cursorValue === undefined ? null : hashParam(cursorValue, "cursor");
    const limit = limitQuery(query(req).limit);
    const { server, repo } = params(req);
    const guard = authorize(req, server);
    const page = await browser.history(server, repo, rev, { cursor, limit, newer: true }, guard);
    return answered(guard, page.repositoryId, page);
  });

  // What the merges of that line brought in (issue #79): a request of its own, so the list never waits for it.
  app.get("/api/repos/:server/:repo/merges/:rev", async (req): Promise<MergesPage> => {
    const rev = hashParam(params(req).rev, "revision");
    const limit = limitQuery(query(req).limit);
    const commits = optionalString(query(req).commits, "commits");
    if (commits !== undefined && !/^\d{1,3}$/.test(commits)) throw new HttpError("bad_request", "commits must be a whole number");
    const { server, repo } = params(req);
    const guard = authorize(req, server);
    const page = await browser.merges(server, repo, rev, { limit, ...(commits !== undefined && { commits: Number(commits) }) }, guard);
    return answered(guard, page.repositoryId, page);
  });

  app.get("/api/repos/:server/:repo/file-history/:rev", async (req): Promise<FileHistoryPage> => {
    const rev = hashParam(params(req).rev, "revision");
    const path = pathQuery(query(req).path, false);
    const limit = limitQuery(query(req).limit);
    const { server, repo } = params(req);
    const guard = authorize(req, server);
    const page = await browser.fileHistory(server, repo, rev, path, { limit }, guard);
    return answered(guard, page.repositoryId, page);
  });

  app.get("/api/repos/:server/:repo/revisions/:rev", async (req): Promise<RevisionDetail> => {
    const rev = hashParam(params(req).rev, "revision");
    const { server, repo } = params(req);
    const guard = authorize(req, server);
    const detail = await browser.revision(server, repo, rev, guard);
    return answered(guard, detail.repositoryId, detail);
  });

  const reports = options.reports ?? null;
  if (reports) {
    app.get("/api/repos/:server/:repo/revisions/:rev/report", async (req, reply) => {
      const rev = hashParam(params(req).rev, "revision");
      const { server, repo } = params(req);
      const viewer = viewerOf(req);
      const readable = access.readableIds(viewer, server);
      if (readable !== null && readable.size === 0) throw NO_SERVER();
      // Authorized by the id the lookup itself resolved, before the report store or its cache is read.
      const { body } = await reports.lookup(server, repo, rev, repositoryId => {
        if (!access.canRead(viewer, server, repositoryId)) throw NO_REPOSITORY();
      });
      return reply.type("application/json; charset=utf-8").send(body); // already serialized, within its byte budget
    });

    // Graph views (docs/report-api.md, "Graph views"): the same lookup and authorization as the report,
    // answered only from the report of the generation the page holds. Read only; no asset is parsed.
    const graphRoute = async (req: FastifyRequest, reply: FastifyReply, graph: string | null) => {
      const rev = hashParam(params(req).rev, "revision");
      const generation = stringParam(query(req).generation, "generation");
      if (!GENERATION.test(generation)) throw new HttpError("bad_request", "generation must be the report's 32-character lower-case hex generation");
      const entryText = stringParam(query(req).entry, "entry");
      if (!/^(0|[1-9]\d{0,6})$/.test(entryText)) throw new HttpError("bad_request", "entry must be a file entry's index, a non-negative integer");
      if (graph !== null && !GRAPH_ID.test(graph)) throw new HttpError("bad_request", "graphId must be a graph GUID (four groups of 8 upper-case hex digits)");
      const { server, repo } = params(req);
      const viewer = viewerOf(req);
      const readable = access.readableIds(viewer, server);
      if (readable !== null && readable.size === 0) throw NO_SERVER();
      const answer = await reports.graph(server, repo, rev, { generation, entry: Number(entryText), graph }, repositoryId => {
        if (!access.canRead(viewer, server, repositoryId)) throw NO_REPOSITORY();
      });
      switch (answer.kind) {
        case "body": return reply.type("application/json; charset=utf-8").send(answer.body); // serialized within its byte budget
        case "report_missing": throw new HttpError("report_missing", "no stored report for this revision");
        case "report_invalid": throw new HttpError("report_invalid", "the stored report can't be used", null, answer.reason);
        case "report_replaced": throw new HttpError("report_replaced", "the report was replaced; load the report again");
        case "graph_missing": throw new HttpError("graph_view_missing", "no graph view was stored for this", null, answer.reason);
        case "too_large": throw new HttpError("too_large", "the graph view is larger than this server's response limit", null, "too_large_to_show");
      }
    };
    app.get("/api/repos/:server/:repo/revisions/:rev/report/graphs", (req, reply) => graphRoute(req, reply, null));
    app.get("/api/repos/:server/:repo/revisions/:rev/report/graphs/:graphId", (req, reply) => graphRoute(req, reply, stringParam((req.params as { graphId?: unknown }).graphId, "graphId")));
  }

  /**
   * The repository of a request that carries its id (`?repositoryId=`), once the person may read it.
   * The name in the path is not looked up: the id is what the page has reconciled.
   */
  const known = new Set(servers.map(s => s.id));
  const repositoryOf = (req: FastifyRequest): { server: string; repositoryId: string } => {
    const { server } = params(req);
    const repositoryId = stringParam(query(req).repositoryId, "repositoryId");
    if (!REPOSITORY_ID.test(repositoryId)) throw new HttpError("bad_request", "repositoryId must be a 32-character lower-case hex repository id");
    if (!known.has(server)) throw NO_SERVER();
    const viewer = viewerOf(req);
    const readable = access.readableIds(viewer, server);
    if (readable !== null && readable.size === 0) throw NO_SERVER();
    if (!access.canRead(viewer, server, repositoryId)) throw NO_REPOSITORY();
    return { server, repositoryId };
  };

  const processingStatus = options.processingStatus ?? null;
  if (processingStatus) {
    app.get("/api/repos/:server/:repo/revisions/:rev/processing", async (req): Promise<ProcessingLookup> => {
      const rev = hashParam(params(req).rev, "revision");
      const { server, repositoryId } = repositoryOf(req);
      return { repositoryId, revision: rev, processing: processingStatus(server, repositoryId, rev) };
    });
  }

  app.get("/api/repos/:server/:repo/tree/:rev", async (req): Promise<TreeListing> => {
    const rev = hashParam(params(req).rev, "revision");
    const path = pathQuery(query(req).path, true);
    const { server, repo } = params(req);
    const guard = authorize(req, server);
    const listing = await browser.tree(server, repo, rev, path, guard);
    return answered(guard, listing.repositoryId, listing);
  });

  app.get("/api/repos/:server/:repo/blob/:rev", async (req, reply) => {
    const rev = hashParam(params(req).rev, "revision");
    const path = pathQuery(query(req).path, false);
    const { server, repo } = params(req);
    const guard = authorize(req, server);
    const read = await browser.blob(server, repo, rev, path, guard);
    const blob = answered(guard, read.repositoryId, read);
    return asAttachment(reply, path, blob.repositoryId).send(Buffer.from(blob.bytes.buffer, blob.bytes.byteOffset, blob.bytes.byteLength));
  });

  // Large files are sent from disk as they are read. The stream is always closed: read to its end,
  // or destroyed when the reader goes away, stalls or is refused.
  const sending = new Set<Readable>();
  let closing = false;
  // Without this, one slow reader would hold up a shutdown until it has the whole file.
  app.addHook("preClose", async () => { closing = true; for (const stream of sending) stream.destroy(); });
  /** Ties an open file to the request it is the answer to. `allowed` may still refuse it. */
  const sendTo = (req: FastifyRequest, stream: Readable, allowed: () => void): Readable => {
    sending.add(stream);
    stream.once("close", () => sending.delete(stream));
    try {
      allowed();
      if (closing) throw new HttpError("busy", "LoreHub is shutting down");
    } catch (e) {
      stream.destroy();
      throw e;
    }
    // The request's connection, not the answer's: an answer that waits behind another one on the same
    // connection (HTTP/1.1 pipelining) has none yet, and never hears that it closed. Nobody listens
    // for the timeout, so Node ends the connection. (Fastify's inject has no real socket.)
    const { socket } = req.raw;
    if (socket instanceof Socket) {
      const left = () => { stream.destroy(); };
      if (socket.destroyed) left();
      else {
        socket.setTimeout(options.downloadIdleMs ?? DOWNLOAD_IDLE_MS);
        socket.once("close", left);
        stream.once("close", () => socket.off("close", left));
      }
    }
    return stream;
  };

  // Files too large for /blob (LoreBrowser.download).
  app.get("/api/repos/:server/:repo/download/:rev", { exposeHeadRoute: false /* it would write the whole file to say its size */ }, async (req, reply) => {
    const rev = hashParam(params(req).rev, "revision");
    const path = pathQuery(query(req).path, false);
    const { server, repo } = params(req);
    const guard = authorize(req, server);
    const { repositoryId, size, stream } = await browser.download(server, repo, rev, path, guard);
    const sent = sendTo(req, stream, () => answered(guard, repositoryId, null));
    return asAttachment(reply, path, repositoryId).header("content-length", size).send(sent);
  });

  // ---------------------------------------------------------------- game builds (docs/builds.md, "Builds in the browser")

  const buildPages = (): BuildPages | null => options.builds?.() ?? null;
  const refOf = ({ server, repositoryId }: { server: string; repositoryId: string }): BuildRepositoryRef => ({ serverId: server, server: access.serverKey(server)!, repositoryId });
  const owns = (req: FastifyRequest, server: string, repositoryId: string) => access.readableAccess(viewerOf(req), server)?.get(repositoryId) === "owner";
  /** The builds and the build a request names. While builds are off there is none. */
  const named = (req: FastifyRequest) => {
    const pages = buildPages(), { build } = req.params as { build: string };
    if (!pages || !BUILD_ID.test(build)) throw noBuild();
    return { pages, build };
  };

  app.get("/api/repos/:server/:repo/revisions/:rev/builds", async (req): Promise<RevisionBuilds> => {
    const revision = hashParam(params(req).rev, "revision");
    const { server, repositoryId } = repositoryOf(req), pages = buildPages();
    if (!pages) return { repositoryId, revision, downloads: false, canManage: false, targets: [] };
    return pages.revision(refOf({ server, repositoryId }), revision, owns(req, server, repositoryId));
  });

  app.get("/api/repos/:server/:repo/builds", async (req): Promise<RepositoryBuilds> => {
    const before = optionalString(query(req).before, "before");
    if (before !== undefined && !BUILD_ID.test(before)) throw new HttpError("bad_request", "before must be a build's id");
    const { server, repositoryId } = repositoryOf(req), pages = buildPages();
    if (!pages) return { repositoryId, downloads: false, canManage: false, setup: null, kept: { packagesPerTarget: 0, packageBytes: 0, logs: 0 }, targets: [], builds: [], next: null };
    return pages.repository(refOf({ server, repositoryId }), before, owns(req, server, repositoryId));
  });

  app.get("/api/repos/:server/:repo/builds/:build/changes", async (req): Promise<BuildChanges> => {
    const of = refOf(repositoryOf(req)), { pages, build } = named(req);
    const viewer = viewerOf(req);
    // Lore is asked by name: only for the repository of the build, and while the person may read it.
    return pages.changes(of, params(req).repo, build, id => {
      if (id !== of.repositoryId || !access.canRead(viewer, of.serverId, id)) throw NO_REPOSITORY();
    });
  });

  app.get("/api/repos/:server/:repo/builds/:build/log", async (req, reply) => {
    const of = refOf(repositoryOf(req)), { pages, build } = named(req);
    const log = await pages.log(of, build);
    // What a project's own code printed: shown as text, never interpreted.
    return reply.header("content-security-policy", "default-src 'none'; sandbox").header("content-disposition", `inline; filename="build-${build}.log"`)
      .header(REPOSITORY_ID_HEADER, of.repositoryId).type("text/plain; charset=utf-8").send(log);
  });

  app.get("/api/repos/:server/:repo/builds/:build/package", { exposeHeadRoute: false }, async (req, reply) => {
    const of = refOf(repositoryOf(req)), { pages, build } = named(req);
    const { name, bytes, stream } = await pages.package(of, build);
    const sent = sendTo(req, stream, () => { if (!access.canRead(viewerOf(req), of.serverId, of.repositoryId)) throw NO_REPOSITORY(); });
    req.log.info({ build, repositoryId: of.repositoryId, bytes, ...actorOf(req) }, "sending a build's package");
    return asAttachment(reply, name, of.repositoryId).header("content-length", bytes).send(sent);
  });

  if (access.mode === "cloudflare-access") {
    const path = "/api/servers/:server/repositories/:id/builds";
    /** The repository, which the person must own. `stillOwner` asks again: starting a build awaits Lore in between. */
    const owned = (req: FastifyRequest) => {
      const { server, repository: { repositoryId } } = ownerTarget(req);
      const stillOwner = () => {
        if (!owns(req, server, repositoryId)) throw access.visibleServers(viewerOf(req))?.has(server) ? NO_REPOSITORY() : NO_SERVER();
      };
      stillOwner();
      return { of: refOf({ server, repositoryId }), stillOwner };
    };
    const changed = (req: FastifyRequest, of: BuildRepositoryRef, change: BuildChange, message: string): BuildChange => {
      req.log.info({ ...actorOf(req), server: of.server, repositoryId: of.repositoryId, build: change.build.id, revision: change.build.revision, created: change.created }, message);
      return change;
    };

    app.post(path, async (req, reply) => {
      const { of, stillOwner } = owned(req), pages = buildPages();
      if (!pages) throw noBuild();
      const b = req.body;
      if (typeof b !== "object" || b === null || Array.isArray(b) || !Object.keys(b).every(k => k === "target" || k === "revision")) throw new HttpError("bad_request", "send { target, revision? }");
      const { target, revision } = b as { target?: unknown; revision?: unknown };
      if (typeof target !== "string" || !BUILD_ID.test(target)) throw new HttpError("bad_request", "target must be a build target's id");
      const change = await pages.start(of, target, revision === undefined ? undefined : hashParam(revision, "revision"), stillOwner);
      return reply.code(change.created ? 201 : 200).send(changed(req, of, change, "an owner started a build"));
    });

    app.post(`${path}/:build/retry`, async (req, reply) => {
      const { of, stillOwner } = owned(req), { pages, build } = named(req);
      const change = await pages.retry(of, build, stillOwner);
      return reply.code(change.created ? 201 : 200).send(changed(req, of, change, "an owner retried a build"));
    });

    app.post(`${path}/:build/cancel`, async (req): Promise<BuildChange> => {
      const { of } = owned(req), { pages, build } = named(req);
      return changed(req, of, pages.cancel(of, build), "an owner cancelled a build");
    });

    /** What an owner sends of a target. Anything else, such as a branch, a time limit or a command, is refused by its name. */
    const settingsOf = (req: FastifyRequest, more: readonly string[] = []): TargetSettings & { platform?: unknown } => {
      const b = req.body, allowed = ["version", "engineVersion", "projectDir", "preset", ...more];
      if (typeof b !== "object" || b === null || Array.isArray(b)) throw new HttpError("bad_request", "send a JSON object");
      for (const key of Object.keys(b)) if (!allowed.includes(key)) throw new HttpError("bad_request", `owners can't set "${key.slice(0, 40)}"; send ${allowed.join(", ")}`);
      const settings = b as unknown as TargetSettings;
      if (typeof settings.version !== "string") throw new HttpError("bad_request", "version must be the one of the setup these settings were made from");
      return settings;
    };
    const targets = "/api/servers/:server/repositories/:id/build-targets";
    const configured = (req: FastifyRequest, of: BuildRepositoryRef, change: BuildTargetChange): BuildTargetChange => {
      req.log.info({ ...actorOf(req), server: of.server, repositoryId: of.repositoryId, target: change.target }, change.created ? "an owner added a build target" : "an owner changed a build target");
      return change;
    };

    app.post(targets, async (req, reply) => {
      const { of, stillOwner } = owned(req), pages = buildPages();
      if (!pages) throw noBuild();
      const settings = settingsOf(req, ["platform"]);
      return reply.code(201).send(configured(req, of, await pages.configure(of, { platform: settings.platform }, settings, stillOwner)));
    });

    app.post(`${targets}/:target`, async (req): Promise<BuildTargetChange> => {
      const { of, stillOwner } = owned(req), pages = buildPages(), { target } = req.params as { target: string };
      if (!pages || !BUILD_ID.test(target)) throw noBuild();
      return configured(req, of, await pages.configure(of, { id: target }, settingsOf(req), stillOwner));
    });
  }

  // ---------------------------------------------------------------- read-only MCP (docs/mcp.md)

  if (mcp !== null) {
    const adapter = mcp;
    /** The request headers the MCP handler needs; the identity header and cookies are never passed on. */
    const MCP_HEADERS = ["accept", "content-type", "mcp-protocol-version", "mcp-session-id", "last-event-id", "origin"];
    app.route({
      method: ["GET", "POST", "DELETE"], url: MCP_PATH, bodyLimit: 64 * 1024,
      handler: async (req, reply) => {
        const viewer = viewerOf(req);
        const headers = new Headers();
        for (const name of MCP_HEADERS) {
          const value = req.headers[name];
          if (typeof value === "string") headers.set(name, value);
        }
        const request = new Request(`http://${req.headers.host}${MCP_PATH}`, {
          method: req.method, headers, ...(req.method === "POST" && { body: JSON.stringify(req.body) }),
        });
        const response = await adapter.handle(request, req.method === "POST" ? req.body : undefined, {
          viewer, log: (fields, message) => req.log.info({ ...fields, principal: viewer.kind === "principal" ? viewer.principal.subject : "development" }, message),
        });
        reply.code(response.status);
        response.headers.forEach((value, name) => {
          if (name !== "content-length" && name !== "cache-control") reply.header(name, value);
        });
        return reply.send(Buffer.from(await response.arrayBuffer()));
      },
    });
    app.addHook("onClose", async () => { await adapter.close(); });
  }

  return app;
}
