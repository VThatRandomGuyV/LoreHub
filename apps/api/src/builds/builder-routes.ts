/**
 * The builder listener (docs/builds.md, "Builder protocol"): `/builder/v1/*` on its own loopback
 * port, for runner tokens registered for builds. Whoever reaches this port reaches nothing else
 * of LoreHub: no report job, no repository list, no other build.
 *
 * As on the runner listener, everything that can refuse a request without its body runs before
 * the body is read. A part of a log or package is small enough to be read whole, so a request
 * that breaks off changes nothing.
 */
import { fastify, LogController, type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from "fastify";
import {
  BUILDER_PROTOCOL, ENGINES, LEASE_TOKEN_HEADER, MAX_LOG_PART_BYTES, MAX_PACKAGE_PART_BYTES, OFFSET_HEADER, PHASE, PROTOCOL_HEADER,
  type InstalledEngines,
} from "@lorehub/builds";
import type { RunnerRecord } from "@lorehub/jobs-sqlite";
import { PROCESSING_TIMEOUTS, SAFE_SERIALIZERS, bearer, checkLoopback, refuse, serverFactory, type ListenerTimeouts } from "../processing/listeners.ts";
import { BuildRefused, type Builds } from "./service.ts";

const MAX_JSON_BYTES = 16 * 1024;
/** Requests of one builder in progress: a heartbeat, a log part and a package part, and one to spare. */
const MAX_REQUESTS = 4;
const ID = /^[1-9][0-9]{0,15}$/;
const LEASE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

declare module "fastify" {
  interface FastifyRequest { builder?: RunnerRecord }
}

export interface BuilderListenerOptions {
  port: number;
  /** The builder a bearer token belongs to, or null. */
  builderOf(token: string): RunnerRecord | null;
  logger?: FastifyServerOptions["logger"];
  timeouts?: ListenerTimeouts;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (message: string) => new BuildRefused(400, "bad_request", message);
const strings = (v: unknown, max: number, item: RegExp): v is string[] => Array.isArray(v) && v.length <= max && v.every(s => typeof s === "string" && item.test(s));

function installed(v: unknown): InstalledEngines {
  if (!isObject(v)) throw bad("engines must map an engine to its installed versions");
  const engines: InstalledEngines = {};
  // An engine this API doesn't know is left out: a newer builder still gets the builds it can run.
  for (const engine of ENGINES) {
    if (v[engine] === undefined) continue;
    if (!strings(v[engine], 64, /^[0-9A-Za-z.]{1,32}$/)) throw bad("engines must map an engine to its installed versions");
    engines[engine] = v[engine];
  }
  return engines;
}

export function buildBuilderListener(builds: Builds, options: BuilderListenerOptions): FastifyInstance {
  const app = fastify({
    logger: options.logger === undefined || options.logger === false ? false : { ...(options.logger as object), serializers: SAFE_SERIALIZERS },
    // A builder calls every few seconds. What it changes is logged where it happens (service.ts); here only refusals are.
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: false,
    bodyLimit: MAX_JSON_BYTES,
    maxParamLength: 32,
    serverFactory: serverFactory(options.timeouts ?? PROCESSING_TIMEOUTS),
  });
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  const inProgress = new Map<string, number>();

  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "no-store");
    if (checkLoopback(req, reply, options.port)) return reply;
    if (req.is404) return refuse(reply, 404, "not_found", "no such builder endpoint", { close: true });
    const token = bearer(req);
    const builder = token === null ? null : options.builderOf(token);
    if (!builder) return refuse(reply, 401, "unauthorized", "a valid builder token is required", { close: true });
    if (req.headers[PROTOCOL_HEADER] !== String(BUILDER_PROTOCOL)) return refuse(reply, 426, "unsupported_protocol", `this API speaks builder protocol ${BUILDER_PROTOCOL}`, { close: true });
    const count = inProgress.get(builder.id) ?? 0;
    if (count >= MAX_REQUESTS) return refuse(reply, 429, "too_many_requests", "too many requests of this builder in progress", { close: true, retryAfter: 1 });
    inProgress.set(builder.id, count + 1);
    reply.raw.once("close", () => {
      const left = inProgress.get(builder.id)! - 1;
      if (left > 0) inProgress.set(builder.id, left);
      else inProgress.delete(builder.id);
    });
    req.builder = builder;
  });

  app.addHook("onResponse", async (req, reply) => {
    if (reply.statusCode >= 400) req.log.warn({ req, status: reply.statusCode, builder: req.builder?.name }, "refused a builder's request");
  });

  app.setNotFoundHandler((_req, reply) => refuse(reply, 404, "not_found", "no such builder endpoint"));

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof BuildRefused) {
      return reply.code(error.status).send({ code: error.code, message: error.message, ...(error.size !== undefined && { size: error.size }) });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 413) return refuse(reply, 413, "too_large", "the request body is too large", { close: true });
    if (status && status >= 400 && status < 500) return refuse(reply, 400, "bad_request", "malformed request", { close: true });
    req.log.error({ error: (error as Error).message }, "unexpected error");
    return refuse(reply, 500, "internal_error", "unexpected server error");
  });

  const idOf = (req: FastifyRequest): string => {
    const { id } = req.params as { id?: string };
    if (typeof id !== "string" || !ID.test(id)) throw bad("not a build id");
    return id;
  };
  const body = (req: FastifyRequest): Record<string, unknown> => {
    if (!isObject(req.body)) throw bad("this endpoint takes a JSON object");
    return req.body;
  };
  const leaseToken = (v: unknown): string => {
    if (typeof v !== "string" || !LEASE_TOKEN.test(v)) throw bad("the lease token is missing or malformed");
    return v;
  };
  const optional = (v: unknown, what: string, max: number): string | undefined => {
    if (v !== undefined && (typeof v !== "string" || v.length > max)) throw bad(`${what} must be a string of at most ${max} characters`);
    return v;
  };

  app.post("/builder/v1/claim", async (req, reply) => {
    const b = body(req);
    if (b.protocol !== BUILDER_PROTOCOL || !strings(b.servers, 64, /^[0-9a-f]{16}$/)) throw bad("a claim needs { protocol, servers, engines }");
    const claimed = builds.claim(req.builder!, { protocol: BUILDER_PROTOCOL, servers: b.servers, engines: installed(b.engines) });
    return claimed ?? reply.code(204).send();
  });

  app.post("/builder/v1/builds/:id/heartbeat", async req => {
    const b = body(req);
    const phase = b.phase ?? null;
    if (phase !== null && (typeof phase !== "string" || !PHASE.test(phase))) throw bad("not a phase");
    return builds.heartbeat(idOf(req), leaseToken(b.leaseToken), phase);
  });

  const part = (req: FastifyRequest): [id: string, token: string, offset: number, bytes: Buffer] => {
    const offset = req.headers[OFFSET_HEADER];
    if (typeof offset !== "string" || !/^[0-9]{1,15}$/.test(offset) || !Buffer.isBuffer(req.body) || req.body.length === 0) throw bad(`a part is sent as application/octet-stream with ${OFFSET_HEADER}`);
    return [idOf(req), leaseToken(req.headers[LEASE_TOKEN_HEADER]), Number(offset), req.body];
  };
  app.post("/builder/v1/builds/:id/log", { bodyLimit: MAX_LOG_PART_BYTES }, async req => builds.appendLog(...part(req)));
  app.post("/builder/v1/builds/:id/package", { bodyLimit: MAX_PACKAGE_PART_BYTES }, async req => builds.appendPackage(...part(req)));

  app.post("/builder/v1/builds/:id/result", async req => {
    const b = body(req);
    if (!Number.isSafeInteger(b.bytes) || (b.bytes as number) <= 0 || typeof b.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(b.sha256) || !Number.isSafeInteger(b.warnings) || (b.warnings as number) < 0) {
      throw bad("a result needs { leaseToken, bytes, sha256, engineBuild, warnings }");
    }
    const { state } = await builds.succeed(idOf(req), {
      leaseToken: leaseToken(b.leaseToken), bytes: b.bytes as number, sha256: b.sha256, engineBuild: optional(b.engineBuild, "engineBuild", 200) ?? "", warnings: b.warnings as number,
    });
    return { state };
  });

  app.post("/builder/v1/builds/:id/failure", async req => {
    const b = body(req);
    if (typeof b.code !== "string" || b.code.length > 64) throw bad("a failure needs a code");
    const { state } = await builds.fail(idOf(req), {
      leaseToken: leaseToken(b.leaseToken), code: b.code, summary: optional(b.summary, "summary", 8000), engineBuild: optional(b.engineBuild, "engineBuild", 200),
    });
    return { state };
  });

  return app;
}
