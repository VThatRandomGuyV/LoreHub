/**
 * What the three listeners share (sections 10.4, 13.1, 13.4): the HTTP server with its
 * timeouts and connection limit, and the loopback checks the browser listener already makes
 * (peer address and Host header). Each listener is its own Fastify instance with only its own
 * routes, so a route of one is a 404 on the others.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { allowedHosts, isLoopbackAddress } from "../server.ts";
export { BROWSER_TIMEOUTS, CONNECTIONS_CHECKING_INTERVAL_MS, PROCESSING_TIMEOUTS, serverFactory, type ListenerTimeouts } from "../http-server.ts";

export type ErrorBody = { code: string; message: string };

/** Sends a JSON error and, with `close`, ends the connection after it (the body is never read). */
export function refuse(reply: FastifyReply, status: number, code: string, message: string, options: { close?: boolean; retryAfter?: number } = {}): FastifyReply {
  reply.header("cache-control", "no-store");
  if (options.retryAfter !== undefined) reply.header("retry-after", String(options.retryAfter));
  if (options.close) reply.header("connection", "close");
  const body: ErrorBody = { code, message };
  return reply.code(status).type("application/json; charset=utf-8").send(body);
}

/** The loopback checks of the browser listener, for a processing listener on `port`. Returns a reply when refused. */
export function checkLoopback(req: FastifyRequest, reply: FastifyReply, port: number): FastifyReply | null {
  const peer = req.socket.remoteAddress;
  const host = req.headers.host?.toLowerCase();
  if (!isLoopbackAddress(peer) || !host || !allowedHosts(port).has(host)) {
    req.log.warn({ peer, host }, "refused a request that is not from this machine's loopback address and port");
    return refuse(reply, 403, "forbidden_host", "this listener answers only requests to its loopback address", { close: true });
  }
  return null;
}

/** The bearer token of an `Authorization` header, or null. Never logged. */
export function bearer(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const m = /^Bearer ([A-Za-z0-9_-]{16,128})$/.exec(header);
  return m ? m[1]! : null;
}

/** Serializers for the listeners' logs: method and path only, never headers (tokens) or bodies. */
export const SAFE_SERIALIZERS = {
  req: (req: { method?: string; url?: string }) => ({ method: req.method, url: req.url?.split("?", 1)[0] }),
};
