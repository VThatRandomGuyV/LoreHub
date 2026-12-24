// Route tests through Fastify's inject, with a fake RepositoryBrowser; and, for limits and
// timeouts, a real LoreBrowser over fake Lore calls. No Lore server needed.
import { test } from "node:test";
import { DEV_ACCESS } from "./access-fixtures.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { InjectOptions } from "fastify";
import { BrowseError, LoreBrowser, LoreCallError, type BrowseErrorCode, type BrowseSession } from "@lorehub/lore-client";
import { allowedHosts, buildServer, isLoopbackAddress, rfc8187, type RepositoryBrowser } from "../src/server.ts";
import { cleanupAll } from "./cleanup.ts";

const PORT = 4300;
const HOST = `127.0.0.1:${PORT}`;
const ID = "01a22fa2fca773059f7dec58cbf7d177";
const h = (n: number) => n.toString(16).padStart(64, "a");
const SERVERS = [{ id: "local", label: "Local Lore", url: "lore://127.0.0.1:41337" }];

/** A fake browser: records calls, returns canned data, or throws what `fail` says. */
function fakeBrowser() {
  const calls: string[] = [];
  let fail: Error | null = null;
  const go = async <T>(call: string, value: T): Promise<T> => {
    calls.push(call);
    if (fail) throw fail;
    return value;
  };
  const browser: RepositoryBrowser = {
    stats: () => ({ running: 1, queued: 2, timedOutStillRunning: 3 }),
    repositories: s => go(`repositories ${s}`, [{ server: s, name: "game", id: ID }]),
    repository: (s, n) => go(`repository ${s} ${n}`, { server: s, name: n, id: ID, description: "", defaultBranch: "main", createdAt: 5 }),
    branches: (s, n) => go(`branches ${s} ${n}`, { repositoryId: ID, branches: [{ name: "main", id: "b", latestRevision: h(3), createdAt: null, isDefault: true }] }),
    resolveBranch: (s, n, b) => go(`resolve ${s} ${n} ${b}`, { repositoryId: ID, branch: b, revision: h(3) }),
    resolveRevision: (s, n, r) => go(`resolve revision ${s} ${n} ${r}`, { repositoryId: ID, revision: h(3), complete: true }),
    history: (s, n, a, p) => go(`history ${s} ${n} ${a.slice(0, 4)} ${p.cursor?.slice(0, 4) ?? "-"} ${p.limit}`,
      { repositoryId: ID, anchor: a, revisions: [], nextCursor: null, ...(p.newer && p.cursor && { previousCursor: a }) }),
    merges: (s, n, r, o) => go(`merges ${s} ${n} ${r.slice(0, 4)} ${o.limit} ${o.commits ?? "-"}`, { repositoryId: ID, revision: r, merges: [] }),
    fileHistory: (s, n, r, p, o) => go(`file history ${s} ${n} ${r.slice(0, 4)} "${p}" ${o.limit}`, { repositoryId: ID, revision: r, path: p, pathKind: "file" as const, entries: [], next: null, end: "added" as const }),
    revision: (s, n, r) => go(`revision ${s} ${n}`, { repositoryId: ID, revision: r, number: 3, parents: [], message: "m", timestamp: 1, author: null, base: null, changes: [], warnings: [], incomplete: false }),
    tree: (s, n, r, p) => go(`tree ${s} ${n} "${p}"`, { repositoryId: ID, revision: r, path: p, entries: [] }),
    blob: (s, n, r, p) => go(`blob ${s} ${n} "${p}"`, { repositoryId: ID, size: 5, bytes: new TextEncoder().encode("<b>x") }),
    download: (s, n, r, p) => go(`download ${s} ${n} "${p}"`, { repositoryId: ID, size: 4, stream: Readable.from([Buffer.from("<b>x")]) }),
  };
  return { browser, calls, setFail: (e: Error | null) => { fail = e; } };
}

function setup(t: { after(fn: () => unknown): void }, browser = fakeBrowser()) {
  const app = buildServer({ access: DEV_ACCESS, browser: browser.browser, servers: SERVERS, port: PORT });
  t.after(() => app.close());
  const get = (url: string, extra: Partial<InjectOptions> = {}) =>
    app.inject({ method: "GET", url, headers: { host: HOST }, ...extra } as InjectOptions);
  return { app, get, ...browser };
}

const errorOf = (body: string) => (JSON.parse(body) as { error: { code: string; message: string } }).error;

// ---------------------------------------------------------------- loopback

test("loopback addresses: 127.0.0.0/8 and ::1, also IPv4-mapped; nothing else", () => {
  for (const a of ["127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1"]) assert.ok(isLoopbackAddress(a), a);
  for (const a of ["192.0.2.5", "::ffff:192.0.2.5", "0.0.0.0", "::", "", undefined, "128.0.0.1", "127.0.0.1.evil"]) assert.ok(!isLoopbackAddress(a), String(a));
  assert.deepEqual([...allowedHosts(4300)], ["127.0.0.1:4300", "localhost:4300", "[::1]:4300"]);
});

test("requests from a non-loopback peer are refused before anything else, unknown routes included", async t => {
  const { get, calls } = setup(t);
  for (const url of ["/api/servers", "/api/servers/local/repositories", "/nothing-here"]) {
    const r = await get(url, { remoteAddress: "192.168.1.20" });
    assert.equal(r.statusCode, 403, url);
    assert.equal(errorOf(r.body).code, "forbidden_host");
  }
  assert.equal((await get("/api/servers", { remoteAddress: "::ffff:127.0.0.1" })).statusCode, 200);
  assert.deepEqual(calls, []);
});

test("the Host header must name the loopback listen address and port (DNS rebinding)", async t => {
  const { get, calls } = setup(t);
  for (const host of ["evil.example:4300", "evil.example", "127.0.0.1", "127.0.0.1:9999", "localhost:80", "[::1]:1", "127.0.0.1:4300.evil.example"]) {
    const r = await get("/api/servers/local/repositories", { headers: { host } });
    assert.equal(r.statusCode, 403, host);
  }
  for (const host of ["127.0.0.1:4300", "localhost:4300", "LocalHost:4300", "[::1]:4300"]) {
    assert.equal((await get("/api/servers", { headers: { host } })).statusCode, 200, host);
  }
  assert.deepEqual(calls, []);
});

const freePort = () => new Promise<number>(resolve => {
  const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
});

test("over a real socket: the server answers 127.0.0.1 and refuses a foreign Host header", async t => {
  const port = await freePort();
  const app = buildServer({ access: DEV_ACCESS, browser: fakeBrowser().browser, servers: SERVERS, port });
  t.after(() => app.close());
  await app.listen({ host: "127.0.0.1", port });
  const status = (host: string) => new Promise<number>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/api/health", headers: { host } }, res => { res.resume(); resolve(res.statusCode!); });
    req.on("error", reject);
    req.end();
  });
  assert.equal(await status(`127.0.0.1:${port}`), 200);
  assert.equal(await status(`rebound.example:${port}`), 403);
});

// ---------------------------------------------------------------- routes

test("health and servers come from the process, not Lore", async t => {
  const { get, calls } = setup(t);
  const health = await get("/api/health");
  assert.deepEqual(health.json(), { ok: true, loreCallsRunning: 1, loreCallsQueued: 2, timedOutStillRunning: 3 });
  assert.deepEqual((await get("/api/servers")).json(), [{ id: "local", label: "Local Lore" }]);
  assert.equal(JSON.stringify((await get("/api/servers")).json()).includes("lore://"), false, "server URLs are never sent");
  assert.deepEqual(calls, []);
});

test("each endpoint calls the browser once with its parameters, and every response is no-store", async t => {
  const { get, calls } = setup(t);
  const cases: [string, string, string][] = [
    ["/api/servers/local/repositories", "repositories local", "no-store"],
    ["/api/repos/local/game", "repository local game", "no-store"],
    ["/api/repos/local/game/branches", "branches local game", "no-store"],
    ["/api/repos/local/game/resolve?branch=feature%2Fx", "resolve local game feature/x", "no-store"],
    ["/api/repos/local/game/resolve?revision=0123456789ab", "resolve revision local game 0123456789ab", "no-store"],
    [`/api/repos/local/game/history/${h(3)}`, "history local game aaaa - 30", "no-store"],
    [`/api/repos/local/game/history/${h(3)}?cursor=${h(1)}&limit=2`, "history local game aaaa aaaa 2", "no-store"],
    [`/api/repos/local/game/merges/${h(3)}`, "merges local game aaaa 30 -", "no-store"],
    [`/api/repos/local/game/merges/${h(3)}?limit=1&commits=100`, "merges local game aaaa 1 100", "no-store"],
    [`/api/repos/local/game/file-history/${h(3)}?path=Content%2FA.uasset`, `file history local game aaaa "Content/A.uasset" 30`, "no-store"],
    [`/api/repos/local/game/file-history/${h(3)}?path=a.txt&limit=2`, `file history local game aaaa "a.txt" 2`, "no-store"],
    [`/api/repos/local/game/revisions/${h(3)}`, "revision local game", "no-store"],
    [`/api/repos/local/game/tree/${h(3)}`, `tree local game ""`, "no-store"],
    [`/api/repos/local/game/tree/${h(3)}?path=Content%2FAI`, `tree local game "Content/AI"`, "no-store"],
    [`/api/repos/local/game/blob/${h(3)}?path=Docs/notes.txt`, `blob local game "Docs/notes.txt"`, "no-store"],
    [`/api/repos/local/game/download/${h(3)}?path=Docs/movie.mp4`, `download local game "Docs/movie.mp4"`, "no-store"],
  ];
  for (const [url, call, cache] of cases) {
    calls.length = 0;
    const r = await get(url);
    assert.equal(r.statusCode, 200, url);
    assert.deepEqual(calls, [call], url);
    assert.equal(r.headers["cache-control"], cache, url);
    assert.equal(r.headers["x-content-type-options"], "nosniff", url);
  }
  assert.deepEqual((await get("/api/repos/local/game/branches")).json(),
    { repositoryId: ID, branches: [{ name: "main", id: "b", latestRevision: h(3), createdAt: null, isDefault: true }] });
  assert.equal((await get(`/api/repos/local/game/tree/${h(3)}`)).json().repositoryId, ID);
  assert.equal((await get(`/api/repos/local/game/history/${h(3)}?cursor=${h(1)}`)).json().previousCursor, h(3), "a later page is asked for the one before it");
});

test("download file names are encoded per RFC 8187 (attr-char only)", () => {
  assert.equal(rfc8187("notes.txt"), "UTF-8''notes.txt");
  assert.equal(rfc8187("it's (draft)*.txt"), "UTF-8''it%27s%20%28draft%29%2A.txt");
  assert.equal(rfc8187("ü 日.uasset"), "UTF-8''%C3%BC%20%E6%97%A5.uasset");
  assert.equal(rfc8187('a"b;c\\d'), "UTF-8''a%22b%3Bc%5Cd");
  for (const name of ["it's (draft)*.txt", "ü 日.uasset", "a!#$&+-.^_`|~b"]) {
    const value = rfc8187(name).slice("UTF-8''".length);
    assert.match(value, /^(?:[A-Za-z0-9!#$&+\-.^_`|~]|%[0-9A-F]{2})*$/, name);
    assert.equal(decodeURIComponent(value), name);
  }
});

test("file content is served as untrusted bytes, never interpreted, shown or downloaded", async t => {
  const { get } = setup(t);
  for (const route of ["blob", "download"]) {
    const r = await get(`/api/repos/local/game/${route}/${h(3)}?path=${encodeURIComponent("Docs/it's (a)*.html")}`);
    assert.equal(r.statusCode, 200, route);
    assert.equal(r.headers["content-type"], "application/octet-stream", route);
    assert.equal(r.headers["content-length"], "4", route);
    assert.equal(r.headers["x-content-type-options"], "nosniff", route);
    assert.equal(r.headers["content-security-policy"], "default-src 'none'; sandbox", route);
    assert.equal(r.headers["content-disposition"], "attachment; filename*=UTF-8''it%27s%20%28a%29%2A.html", route);
    assert.equal(r.headers["cache-control"], "no-store", route);
    assert.equal(r.headers["x-lorehub-repository-id"], ID, route);
    assert.equal(r.body, "<b>x", route);
    // No character of a file name ends the header or its value.
    const odd = await get(`/api/repos/local/game/${route}/${h(3)}?path=${encodeURIComponent('Docs/a"; b=c\r\nX-Evil: 1 é日.exe')}`);
    assert.equal(odd.headers["content-disposition"], "attachment; filename*=UTF-8''a%22%3B%20b%3Dc%0D%0AX-Evil%3A%201%20%C3%A9%E6%97%A5.exe", route);
    assert.equal(odd.headers["x-evil"], undefined, route);
  }
});

test("invalid input is 400 bad_request and never reaches the browser", async t => {
  const { get, calls } = setup(t);
  const urls = [
    "/api/repos/local/game/history/main@2",
    `/api/repos/local/game/history/${"0".repeat(64)}`,
    `/api/repos/local/game/history/${h(3).toUpperCase()}`,
    `/api/repos/local/game/history/${h(3)}?cursor=abc`,
    `/api/repos/local/game/history/${h(3)}?limit=0`,
    `/api/repos/local/game/history/${h(3)}?limit=101`,
    `/api/repos/local/game/history/${h(3)}?limit=1.5`,
    `/api/repos/local/game/history/${h(3)}?limit=1&limit=2`,
    `/api/repos/local/game/tree/${h(3)}?path=../secret`,
    `/api/repos/local/game/tree/${h(3)}?path=%2Fetc`,
    `/api/repos/local/game/tree/${h(3)}?path=a%5Cb`,
    `/api/repos/local/game/tree/${h(3)}?path=a//b`,
    `/api/repos/local/game/tree/${h(3)}?path=a&path=b`,
    `/api/repos/local/game/blob/${h(3)}`,
    "/api/repos/local/game/merges/main",
    `/api/repos/local/game/merges/${h(3)}?limit=0`,
    `/api/repos/local/game/merges/${h(3)}?commits=-1`,
    `/api/repos/local/game/merges/${h(3)}?commits=1&commits=2`,
    `/api/repos/local/game/file-history/${h(3)}`,
    `/api/repos/local/game/file-history/${h(3)}?path=../a`,
    `/api/repos/local/game/file-history/${h(3)}?path=a&limit=0`,
    "/api/repos/local/game/file-history/main?path=a",
    `/api/repos/local/game/blob/${h(3)}?path=`,
    `/api/repos/local/game/download/${h(3)}`,
    `/api/repos/local/game/download/${h(3)}?path=../a`,
    "/api/repos/local/game/download/main?path=a",
    "/api/repos/local/game/resolve",
    "/api/repos/local/game/resolve?revision=0123456789ab&revision=0123456789ac",
    "/api/repos/local/game/resolve?branch=main&revision=0123456789ab",
  ];
  for (const url of urls) {
    const r = await get(url);
    assert.equal(r.statusCode, 400, url);
    assert.equal(errorOf(r.body).code, "bad_request", url);
    assert.equal(r.headers["cache-control"], "no-store", url);
  }
  assert.deepEqual(calls, []);
});

test("browser errors map to the documented status codes, with no-store and client-safe messages", async t => {
  const fake = fakeBrowser();
  const { get } = setup(t, fake);
  const expected: [BrowseErrorCode, number][] = [
    ["bad_request", 400], ["unknown_server", 404], ["repository_not_found", 404], ["branch_not_found", 404], ["branch_empty", 404],
    ["revision_not_found", 404], ["ambiguous_revision", 409], ["path_not_found", 404], ["not_a_directory", 409], ["not_a_file", 409],
    ["too_large", 413], ["busy", 503], ["lore_unavailable", 502], ["lore_error", 502], ["timeout", 504],
  ];
  for (const [code, status] of expected) {
    fake.setFail(new BrowseError(code, `message for ${code}`, { detail: "C:\\Users\\someone\\.lorehub-data\\clones\\x" }));
    const r = await get(`/api/repos/local/game/tree/${h(3)}`); // a hash-pinned route
    assert.equal(r.statusCode, status, code);
    assert.deepEqual(r.json(), { error: { code, message: `message for ${code}` } });
    assert.equal(r.headers["cache-control"], "no-store", code);
    assert.equal(r.headers["retry-after"], code === "busy" ? "1" : undefined, code);
    assert.ok(!r.body.includes("Users"), code);
  }
  fake.setFail(new BrowseError("too_large", "This file is 20 MiB.", { reason: "downloadable" }));
  assert.deepEqual((await get(`/api/repos/local/game/blob/${h(3)}?path=a.bin`)).json(), { error: { code: "too_large", message: "This file is 20 MiB.", reason: "downloadable" } });
});

// ---------------------------------------------------------------- downloads over a real socket

/** A server on a real socket whose downloads are read from one 32 MiB file, far more than a socket buffers. */
async function downloadServer(t: { after(fn: () => unknown): void }, options: { idleMs?: number; lore?: () => Promise<void>; blob?: Promise<void> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-api-test-"));
  const bytes = Buffer.alloc(32 * 1024 * 1024, "LoreHub's test file. ");
  writeFileSync(join(dir, "big.bin"), bytes);
  const streams: Readable[] = [];
  const fake = fakeBrowser().browser;
  const browser: RepositoryBrowser = {
    ...fake,
    blob: async (...args) => { await options.blob; return fake.blob(...args); },
    download: async () => {
      await options.lore?.();
      const stream = createReadStream(join(dir, "big.bin"));
      streams.push(stream);
      await once(stream, "readable"); // opening a new file can take Windows longer than the test's idle limit
      return { repositoryId: ID, size: bytes.length, stream };
    },
  };
  const port = await freePort();
  const app = buildServer({ access: DEV_ACCESS, browser, servers: SERVERS, port, downloadIdleMs: options.idleMs });
  t.after(() => cleanupAll(() => app.close(), () => rmSync(dir, { recursive: true, force: true })));
  await app.listen({ host: "127.0.0.1", port });
  const request = (method = "GET") => httpRequest({ host: "127.0.0.1", port, method, path: `/api/repos/local/game/download/${h(3)}?path=big.bin`, headers: { host: `127.0.0.1:${port}` } });
  /** The response, with nothing read from it yet. */
  const open = (method?: string) => new Promise<IncomingMessage>((resolve, reject) => { request(method).on("response", resolve).on("error", reject).end(); });
  /** A connection that asks for a file's content and, without waiting for it, for the download, and reads nothing. */
  const pipelined = () => {
    const get = (route: string) => `GET /api/repos/local/game/${route}/${h(3)}?path=big.bin HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`;
    const socket = connect(port, "127.0.0.1").on("error", () => {});
    socket.write(get("blob") + get("download"));
    return socket;
  };
  return { app, bytes, streams, request, open, pipelined };
}
const until = async (what: string, check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setTimeout(r, 5));
  assert.ok(check(), what);
};

test("a download arrives whole and closes its file; asking for its headers alone reads nothing", async t => {
  const { bytes, streams, open } = await downloadServer(t);
  const response = await open();
  const hash = createHash("sha256");
  for await (const chunk of response) hash.update(chunk as Buffer);
  assert.deepEqual([response.statusCode, response.headers["content-length"], response.complete], [200, String(bytes.length), true]);
  assert.equal(hash.digest("hex"), createHash("sha256").update(bytes).digest("hex"));
  await until("the file is closed", () => streams[0]!.closed);
  assert.equal((await open("HEAD")).statusCode, 404);
  assert.equal(streams.length, 1);
});

test("a download closes its file when its reader leaves, midway or before the first byte", async t => {
  let started = false, release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  const { streams, open, request } = await downloadServer(t, { lore: async () => { if (streams.length === 1) { started = true; await held; } } });
  const midway = await open();
  midway.on("error", () => {}); // it is this side that ends it
  await new Promise(r => midway.once("data", r));
  assert.equal(streams[0]!.closed, false);
  midway.destroy();
  await until("closed after the reader left", () => streams[0]!.closed);

  const early = request();
  early.on("error", () => {}).end();
  await until("Lore is writing the file", () => started);
  early.destroy();
  await new Promise(r => setTimeout(r, 50)); // the server sees the connection end
  release();
  await until("opened for a reader that is gone, and closed again", () => streams[1]?.closed === true);
});

test("a download ends when its reader takes nothing for a while, not when it is slow", async t => {
  const { streams, open } = await downloadServer(t, { idleMs: 300 });
  const slow = await open();
  slow.on("error", () => {});
  const chunks = slow[Symbol.asyncIterator]();
  for (let i = 0; i < 6; i++) { // 600 ms in all, twice the limit
    for (let read = 0; read < 1024 * 1024;) read += ((await chunks.next()).value as Buffer).length;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(streams[0]!.closed, false, "a slow reader keeps its download");
  await until("closed for a reader that stopped", () => streams[0]!.closed); // nothing read any more
  slow.destroy();
});

test("a download whose turn on its connection hasn't come closes its file when the reader leaves, or takes nothing for a while", async t => {
  let release!: () => void;
  const blob = new Promise<void>(r => { release = r; }); // the answer in front of the download
  t.after(() => release());
  const leaving = await downloadServer(t, { blob });
  const reader = leaving.pipelined();
  await until("ready to be sent", () => leaving.streams.length === 1);
  assert.equal(leaving.streams[0]!.closed, false);
  reader.destroy();
  await until("closed after the reader left", () => leaving.streams[0]!.closed);

  const idle = await downloadServer(t, { blob, idleMs: 300 });
  const stalled = idle.pipelined();
  await until("closed for a reader that waits too long", () => idle.streams[0]?.closed === true);
  stalled.destroy();
});

test("shutting down ends the downloads being sent instead of waiting for their readers", async t => {
  const { app, streams, open } = await downloadServer(t);
  const response = await open();
  const ended = new Promise<string>(r => { response.on("error", () => r("cut short")).on("end", () => r("complete")); });
  await new Promise(r => response.once("data", r));
  response.pause();
  const t0 = performance.now();
  await app.close();
  assert.ok(performance.now() - t0 < 2000);
  assert.equal(streams[0]!.closed, true);
  response.resume();
  assert.equal(await ended, "cut short", "never taken for the whole file");
});

test("unexpected errors are 500 internal_error without details; unknown routes and methods are 404 not_found", async t => {
  const fake = fakeBrowser();
  const { get, app } = setup(t, fake);
  fake.setFail(new Error("secret detail at C:\\data"));
  const r = await get("/api/repos/local/game");
  assert.equal(r.statusCode, 500);
  assert.deepEqual(r.json(), { error: { code: "internal_error", message: "unexpected server error" } });
  for (const [method, url] of [["GET", "/api/nope"], ["GET", "/"], ["POST", "/api/servers"], ["DELETE", "/api/repos/local/game"]] as const) {
    const res = await app.inject({ method, url, headers: { host: HOST } });
    assert.equal(res.statusCode, 404, `${method} ${url}`);
    assert.equal(errorOf(res.body).code, "not_found");
  }
});

// ---------------------------------------------------------------- limits and timeouts through a real LoreBrowser

test("a stalled Lore call: 504 for its caller, 503 busy while it keeps its slot, then the slot is freed", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "lorehub-api-test-"));
  let release!: () => void;
  const stalled = new Promise<void>(r => { release = r; });
  const session = (): BrowseSession => ({
    branches: async () => { await stalled; return []; },
    repository: async () => ({ id: ID, name: "game", remoteUrl: "", defaultBranchName: "main", description: "", created: 0 }),
  }) as unknown as BrowseSession;
  const browser = LoreBrowser.open({
    dataDir, servers: [{ id: "local", url: "lore://127.0.0.1:41337" }],
    limits: { maxConcurrentLoreCalls: 1, maxQueuedLoreCalls: 0, requestTimeoutMs: 100 },
    lockEnvironment: { pid: 1, hostname: "test", isAlive: () => true },
    lister: async () => [{ id: ID, name: "game" }],
    cloner: async (_url, path) => { mkdirSync(path, { recursive: true }); return { repositoryId: ID }; },
    session,
  });
  const app = buildServer({ access: DEV_ACCESS, browser, servers: SERVERS, port: PORT });
  // Release the stalled call first, even if an assertion below failed: browser.close() waits for it.
  // Every step runs even when an earlier one throws (a failed HTTP shutdown still closes the browser).
  t.after(() => cleanupAll(
    () => release(),
    () => app.close(),
    () => browser.close(),
    () => rmSync(dataDir, { recursive: true, force: true }),
  ));
  const get = (url: string) => app.inject({ method: "GET", url, headers: { host: HOST } });

  const t0 = performance.now();
  const first = await get("/api/repos/local/game/branches");
  assert.equal(first.statusCode, 504);
  assert.equal(errorOf(first.body).code, "timeout");
  assert.ok(performance.now() - t0 < 2000);
  assert.deepEqual((await get("/api/health")).json(), { ok: true, loreCallsRunning: 1, loreCallsQueued: 0, timedOutStillRunning: 1 });

  const busy = await get("/api/repos/local/game/branches");
  assert.equal(busy.statusCode, 503);
  assert.equal(busy.headers["retry-after"], "1");

  release();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual((await get("/api/health")).json(), { ok: true, loreCallsRunning: 0, loreCallsQueued: 0, timedOutStillRunning: 0 });
});

test("Lore failures carrying local paths never reach the response body", async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "lorehub-api-test-"));
  const browser = LoreBrowser.open({
    dataDir, servers: [{ id: "local", url: "lore://127.0.0.1:41337" }],
    lockEnvironment: { pid: 1, hostname: "test", isAlive: () => true },
    lister: async (_url, workingDirectory) => { throw new LoreCallError("repository list", 28, `Disconnected; in ${workingDirectory}`); },
  });
  const app = buildServer({ access: DEV_ACCESS, browser, servers: SERVERS, port: PORT });
  t.after(() => cleanupAll(
    () => app.close(),
    () => browser.close(),
    () => rmSync(dataDir, { recursive: true, force: true }),
  ));
  for (const url of ["/api/servers/local/repositories", "/api/repos/local/game", "/api/servers/elsewhere/repositories"]) {
    const r = await app.inject({ method: "GET", url, headers: { host: HOST } });
    assert.ok(!r.body.includes(dataDir) && !r.body.includes(dataDir.replaceAll("\\", "/")), url);
    assert.ok(!r.body.includes("Disconnected"), url);
  }
  const r = await app.inject({ method: "GET", url: "/api/servers/local/repositories", headers: { host: HOST } });
  assert.deepEqual([r.statusCode, errorOf(r.body).code], [502, "lore_unavailable"]);
  const unknown = await app.inject({ method: "GET", url: "/api/servers/elsewhere/repositories", headers: { host: HOST } });
  assert.deepEqual([unknown.statusCode, errorOf(unknown.body).code], [404, "unknown_server"]);
});
