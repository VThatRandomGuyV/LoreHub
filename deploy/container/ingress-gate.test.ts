import { strict as assert } from "node:assert";
import { Agent, createServer as createHttpServer, request, type IncomingMessage, type Server as HttpServer } from "node:http";
import type { AddressInfo, Server } from "node:net";
import { test } from "node:test";
import { judgeProbe, startGate, startRelay } from "./ingress-gate.ts";

const head = (s: string) => Buffer.from(s, "latin1");

test("probe verdict: only a whole keep-alive 401 with a Content-Length passes", () => {
  const ok = "HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: 2\r\nConnection: keep-alive\r\n\r\n";
  assert.deepEqual(judgeProbe(head(ok + "{}")), { state: "pass" });
  assert.deepEqual(judgeProbe(head(ok + "{")), { state: "incomplete" });
  assert.deepEqual(judgeProbe(head("HTTP/1.1 401 Unauth")), { state: "incomplete" });
  const refused = (s: string) => { const v = judgeProbe(head(s)); assert.equal(v.state, "refuse", s); return (v as { reason: string }).reason; };
  assert.match(refused("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}"), /answered 200/);
  assert.match(refused("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n"), /answered 403/);
  assert.match(refused(ok + "{}" + "HTTP/1.1"), /more than its 401/);
  assert.match(refused("HTTP/1.1 401 x\r\nconnection: close\r\ncontent-length: 0\r\n\r\n"), /closes the connection/);
  assert.match(refused("HTTP/1.1 401 x\r\ntransfer-encoding: chunked\r\n\r\n"), /Transfer-Encoding/);
  assert.match(refused("HTTP/1.1 401 x\r\n\r\n"), /Content-Length/);
  assert.match(refused("HTTP/1.1 401 x\r\ncontent-length: 1\r\ncontent-length: 1\r\n\r\nx"), /Content-Length/);
  assert.match(refused("HTTP/1.0 401 x\r\ncontent-length: 0\r\n\r\n"), /other than HTTP\/1.1/);
  assert.match(refused("HTTP/1.1 401 x\r\nbroken\r\n\r\n"), /malformed/);
  assert.match(refused("HTTP/1.1 401 x\r\nx: " + "a".repeat(17_000)), /too long/);
});

/** A stand-in API: `access` requires the (fake) token, `development` answers everything. */
function fakeApi(mode: "access" | "development", port = 0): Promise<HttpServer> {
  const server = createHttpServer((req, res) => {
    const signedIn = mode === "development" || req.headers["cf-access-jwt-assertion"] === "valid";
    res.statusCode = signedIn ? 200 : 401;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(signedIn ? { me: mode, host: req.headers.host } : { error: "unauthenticated" }));
  });
  return new Promise(resolve => server.listen(port, "127.0.0.1", () => resolve(server)));
}

const portOf = (s: Server | HttpServer) => (s.address() as AddressInfo).port;
const close = (s: Server | HttpServer) => new Promise<void>(r => { (s as HttpServer).closeAllConnections?.(); s.close(() => r()); });

interface Answer { status: number; body: string; reused: boolean }
/** One request through `port` with the API's Host header, as cloudflared sends it. */
function get(port: number, apiPort: number, agent: Agent, token?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/api/me", agent, headers: { host: `127.0.0.1:${apiPort}`, ...(token && { "cf-access-jwt-assertion": token }) } }, (res: IncomingMessage) => {
      let body = "";
      res.setEncoding("utf8").on("data", c => { body += c; }).on("end", () => resolve({ status: res.statusCode!, body, reused: req.reusedSocket }));
    });
    req.on("error", reject).end();
  });
}

async function withGate(apiPort: number, fn: (gatePort: number, log: string[]) => Promise<void>): Promise<void> {
  const log: string[] = [];
  const gate = await startGate({ listen: { host: "127.0.0.1", port: 0 }, apiPort, log: l => log.push(l), probeTimeoutMs: 2_000 });
  try { await fn(portOf(gate), log); } finally { await close(gate); }
}

test("gate: an API requiring sign-in is reached unchanged, keep-alive included", async () => {
  const api = await fakeApi("access");
  await withGate(portOf(api), async (gatePort, log) => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const signedIn = await get(gatePort, portOf(api), agent, "valid");
    assert.equal(signedIn.status, 200);
    assert.deepEqual(JSON.parse(signedIn.body), { me: "access", host: `127.0.0.1:${portOf(api)}` });
    const anonymous = await get(gatePort, portOf(api), agent);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.reused, true, "the second request used the same gated connection");
    agent.destroy();
    assert.deepEqual(log, ["passing: the API requires sign-in"]);
  });
  await close(api);
});

test("gate: a development-mode API or no API is refused; nothing reaches the tunnel", async () => {
  const dev = await fakeApi("development");
  await withGate(portOf(dev), async (gatePort, log) => {
    await assert.rejects(get(gatePort, portOf(dev), new Agent()), /socket hang up|ECONNRESET/);
    assert.match(log[0]!, /^refusing: the API answered 200/);
  });
  const gone = portOf(dev);
  await close(dev);
  await withGate(gone, async (gatePort, log) => {
    await assert.rejects(get(gatePort, gone, new Agent()), /socket hang up|ECONNRESET/);
    assert.match(log[0]!, /^refusing: the API is not reachable/);
  });
});

test("gate: after a pass, an API restarted in development mode is refused (no stale check)", async () => {
  const api = await fakeApi("access");
  const apiPort = portOf(api);
  await withGate(apiPort, async (gatePort, log) => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    assert.equal((await get(gatePort, apiPort, agent, "valid")).status, 200);
    await close(api); // the old process's connections end with it
    const dev = await fakeApi("development", apiPort);
    await assert.rejects(get(gatePort, apiPort, agent, "valid"), /socket hang up|ECONNRESET/);
    await assert.rejects(get(gatePort, apiPort, new Agent()), /socket hang up|ECONNRESET/);
    await close(dev);
    const again = await fakeApi("access", apiPort);
    assert.equal((await get(gatePort, apiPort, new Agent(), "valid")).status, 200);
    await close(again);
    agent.destroy();
    assert.deepEqual(log, ["passing: the API requires sign-in", "refusing: the API answered 200 to an unauthenticated /api/me (expected 401): it does not require sign-in", "passing: the API requires sign-in"]);
  });
});

test("relay to gate: the chain passes sign-in-requiring answers, and a bare connect probes nothing", async () => {
  const api = await fakeApi("access");
  await withGate(portOf(api), async (gatePort, log) => {
    const relay = await startRelay({ host: "127.0.0.1", port: 0 }, { host: "127.0.0.1", port: gatePort });
    const { createConnection } = await import("node:net");
    await new Promise<void>(r => { const s = createConnection(portOf(relay), "127.0.0.1", () => { s.end(); r(); }); });
    assert.deepEqual(log, [], "a healthcheck-style connect reached neither the gate's probe nor the API");
    assert.equal((await get(portOf(relay), portOf(api), new Agent(), "valid")).status, 200);
    await close(relay);
  });
  await close(api);
});
