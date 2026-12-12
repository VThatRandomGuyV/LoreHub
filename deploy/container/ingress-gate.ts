/**
 * The tunnel's only way to the API (Compose profile `cloudflare`; docs/operations-compose.md,
 * F140). No dependencies. Two halves, one per network namespace:
 *
 *   ingress-gate.ts gate <socket path> <API browser port>
 *   ingress-gate.ts relay <listen port> <socket path>
 *   ingress-gate.ts health <socket path | port>
 *
 * `relay` runs as `ingress-relay` in the namespace `cloudflared` also joins (held by the inert
 * `edge`, on its own network). It listens on 127.0.0.1:<port> there, so the dashboard's origin
 * http://127.0.0.1:4300 is unchanged, and passes each connection to the gate's Unix socket.
 * `cloudflared` is not in LoreHub's namespace: it can't reach the API, the runner and admin
 * listeners or the issuer other than through this path.
 *
 * `gate` runs in LoreHub's namespace. For every connection, before any byte from the tunnel
 * reaches the API, it opens the TCP connection to the API's browser listener and sends
 * `GET /api/me` without credentials on it. Only a complete 401 that keeps the connection open
 * passes: then the tunnel's bytes follow on that same connection, so they reach the very API
 * process that just required sign-in (the API reads its configuration once, at start). Anything
 * else is refused by closing the tunnel's connection:
 * - a development-mode API (200);
 * - no API (stopped, restarting, held);
 * - an unparseable, oversized or slow answer.
 * Nothing is cached, so an API restarted in development mode is refused on the next connection;
 * its old connections ended with the old process. There is no state to go stale and no check to
 * re-run: `cloudflared` restarting, or Docker restarting anything, changes nothing.
 *
 * Both halves wait for the first byte before connecting onwards, so a healthcheck's bare connect
 * costs the API nothing.
 */
import { statSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type ListenOptions, type Server, type Socket } from "node:net";
import { pathToFileURL } from "node:url";

/** How long the API has to answer the probe. */
export const PROBE_TIMEOUT_MS = 5_000;
/** A connection that sends nothing for this long is closed (before it reaches the API). */
export const IDLE_BEFORE_REQUEST_MS = 60_000;
/** The probe's answer head may not be longer. */
const MAX_HEAD = 16 * 1024;

/** The probe: an unauthenticated /api/me with the Host header the API answers to. */
export function probeRequest(apiPort: number): string {
  return `GET /api/me HTTP/1.1\r\nHost: 127.0.0.1:${apiPort}\r\nAccept: application/json\r\nUser-Agent: lorehub-ingress-gate\r\n\r\n`;
}

export type ProbeVerdict = { state: "incomplete" } | { state: "pass" } | { state: "refuse"; reason: string };

/**
 * The verdict on what the API has answered to the probe so far. Passes only a whole HTTP/1.1 401
 * with a Content-Length body, no Transfer-Encoding, no `Connection: close`, and nothing after it.
 */
export function judgeProbe(answer: Buffer): ProbeVerdict {
  const end = answer.indexOf("\r\n\r\n");
  if (end < 0) return answer.length > MAX_HEAD ? { state: "refuse", reason: "the API's answer head is too long" } : { state: "incomplete" };
  const [statusLine = "", ...lines] = answer.subarray(0, end).toString("latin1").split("\r\n");
  const status = /^HTTP\/1\.1 (\d{3})(?: |$)/.exec(statusLine);
  if (!status) return { state: "refuse", reason: `the API answered something other than HTTP/1.1 (${JSON.stringify(statusLine.slice(0, 40))})` };
  if (status[1] !== "401") return { state: "refuse", reason: `the API answered ${status[1]} to an unauthenticated /api/me (expected 401): it does not require sign-in` };
  const headers = new Map<string, string[]>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) return { state: "refuse", reason: "the API's answer has a malformed header" };
    const name = line.slice(0, colon).trim().toLowerCase();
    headers.set(name, [...(headers.get(name) ?? []), line.slice(colon + 1).trim()]);
  }
  if (headers.has("transfer-encoding")) return { state: "refuse", reason: "the API's 401 has a Transfer-Encoding" };
  if ((headers.get("connection") ?? []).some(v => /(^|,)\s*close\s*(,|$)/i.test(v))) return { state: "refuse", reason: "the API closes the connection after its 401" };
  const lengths = headers.get("content-length") ?? [];
  if (lengths.length !== 1 || !/^\d{1,7}$/.test(lengths[0]!)) return { state: "refuse", reason: "the API's 401 has no single Content-Length" };
  const total = end + 4 + Number(lengths[0]);
  if (answer.length < total) return { state: "incomplete" };
  if (answer.length > total) return { state: "refuse", reason: "the API sent more than its 401" };
  return { state: "pass" };
}

export interface GateOptions {
  /** Where the gate listens: the Unix socket in production, a TCP port in tests. */
  listen: ListenOptions;
  /** The API's browser listener, on 127.0.0.1. */
  apiPort: number;
  /** Logs a change of verdict (pass or a refusal reason); defaults to stderr. */
  log?: (line: string) => void;
  probeTimeoutMs?: number;
  idleMs?: number;
}

function joinBoth(a: Socket, b: Socket): void {
  const close = () => { a.destroy(); b.destroy(); };
  a.on("error", close).on("close", close);
  b.on("error", close).on("close", close);
  a.pipe(b);
  b.pipe(a);
}

/** Starts the gate. Resolves once it listens. */
export function startGate(options: GateOptions): Promise<Server> {
  const log = options.log ?? (line => console.error(`ingress-gate: ${line}`));
  const probeTimeout = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  let lastVerdict = "";
  const note = (verdict: string) => {
    if (verdict !== lastVerdict) log(verdict);
    lastVerdict = verdict;
  };
  const server = createServer({ pauseOnConnect: false }, client => {
    client.setTimeout(options.idleMs ?? IDLE_BEFORE_REQUEST_MS, () => client.destroy());
    client.on("error", () => client.destroy());
    client.once("data", (first: Buffer) => {
      client.pause();
      client.setTimeout(0);
      const api = createConnection({ host: "127.0.0.1", port: options.apiPort });
      let answer = Buffer.alloc(0);
      let done = false;
      const refuse = (reason: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        note(`refusing: ${reason}`);
        api.destroy();
        client.destroy();
      };
      const timer = setTimeout(() => refuse("the API did not answer the sign-in probe in time"), probeTimeout);
      client.on("close", () => { if (!done) { done = true; clearTimeout(timer); api.destroy(); } });
      api.on("error", e => refuse(`the API is not reachable on 127.0.0.1:${options.apiPort} (${(e as NodeJS.ErrnoException).code ?? e.message})`));
      api.on("close", () => refuse("the API closed the connection during the sign-in probe"));
      api.on("connect", () => api.write(probeRequest(options.apiPort)));
      api.on("data", (chunk: Buffer) => {
        if (done) return;
        answer = Buffer.concat([answer, chunk]);
        const verdict = judgeProbe(answer);
        if (verdict.state === "incomplete") return;
        if (verdict.state === "refuse") return refuse(verdict.reason);
        done = true;
        clearTimeout(timer);
        note("passing: the API requires sign-in");
        api.removeAllListeners();
        client.removeAllListeners("close");
        api.write(first);
        joinBoth(client, api);
        client.resume();
      });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.listen, () => { server.off("error", reject); resolve(server); });
  });
}

/** Starts the relay: TCP on 127.0.0.1:<port> to the gate, connecting on the first byte. */
export function startRelay(listen: ListenOptions, gate: { path: string } | { port: number; host: string }, idleMs = IDLE_BEFORE_REQUEST_MS): Promise<Server> {
  const server = createServer(client => {
    client.setTimeout(idleMs, () => client.destroy());
    client.on("error", () => client.destroy());
    client.once("data", (first: Buffer) => {
      client.pause();
      client.setTimeout(0);
      const upstream = createConnection(gate);
      upstream.once("connect", () => { upstream.write(first); joinBoth(client, upstream); client.resume(); });
      upstream.once("error", () => { upstream.destroy(); client.destroy(); });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listen, () => { server.off("error", reject); resolve(server); });
  });
}

function port(value: string | undefined): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
}

async function main(argv: string[]): Promise<number> {
  const [mode, a, b] = argv;
  if (mode === "gate" && a && port(b)) {
    try {
      if (statSync(a).isSocket()) unlinkSync(a);
    } catch { /* no old socket */ }
    await startGate({ listen: { path: a }, apiPort: port(b)! });
    console.error(`ingress-gate: listening on ${a}; every connection must find the API on 127.0.0.1:${b} requiring sign-in`);
    return -1;
  }
  if (mode === "relay" && port(a) && b) {
    await startRelay({ host: "127.0.0.1", port: port(a)! }, { path: b });
    console.error(`ingress-gate: relay on 127.0.0.1:${a} to ${b}`);
    return -1;
  }
  if (mode === "health" && a && argv.length === 2) {
    const target = port(a) ? { host: "127.0.0.1", port: port(a)! } : { path: a };
    return await new Promise(resolve => {
      const s = createConnection(target);
      s.setTimeout(3_000, () => { s.destroy(); resolve(1); });
      s.once("connect", () => { s.end(); resolve(0); });
      s.once("error", () => resolve(1));
    });
  }
  console.error("usage: ingress-gate.ts gate <socket> <api port> | relay <port> <socket> | health <socket|port>");
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).then(code => { if (code >= 0) process.exit(code); }, e => { console.error(`ingress-gate: ${(e as Error).message}`); process.exit(1); });
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => process.exit(0));
}
