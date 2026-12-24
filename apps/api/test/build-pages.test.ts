/**
 * Game builds in the browser (docs/builds.md, "Builds in the browser"): what a reader sees and
 * downloads, what an owner may start, and what everyone else is refused. Real listeners and job
 * store, synthetic sign-in, a fake Lore side and a scripted builder.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { request, type IncomingMessage } from "node:http";
import { readFileSync, rmSync } from "node:fs";
import type { BuildChanges, RepositoryBuilds, RevisionBuilds } from "@lorehub/api-types";
import { parseRecipe } from "@lorehub/builds";
import { followFirstParents } from "../src/builds/first-parents.ts";
import { AUDIENCE, TEAM_DOMAIN, testIssuer } from "./access-fixtures.ts";
import { FakeBuilder } from "./fake-builder.ts";
import { ID, SERVER_KEYS, call, harness, sha256 } from "./processing/harness.ts";

const ORIGIN = "https://lorehub.example";
const OTHER_ID = "9".repeat(32);
const ALICE = { issuer: TEAM_DOMAIN, subject: "alice" }, BOB = { issuer: TEAM_DOMAIN, subject: "bob" };
const GAME = { server: SERVER_KEYS.local, repositoryId: ID, repositoryName: "game" };
/** The branch `main`, oldest first, and a revision beside it. */
const [R1, R2, R3, R4, SIDE] = ["1", "2", "3", "4", "5"].map(c => c.repeat(64)) as [string, string, string, string, string];
const PARENTS = { [R4]: R3, [R3]: R2, [R2]: R1, [SIDE]: R1 };

/** Alice owns the repository and Bob reads it; it builds `main` for Windows. */
async function world(t: { after(fn: () => unknown): void }, options: { limits?: object; downloads?: boolean; community?: boolean } = {}) {
  const issuer = await testIssuer();
  const h = await harness(t, {
    builds: options.limits ?? {}, downloads: options.downloads ?? true, accessKeys: issuer.keys,
    auth: { mode: "cloudflare-access", teamDomain: TEAM_DOMAIN, audience: AUDIENCE, community: options.community ?? false, publicOrigin: ORIGIN },
  });
  Object.assign(h.lore, { head: R4, parents: { ...PARENTS } });
  const store = h.api.processing!.jobs, [alice, bob] = [await issuer.token("alice"), await issuer.token("bob")];
  store.grantRepository(ALICE, GAME, "owner");
  store.grantRepository(BOB, GAME);
  const token = (await h.admin.call("POST", "/admin/v1/runners", { name: "secret-builder-name", kind: "builds", servers: ["local"] })).body.token as string;
  const target = (await h.admin.call("POST", "/admin/v1/builds/configurations", { server: "local", repository: "game", engine: "godot", engineVersion: "4.8" })).body.configuration.id as string;
  const builder = new FakeBuilder(h.api.builderUrl!, token);
  const get = (path: string, who: string | null = bob, id = ID) =>
    call(h.api.url, "GET", `/api/repos/local/game/${path}${path.includes("?") ? "&" : "?"}repositoryId=${id}`, { headers: who === null ? {} : { "cf-access-jwt-assertion": who } });
  const post = (path: string, body: object = {}, who = alice, headers: Record<string, string> = {}, id = ID) =>
    call(h.api.url, "POST", `/api/servers/local/repositories/${id}/builds${path}`, { headers: { "cf-access-jwt-assertion": who, "x-lorehub-request": "1", origin: ORIGIN, ...headers }, body });
  const targets = (path: string, body: object, who = alice, headers: Record<string, string> = {}, id = ID) =>
    call(h.api.url, "POST", `/api/servers/local/repositories/${id}/build-targets${path}`, { headers: { "cf-access-jwt-assertion": who, "x-lorehub-request": "1", origin: ORIGIN, ...headers }, body });
  /** The operator lets the repository's owners set up builds. */
  const allow = async (over: object = {}) => assert.equal((await h.admin.call("POST", "/admin/v1/builds/permissions", { server: "local", repository: "game", ...over })).status, 200);
  const run = (revision: string) => h.admin.call("POST", "/admin/v1/builds", { configurationId: target, revision });
  /** Builds a revision successfully, or with `null` fails it. */
  const built = async (revision: string, bytes: Buffer | null) => { await run(revision); return bytes ? builder.build(bytes) : builder.fail(); };
  const queued = () => h.api.builds!.store.list({}).length;
  return { h, store, alice, bob, target, builder, get, post, targets, allow, run, built, queued };
}

test("a broken revision: the last good package stays easy to find and downloads as recorded, and the revisions since are named", async t => {
  const w = await world(t);
  const game = Buffer.from("a game ".repeat(50_000));
  await w.built(R2, game);
  await w.built(R4, null);

  const page = (await w.get(`revisions/${R4}/builds`)).body as RevisionBuilds;
  const { build } = page.targets[0]!;
  assert.deepEqual([page.downloads, page.canManage, build!.state, build!.message, build!.summary], [true, false, "failed", "The game's scripts don't compile.", "scripts/main.gd:4: no"]);
  assert.equal(((await w.get(`revisions/${R3}/builds`)).body as RevisionBuilds).targets[0]!.build, null, "a target is listed before it was built");

  const all = await w.get("builds");
  const { targets, builds, next, kept } = all.body as RepositoryBuilds;
  assert.deepEqual([targets[0]!.lastSuccessful?.id, targets[0]!.newest?.id, builds.map(b => [b.id, b.state]), next], ["1", "2", [["2", "failed"], ["1", "succeeded"]], null]);
  assert.deepEqual(targets[0]!.lastSuccessful!.package, { bytes: game.length, sha256: sha256(game), state: "available" });
  assert.deepEqual(kept, { packagesPerTarget: 5, packageBytes: 20 * 1024 ** 3, logs: 200 });
  for (const hidden of ["secret-builder-name", "packagePath", "lease", w.h.dir.replaceAll("\\", "\\\\")]) assert.ok(!all.text.includes(hidden), hidden);

  const changes = (await w.get("builds/2/changes")).body as BuildChanges;
  assert.deepEqual([changes.state, changes.previous?.id, changes.count, changes.revisions.map(r => r.revision), changes.settingsChanged], ["found", "1", 2, [R4, R3], false], "this revision and the ones back to the good one");

  const sent = await call(w.h.api.url, "GET", `/api/repos/local/game/builds/1/package?repositoryId=${ID}`, { headers: { "cf-access-jwt-assertion": w.bob } });
  assert.deepEqual([sent.status, sha256(sent.text), sent.headers["content-length"], sent.headers["cache-control"], sent.headers["content-disposition"]],
    [200, sha256(game), String(game.length), "no-store", `attachment; filename*=UTF-8''game-windows-x86_64-${R2.slice(0, 8)}.zip`]);
  assert.equal((await w.get("builds/2/package")).body.error.code, "package_unavailable", "a failed build has none");
});

test("a target that builds something else now: the old package stays what it was, and the revision can be built as the target is now", async t => {
  const w = await world(t);
  const configure = (platform: string) => w.h.admin.call("POST", "/admin/v1/builds/configurations", { server: "local", repository: "game", name: "playtest", engine: "godot", engineVersion: "4.8", platform });
  const target = (await configure("linux-x86_64")).body.configuration.id as string;
  w.h.api.builds!.removeConfiguration(w.target);
  const start = () => w.post("", { target, revision: R4 });
  /** The revision's build, the last successful one and the newest one: what each is for, and whether that is still what the target builds. */
  const shown = async () => {
    const [page, all] = [(await w.get(`revisions/${R4}/builds`)).body as RevisionBuilds, (await w.get("builds")).body as RepositoryBuilds];
    assert.deepEqual([page.targets.length, all.targets.length, page.targets[0]!.target], [1, 1, all.targets[0]!.target]);
    const brief = (b: (typeof page.targets)[0]["build"]) => b && [b.id, b.platform, b.package?.state, b.earlierSettings];
    return { now: page.targets[0]!.target.platform, revision: brief(page.targets[0]!.build), last: brief(all.targets[0]!.lastSuccessful), newest: brief(all.targets[0]!.newest), list: all.builds.map(brief) };
  };

  await start();
  await w.builder.build(Buffer.from("for linux"));
  const linux = ["1", "linux-x86_64", "available", false], before = ["1", "linux-x86_64", "available", true], windows = ["2", "windows-x86_64", "available", false];
  assert.deepEqual(await shown(), { now: "linux-x86_64", revision: linux, last: linux, newest: linux, list: [linux] });

  await configure("windows-x86_64");
  assert.deepEqual(await shown(), { now: "windows-x86_64", revision: before, last: before, newest: before, list: [before] }, "before it is built again");
  assert.equal((await w.get("builds/1/package")).text, "for linux");
  const started = await start();
  assert.deepEqual([started.status, started.body.build.platform, started.body.build.earlierSettings], [201, "windows-x86_64", false]);
  assert.deepEqual([(await start()).status, w.queued()], [200, 2], "asked twice, queued once");
  assert.deepEqual((await shown()).last, before, "while it waits, the old package is the last good one");
  await w.builder.build(Buffer.from("for windows"));
  assert.deepEqual(await shown(), { now: "windows-x86_64", revision: windows, last: windows, newest: windows, list: [windows, before] }, "after it was built again");
  const sent = await Promise.all(["1", "2"].map(async id => { const { text, headers } = await w.get(`builds/${id}/package`); return [text, String(headers["content-disposition"]).split("''")[1]]; }));
  assert.deepEqual(sent, [["for linux", `game-playtest-linux-x86_64-${R4.slice(0, 8)}.zip`], ["for windows", `game-playtest-windows-x86_64-${R4.slice(0, 8)}.zip`]]);

  // Set back, the first package fits again: nothing needs to be built.
  await configure("linux-x86_64");
  assert.deepEqual([(await shown()).revision, (await start()).body.build.id, w.queued()], [linux, "1", 2]);
});

test("logs and summaries of any builder are shown without local paths, and stay as they came for the operator", async t => {
  const w = await world(t, { downloads: false });
  const editor = "/srv/private/My Engines/godot-4.8/godot", summary = `The engine could not be started: spawn ${editor} ENOENT\nscripts/main.gd:4: no`;
  const text = `Engine: godot 4.8\nERROR: can't read "${editor}".\n   at: load (res://main.gd:4)\nC:\\Private Engines\\godot.exe\n`;
  await w.run(R4);
  const claimed = (await w.builder.claim()).body; // it sends what a builder from before the names <editor> and <templates> sent
  await w.builder.part("log", claimed, 0, Buffer.from(text));
  const log = async () => (await w.get("builds/1/log")).text, clean = 'Engine: godot 4.8\nERROR: can\'t read "<hidden path>\n   at: load (res://main.gd:4)\n<hidden path>\n';
  assert.equal(await log(), clean, "while it runs");
  assert.equal((await w.builder.post("builds/1/failure", { leaseToken: claimed.leaseToken, code: "engine_not_installed", summary })).status, 200);
  assert.equal(await log(), clean);

  await w.built(R2, Buffer.from("a game"));
  const pages = await Promise.all([`revisions/${R4}/builds`, "builds", "builds/1/changes"].map(async path => (await w.get(path)).text)), retried = (await w.post("/1/cancel")).text;
  for (const page of [...pages, retried]) assert.ok(!/srv|private|Engines/i.test(page), page);
  for (const page of [pages[0]!, pages[1]!, retried]) assert.ok(page.includes(JSON.stringify("The engine could not be started: spawn <hidden path>\nscripts/main.gd:4: no")));

  const operator = (await w.h.admin.call("GET", "/admin/v1/builds/1")).body.build;
  assert.deepEqual([operator.summary, readFileSync(w.h.api.builds!.files.path("logs", "1"), "utf8")], [summary, text]);
});

test("a log is plain text that nothing interprets, while the build runs and after", async t => {
  const w = await world(t);
  await w.run(R4);
  assert.equal((await w.get("builds/1/log")).status, 404, "not started");
  const claimed = (await w.builder.claim()).body;
  await w.builder.part("log", claimed, 0, Buffer.from("\x1b[31m<script>alert(1)</script>\n"));
  const log = await w.get("builds/1/log");
  assert.deepEqual([log.status, log.text, log.headers["content-type"], log.headers["x-content-type-options"], log.headers["content-security-policy"]],
    [200, " [31m<script>alert(1)</script>\n", "text/plain; charset=utf-8", "nosniff", "default-src 'none'; sandbox"]);
});

test("ancestry is shown only when it is proven", async t => {
  const w = await world(t);
  const changes = async (id: string) => (await w.get(`builds/${id}/changes`)).body as BuildChanges;
  await w.built(R4, null);
  assert.equal((await changes("1")).state, "none", "the target was never built");
  await w.built(SIDE, Buffer.from("beside"));
  const beside = await changes("1");
  assert.deepEqual([beside.state, beside.previous?.revision, beside.revisions], ["not_in_history", SIDE, []], "a success on another line is not what this revision broke");
  w.h.lore.parents = undefined;
  assert.equal((await w.get("builds/1/changes")).status, 502, "Lore doesn't answer: no claim at all");

  // A listing that leaves a revision out: R3 names R2, and R1 follows.
  const entry = (revision: string, parent: string) => ({ revision, number: 1, parents: [parent], message: null, timestamp: null, author: null });
  const line = await followFirstParents(async anchor => ({ repositoryId: ID, anchor, revisions: [entry(R4, R3), entry(R3, R2), entry(R1, SIDE)], nextCursor: null }), R4, r => r === R1);
  assert.deepEqual([line.end, line.found], ["unknown", null]);
});

test("downloads off, a removed package and a lost file are three different answers; the operator's path works in all of them", async t => {
  const off = await world(t, { downloads: false });
  await off.built(R1, Buffer.from("one"));
  assert.deepEqual([(await off.get("builds")).body.downloads, (await off.get("builds/1/package")).body.error.code], [false, "downloads_off"]);
  assert.equal(readFileSync((await off.h.admin.call("GET", "/admin/v1/builds/1")).body.packagePath, "utf8"), "one");

  const w = await world(t, { limits: { keepPackages: 1 } });
  await w.built(R1, Buffer.from("one"));
  await w.built(R2, Buffer.from("two"));
  const state = async (n: number) => ((await w.get("builds")).body as RepositoryBuilds).builds.map(b => b.package!.state)[n];
  assert.deepEqual([await state(1), await state(0)], ["expired", "available"]);
  assert.match((await w.get("builds/1/package")).body.error.message, /removed to make room/);
  rmSync(w.h.api.builds!.files.path("packages", "2"));
  assert.deepEqual([await state(0), (await w.get("builds/2/package")).body.error.code], ["missing", "package_unavailable"]);
  assert.equal(((await w.get("builds")).body as RepositoryBuilds).targets[0]!.lastSuccessful, null, "nothing is offered that isn't there");
});

test("every request is authorized for the repository's id: revoked, community, another repository's builds, no sign-in", async t => {
  const w = await world(t, { community: true });
  await w.built(R1, Buffer.from("one"));
  await w.built(R2, null);
  const paths = [`revisions/${R1}/builds`, "builds", "builds/2/changes", "builds/1/package"];
  for (const path of paths) {
    assert.equal((await w.get(path)).status, 200, path);
    assert.equal((await w.get(path, null)).status, 401, `${path}: signed out`);
    assert.equal((await w.get(path, w.bob, OTHER_ID)).body.error.code, "repository_not_found", `${path}: an id he can't read`);
  }
  // A build of another repository, asked for through one he can read: like one that doesn't exist.
  const other = w.h.api.builds!.store.configure({ server: SERVER_KEYS.local, repositoryId: OTHER_ID, repositoryName: "secret", name: "x", branch: "main", recipe: parseRecipe({ engine: "godot", engineVersion: "4.8", platform: "linux-x86_64" }), timeoutMs: 1000 });
  const foreign = w.h.api.builds!.run(other.configuration.id, R1).build.id;
  for (const path of ["changes", "log", "package"]) assert.deepEqual((await w.get(`builds/${foreign}/${path}`)).body, (await w.get(`builds/999/${path}`)).body, path);
  assert.deepEqual([(await w.post(`/${foreign}/cancel`)).body.error.code, (await w.post(`/${foreign}/retry`)).body.error.code, (await w.post("", { target: other.configuration.id })).body.error.code], Array(3).fill("build_not_found"));
  assert.equal(w.h.api.builds!.build(foreign).state, "queued");

  w.store.revokeRepository(BOB, GAME);
  for (const path of paths) assert.equal((await w.get(path)).status, 404, `${path}: revoked`);
  w.store.setCommunityRepository(GAME, true);
  for (const path of paths) assert.equal((await w.get(path)).status, 200, `${path}: a community reader`);
  assert.equal(((await w.get("builds")).body as RepositoryBuilds).canManage, false);
  w.store.setCommunityRepository(GAME, false);
  assert.equal((await w.get("builds/1/package")).status, 404, "no longer a community repository");
});

test("an owner starts, retries and cancels; a reader, another site and development mode can't", async t => {
  const w = await world(t);
  const started = await w.post("", { target: w.target });
  assert.deepEqual([started.status, started.body.created, started.body.build.revision, started.body.build.state], [201, true, R4, "queued"], "the head of the trusted branch");
  assert.deepEqual([(await w.post("", { target: w.target, revision: R4 })).status, w.queued()], [200, 1], "asked twice, queued once");
  assert.equal((await w.post("/1/retry")).body.error.code, "build_active");
  assert.equal((await w.post("/1/cancel")).body.build.state, "cancelled");
  assert.deepEqual([(await w.post("/1/retry")).body.build.retryOf, (await w.post("", { target: w.target, revision: R2 })).body.build.revision], ["1", R2]);

  const before = w.queued();
  for (const [path, body] of [["", { target: w.target, revision: R1 }], ["/1/retry", {}], ["/2/cancel", {}]] as const) {
    assert.equal((await w.post(path, body, w.bob)).body.error.code, "repository_not_found", `a reader: ${path}`);
    assert.equal((await w.post(path, body, w.alice, { origin: "https://evil.example" })).body.error.code, "forbidden_origin", path);
  }
  for (const body of [{}, { target: w.target, branch: "x" }, { target: w.target, revision: "main" }]) assert.equal((await w.post("", body)).status, 400);
  assert.deepEqual([w.queued(), w.h.api.builds!.build("2").state], [before, "queued"]);

  const dev = await harness(t, { builds: {}, downloads: true });
  const answer = await call(dev.api.url, "GET", `/api/repos/local/game/builds?repositoryId=${ID}`);
  assert.deepEqual([answer.status, answer.body.canManage, (await call(dev.api.url, "POST", `/api/servers/local/repositories/${ID}/builds`, { body: { target: "1" } })).status], [200, false, 404]);
});

test("nothing is queued unless the revision is proven to be on the trusted branch, by somebody who still owns the repository", async t => {
  const w = await world(t);
  await w.built(SIDE, null); // the operator vouched for it; an owner can't
  const refused = async (what: string, code: string, body: object = { target: w.target, revision: R1 }, path = "") => {
    assert.deepEqual([(await w.post(path, body)).body.error.code, w.queued()], [code, 1], what);
  };
  await refused("a revision beside the branch", "revision_not_trusted", { target: w.target, revision: SIDE });
  await refused("its retry", "revision_not_trusted", {}, "/1/retry");
  /** The revision at this place of a long line; the head's is 1. */
  const at = (place: number) => (place === 1 ? R4 : place.toString(16).padStart(64, "0"));
  w.h.lore.parents = Object.fromEntries(Array.from({ length: 1200 }, (_, i) => [at(i + 1), at(i + 2)]));
  await refused("the 1,001st revision, the head included", "revision_not_trusted", { target: w.target, revision: at(1001) });
  w.h.lore.parents = undefined;
  await refused("Lore doesn't give the history", "lore_unavailable");
  w.h.lore.parents = { ...PARENTS };
  w.h.lore.down = true;
  await refused("Lore is down", "lore_unavailable");
  w.h.lore.down = false;
  w.h.lore.repositoryId = OTHER_ID;
  await refused("another repository has the name now", "repository_not_found");
  w.h.lore.repositoryId = ID;
  // While Lore answers, the operator points the target at another branch, or the grant is revoked.
  w.h.lore.reading = () => { void w.h.api.builds!.store.configure({ ...w.h.api.builds!.configuration(w.target), branch: "release" }); };
  await refused("the trusted branch changed meanwhile", "revision_not_trusted");
  w.h.api.builds!.store.configure({ ...w.h.api.builds!.configuration(w.target), branch: "main" });
  w.store.grantRepository(BOB, GAME, "owner");
  w.h.lore.reading = () => { w.store.revokeRepository(ALICE, GAME); };
  await refused("the owner lost the repository meanwhile", "unknown_server");
});

test("an owner sets a target up within the operator's permission, and a wrong directory leaves the last package alone", async t => {
  const w = await world(t);
  w.h.api.builds!.removeConfiguration(w.target);
  const page = async () => (await w.get("builds", w.alice)).body as RepositoryBuilds;
  const add = async (over: object = {}) => w.targets("", { version: (await page()).setup!.version, platform: "windows-x86_64", engineVersion: "4.8", projectDir: "game", ...over });
  assert.deepEqual([(await page()).setup, (await w.targets("", { version: "", platform: "windows-x86_64", engineVersion: "4.8" })).body.error.code], [null, "setup_not_allowed"], "nothing without the operator");

  await w.allow({ timeoutMinutes: 30 });
  const { version, ...setup } = (await page()).setup!;
  assert.deepEqual(setup, { branch: "main", engine: "godot", engineVersions: [], automatic: false, timeoutMinutes: 30, addable: ["windows-x86_64", "linux-x86_64", "web"], editable: [] });
  assert.equal(((await w.get("builds")).body as RepositoryBuilds).setup, null, "a reader isn't told");
  assert.equal((await add()).body.error.code, "engine_unavailable", "no builder has connected");
  await w.builder.claim({ godot: ["4.4.1", "4.10", "4.8"] });
  assert.deepEqual((await page()).setup!.engineVersions, ["4.10", "4.8", "4.4.1"]);

  const added = await add();
  const { id, ...target } = added.body.target;
  assert.deepEqual([added.status, target], [201, { name: "windows-x86_64", branch: "main", engine: "godot", engineVersion: "4.8", platform: "windows-x86_64", automatic: false }]);
  assert.deepEqual([w.queued(), w.h.api.builds!.configuration(id).timeoutMs], [0, 1_800_000], "built when asked");
  const start = () => w.post("", { target: id, revision: R4 });
  await start();
  const game = Buffer.from("a game");
  assert.equal((await w.builder.build(game)).recipe.projectDir, "game");

  const changed = await w.targets(`/${id}`, { version: (await page()).setup!.version, engineVersion: "4.8", projectDir: "gmae", preset: "Demo" });
  assert.deepEqual([changed.status, changed.body.created, (await page()).setup!.editable], [200, false, [{ target: id, projectDir: "gmae", preset: "Demo" }]]);
  await start();
  await w.builder.fail("project_not_found", "There is no project.godot in gmae. This revision has one in: game.");
  const [shown] = (await page()).targets, sent = await w.get("builds/1/package");
  assert.deepEqual([shown!.newest!.state, shown!.newest!.summary, shown!.lastSuccessful!.id, shown!.lastSuccessful!.earlierSettings], ["failed", "There is no project.godot in gmae. This revision has one in: game.", "1", true]);
  assert.deepEqual([sent.status, sha256(sent.text)], [200, sha256(game)]);
});

test("a target added with automatic builds is built at once and for the next push; without them nothing starts by itself", async t => {
  const w = await world(t);
  w.h.api.builds!.removeConfiguration(w.target);
  await w.builder.claim();
  const add = async (platform: string) => (await w.targets("", { version: ((await w.get("builds", w.alice)).body as RepositoryBuilds).setup!.version, platform, engineVersion: "4.8" })).body.target;
  await w.allow({ automatic: true });
  const windows = await add("windows-x86_64");
  await w.allow({ automatic: false });
  const linux = await add("linux-x86_64");
  const built = () => w.h.api.builds!.store.list({}).map(b => [b.configurationId, b.revision, b.trigger]);
  assert.deepEqual([windows.automatic, linux.automatic, built()], [true, false, [[windows.id, R4, "automatic"]]]);
  w.h.lore.head = SIDE;
  await w.h.api.buildDiscovery!.check();
  assert.deepEqual(built()[0], [windows.id, SIDE, "automatic"]);
  assert.equal(built().length, 2);
});

test("a revoked builder's engine versions are gone at once: from the page, for a form that is open, and while its build still runs, also after a restart", async t => {
  const w = await world(t);
  const setup = async () => ((await w.get("builds", w.alice)).body as RepositoryBuilds).setup!;
  const configurations = () => w.h.api.builds!.store.configurations();
  const register = async (name: string) => new FakeBuilder(w.h.api.builderUrl!, (await w.h.admin.call("POST", "/admin/v1/runners", { name, kind: "builds", servers: ["local"] })).body.token);
  const revoke = async (name: string) => assert.equal((await w.h.admin.call("POST", `/admin/v1/runners/${name}/revoke`)).status, 200);
  const save = ({ version }: { version: string }, path = "") => w.targets(path, { version, engineVersion: "4.8", projectDir: "game", ...(path === "" && { platform: "linux-x86_64" }) });
  const refused = async (what: string, opened: { version: string }, before = configurations()) => {
    for (const path of ["", `/${w.target}`]) assert.deepEqual([(await save(opened, path)).body.error.code, configurations()], ["engine_unavailable", before], `${what}: ${path || "a new target"}`);
  };
  await w.allow();

  // Two builders have the version, then one, then none.
  await w.builder.claim();
  const second = await register("second");
  await second.claim({ godot: ["4.8", "4.10"] });
  await revoke("secret-builder-name");
  assert.deepEqual((await setup()).engineVersions, ["4.10", "4.8"], "the other builder has it too");
  assert.equal((await save(await setup(), `/${w.target}`)).status, 200);
  const opened = await setup();
  await revoke("second");
  assert.deepEqual(await setup(), { ...opened, engineVersions: [] }, "nothing else about the setup has changed");
  await refused("the form was open", opened);

  // The only builder is revoked while Lore answers a save.
  await (await register("third")).claim();
  const before = configurations();
  w.h.lore.listing = () => { w.h.lore.listing = undefined; w.store.revokeRunner("third"); };
  assert.deepEqual([(await save(await setup())).body.error.code, configurations()], ["engine_unavailable", before]);

  // One that builds asks for nothing: its running build shows that it is there, until it is revoked.
  const busy = await register("busy");
  await w.run(R4);
  assert.equal((await busy.claim()).body.build.id, "1");
  const restart = async () => { await w.h.api.stop(); await w.h.restart(); };
  await restart();
  assert.deepEqual((await setup()).engineVersions, ["4.8"], "after a restart it is known by its build");
  const form = await setup(), running = () => w.h.api.builds!.store.list({ state: "running" }).length;
  await w.run(R3);
  const waiting = async () => (await w.h.admin.call("GET", "/admin/v1/builds/2")).body.build.waiting;
  assert.equal(await waiting(), "queued");
  await revoke("busy");
  for (const when of ["at once", "after a restart"]) {
    assert.deepEqual([(await setup()).engineVersions, running(), await waiting(), w.h.api.builds!.status().builders], [[], 1, "no_builder", []], when);
    await refused(when, form);
    if (when === "at once") await restart();
  }
});

test("nobody else sets targets up, and an owner nothing the operator holds", async t => {
  const w = await world(t);
  await w.allow({ platforms: ["windows-x86_64", "linux-x86_64"], branch: "main" });
  await w.builder.claim();
  const version = async () => ((await w.get("builds", w.alice)).body as RepositoryBuilds).setup!.version;
  const valid = { engineVersion: "4.8", projectDir: "game" }, linux = { ...valid, platform: "linux-x86_64" };
  const store = w.h.api.builds!.store, before = store.configurations();
  /** Each is tried with the present version, so that nothing but its own reason refuses it. */
  const refused = async (what: string, code: string, path: string, body: object, who = w.alice, headers = {}, id = ID) => {
    assert.equal((await w.targets(path, { version: await version(), ...body }, who, headers, id)).body.error.code, code, what);
    assert.deepEqual(store.configurations(), before, what);
  };
  await refused("a reader adds", "repository_not_found", "", linux, w.bob);
  await refused("a reader changes", "repository_not_found", `/${w.target}`, valid, w.bob);
  await refused("another site", "forbidden_origin", "", linux, w.alice, { origin: "https://evil.example" });
  await refused("another repository", "repository_not_found", "", linux, w.alice, {}, OTHER_ID);
  await refused("a platform that isn't allowed", "setup_not_allowed", "", { ...linux, platform: "web" });
  await refused("a name that is taken", "setup_not_allowed", "", { ...linux, platform: "windows-x86_64" });
  await refused("a version no builder has", "engine_unavailable", "", { ...linux, engineVersion: "4.7" });
  await refused("a target that isn't there", "build_not_found", "/99", valid);
  for (const projectDir of ["../other", "/etc", "a//b", "C:\\games"]) await refused(projectDir, "bad_request", "", { ...linux, projectDir });
  for (const [key, value] of Object.entries({ branch: "release", timeoutMinutes: 600, automatic: true, name: "mine", engine: "godot", options: { x: "y" }, command: "make" })) await refused(key, "bad_request", "", { ...linux, [key]: value });
  await refused("another platform for a target", "bad_request", `/${w.target}`, linux);

  // The operator's targets, when the permission doesn't describe them exactly.
  for (const [what, over] of Object.entries({ "another branch": { branch: "release" }, "another time limit": { timeoutMinutes: 90 }, "another platform": { platforms: ["linux-x86_64"] } })) {
    w.h.lore.release = R2;
    await w.allow(over);
    await refused(what, "setup_not_allowed", `/${w.target}`, valid);
  }
  await w.allow({});
  store.setAutomatic(w.target, true);
  before.splice(0, 1, store.configurations()[0]!);
  await refused("an automatic target", "setup_not_allowed", `/${w.target}`, valid);

  // While Lore answers, the permission goes or changes, or the ownership does.
  const late = async (what: string, code: string, meanwhile: () => void) => {
    const seen = await version();
    w.h.lore.listing = () => { w.h.lore.listing = undefined; meanwhile(); };
    assert.equal((await w.targets("", { version: seen, ...linux })).body.error.code, code, what);
    assert.deepEqual(store.configurations(), before, what);
  };
  const permission = store.permissions()[0]!;
  await late("the operator allows something else", "setup_changed", () => { store.allowOwners({ ...permission, branch: "release" }); });
  await late("the permission was withdrawn", "setup_not_allowed", () => { store.disallowOwners(permission); });
  store.allowOwners(permission);
  w.h.lore.repositoryId = OTHER_ID;
  const recreated = await w.targets("", { version: store.ownerSetup(permission)!.version, ...linux });
  assert.deepEqual([recreated.body.error.code, store.configurations()], ["repository_not_found", before], "made again under the same name");
  w.h.lore.repositoryId = ID;
  w.store.grantRepository(BOB, GAME, "owner");
  await late("the owner lost the repository", "unknown_server", () => { w.store.revokeRepository(ALICE, GAME); });

  const dev = await harness(t, { builds: {} });
  await dev.admin.call("POST", "/admin/v1/builds/permissions", { server: "local", repository: "game" });
  const [seen, sent] = [await call(dev.api.url, "GET", `/api/repos/local/game/builds?repositoryId=${ID}`), await call(dev.api.url, "POST", `/api/servers/local/repositories/${ID}/build-targets`, { body: { version: "", ...linux } })];
  assert.deepEqual([seen.body.setup, sent.status], [null, 404], "development mode");
});

test("a line of history is followed for 1,000 revisions, the first one included", async t => {
  const at = (place: number) => place.toString(16).padStart(64, "0"), end = 1200;
  const follow = async (wanted: number, last = end) => {
    let furthest = 0;
    const { end: how, found, revisions } = await followFirstParents(async from => {
      const first = parseInt(from, 16), places = Array.from({ length: Math.min(100, last - first + 1) }, (_, i) => first + i);
      furthest = places.at(-1)!;
      return { repositoryId: ID, anchor: from, nextCursor: null, revisions: places.map(p => ({ revision: at(p), number: p, parents: p === last ? [] : [at(p + 1)], message: null, timestamp: null, author: null })) };
    }, at(1), r => r === at(wanted));
    return [how, found, revisions.length, furthest];
  };
  assert.deepEqual(await follow(1), ["found", at(1), 0, 100]);
  assert.deepEqual(await follow(1000), ["found", at(1000), 999, 1000]);
  assert.deepEqual(await follow(1001), ["unknown", null, 1000, 1000], "never asked about, and nothing further is read");
  assert.deepEqual(await follow(1001, 1000), ["start", null, 1000, 1000], "a line of exactly 1,000 is read to its start");

  const w = await world(t);
  w.h.lore.parents = Object.fromEntries(Array.from({ length: end }, (_, i) => [i === 0 ? R4 : at(i + 1), at(i + 2)]));
  const start = async (place: number) => { const { status, body } = await w.post("", { target: w.target, revision: at(place) }); return [status, body.build?.revision ?? body.error.code]; };
  assert.deepEqual([await start(1000), await start(1001)], [[201, at(1000)], [409, "revision_not_trusted"]]);
});

test("a shutdown doesn't wait for a reader that has stopped reading a package", { timeout: 30_000 }, async t => {
  const w = await world(t);
  await w.built(R1, Buffer.alloc(40 * 1024 * 1024, 1));
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(new URL(`/api/repos/local/game/builds/1/package?repositoryId=${ID}`, w.h.api.url), { headers: { "cf-access-jwt-assertion": w.bob }, agent: false }, resolve).on("error", reject).end();
  });
  const ended = new Promise<string>(r => { response.on("error", () => r("cut short")).on("end", () => r("complete")); });
  await new Promise(r => response.once("data", r));
  response.pause();
  await w.h.api.stop();
  response.resume();
  assert.equal(await ended, "cut short", "never taken for the whole package");
});
