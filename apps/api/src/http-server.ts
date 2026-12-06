/**
 * The HTTP servers under the three listeners (docs/design/report-processing-pipeline.md, section
 * 10.4, PD-16): header and request timeouts, idle and keep-alive timeouts, a connection limit.
 * Fastify applies none of its own timeouts to a server made by a `serverFactory`, so every
 * value is set here.
 */
import { createServer, type RequestListener, type Server } from "node:http";

export interface ListenerTimeouts {
  /** Receiving the request's headers. */
  headersTimeoutMs: number;
  /** Receiving the whole request (headers and body). */
  requestTimeoutMs: number;
  /** An idle socket (no bytes either way); 0: none. */
  idleTimeoutMs: number;
  keepAliveTimeoutMs: number;
  /** 0: no limit. */
  maxConnections: number;
}

/** Runner and admin listeners (section 10.4, PD-16). The idle timeout is longer than the 25 s long-poll. */
export const PROCESSING_TIMEOUTS: Readonly<ListenerTimeouts> = Object.freeze({
  headersTimeoutMs: 10_000, requestTimeoutMs: 120_000, idleTimeoutMs: 30_000, keepAliveTimeoutMs: 5_000, maxConnections: 64,
});

/**
 * The browser listener (stage 4 sets headersTimeout and requestTimeout, which it had none of;
 * PD-16). `requestTimeout` bounds receiving a request, never sending a response, so large blob
 * downloads are unaffected. Idle sockets and connections are as before.
 */
export const BROWSER_TIMEOUTS: Readonly<ListenerTimeouts> = Object.freeze({
  headersTimeoutMs: 10_000, requestTimeoutMs: 120_000, idleTimeoutMs: 0, keepAliveTimeoutMs: 72_000, maxConnections: 0,
});

/** How often Node checks the header and request timeouts (its default, 30 s, would let a 10 s limit run to 40 s). */
export const CONNECTIONS_CHECKING_INTERVAL_MS = 1000;

/** A Fastify `serverFactory` that applies `timeouts` (Fastify applies none of its own to a factory's server). */
export function serverFactory(timeouts: ListenerTimeouts) {
  return (handler: RequestListener): Server => {
    const server = createServer({
      headersTimeout: timeouts.headersTimeoutMs,
      requestTimeout: timeouts.requestTimeoutMs,
      keepAliveTimeout: timeouts.keepAliveTimeoutMs,
      connectionsCheckingInterval: CONNECTIONS_CHECKING_INTERVAL_MS,
    }, handler);
    if (timeouts.maxConnections > 0) server.maxConnections = timeouts.maxConnections;
    if (timeouts.idleTimeoutMs > 0) server.setTimeout(timeouts.idleTimeoutMs);
    return server;
  };
}
