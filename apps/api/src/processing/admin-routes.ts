/**
 * The admin listener (sections 12, 13.4): `/admin/v1/*` only, loopback only, the admin token
 * from `<dataDir>/admin.token`. The admin CLI talks to it; nothing else changes the job store.
 *
 * Enqueue resolves the repository's id and the revision's first parent through the API's own
 * browser (a fresh listing, as the report lookup does), so a job's key is what the browser sees.
 *
 * Access (item 4, D031; docs/access-control.md): `/admin/v1/access` lists principals, grants and
 * community repositories; grant, revoke and community take a configured server id and a
 * repository name (resolved to its id by a fresh listing) or id, and a principal by subject
 * (issuer: the configured team domain unless given) or by the email it last signed in with.
 * Only the admin token reaches these: no human identity token is accepted on this listener.
 *
 * Ownership (self-service S1; design section 4.8): grant takes a `role` (read by default; the
 * upsert never lowers an owner); demote makes an owner a reader; revoke and demote refuse to
 * remove a repository's last owner (409 last_owner) unless revoke says `orphan`; transfer makes
 * `to` an owner and, with `from`, removes `from`'s ownership in the same transaction; unassigned
 * lists a server's repositories without an owner. Each change is one job store transaction on
 * the repository id the request resolved.
 *
 * Creation (self-service S2; docs/repository-provisioning.md): `access/creators` lists, allows and
 * denies who may create repositories on a server (denying keeps already-admitted intents pending
 * and lists them); `provisioning` lists the creation intents, retries a pending one of an enabled
 * server (409 provisioning_not_pending, provisioning_disabled) and abandons a pending one without
 * an attempt in flight (409 provisioning_active). `access/stale` lists grants and community marks
 * on repository ids a fresh listing no longer shows (deleted, or not yet listed): Lore 0.15.0 lets
 * a deleted id be created again, so such a grant would apply to whatever is created under it.
 *
 * Discovery enrollments (self-service S3; docs/discovery.md, "Enrolled repositories"):
 * `discovery/enrollments` lists every decision; `discovery/enroll` enrolls a repository id a
 * fresh listing shows now, within the target limit shared with the configured targets (409
 * discovery_full, nothing written; 409 discovery_off without automatic discovery);
 * `discovery/unenroll` records the administrator's decision to stop (any id, listed or not, also
 * with discovery off), which automatic enrollment never overrides. Each is one job store
 * transaction; the next pass follows it, without a restart. `access/stale` also lists enrollments
 * of ids the listing no longer shows.
 *
 * Game builds (docs/builds.md): `builds*`, in builds/admin-routes.ts. A runner registered with
 * `kind: "builds"` is a builder: its token opens the builder listener only.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fastify, type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import { JOB_STATES, InvalidTransitionError, UnknownJobError, isJobState, type Job, type JobKey, type StoreEvent } from "@lorehub/jobs";
import { ENROLLMENT_STATES, GRANT_ROLES, GrantError, PROVISIONING_STATES, RUNNER_KINDS, RUNNER_NAME, RunnerExistsError, type DiscoveryEnrollment, type EnrollmentState, type GrantRole, type ProvisioningIntent, type ProvisioningState, type RunnerKind } from "@lorehub/jobs-sqlite";
import { BrowseError } from "@lorehub/lore-client";
import { PROCESSOR_VERSION } from "@lorehub/report-store";
import type { Access } from "../access.ts";
import { registerBuildAdmin, registerBuildsOff } from "../builds/admin-routes.ts";
import type { BuildDiscovery } from "../builds/discovery.ts";
import { BuildRefused, type Builds } from "../builds/service.ts";
import { ProvisioningRefused, type Provisioner } from "../provisioning.ts";
import type { RepositoryBrowser } from "../server.ts";
import { PROCESSING_TIMEOUTS, SAFE_SERIALIZERS, bearer, checkLoopback, refuse, serverFactory, type ListenerTimeouts } from "./listeners.ts";
import { jobView, replyOf, type Processing } from "./processing.ts";
import type { Discovery } from "./discovery.ts";
import type { SupervisorStats } from "./supervisor.ts";

export const MAX_ADMIN_BODY_BYTES = 4096;
const JOB_ID = /^[1-9][0-9]{0,15}$/;
const REVISION = /^[0-9a-f]{64}$/;
const REPOSITORY_ID = /^[0-9a-f]{32}$/;
const SERVER_KEY = /^[0-9a-f]{16}$/;

export interface AdminListenerOptions {
  port: number;
  /** Resolves repositories and revisions for enqueue (the API's LoreBrowser). */
  browser: Pick<RepositoryBrowser, "repositories" | "repository" | "resolveBranch" | "revision" | "stats">;
  logger?: FastifyServerOptions["logger"];
  timeouts?: ListenerTimeouts;
  /**
   * Stage 5: the supervised runner's statistics (profile A), when the API supervises one; null
   * until it has been created. Without it, `status` reports `supervisedRunner: null`.
   */
  supervisedRunner?: (() => SupervisorStats | null) | null;
  /** The supervised runner's record name (shown before the supervisor exists). */
  supervisedRunnerName?: string;
  /** Stage 7a: automatic discovery, when configured (its status; S3: its shared limit for enrollments). */
  discovery?: Pick<Discovery, "status" | "capacity" | "followedByConfiguration"> | null;
  /** Item 4: the browser listener's access mode, for the access endpoints (issuer default, community). */
  access?: Pick<Access, "mode" | "issuer" | "community"> | null;
  /** Self-service S2: repository creation (its intents, retry and abandon). */
  provisioner?: Provisioner | null;
  /** Game builds, when the configuration turns them on, and the discovery of automatic ones. */
  builds?: { service: Builds; discovery: BuildDiscovery } | null;
}

/**
 * What `status` says of the supervised runner (stage 5). `condition` sums up whether it works:
 * `running`; `starting`; `restarting` (exited, waiting for its backoff); `stopping`; `stopped`
 * (the API is stopping it or stopped it); `held` (it is not restarted: an operator must act, see
 * `held` for why, and docs/runner.md). `operational` is true only while `running`.
 */
export function supervisedRunnerHealth(name: string, stats: SupervisorStats | null) {
  if (!stats) return { name, condition: "starting" as const, operational: false, state: null, pid: null, starts: 0, lastExit: null, held: null };
  const condition = stats.held !== null ? "held" as const : stats.state;
  return {
    name: stats.name, condition, operational: condition === "running",
    state: stats.state, pid: stats.pid, starts: stats.starts, lastExit: stats.lastExit, held: stats.held,
  };
}

class AdminError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const BROWSE_STATUS: Record<string, number> = {
  bad_request: 400, unknown_server: 404, repository_not_found: 404, revision_not_found: 404, busy: 503, timeout: 504,
};

export function buildAdminListener(processing: Processing, options: AdminListenerOptions): FastifyInstance {
  const app = fastify({
    logger: options.logger === undefined || options.logger === false ? false : { ...(options.logger as object), serializers: SAFE_SERIALIZERS },
    trustProxy: false,
    bodyLimit: MAX_ADMIN_BODY_BYTES,
    maxParamLength: 64,
    serverFactory: serverFactory(options.timeouts ?? PROCESSING_TIMEOUTS),
  });

  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "no-store");
    if (checkLoopback(req, reply, options.port)) return reply;
    if (req.is404) return refuse(reply, 404, "not_found", "no such admin endpoint", { close: true });
    const token = bearer(req);
    if (token === null || !processing.isAdminToken(token)) return refuse(reply, 401, "unauthorized", "the admin token is required", { close: true });
    if (req.method === "POST" && req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0") {
      const type = (req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
      if (type !== "application/json") return refuse(reply, 400, "bad_request", "this endpoint takes a JSON body", { close: true });
    }
  });

  app.setNotFoundHandler((_req, reply) => refuse(reply, 404, "not_found", "no such admin endpoint"));

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof AdminError) return refuse(reply, error.status, error.code, error.message);
    if (error instanceof UnknownJobError) return refuse(reply, 404, "job_not_found", "no such job");
    if (error instanceof RunnerExistsError) return refuse(reply, 409, "runner_exists", error.message);
    if (error instanceof GrantError) return refuse(reply, error.code === "grant_not_found" || error.code === "principal_not_found" ? 404 : 409, error.code, error.message);
    if (error instanceof BrowseError) return refuse(reply, BROWSE_STATUS[error.code] ?? 502, error.code, error.message);
    if (error instanceof BuildRefused) return refuse(reply, error.status, error.code, error.message);
    if (error instanceof InvalidTransitionError) return refuse(reply, 409, "invalid_transition", error.message);
    if (error instanceof ProvisioningRefused) {
      const [status, code] = PROVISIONING_REFUSED[error.code] ?? [409, error.code];
      return refuse(reply, status, code, error.message);
    }
    if (error instanceof TypeError && /runner|server|repositor|name/.test(error.message)) return refuse(reply, 400, "bad_request", error.message);
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 413) return refuse(reply, 413, "too_large", "the request body is too large", { close: true });
    if (status && status >= 400 && status < 500) return refuse(reply, 400, "bad_request", "malformed request");
    req.log.error({ error: (error as Error).message }, "unexpected error");
    return refuse(reply, 500, "internal_error", "unexpected server error");
  });

  const id = (req: FastifyRequest) => {
    const v = (req.params as { id?: string }).id;
    if (typeof v !== "string" || !JOB_ID.test(v)) throw new AdminError(400, "bad_request", "not a job id");
    return v;
  };
  const view = (job: Job) => jobView(job, processing.repositoryNameOf(job.id));
  const answer = (reply: FastifyReply, result: { answer: ReturnType<typeof replyOf> | null; job: Job }) => {
    const r = result.answer ?? { status: 200, body: {} };
    if (r.retryAfter !== undefined) reply.header("retry-after", String(r.retryAfter));
    return reply.code(r.status).type("application/json; charset=utf-8").send({ ...r.body, job: view(result.job) });
  };
  const apply = (reply: FastifyReply, jobId: string, event: StoreEvent) => {
    const result = processing.jobs.apply(jobId, event);
    if (result.changed && result.job.state === "queued") processing.notifyClaimable();
    return answer(reply, { answer: result.answer && replyOf(result.answer), job: result.job });
  };

  // ---------------------------------------------------------------- jobs

  app.post("/admin/v1/jobs", async (req, reply) => {
    const body = req.body;
    if (!isObject(body) || typeof body.server !== "string" || typeof body.repository !== "string" || body.repository === "" || body.repository.length > 255
      || typeof body.revision !== "string" || !REVISION.test(body.revision)) {
      throw new AdminError(400, "bad_request", "enqueue needs { server, repository, revision } (a configured server id, a repository name, a full revision hash)");
    }
    const serverKey = processing.serverKeyOf(body.server);
    if (!serverKey) throw new AdminError(404, "unknown_server", "unknown server");
    const named = (await options.browser.repositories(body.server)).filter(r => r.name === body.repository);
    if (named.length === 0) throw new AdminError(404, "repository_not_found", "repository not found");
    if (named.length > 1) throw new AdminError(502, "lore_error", "the server lists more than one repository with this name");
    const repositoryId = named[0]!.id;
    const detail = await options.browser.revision(body.server, body.repository, body.revision);
    if (detail.repositoryId !== repositoryId || !REPOSITORY_ID.test(repositoryId)) throw new AdminError(409, "identity_changed", "the repository changed while the job was being enqueued; try again");
    const key: JobKey = {
      server: serverKey, repositoryId, revision: body.revision,
      baseline: detail.base === null ? "root" : `first-parent:${detail.base}`, processorVersion: PROCESSOR_VERSION,
    };
    const result = processing.jobs.enqueue(key, { repositoryName: body.repository });
    if (result.created) processing.notifyClaimable();
    return answer(reply, { answer: replyOf(result.answer), job: result.job });
  });

  app.get("/admin/v1/jobs", async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    if (q.state !== undefined && (typeof q.state !== "string" || !isJobState(q.state))) throw new AdminError(400, "bad_request", `state must be one of ${JOB_STATES.join(", ")}`);
    const limit = q.limit === undefined ? 100 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new AdminError(400, "bad_request", "limit must be an integer from 1 to 1000");
    const jobs = processing.jobs.list().filter(j => q.state === undefined || j.state === q.state);
    return reply.send({ total: jobs.length, jobs: jobs.slice(-limit).map(view) });
  });

  app.get("/admin/v1/jobs/:id", async (req, reply) => {
    const job = processing.jobs.get(id(req));
    if (!job) throw new AdminError(404, "job_not_found", "no such job");
    return reply.send({ job: view(job), attempts: processing.jobs.attempts(job.id), history: processing.jobs.history(job.id) });
  });

  app.post("/admin/v1/jobs/:id/cancel", async (req, reply) => apply(reply, id(req), { kind: "cancel" }));
  app.post("/admin/v1/jobs/:id/retry", async (req, reply) => apply(reply, id(req), { kind: "retry" }));

  app.post("/admin/v1/jobs/:id/replace", async (req, reply) => {
    const jobId = id(req);
    const job = processing.jobs.get(jobId);
    if (!job) throw new AdminError(404, "job_not_found", "no such job");
    // Replace exactly the report there now (section 10.2); an invalid one is never replaced automatically.
    const current = await processing.currentReport(job.key);
    if (current.kind === "invalid") {
      throw new AdminError(409, "report_invalid", "the key's report is unreadable or invalid; it is never replaced automatically (inspect it, then use the CLI with --replace or remove it)");
    }
    return apply(reply, jobId, { kind: "replace", currentGeneration: current.kind === "valid" ? current.generation : null });
  });

  // ---------------------------------------------------------------- status (sections 10.3, 10.5)

  app.get("/admin/v1/status", async (_req, reply) => {
    const jobs = processing.jobs.list();
    const counts = Object.fromEntries(JOB_STATES.map(s => [s, 0])) as Record<string, number>;
    for (const j of jobs) counts[j.state]!++;
    const publishingGenerations = new Map(jobs.filter(j => j.state === "publishing").map(j => [j.attempt!.generation, j.id]));
    const ownerOf = (generation: string | null) => (generation && publishingGenerations.get(generation)) ?? null;
    const scan = await processing.scan();
    let spoolFiles = 0, spoolBytes = 0;
    for (const name of readdirSync(processing.spoolDir)) {
      spoolFiles++;
      try {
        spoolBytes += statSync(join(processing.spoolDir, name)).size;
      } catch { /* removed meanwhile */ }
    }
    return reply.send({
      processorVersion: PROCESSOR_VERSION,
      jobs: counts,
      // ES-6: unfinished jobs of another processor version, which this version's runners never claim.
      otherProcessorVersionJobs: processing.otherVersionJobs(),
      blocked: jobs.filter(j => j.state === "failed" && (j.code === "recovery_blocked" || j.code === "store_conflict" || j.code === "store_error"))
        .map(j => ({ id: j.id, code: j.code })),
      lockLeft: jobs.filter(j => j.lockLeft !== null).map(j => ({ id: j.id, path: j.lockLeft })),
      stuckPublishing: [...processing.stuck],
      invalidReports: [...processing.invalidReports],
      lastReconciliation: processing.lastReconciliation,
      store: {
        root: processing.store.root,
        locks: scan.locks.map(l => ({ ...l, owner: ownerOf(l.generation) })),
        lockStaging: scan.lockStaging,
        temporaries: scan.temporaries.map(t => ({ ...t, owner: ownerOf(t.generation) })),
        work: scan.work,
        publisherRegistered: scan.publisher,
        truncated: scan.truncated,
      },
      spool: { files: spoolFiles, bytes: spoolBytes },
      supervisedRunner: options.supervisedRunner ? supervisedRunnerHealth(options.supervisedRunnerName ?? "supervised", options.supervisedRunner()) : null,
      discovery: options.discovery ? options.discovery.status() : null,
      provisioning: options.provisioner ? options.provisioner.status() : null,
      builds: options.builds ? { ...options.builds.service.status(), automatic: options.builds.discovery.status() } : null,
      // The browser's Lore activity (item 4, F079: no longer on the browser listener's health with sign-in).
      loreCalls: (({ running, queued, timedOutStillRunning }) => ({ running, queued, timedOutStillRunning }))(options.browser.stats()),
      ...processing.stats(),
    });
  });

  // ---------------------------------------------------------------- runners (section 12)

  app.post("/admin/v1/runners", async (req, reply) => {
    const body = req.body;
    if (!isObject(body) || typeof body.name !== "string" || !RUNNER_NAME.test(body.name) || !Array.isArray(body.servers) || body.servers.length === 0 || body.servers.length > 64
      || (body.repositories !== undefined && body.repositories !== null && (!Array.isArray(body.repositories) || body.repositories.length === 0 || body.repositories.length > 1000))) {
      throw new AdminError(400, "bad_request", "a runner needs { name, servers[, repositories][, kind] }");
    }
    const kind = body.kind ?? "reports";
    if (!RUNNER_KINDS.includes(kind as RunnerKind)) throw new AdminError(400, "bad_request", `a runner's kind must be ${RUNNER_KINDS.join(" or ")}`);
    const servers = body.servers.map(s => {
      if (typeof s !== "string") throw new AdminError(400, "bad_request", "servers are configured server ids or server keys");
      const key = processing.serverKeyOf(s) ?? (SERVER_KEY.test(s) ? s : null);
      if (!key) throw new AdminError(400, "bad_request", `unknown server: ${s}`);
      return key;
    });
    const repositories = Array.isArray(body.repositories) ? body.repositories : null;
    if (repositories && !repositories.every(r => typeof r === "string" && REPOSITORY_ID.test(r))) throw new AdminError(400, "bad_request", "repositories are repository ids (32 hex)");
    const { runner, token } = processing.addRunner({ name: body.name, kind: kind as RunnerKind, servers, repositories: repositories as string[] | null });
    // The token is shown once; only its hash is stored.
    return reply.code(201).send({ runner: { id: runner.id, name: runner.name, kind: runner.kind, servers: runner.servers, repositories: runner.repositories, createdAt: runner.createdAt }, token });
  });

  app.get("/admin/v1/runners", async (_req, reply) => reply.send({
    runners: processing.jobs.listRunners().map(r => ({ id: r.id, name: r.name, kind: r.kind, servers: r.servers, repositories: r.repositories, createdAt: r.createdAt, revokedAt: r.revokedAt })),
  }));

  app.post("/admin/v1/runners/:name/revoke", async (req, reply) => {
    const name = (req.params as { name?: string }).name;
    if (typeof name !== "string" || !RUNNER_NAME.test(name)) throw new AdminError(400, "bad_request", "not a runner name");
    const runner = processing.revokeRunner(name);
    if (!runner) throw new AdminError(404, "runner_not_found", "no such runner");
    return reply.send({ runner: { id: runner.id, name: runner.name, revokedAt: runner.revokedAt } });
  });

  // ---------------------------------------------------------------- access (item 4, D031)

  const accessMode = options.access ?? null;
  const textField = (body: Record<string, unknown>, name: string, max: number): string | undefined => {
    const v = body[name];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || v.length < 1 || v.length > max) throw new AdminError(400, "bad_request", `${name} must be a string of 1 to ${max} characters`);
    return v;
  };
  /** The principal a body names: by subject (and issuer), or by the email it last signed in with. */
  const principalOf = (body: unknown) => {
    if (!isObject(body)) throw new AdminError(400, "bad_request", "name the principal by { subject, issuer? } or { email }");
    const subject = textField(body, "subject", 255);
    const email = textField(body, "email", 320);
    const issuer = textField(body, "issuer", 255) ?? accessMode?.issuer ?? undefined;
    if ((subject === undefined) === (email === undefined)) throw new AdminError(400, "bad_request", "name the principal by subject or by email (one of them)");
    if (subject !== undefined) {
      if (issuer === undefined) throw new AdminError(400, "bad_request", "give the issuer: auth.mode is not cloudflare-access");
      return { issuer, subject };
    }
    const found = processing.jobs.principalsByEmail(email!).filter(p => issuer === undefined || p.issuer === issuer);
    if (found.length === 0) throw new AdminError(404, "principal_not_found", "nobody has signed in with this email yet: ask them to open LoreHub once, or grant by subject");
    if (found.length > 1) throw new AdminError(409, "principal_ambiguous", "more than one principal has signed in with this email: grant by subject");
    return { issuer: found[0]!.issuer, subject: found[0]!.subject };
  };
  /**
   * The repository a body names, as a server key and repository id: by name through a fresh
   * listing, or by id (`requireListed`: the id must be listed now, which a grant needs).
   */
  const repositoryOf = async (body: Record<string, unknown>, requireListed: boolean) => {
    if (typeof body.server !== "string") throw new AdminError(400, "bad_request", "server must be a configured server id");
    const server = processing.serverKeyOf(body.server);
    if (!server) throw new AdminError(404, "unknown_server", "unknown server");
    const name = textField(body, "repository", 255);
    const id = body.repositoryId;
    if ((name === undefined) === (id === undefined)) throw new AdminError(400, "bad_request", "name the repository by repository (its name) or by repositoryId (one of them)");
    if (id !== undefined && (typeof id !== "string" || !REPOSITORY_ID.test(id))) throw new AdminError(400, "bad_request", "repositoryId must be 32 hex");
    if (id !== undefined && !requireListed) return { server, repositoryId: id as string, repositoryName: null };
    const listed = (await options.browser.repositories(body.server)).filter(r => (name !== undefined ? r.name === name : r.id === id));
    if (listed.length === 0) throw new AdminError(404, "repository_not_found", "repository not found");
    if (listed.length > 1) throw new AdminError(502, "lore_error", "the server lists more than one repository with this name");
    if (!REPOSITORY_ID.test(listed[0]!.id)) throw new AdminError(502, "lore_error", "the server gave an unexpected repository id");
    return { server, repositoryId: listed[0]!.id, repositoryName: listed[0]!.name };
  };
  const body = (req: FastifyRequest) => {
    if (!isObject(req.body)) throw new AdminError(400, "bad_request", "this endpoint takes a JSON object");
    return req.body;
  };

  app.get("/admin/v1/access", async (_req, reply) => reply.send({
    mode: accessMode?.mode ?? null, issuer: accessMode?.issuer ?? null,
    community: { enabled: accessMode?.community ?? false, repositories: processing.jobs.communityRepositories() },
    principals: processing.jobs.principals(),
  }));

  const flag = (b: Record<string, unknown>, name: string): boolean => {
    if (b[name] === undefined) return false;
    if (typeof b[name] !== "boolean") throw new AdminError(400, "bad_request", `${name} must be true or false`);
    return b[name] as boolean;
  };

  app.post("/admin/v1/access/grant", async (req, reply) => {
    const b = body(req);
    const role = b.role ?? "read";
    if (!GRANT_ROLES.includes(role as GrantRole)) throw new AdminError(400, "bad_request", "role must be read or owner");
    const principal = principalOf(b);
    const repository = await repositoryOf(b, true);
    const result = processing.jobs.grantRepository(principal, { server: repository.server, repositoryId: repository.repositoryId, repositoryName: repository.repositoryName! }, role as GrantRole);
    req.log.info({ issuer: principal.issuer, subject: principal.subject, server: repository.server, repositoryId: repository.repositoryId, requested: role, role: result.role },
      "granted repository access");
    return reply.code(result.created ? 201 : 200).send({ granted: { principal, ...repository }, created: result.created, role: result.role });
  });

  app.post("/admin/v1/access/revoke", async (req, reply) => {
    const b = body(req);
    const orphan = flag(b, "orphan");
    const principal = principalOf(b);
    const repository = await repositoryOf(b, false);
    const result = processing.jobs.revokeGrant(principal, repository, { orphan });
    req.log.info({ issuer: principal.issuer, subject: principal.subject, server: repository.server, repositoryId: repository.repositoryId, role: result.role, orphaned: result.orphaned },
      result.orphaned ? "revoked the last owner: the repository is now unassigned" : "revoked repository access");
    if (result.role === null) throw new AdminError(404, "grant_not_found", "this principal has no grant on this repository");
    return reply.send({ revoked: { principal, ...repository }, role: result.role, orphaned: result.orphaned });
  });

  app.post("/admin/v1/access/demote", async (req, reply) => {
    const b = body(req);
    const principal = principalOf(b);
    const repository = await repositoryOf(b, false);
    const result = processing.jobs.demoteOwner(principal, repository);
    req.log.info({ issuer: principal.issuer, subject: principal.subject, server: repository.server, repositoryId: repository.repositoryId, changed: result.changed }, "demoted an owner to read");
    return reply.send({ demoted: { principal, ...repository }, changed: result.changed, role: "read" });
  });

  app.post("/admin/v1/access/transfer", async (req, reply) => {
    const b = body(req);
    const keepRead = flag(b, "keepRead");
    const to = principalOf(b.to);
    const from = b.from === undefined ? null : principalOf(b.from);
    if (keepRead && !from) throw new AdminError(400, "bad_request", "keepRead needs from");
    const repository = await repositoryOf(b, true);
    const result = processing.jobs.transferOwnership({ server: repository.server, repositoryId: repository.repositoryId, repositoryName: repository.repositoryName! }, to, from, { keepRead });
    req.log.info({ to, from, server: repository.server, repositoryId: repository.repositoryId, keepRead, changed: result.changed }, "transferred repository ownership");
    return reply.send({ transferred: { to, from, ...repository }, keepRead, changed: result.changed });
  });

  app.get("/admin/v1/access/unassigned", async (req, reply) => {
    const serverId = (req.query as { server?: unknown }).server;
    if (typeof serverId !== "string") throw new AdminError(400, "bad_request", "give ?server=<configured server id>");
    const server = processing.serverKeyOf(serverId);
    if (!server) throw new AdminError(404, "unknown_server", "unknown server");
    // A fresh listing first, then the owners: a repository assigned meanwhile is left out.
    const listed = await options.browser.repositories(serverId);
    const owned = processing.jobs.ownedRepositoryIds(server);
    const community = new Set(processing.jobs.communityRepositories().filter(r => r.server === server).map(r => r.repositoryId));
    const repositories = listed.filter(r => REPOSITORY_ID.test(r.id) && !owned.has(r.id)).map(r => {
      // S2: a LoreHub creation intent for this id is a hint (who asked, and how it ended); nothing is granted from it.
      const intent = processing.jobs.provisioningIntent(r.id);
      return {
        name: r.name, repositoryId: r.id, community: community.has(r.id),
        grants: processing.jobs.repositoryGrants({ server, repositoryId: r.id }),
        provisioning: intent && intent.server === server ? { requester: intent.requester, state: intent.state, failure: intent.failure, requestedAt: intent.requestedAt } : null,
      };
    });
    return reply.send({ server: serverId, serverKey: server, repositories });
  });

  app.post("/admin/v1/access/community", async (req, reply) => {
    const b = body(req);
    if (typeof b.enabled !== "boolean") throw new AdminError(400, "bad_request", "community needs { server, repository or repositoryId, enabled: true or false }");
    const repository = await repositoryOf(b, b.enabled);
    const changed = processing.jobs.setCommunityRepository({ server: repository.server, repositoryId: repository.repositoryId, repositoryName: repository.repositoryName ?? "(unlisted)" }, b.enabled);
    req.log.info({ server: repository.server, repositoryId: repository.repositoryId, enabled: b.enabled, changed }, "set community visibility");
    return reply.send({ community: { ...repository, enabled: b.enabled }, changed, visibilityEnabled: accessMode?.community ?? false });
  });

  app.get("/admin/v1/access/stale", async (req, reply) => {
    const serverId = (req.query as { server?: unknown }).server;
    if (typeof serverId !== "string") throw new AdminError(400, "bad_request", "give ?server=<configured server id>");
    const server = processing.serverKeyOf(serverId);
    if (!server) throw new AdminError(404, "unknown_server", "unknown server");
    // A fresh listing first: an id it does not show has no repository now (deleted, or a late creation not listed yet).
    const listed = new Set((await options.browser.repositories(serverId)).map(r => r.id));
    const grants = processing.jobs.principals().flatMap(p => p.grants.filter(g => g.server === server && !listed.has(g.repositoryId)).map(g => ({
      principal: { issuer: p.issuer, subject: p.subject, email: p.email }, repositoryId: g.repositoryId, repositoryName: g.repositoryName, role: g.role, grantedAt: g.at,
    })));
    const community = processing.jobs.communityRepositories().filter(r => r.server === server && !listed.has(r.repositoryId));
    // S3: enrollments too (an enrolled id that is not listed fails every discovery pass).
    const discovery = processing.jobs.discoveryEnrollments().filter(e => e.server === server && !listed.has(e.repositoryId) && e.state !== "unenrolled");
    return reply.send({ server: serverId, serverKey: server, grants, community, discovery });
  });

  // ---------------------------------------------------------------- creators and provisioning (self-service S2)

  const provisioner = options.provisioner ?? null;
  const serverIdOfKey = (key: string) => provisioner?.serverIdOf(key) ?? null;
  const enabled = (key: string) => { const id = serverIdOfKey(key); return id !== null && (provisioner?.enabled(id) ?? false); };

  const intentView = (i: ProvisioningIntent) => ({
    id: i.repositoryId, server: serverIdOfKey(i.server), serverKey: i.server, serverEnabled: enabled(i.server),
    name: i.name, listedName: i.listedName, requester: i.requester, state: i.state, failure: i.failure, creates: i.creates,
    requestedAt: i.requestedAt, updatedAt: i.updatedAt, nextAttemptAt: i.state === "pending" ? i.nextAttemptAt : null,
    active: provisioner?.isActive(i.repositoryId) ?? false,
    // S3: the repository's discovery enrollment (null: none decided).
    discovery: i.state === "complete" ? processing.jobs.discoveryEnrollment({ server: i.server, repositoryId: i.repositoryId })?.state ?? null : null,
  });
  const intentId = (req: FastifyRequest) => {
    const v = (req.params as { id?: string }).id;
    if (typeof v !== "string" || !REPOSITORY_ID.test(v)) throw new AdminError(400, "bad_request", "not a provisioning intent id (32 hex)");
    return v;
  };

  app.get("/admin/v1/access/creators", async (req, reply) => {
    const serverId = (req.query as { server?: unknown }).server;
    if (serverId !== undefined && typeof serverId !== "string") throw new AdminError(400, "bad_request", "server must be a configured server id");
    const key = serverId === undefined ? undefined : processing.serverKeyOf(serverId);
    if (serverId !== undefined && !key) throw new AdminError(404, "unknown_server", "unknown server");
    return reply.send({
      creators: processing.jobs.creators(key).map(c => ({ ...c, serverId: serverIdOfKey(c.server), provisioningEnabled: enabled(c.server) })),
    });
  });

  for (const action of ["allow", "deny"] as const) {
    app.post(`/admin/v1/access/creators/${action}`, async (req, reply) => {
      const b = body(req);
      if (typeof b.server !== "string") throw new AdminError(400, "bad_request", "server must be a configured server id");
      const server = processing.serverKeyOf(b.server);
      if (!server) throw new AdminError(404, "unknown_server", "unknown server");
      const principal = principalOf(b);
      if (action === "allow") {
        const result = processing.jobs.allowCreator(principal, server);
        req.log.info({ issuer: principal.issuer, subject: principal.subject, server, created: result.created }, "allowed a repository creator");
        return reply.code(result.created ? 201 : 200).send({ creator: { principal, server: b.server, serverKey: server }, created: result.created, provisioningEnabled: enabled(server) });
      }
      const result = processing.jobs.denyCreator(principal, server);
      req.log.info({ issuer: principal.issuer, subject: principal.subject, server, removed: result.removed, pending: result.pending.length }, "denied a repository creator");
      if (!result.removed) throw new AdminError(404, "creator_not_found", "this principal may not create on this server already");
      // Intents already admitted stay pending and are completed as usual; abandon them if they are unwanted.
      return reply.send({ denied: { principal, server: b.server, serverKey: server }, pendingIntents: result.pending.map(intentView) });
    });
  }

  app.get("/admin/v1/provisioning", async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    if (q.state !== undefined && !PROVISIONING_STATES.includes(q.state as ProvisioningState)) throw new AdminError(400, "bad_request", `state must be one of ${PROVISIONING_STATES.join(", ")}`);
    const limit = q.limit === undefined ? 100 : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new AdminError(400, "bad_request", "limit must be an integer from 1 to 1000");
    return reply.send({ intents: processing.jobs.provisioningIntents({ state: q.state as ProvisioningState | undefined, limit }).map(intentView) });
  });

  app.post("/admin/v1/provisioning/:id/retry", async (req, reply) => {
    const id = intentId(req);
    if (!provisioner) throw new ProvisioningRefused("disabled", "provisioning is not configured");
    return reply.send({ intent: intentView(await provisioner.retry(id)) });
  });

  app.post("/admin/v1/provisioning/:id/abandon", async (req, reply) => {
    const id = intentId(req);
    if (!provisioner) throw new ProvisioningRefused("disabled", "provisioning is not configured");
    return reply.send({ intent: intentView(provisioner.abandon(id)) });
  });

  // ---------------------------------------------------------------- discovery enrollments (self-service S3)

  const discovery = options.discovery ?? null;
  const enrollmentView = (e: DiscoveryEnrollment) => ({
    server: processing.serverIdOf(e.server), serverKey: e.server, repositoryId: e.repositoryId, repositoryName: e.repositoryName,
    state: e.state, decidedBy: e.decidedBy, firstSight: e.firstSight, decidedAt: e.decidedAt,
    followedByConfiguration: discovery?.followedByConfiguration(e.server, e.repositoryId) ?? false,
  });
  const usage = () => (discovery ? processing.jobs.discoveryUsage(discovery.capacity()) : null);
  /**
   * `{ server, repositoryId }`: a configured server id and a repository id (32 hex). With
   * `storedKey` (unenroll, F106), `server` may instead be the server key of an existing
   * enrollment of exactly that id, for a server no longer configured: no Lore call, no name.
   */
  const enrollmentTarget = (b: Record<string, unknown>, storedKey = false) => {
    if (typeof b.server !== "string") throw new AdminError(400, "bad_request", "server must be a configured server id");
    if (typeof b.repositoryId !== "string" || !REPOSITORY_ID.test(b.repositoryId)) throw new AdminError(400, "bad_request", "repositoryId must be 32 hex");
    if (b.repository !== undefined) throw new AdminError(400, "bad_request", "name the repository by repositoryId: enrollments follow ids, never names");
    if (storedKey && processing.serverKeyOf(b.server) === undefined && SERVER_KEY.test(b.server)
      && processing.jobs.discoveryEnrollment({ server: b.server, repositoryId: b.repositoryId }) !== null) {
      return Promise.resolve({ server: b.server, repositoryId: b.repositoryId, repositoryName: null });
    }
    return repositoryOf(b, false); // checks the server; no Lore call
  };

  app.get("/admin/v1/discovery/enrollments", async (req, reply) => {
    const q = req.query as Record<string, unknown>;
    if (q.state !== undefined && !ENROLLMENT_STATES.includes(q.state as EnrollmentState)) throw new AdminError(400, "bad_request", `state must be one of ${ENROLLMENT_STATES.join(", ")}`);
    return reply.send({
      discovery: discovery !== null, capacity: usage(),
      enrollments: processing.jobs.discoveryEnrollments({ state: q.state as EnrollmentState | undefined }).map(enrollmentView),
    });
  });

  app.post("/admin/v1/discovery/enroll", async (req, reply) => {
    const b = body(req);
    const target = await enrollmentTarget(b);
    if (!discovery) throw new AdminError(409, "discovery_off", "automatic discovery is not configured (processing.discovery); enrollments are followed only while it is");
    // The id must be listed now (a fresh listing): an enrollment names an existing repository.
    const repository = await repositoryOf(b, true);
    const capacity = discovery.capacity();
    const result = processing.jobs.enrollDiscovery({ server: repository.server, repositoryId: repository.repositoryId, repositoryName: repository.repositoryName! }, capacity);
    if (result.outcome === "full") {
      const u = processing.jobs.discoveryUsage(capacity);
      const unresolved = capacity.resolved ? "" : "; not every configured target has been listed yet, so repositories they follow may not be credited: try again after the next pass";
      throw new AdminError(409, "discovery_full", `the discovery target limit is reached (${u.configured} configured + ${u.enrolled} enrolled of ${u.limit})${unresolved}; unenroll a repository or configure fewer targets first`);
    }
    req.log.info({ server: target.server, repositoryId: repository.repositoryId, outcome: result.outcome }, "enrolled a repository in automatic discovery");
    return reply.code(result.outcome === "enrolled" ? 201 : 200).send({ enrollment: enrollmentView(result.enrollment!), changed: result.outcome === "enrolled", capacity: usage() });
  });

  app.post("/admin/v1/discovery/unenroll", async (req, reply) => {
    const target = await enrollmentTarget(body(req), true);
    const name = processing.jobs.provisioningIntent(target.repositoryId)?.listedName ?? null;
    const result = processing.jobs.unenrollDiscovery({ server: target.server, repositoryId: target.repositoryId, repositoryName: name });
    req.log.info({ server: target.server, repositoryId: target.repositoryId, changed: result.changed }, "unenrolled a repository from automatic discovery");
    // A configured target still follows it: the configuration is the administrator's too, and wins.
    return reply.send({ enrollment: enrollmentView(result.enrollment), changed: result.changed, capacity: usage() });
  });

  // ---------------------------------------------------------------- game builds (docs/builds.md)

  if (options.builds) {
    registerBuildAdmin(app, {
      builds: options.builds.service, discovery: options.builds.discovery, browser: options.browser,
      serverKeyOf: server => processing.serverKeyOf(server), serverIdOf: key => processing.serverIdOf(key),
    });
  } else {
    registerBuildsOff(app);
  }

  return app;
}

/** Admin answers for refused provisioning operations. */
const PROVISIONING_REFUSED: Partial<Record<ProvisioningRefused["code"], [number, string]>> = {
  not_found: [404, "provisioning_not_found"],
  not_pending: [409, "provisioning_not_pending"],
  disabled: [409, "provisioning_disabled"],
  active: [409, "provisioning_active"],
  stopped: [503, "busy"],
};
