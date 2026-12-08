/**
 * The runner listener (section 12): `/runner/v1/*` only, loopback only, per-runner bearer tokens.
 *
 * Everything that can refuse a request runs in `onRequest`, before any byte of the body is read
 * (section 10.4): the loopback checks, the route (unknown → 404), the token (unknown or revoked
 * → 401), the protocol version (426), the per-runner limit of requests in progress (429), and
 * for `result` the headers, the read-only lifecycle guards and idempotency answers, and the
 * capacity reservation. A refusal closes the connection so that the unread body is never read.
 *
 * Runners get the server key, repository id, name hint and revision of a job; never a Lore URL
 * or credential (section 12): each runner maps the server key to its own configuration.
 */
import type { Readable } from "node:stream";
import { fastify, type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import { UnknownJobError, type StoreEvent } from "@lorehub/jobs";
import type { RunnerRecord } from "@lorehub/jobs-sqlite";
import { MAX_STORED_BYTES } from "@lorehub/report-store";
import type { Reservation } from "./capacity.ts";
import { PROCESSING_TIMEOUTS, SAFE_SERIALIZERS, bearer, checkLoopback, refuse, serverFactory, type ListenerTimeouts } from "./listeners.ts";
import { replyOf, type Processing, type Reply, type ResultCall } from "./processing.ts";
import { parseProgress } from "./status.ts";

/** The runner protocol version this API speaks (`X-LoreHub-Protocol`). */
export const PROTOCOL_VERSION = "1";
export const PROTOCOL_HEADER = "x-lorehub-protocol";
export const LEASE_TOKEN_HEADER = "x-lorehub-lease-token";
export const DIGEST_HEADER = "x-lorehub-digest";
/** Requests of one runner in progress at once (section 10.4); one more gets 429. */
export const MAX_RUNNER_REQUESTS = 4;
export const MAX_JSON_BYTES = 4096;
export const MAX_PROGRESS_BYTES = 2048;
/** The wall clock a runner gives one attempt (section 7, PD-6). Sent with each claim. */
export const ATTEMPT_WALL_CLOCK_MS = 10 * 60_000;

const JOB_ID = /^[1-9][0-9]{0,15}$/;
const LEASE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const SERVER_KEY = /^[0-9a-f]{16}$/;
const RESULT_ROUTE = "/runner/v1/jobs/:id/result";

declare module "fastify" {
  interface FastifyRequest {
    runner?: RunnerRecord;
    reservation?: Reservation;
    resultCall?: ResultCall;
  }
}

export interface RunnerListenerOptions {
  port: number;
  logger?: FastifyServerOptions["logger"];
  timeouts?: ListenerTimeouts;
  /** How long a claim waits (tests shorten it). */
  claimWaitMs?: number;
}

function send(reply: FastifyReply, r: Reply, close = false): FastifyReply {
  if (r.retryAfter !== undefined) reply.header("retry-after", String(r.retryAfter));
  if (close) reply.header("connection", "close");
  return reply.code(r.status).type("application/json; charset=utf-8").send(r.body);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const stringArray = (v: unknown, max: number, item: RegExp) => Array.isArray(v) && v.length <= max && v.every(s => typeof s === "string" && item.test(s));

class BadRequest extends Error {}

function leaseToken(body: unknown): string {
  if (!isObject(body) || typeof body.leaseToken !== "string" || !LEASE_TOKEN.test(body.leaseToken)) throw new BadRequest("leaseToken is missing or malformed");
  return body.leaseToken;
}

function jobId(req: FastifyRequest): string {
  const id = (req.params as { id?: string }).id;
  if (typeof id !== "string" || !JOB_ID.test(id)) throw new BadRequest("not a job id");
  return id;
}

export function buildRunnerListener(processing: Processing, options: RunnerListenerOptions): FastifyInstance {
  const app = fastify({
    logger: options.logger === undefined || options.logger === false ? false : { ...(options.logger as object), serializers: SAFE_SERIALIZERS },
    trustProxy: false,
    bodyLimit: MAX_JSON_BYTES,
    maxParamLength: 32,
    serverFactory: serverFactory(options.timeouts ?? PROCESSING_TIMEOUTS),
  });
  const inProgress = new Map<string, number>();

  // The result body is a stream, handed to the route unread; it is never buffered.
  app.addContentTypeParser("application/octet-stream", (_req, payload, done) => done(null, payload));

  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "no-store");
    if (checkLoopback(req, reply, options.port)) return reply;
    if (req.is404) return refuse(reply, 404, "not_found", "no such runner endpoint", { close: true });
    const token = bearer(req);
    const runner = token === null ? null : processing.runnerOf(token);
    if (!runner) return refuse(reply, 401, "unauthorized", "a valid runner token is required", { close: true });
    if (req.headers[PROTOCOL_HEADER] !== PROTOCOL_VERSION) {
      reply.header("x-lorehub-protocol", PROTOCOL_VERSION);
      return refuse(reply, 426, "unsupported_protocol", `this API speaks runner protocol ${PROTOCOL_VERSION}`, { close: true });
    }
    const count = inProgress.get(runner.id) ?? 0;
    if (count >= MAX_RUNNER_REQUESTS) return refuse(reply, 429, "too_many_requests", "too many requests of this runner in progress", { close: true, retryAfter: 1 });
    inProgress.set(runner.id, count + 1);
    reply.raw.once("close", () => {
      const left = (inProgress.get(runner.id) ?? 1) - 1;
      if (left > 0) inProgress.set(runner.id, left);
      else inProgress.delete(runner.id);
    });
    req.runner = runner;
    if (req.routeOptions.url !== RESULT_ROUTE && req.method === "POST") {
      const type = (req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
      if (type !== "application/json") return refuse(reply, 400, "bad_request", "this endpoint takes a JSON body", { close: true });
    }
  });

  app.setNotFoundHandler((_req, reply) => refuse(reply, 404, "not_found", "no such runner endpoint"));

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof BadRequest) return refuse(reply, 400, "bad_request", error.message);
    if (error instanceof UnknownJobError) return send(reply, { status: 409, body: { code: "stale" } });
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 413) return refuse(reply, 413, "too_large", "the request body is too large", { close: true });
    if (status && status >= 400 && status < 500) return refuse(reply, 400, "bad_request", "malformed request", { close: true });
    req.log.error({ error: (error as Error).message }, "unexpected error");
    return refuse(reply, 500, "internal_error", "unexpected server error");
  });

  // ---------------------------------------------------------------- claim (section 7)

  app.post("/runner/v1/claim", async (req, reply) => {
    const body = req.body;
    if (!isObject(body) || body.protocol !== Number(PROTOCOL_VERSION) || typeof body.processorVersion !== "string" || !/^[1-9][0-9]{0,5}$/.test(body.processorVersion)
      || !stringArray(body.handlers, 16, /^[a-z0-9][a-z0-9-]{0,63}$/) || !stringArray(body.servers, 64, SERVER_KEY)) {
      throw new BadRequest("a claim needs { protocol, processorVersion, handlers, servers }");
    }
    // ES-6: a runner of another processor version would never be offered a job (jobs are claimed
    // by their own version only); refuse it plainly instead of answering 204 forever.
    if (body.processorVersion !== processing.processorVersion) {
      return refuse(reply, 409, "processor_version_mismatch",
        `this API runs processor version ${processing.processorVersion}; the runner runs ${body.processorVersion}. Upgrade the API and its runners together (docs/operations.md)`);
    }
    const runner = req.runner!;
    const info = processing.runnerInfo(runner, body.servers as string[], body.processorVersion);
    // The response's close (the connection ended before an answer) says the client has gone; the
    // request stream itself is already finished here (its body was read).
    let closed = false;
    reply.raw.once("close", () => { closed = true; });
    const gone = () => closed || req.socket.destroyed;
    const claimed = await processing.claim(runner, info, gone, options.claimWaitMs);
    if (claimed === "busy") return refuse(reply, 429, "claim_waiting", "this runner already has a claim waiting", { retryAfter: 1 });
    if (claimed === "revoked") return refuse(reply, 401, "unauthorized", "a valid runner token is required", { close: true });
    if (claimed === null) return reply.code(204).send();
    const job = claimed.job, attempt = job.attempt!;
    return reply.code(200).type("application/json; charset=utf-8").send({
      job: {
        id: job.id,
        key: { server: job.key.server, repositoryId: job.key.repositoryId, revision: job.key.revision, processorVersion: job.key.processorVersion },
        repositoryName: processing.repositoryNameOf(job.id),
        baseline: job.key.baseline,
        limits: { wallClockMs: ATTEMPT_WALL_CLOCK_MS, maxReportBytes: MAX_STORED_BYTES },
      },
      cycle: job.cycle, attempt: attempt.id, generation: attempt.generation, leaseToken: claimed.token, leaseExpiresAt: attempt.leaseExpiresAt,
    });
  });

  // ---------------------------------------------------------------- heartbeat and failure (sections 7.1, 8)

  const runnerEvent = (req: FastifyRequest, reply: FastifyReply, event: StoreEvent) => {
    const result = processing.jobs.apply(jobId(req), event);
    if (result.job.state === "queued" && result.changed) processing.notifyClaimable();
    return send(reply, replyOf(result.answer!));
  };

  app.post("/runner/v1/jobs/:id/heartbeat", async (req, reply) => {
    const token = leaseToken(req.body);
    const progress = (req.body as Record<string, unknown>).progress;
    if (progress !== undefined && (!isObject(progress) || Buffer.byteLength(JSON.stringify(progress)) > MAX_PROGRESS_BYTES)) {
      throw new BadRequest(`progress must be an object of at most ${MAX_PROGRESS_BYTES} bytes`);
    }
    const id = jobId(req);
    const result = processing.jobs.apply(id, { kind: "heartbeat", runnerId: req.runner!.id, token });
    // Stage 5: the attempt's progress, kept only when the heartbeat renewed its lease. A progress
    // that is not exactly one of the two shapes is ignored, never refused: that would end the attempt.
    const parsed = parseProgress(progress);
    if (parsed && result.answer?.status === 200 && result.job.state === "running" && result.job.attempt) {
      processing.recordProgress(result.job.id, result.job.attempt.id, parsed);
    }
    if (result.job.state === "queued" && result.changed) processing.notifyClaimable();
    return send(reply, replyOf(result.answer!));
  });

  app.post("/runner/v1/jobs/:id/failure", async (req, reply) => {
    const token = leaseToken(req.body);
    const code = (req.body as Record<string, unknown>).code;
    if (typeof code !== "string" || code.length > 64) throw new BadRequest("code must be a failure code");
    return runnerEvent(req, reply, { kind: "failure", runnerId: req.runner!.id, token, code });
  });

  // ---------------------------------------------------------------- result (sections 9, 10.4)

  app.post(RESULT_ROUTE, {
    bodyLimit: MAX_STORED_BYTES,
    onRequest: async (req, reply) => {
      const type = (req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
      if (type !== "application/octet-stream") return refuse(reply, 400, "bad_request", "a result is sent as application/octet-stream", { close: true });
      const declared = req.headers["content-length"];
      if (req.headers["transfer-encoding"] !== undefined || declared === undefined) {
        return refuse(reply, 411, "length_required", "a result needs Content-Length (no chunked uploads)", { close: true });
      }
      if (!/^[0-9]{1,10}$/.test(declared)) return refuse(reply, 400, "bad_request", "malformed Content-Length", { close: true });
      const length = Number(declared);
      if (length > MAX_STORED_BYTES) return refuse(reply, 413, "too_large", `a result is at most ${MAX_STORED_BYTES} bytes`, { close: true });
      if (length === 0) return refuse(reply, 400, "bad_request", "an empty result", { close: true });
      const id = (req.params as { id?: string }).id;
      const token = req.headers[LEASE_TOKEN_HEADER];
      const digest = req.headers[DIGEST_HEADER];
      if (typeof id !== "string" || !JOB_ID.test(id) || typeof token !== "string" || !LEASE_TOKEN.test(token) || typeof digest !== "string" || !DIGEST.test(digest)) {
        return refuse(reply, 400, "bad_request", "a result needs the job id, X-LoreHub-Lease-Token and X-LoreHub-Digest (SHA-256, lower-case hex)", { close: true });
      }
      const call: ResultCall = { jobId: id, runnerId: req.runner!.id, token, digest };
      // One synchronous step: guards, idempotency answers and every reservation (section 10.4).
      const admitted = processing.admit(call, length);
      if (!("spoolPath" in admitted)) return send(reply, admitted, true);
      req.reservation = admitted;
      req.resultCall = call;
      // Only while receiving: a request that ends before its body is complete removes its file.
      reply.raw.once("close", () => { admitted.abortReceiving(); });
      req.raw.once("close", () => { if (!req.raw.complete) admitted.abortReceiving(); });
    },
  }, async (req, reply) => {
    const reservation = req.reservation!;
    const complete = await reservation.receive(req.body as Readable);
    if (!complete) return refuse(reply, 400, "incomplete_body", "the body ended before Content-Length bytes", { close: true });
    // From here the connection no longer matters: the result is decided even if the client has gone.
    return send(reply, await processing.decide(reservation, req.resultCall!));
  });

  return app;
}
