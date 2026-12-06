// The three listeners (sections 10.4, 13.1, 13.4): each serves only its own routes (A36.4),
// loopback checks and the admin token (A36.3), runner tokens and revocation, timeouts (A35.5).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { PROCESSING_TIMEOUTS, BROWSER_TIMEOUTS } from "../../src/http-server.ts";
import { startApi } from "../../src/main.ts";
import { POSIX, REV, call, fakeBrowser, harness, makeConfig, readToken, type FakeLore } from "./harness.ts";
import { ID, BASE } from "../report-fixtures.ts";

test("A36.4: each listener serves only its own routes; each route on the other two is 404", async t => {
  const h = await harness(t);
  const runner = await h.admin.addRunner();
  const adminToken = readToken(h.api);
  const routes = {
    browser: [["GET", "/api/health"], ["GET", "/api/servers"], ["GET", `/api/repos/local/game/revisions/${REV}/report`]],
    runner: [["POST", "/runner/v1/claim"], ["POST", "/runner/v1/jobs/1/heartbeat"], ["POST", "/runner/v1/jobs/1/failure"], ["POST", "/runner/v1/jobs/1/result"]],
    admin: [["GET", "/admin/v1/status"], ["POST", "/admin/v1/jobs"], ["GET", "/admin/v1/jobs"], ["GET", "/admin/v1/jobs/1"], ["POST", "/admin/v1/jobs/1/cancel"],
      ["POST", "/admin/v1/jobs/1/retry"], ["POST", "/admin/v1/jobs/1/replace"], ["GET", "/admin/v1/runners"], ["POST", "/admin/v1/runners"], ["POST", "/admin/v1/runners/x/revoke"]],
  } as const;
  const listeners = {
    browser: { url: h.api.url, headers: {} },
    runner: { url: h.api.runnerUrl!, headers: runner.headers() },
    admin: { url: h.api.adminUrl!, headers: { authorization: `Bearer ${adminToken}` } },
  };
  for (const [owner, list] of Object.entries(routes)) {
    for (const [name, listener] of Object.entries(listeners)) {
      if (name === owner) continue;
      for (const [method, path] of list) {
        const r = await call(listener.url, method, path, { headers: listener.headers });
        assert.equal(r.status, 404, `${owner} route ${method} ${path} on the ${name} listener`);
      }
    }
  }
  // And each answers its own (sanity: not 404).
  assert.equal((await call(h.api.url, "GET", "/api/health")).status, 200);
  assert.equal((await h.admin.call("GET", "/admin/v1/status")).status, 200);
  assert.equal((await runner.claimRaw()).status === 404, false);
});

test("A36.3: the admin listener refuses a request without the admin token, with a wrong one, and from a non-loopback Host", async t => {
  const h = await harness(t);
  const token = readToken(h.api);
  assert.equal((await call(h.api.adminUrl!, "GET", "/admin/v1/status")).status, 401);
  assert.equal((await call(h.api.adminUrl!, "GET", "/admin/v1/status", { headers: { authorization: `Bearer ${"0".repeat(64)}` } })).status, 401);
  assert.equal((await call(h.api.adminUrl!, "GET", "/admin/v1/status", { headers: { authorization: `Basic ${token}` } })).status, 401);
  const rebound = await call(h.api.adminUrl!, "GET", "/admin/v1/status", { headers: { authorization: `Bearer ${token}` }, host: "attacker.example:80" });
  assert.equal(rebound.status, 403);
  const port = new URL(h.api.adminUrl!).port;
  assert.equal((await call(h.api.adminUrl!, "GET", "/admin/v1/status", { headers: { authorization: `Bearer ${token}` }, host: `localhost:${port}` })).status, 200);
  // A runner token is not an admin token, and the admin token is not a runner token.
  const runner = await h.admin.addRunner();
  assert.equal((await call(h.api.adminUrl!, "GET", "/admin/v1/status", { headers: { authorization: `Bearer ${runner.token}` } })).status, 401);
  assert.equal((await call(h.api.runnerUrl!, "POST", "/runner/v1/claim", { headers: { authorization: `Bearer ${token}`, "x-lorehub-protocol": "1" }, body: {} })).status, 401);
  // The runner listener has the same loopback checks.
  assert.equal((await call(h.api.runnerUrl!, "POST", "/runner/v1/claim", { headers: runner.headers(), body: {}, host: "attacker.example:80" })).status, 403);
});

test("A36.3: the admin token file is created owner-only (0600 on POSIX), reused at the next start, and never in a response", async t => {
  const h = await harness(t);
  const path = join(h.dataDir, "admin.token");
  const token = readFileSync(path, "utf8").trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  if (POSIX) assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(h.api.processing!.startup.adminTokenCreated, true);
  const status = await h.admin.call("GET", "/admin/v1/status");
  assert.ok(!status.text.includes(token));
  await h.api.stop();
  const again = await h.restart();
  assert.equal(again.processing!.startup.adminTokenCreated, false);
  assert.equal(readFileSync(path, "utf8").trim(), token);
});

test("A36.3 (POSIX): a token file readable by others, or not holding a token, refuses the start; nothing listens", { skip: !POSIX && "POSIX permission bits only" }, async t => {
  const h = await harness(t);
  await h.api.stop();
  const path = join(h.dataDir, "admin.token");
  chmodSync(path, 0o644);
  await assert.rejects(startApi(h.config, "silent", { browser: o => fakeBrowser(o, h.lore) }), /readable by other users/);
  chmodSync(path, 0o600);
  writeFileSync(path, "not a token");
  await assert.rejects(startApi(h.config, "silent", { browser: o => fakeBrowser(o, h.lore) }), /does not hold a token/);
});

test("A36.6 (POSIX): with processing, the data and report directories are created 0700; either open to other users refuses the start", { skip: !POSIX && "POSIX permission bits only" }, async t => {
  const h = await harness(t);
  for (const path of [h.dataDir, h.reportsDir]) assert.equal(statSync(path).mode & 0o777, 0o700, path);
  await h.api.stop();
  for (const [path, what] of [[h.dataDir, "data directory"], [h.reportsDir, "report directory"]] as const) {
    chmodSync(path, 0o750);
    await assert.rejects(startApi(h.config, "silent", { browser: o => fakeBrowser(o, h.lore) }), new RegExp(`the ${what} is accessible to other users \\(mode 750\\)`));
    chmodSync(path, 0o700);
  }
  const api = await startApi(h.config, "silent", { browser: o => fakeBrowser(o, h.lore) });
  await api.stop();
});

test("a malformed admin token file refuses the start (all platforms)", async t => {
  const h = await harness(t);
  await h.api.stop();
  writeFileSync(join(h.dataDir, "admin.token"), "not a token");
  await assert.rejects(startApi(h.config, "silent", { browser: o => fakeBrowser(o, h.lore) }), /does not hold a token/);
  // The failed start released the data directory: a good token file starts again.
  writeFileSync(join(h.dataDir, "admin.token"), `${"a".repeat(64)}\n`);
  const api = await startApi(h.config, "silent", { browser: o => fakeBrowser(o, h.lore) });
  await api.stop();
});

test("runner tokens: revoked → 401 at once; names are unique; scope is the server keys given", async t => {
  const h = await harness(t);
  const runner = await h.admin.addRunner("r1");
  assert.equal((await h.admin.call("POST", "/admin/v1/runners", { name: "r1", servers: ["local"] })).status, 409);
  assert.equal((await h.admin.call("POST", "/admin/v1/runners", { name: "r2", servers: ["nowhere"] })).status, 400);
  const list = await h.admin.call("GET", "/admin/v1/runners");
  assert.equal(list.body.runners.length, 1);
  assert.ok(!list.text.includes(runner.token), "tokens are never listed");
  const revoke = await h.admin.call("POST", "/admin/v1/runners/r1/revoke");
  assert.equal(revoke.status, 200);
  const after = await runner.claimRaw();
  assert.deepEqual([after.status, after.body.code, after.headers.connection], [401, "unauthorized", "close"]);
  assert.equal((await h.admin.call("POST", "/admin/v1/runners/nobody/revoke")).status, 404);
});

test("the listeners' timeout values (PD-16)", () => {
  assert.deepEqual(PROCESSING_TIMEOUTS, { headersTimeoutMs: 10_000, requestTimeoutMs: 120_000, idleTimeoutMs: 30_000, keepAliveTimeoutMs: 5_000, maxConnections: 64 });
  assert.equal(BROWSER_TIMEOUTS.headersTimeoutMs, 10_000);
  assert.equal(BROWSER_TIMEOUTS.requestTimeoutMs, 120_000);
});

/** Sends part of the headers and nothing more; resolves with how long the server kept the socket. */
function slowHeaders(url: string): Promise<number> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const socket = connect(Number(u.port), u.hostname, () => {
      socket.write(`GET /api/health HTTP/1.1\r\nHost: ${u.host}\r\nX-Slow: `);
    });
    socket.on("data", () => { /* a 408 may come first */ });
    socket.on("close", () => resolve(Date.now() - started));
    socket.on("error", () => { /* reset counts as closed */ });
    setTimeout(() => { socket.destroy(); reject(new Error(`${url}: still open after 25 s`)); }, 25_000).unref();
  });
}

test("A35.5: headers sent over more than 10 s are refused on all three listeners", async t => {
  const h = await harness(t);
  const held = await Promise.all([h.api.url, h.api.runnerUrl!, h.api.adminUrl!].map(slowHeaders));
  for (const ms of held) {
    assert.ok(ms >= 9_500, `closed after ${ms} ms, not before the 10 s headers timeout`);
    assert.ok(ms <= 13_000, `closed after ${ms} ms: the 10 s timeout is checked every second`);
  }
});

test("processing off: no runner or admin listener, and the browser API is as before", async t => {
  const dir = (await harness(t)).dir;
  const config = { ...(await makeConfig(dir)), dataDir: join(dir, "plain-data"), processing: null };
  const lore: FakeLore = { repositoryId: ID, base: BASE, calls: 0 };
  const api = await startApi(config, "silent", { browser: o => fakeBrowser(o, lore) });
  t.after(() => api.stop());
  assert.equal(api.runnerUrl, null);
  assert.equal(api.adminUrl, null);
  assert.equal(api.processing, null);
  assert.equal((await call(api.url, "GET", "/api/health")).status, 200);
});

test("A36.1 (API side): the publisher thread gets an empty environment; no variable of the API's, NODE_OPTIONS included", async t => {
  process.env.LOREHUB_TEST_SECRET = "must-not-reach-the-thread";
  t.after(() => { delete process.env.LOREHUB_TEST_SECRET; });
  const h = await harness(t);
  assert.deepEqual(await h.api.processing!.publisher.run({ op: "environment", args: {} }, 10_000), []);
});
