// Serving the built web app (B-5): exact-path lookup in a map read at startup, index.html
// for app routes, strict headers, and the API and loopback rules unchanged.
import { test } from "node:test";
import { DEV_ACCESS } from "./access-fixtures.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer, type RepositoryBrowser } from "../src/server.ts";
import { loadWebApp, resolveWebRequest, WebAppError, WEB_CSP } from "../src/web.ts";
import { cleanupStack } from "./cleanup.ts";

const PORT = 4300;
const HOST = `127.0.0.1:${PORT}`;
const INDEX = "<!doctype html><title>LoreHub</title><div id=root></div>";
const HASH = "ab".repeat(32);

function build(t: { after(fn: () => unknown): void }) {
  const defer = cleanupStack(t);
  const dir = mkdtempSync(join(tmpdir(), "lorehub-web-"));
  defer(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "index.html"), INDEX);
  writeFileSync(join(dir, "assets", "index-abc.js"), "console.log(1)");
  writeFileSync(join(dir, "assets", "index-abc.css"), "body{}");
  writeFileSync(join(dir, "assets", "index-abc.js.map"), "{}");
  return { dir, defer };
}

/** A browser whose every call fails the test: the web routes must never reach Lore. */
const noLore = new Proxy({}, {
  get: (_t, name) => name === "stats" ? () => ({ running: 0, queued: 0, timedOutStillRunning: 0 }) : () => { throw new Error(`unexpected Lore call ${String(name)}`); },
}) as RepositoryBrowser;

function server(t: { after(fn: () => unknown): void }, withWeb = true) {
  const { dir, defer } = build(t);
  const app = buildServer({ access: DEV_ACCESS, browser: noLore, servers: [{ id: "local", label: "Local", url: "lore://127.0.0.1:41337" }], port: PORT, web: withWeb ? loadWebApp(dir) : null });
  defer(() => app.close());
  return (url: string, extra: { method?: "GET" | "HEAD" | "POST"; host?: string } = {}) =>
    app.inject({ method: extra.method ?? "GET", url, headers: { host: extra.host ?? HOST } });
}

test("loadWebApp reads the build; source maps and unknown types are not served", t => {
  const { dir } = build(t);
  const web = loadWebApp(dir);
  assert.deepEqual([...web.files.keys()].sort(), ["/assets/index-abc.css", "/assets/index-abc.js", "/index.html"]);
  assert.equal(web.index.type, "text/html; charset=utf-8");
  assert.equal(resolveWebRequest(web, "/assets/index-abc.js")?.type, "text/javascript; charset=utf-8");
  assert.equal(resolveWebRequest(web, "/local/game/tree/" + HASH), web.index);
  assert.equal(resolveWebRequest(web, "/assets/missing.js"), null);
});

test("loadWebApp refuses a build without index.html, a missing directory and links", t => {
  const { dir, defer } = build(t);
  rmSync(join(dir, "index.html"));
  assert.throws(() => loadWebApp(dir), (e: unknown) => e instanceof WebAppError && /no index.html/.test(e.message));
  assert.throws(() => loadWebApp(join(dir, "missing")), (e: unknown) => e instanceof WebAppError && /cannot read the web app build/.test(e.message));

  writeFileSync(join(dir, "index.html"), INDEX);
  const outside = mkdtempSync(join(tmpdir(), "lorehub-web-outside-"));
  defer(() => rmSync(outside, { recursive: true, force: true }));
  try {
    symlinkSync(outside, join(dir, "linked"), "junction");
  } catch (e) {
    t.diagnostic(`link test skipped: cannot create a link here (${(e as Error).message})`);
    return;
  }
  assert.throws(() => loadWebApp(dir), (e: unknown) => e instanceof WebAppError && /contains a link/.test(e.message));
});

test("the app's HTML at / and at app routes, with a strict CSP and no caching", async t => {
  const get = server(t);
  for (const url of ["/", "/index.html", "/local/game", `/local/game/tree/${HASH}?path=Content&branch=main`, "/local/game%2Fx/blob/" + HASH]) {
    const r = await get(url);
    assert.equal(r.statusCode, 200, url);
    assert.equal(r.headers["content-type"], "text/html; charset=utf-8", url);
    assert.equal(r.body, INDEX, url);
    assert.equal(r.headers["content-security-policy"], WEB_CSP, url);
    assert.equal(r.headers["x-frame-options"], "DENY", url);
    assert.equal(r.headers["referrer-policy"], "no-referrer", url);
    assert.equal(r.headers["x-content-type-options"], "nosniff", url);
    assert.equal(r.headers["cache-control"], "no-store", url);
  }
  assert.match(WEB_CSP, /default-src 'none'/);
  assert.match(WEB_CSP, /script-src 'self'(;|$)/);
  assert.doesNotMatch(WEB_CSP, /unsafe/);
  const head = await get("/local/game", { method: "HEAD" });
  assert.equal(head.statusCode, 200);
});

test("assets by exact path only; a missing asset is a 404, never HTML", async t => {
  const get = server(t);
  const js = await get("/assets/index-abc.js");
  assert.deepEqual([js.statusCode, js.headers["content-type"], js.body], [200, "text/javascript; charset=utf-8", "console.log(1)"]);
  assert.equal((await get("/assets/index-abc.css")).headers["content-type"], "text/css; charset=utf-8");
  for (const url of ["/assets/missing.js", "/assets/index-abc.js.map"]) {
    const r = await get(url);
    assert.equal(r.statusCode, 404, url);
    assert.equal(JSON.parse(r.body).error.code, "not_found", url);
  }
});

test("traversal attempts only ever reach the map lookup: they get index.html or 404, never a file outside the build", async t => {
  const get = server(t);
  for (const url of ["/../package.json", "/%2e%2e/%2e%2e/package.json", "/assets/../../package.json", "/assets/%2e%2e/index.html", "/..%5c..%5cpackage.json"]) {
    const r = await get(url);
    assert.ok(r.statusCode === 404 || r.body === INDEX, `${url}: ${r.statusCode} ${r.body.slice(0, 40)}`);
  }
});

test("API paths keep JSON errors; only GET and HEAD reach the app; the loopback checks still apply", async t => {
  const get = server(t);
  for (const url of ["/api", "/api/", "/api/nope", "/api/repos/local"]) {
    const r = await get(url);
    assert.equal(r.statusCode, 404, url);
    assert.deepEqual(JSON.parse(r.body).error, { code: "not_found", message: "no such API endpoint" }, url);
  }
  assert.equal((await get("/", { method: "POST" })).statusCode, 404);
  const foreign = await get("/", { host: "rebound.example:4300" });
  assert.equal(foreign.statusCode, 403);
  assert.ok(!foreign.body.includes("<!doctype"));
});

test("without a build, only the API is served", async t => {
  const get = server(t, false);
  const r = await get("/local/game");
  assert.equal(r.statusCode, 404);
  assert.deepEqual(JSON.parse(r.body).error, { code: "not_found", message: "no such page" });
  assert.equal((await get("/api/servers")).statusCode, 200);
});
