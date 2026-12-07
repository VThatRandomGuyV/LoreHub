// Item 4 (D031): identity and repository authorization on the browser listener, with synthetic
// Access tokens (testIssuer, never a real team), real grants in a SqliteJobStore and a fake Lore
// with two repositories. docs/access-control.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { InjectOptions } from "fastify";
import { FakeClock } from "@lorehub/jobs";
import { SqliteJobStore } from "@lorehub/jobs-sqlite";
import { BrowseError, serverKey, type RepositoryGuard } from "@lorehub/lore-client";
import { errors, type JWTVerifyGetKey } from "jose";
import { Access } from "../src/access.ts";
import type { AuthConfig } from "../src/config.ts";
import type { RepositoryBrowser } from "../src/server.ts";
import { AUDIENCE, TEAM_DOMAIN, testIssuer, type TestIssuer } from "./access-fixtures.ts";
import { ID, OTHER_ID, PORT, REV, SERVERS, envelope, setup } from "./report-fixtures.ts";

const SERVER = serverKey(SERVERS[0]!.url);
const GAME = { server: SERVER, repositoryId: ID, repositoryName: "game" };
const SECRET = { server: SERVER, repositoryId: OTHER_ID, repositoryName: "secret" };
const ALICE = { issuer: TEAM_DOMAIN, subject: "alice" };
const BOB = { issuer: TEAM_DOMAIN, subject: "bob" };

/**
 * A fake Lore with repositories by name. Like LoreBrowser, each read calls the route's guard with
 * the id the name resolves to before reading (the real resolver's retries are tested in
 * lore-client's browse.test.ts, F078). `answerId` makes every answer claim another repository id.
 */
function fakeLore() {
  const names = new Map([["game", ID], ["secret", OTHER_ID]]);
  const state = { names, reads: [] as string[], answerId: null as string | null };
  const idFor = (name: string) => {
    const id = names.get(name);
    if (!id) throw new BrowseError("repository_not_found", "repository not found");
    return id;
  };
  const read = (op: string, name: string, guard?: RepositoryGuard) => {
    guard?.(idFor(name));
    state.reads.push(`${op} ${name}`);
    return state.answerId ?? idFor(name);
  };
  const browser: RepositoryBrowser = {
    stats: () => ({ running: 0, queued: 0, timedOutStillRunning: 0 }),
    repositories: async server => [...names].map(([name, id]) => ({ server, name, id })),
    repository: async (server, name, guard) => ({ server, name, id: read("repository", name, guard), description: "", defaultBranch: "main", createdAt: null }),
    branches: async (_s, name, guard) => ({ repositoryId: read("branches", name, guard), branches: [] }),
    resolveBranch: async (_s, name, branch, guard) => ({ repositoryId: read("resolve", name, guard), branch, revision: REV }),
    history: async (_s, name, anchor, _page, guard) => ({ repositoryId: read("history", name, guard), anchor, revisions: [], nextCursor: null }),
    revision: async (_s, name, revision, guard) => ({
      revision, number: 1, parents: [], message: "m", timestamp: 0, author: null, repositoryId: read("revision", name, guard), base: null, changes: [], warnings: [], incomplete: false,
    }),
    tree: async (_s, name, revision, path, guard) => ({ repositoryId: read("tree", name, guard), revision, path, entries: [] }),
    blob: async (_s, name, _r, _p, guard) => ({ repositoryId: read("blob", name, guard), size: 6, bytes: Buffer.from("SECRET") }),
  };
  return { browser, state };
}

async function world(t: { after(fn: () => unknown): void }, auth: Partial<Extract<AuthConfig, { mode: "cloudflare-access" }>> = {}, keys?: JWTVerifyGetKey) {
  const issuer: TestIssuer = await testIssuer();
  const lore = fakeLore();
  const holder: { store?: SqliteJobStore } = {};
  const access = new Access({ mode: "cloudflare-access", teamDomain: TEAM_DOMAIN, audience: AUDIENCE, community: false, ...auth }, {
    serverKeys: new Map([["local", SERVER]]), store: () => holder.store!, keys: keys ?? issuer.keys,
  });
  const h = setup(t, { browser: lore.browser, access, processingStatus: () => null });
  const store = new SqliteJobStore({ path: join(h.dir, "jobs.db"), clock: new FakeClock(Date.now()) });
  holder.store = store;
  h.defer(() => store.close());
  const get = (url: string, token?: string, headers: Record<string, string> = {}) => h.app.inject({
    method: "GET", url, headers: { host: `127.0.0.1:${PORT}`, ...(token !== undefined && { "cf-access-jwt-assertion": token }), ...headers },
  } as InjectOptions);
  return { ...h, issuer, lore, store, get, alice: await issuer.token("alice"), bob: await issuer.token("bob") };
}

/** Every route that reads a repository, for repository `repo`. */
const repositoryRoutes = (repo: string) => [
  `/api/repos/local/${repo}`, `/api/repos/local/${repo}/branches`, `/api/repos/local/${repo}/resolve?branch=main`,
  `/api/repos/local/${repo}/history/${REV}`, `/api/repos/local/${repo}/revisions/${REV}`, `/api/repos/local/${repo}/revisions/${REV}/report`,
  `/api/repos/local/${repo}/tree/${REV}`, `/api/repos/local/${repo}/blob/${REV}?path=a.txt`,
];

test("a missing or invalid identity token is refused before anything is read, on every path", async t => {
  const w = await world(t);
  w.store.grantRepository(ALICE, GAME);
  const other = await testIssuer("other-key");
  const refused = [
    undefined, "", "not.a.jwt", `${w.alice}x`,
    await other.token("alice"), // signed by a key the team does not publish
    await w.issuer.token("alice", { aud: "another-application" }),
    await w.issuer.token("alice", { iss: "https://other-team.cloudflareaccess.com" }),
    await w.issuer.token("alice", {}, { expiresIn: Math.floor(Date.now() / 1000) - 3600, issuedAt: Math.floor(Date.now() / 1000) - 7200 }),
  ];
  for (const token of refused) {
    for (const url of ["/api/servers", "/api/health", "/api/me", "/", "/no/such/page", ...repositoryRoutes("game")]) {
      const r = await w.get(url, token);
      assert.equal(r.statusCode, 401, `${url} with ${String(token).slice(0, 20)}`);
      assert.equal(r.json().error.code, "unauthenticated");
    }
  }
  // Other credentials are no identity here: a bearer token, or a raw identity header.
  const bearer = await w.get("/api/servers", undefined, { authorization: `Bearer ${w.alice}`, "cf-access-authenticated-user-email": "alice@example.com" });
  assert.equal(bearer.statusCode, 401);
  assert.deepEqual(w.lore.state.reads, [], "no repository was read");
  assert.deepEqual(w.store.principals().map(p => p.lastSeenAt), [null], "no refused token recorded a principal");
});

test("a valid identity without grants is recorded with no access and sees nothing", async t => {
  const w = await world(t);
  w.publish(envelope());
  const me = await w.get("/api/me", w.bob);
  assert.deepEqual(me.json(), { mode: "cloudflare-access", principal: { issuer: TEAM_DOMAIN, subject: "bob", email: "bob@example.com" } });
  assert.deepEqual(w.store.principals().map(p => [p.subject, p.grants.length]), [["bob", 0]]);
  assert.deepEqual((await w.get("/api/servers", w.bob)).json(), []);
  assert.deepEqual((await w.get("/api/health", w.bob)).json(), { ok: true }, "liveness only: no instance-wide Lore activity (F079)");
  for (const url of ["/api/servers/local/repositories", ...repositoryRoutes("game"), `/api/repos/local/game/revisions/${REV}/processing?repositoryId=${ID}`]) {
    const r = await w.get(url, w.bob);
    assert.equal(r.statusCode, 404, url);
    assert.deepEqual(r.json(), { error: { code: "unknown_server", message: "no server is configured with this id" } }, `${url}: like an unconfigured server`);
  }
  assert.deepEqual((await w.get("/api/servers/nowhere/repositories", w.bob)).json().error.code, "unknown_server");
  assert.deepEqual(w.lore.state.reads, []);
});

test("a grant allows exactly its repository; another one answers like a missing one and is never read", async t => {
  const w = await world(t);
  w.store.grantRepository(ALICE, GAME);
  w.publish(envelope());
  assert.deepEqual((await w.get("/api/servers", w.alice)).json(), [{ id: "local", label: "Local Lore" }]);
  assert.deepEqual((await w.get("/api/servers/local/repositories", w.alice)).json(), [{ server: "local", name: "game", id: ID }]);
  for (const url of repositoryRoutes("game")) assert.equal((await w.get(url, w.alice)).statusCode, 200, url);
  assert.equal((await w.get(`/api/repos/local/game/blob/${REV}?path=a.txt`, w.alice)).body, "SECRET");
  assert.equal((await w.get(`/api/repos/local/game/revisions/${REV}/processing?repositoryId=${ID}`, w.alice)).statusCode, 200);

  const readsBefore = w.lore.state.reads.length;
  const missing = (await w.get("/api/repos/local/no-such-repo", w.alice)).json();
  for (const url of [...repositoryRoutes("secret"), `/api/repos/local/game/revisions/${REV}/processing?repositoryId=${OTHER_ID}`]) {
    const r = await w.get(url, w.alice);
    assert.equal(r.statusCode, 404, url);
    assert.deepEqual(r.json(), missing, `${url}: the same answer as a repository that does not exist`);
  }
  assert.equal(w.lore.state.reads.length, readsBefore, "nothing of the other repository was read");
});

test("revocation applies to the next request, also to a report the cache holds; another user's grant does not serve it", async t => {
  const w = await world(t);
  w.store.grantRepository(ALICE, GAME);
  w.store.grantRepository(BOB, SECRET); // bob sees the server, not game
  w.publish(envelope());
  const report = `/api/repos/local/game/revisions/${REV}/report`;
  assert.equal((await w.get(report, w.alice)).json().state, "available");
  assert.equal(w.service.stats().cacheEntries, 1, "the report is cached now");
  assert.equal((await w.get(report, w.bob)).statusCode, 404, "the cache does not serve bob");
  assert.equal(w.store.revokeRepository(ALICE, GAME), true);
  for (const url of [report, ...repositoryRoutes("game")]) assert.equal((await w.get(url, w.alice)).statusCode, 404, url);
  assert.deepEqual((await w.get("/api/servers", w.alice)).json(), [], "nothing left to list");
});

test("grants follow the repository id: a rename keeps them; a name now naming another repository, before or during a read, returns nothing", async t => {
  const w = await world(t);
  w.store.grantRepository(ALICE, GAME);
  w.store.grantRepository(ALICE, { ...SECRET, repositoryId: "e".repeat(32), repositoryName: "unrelated" }); // keeps the server visible
  // Renamed in Lore: same id, new name.
  w.lore.state.names.delete("game");
  w.lore.state.names.set("game-renamed", ID);
  assert.equal((await w.get("/api/repos/local/game-renamed", w.alice)).statusCode, 200);
  assert.equal((await w.get("/api/repos/local/game", w.alice)).json().error.code, "repository_not_found");
  // The old name now names another repository (made again, or renamed onto it): not authorized.
  w.lore.state.names.set("game", OTHER_ID);
  for (const url of repositoryRoutes("game")) assert.equal((await w.get(url, w.alice)).statusCode, 404, url);
  // Mid-read: the name mapped to the granted id, but the answer came from another repository.
  w.lore.state.answerId = OTHER_ID;
  for (const url of repositoryRoutes("game-renamed").filter(u => !u.endsWith("/report"))) {
    const r = await w.get(url, w.alice);
    assert.equal(r.statusCode, 404, url);
    assert.ok(!r.body.includes("SECRET"), `${url}: the other repository's bytes are not sent`);
  }
});

test("community repositories: readable by any signed-in principal only when enabled; never without a valid token", async t => {
  const off = await world(t);
  off.store.setCommunityRepository(SECRET, true);
  assert.deepEqual((await off.get("/api/servers", off.bob)).json(), [], "community visibility is off by default");
  assert.equal((await off.get("/api/repos/local/secret", off.bob)).statusCode, 404);

  const on = await world(t, { community: true });
  on.store.setCommunityRepository(SECRET, true);
  assert.deepEqual((await on.get("/api/servers/local/repositories", on.bob)).json(), [{ server: "local", name: "secret", id: OTHER_ID }]);
  assert.equal((await on.get(`/api/repos/local/secret/blob/${REV}?path=a.txt`, on.bob)).statusCode, 200);
  assert.equal((await on.get("/api/repos/local/game", on.bob)).statusCode, 404, "only the marked repository");
  assert.equal((await on.get("/api/repos/local/secret")).statusCode, 401, "no anonymous community access");
});

test("development mode needs no token and reads everything (explicitly configured only)", async t => {
  const lore = fakeLore();
  const h = setup(t, { browser: lore.browser, access: new Access({ mode: "development" }, { serverKeys: new Map([["local", SERVER]]), store: () => { throw new Error("no store"); } }) });
  const me = await h.app.inject({ method: "GET", url: "/api/me", headers: { host: `127.0.0.1:${PORT}` } });
  assert.deepEqual(me.json(), { mode: "development", principal: null });
  for (const url of repositoryRoutes("secret").filter(u => !u.endsWith("/report"))) {
    assert.equal((await h.app.inject({ method: "GET", url, headers: { host: `127.0.0.1:${PORT}` } })).statusCode, 200, url);
  }
});

test("F079: a signed-in person's health is liveness only, granted or not; development mode keeps the Lore counts", async t => {
  const w = await world(t);
  w.store.grantRepository(ALICE, GAME);
  for (const token of [w.alice, w.bob]) assert.deepEqual((await w.get("/api/health", token)).json(), { ok: true });
  const dev = setup(t, { browser: fakeLore().browser, access: new Access({ mode: "development" }, { serverKeys: new Map([["local", SERVER]]), store: () => { throw new Error("no store"); } }) });
  const health = await dev.app.inject({ method: "GET", url: "/api/health", headers: { host: `127.0.0.1:${PORT}` } });
  assert.deepEqual(health.json(), { ok: true, loreCallsRunning: 0, loreCallsQueued: 0, timedOutStillRunning: 0 });
});

test("the identity provider's keys unavailable (network failure, timeout): 503, nothing read, no principal recorded", async t => {
  const failures: Array<[string, () => Error]> = [
    ["network", () => new TypeError("fetch failed")],
    ["timeout", () => new errors.JWKSTimeout()],
    ["bad key set", () => new errors.JWKSInvalid("not a key set")],
  ];
  for (const [what, failure] of failures) {
    const w = await world(t, {}, async () => { throw failure(); });
    w.store.grantRepository(ALICE, GAME);
    for (const url of ["/api/servers", "/", ...repositoryRoutes("game")]) {
      const r = await w.get(url, w.alice);
      assert.equal(r.statusCode, 503, `${what}: ${url}`);
      assert.deepEqual([r.json().error.code, r.headers["retry-after"]], ["identity_unavailable", "1"], what);
    }
    assert.deepEqual(w.lore.state.reads, [], `${what}: nothing read`);
    assert.deepEqual(w.store.principals().map(p => p.lastSeenAt), [null], `${what}: no principal recorded`);
  }
});
