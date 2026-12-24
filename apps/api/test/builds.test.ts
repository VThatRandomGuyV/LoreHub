/**
 * Game builds in the API (docs/builds.md): the operator's commands and the builder protocol, on
 * real listeners with a fake Lore side and a scripted builder. No engine runs here.
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "@lorehub/jobs";
import { FakeBuilder } from "./fake-builder.ts";
import { ID, REV, SERVER_KEYS, call, harness, sha256, type Harness } from "./processing/harness.ts";

const GODOT = { server: "local", repository: "game", engine: "godot", engineVersion: "4.8" };
const OTHER_REV = "e".repeat(64);
const T0 = 1_800_000_000_000;

async function setup(t: { after(fn: () => unknown): void }, builds: object = {}, options: object = {}) {
  const h = await harness(t, { builds, ...options });
  const added = await h.admin.call("POST", "/admin/v1/runners", { name: "builder", kind: "builds", servers: ["local"] });
  const configured = await h.admin.call("POST", "/admin/v1/builds/configurations", GODOT);
  assert.equal(configured.status, 201, configured.text);
  const token = added.body.token as string;
  return { h, token, builder: new FakeBuilder(h.api.builderUrl!, token), configuration: configured.body.configuration };
}
const run = (h: Harness, configurationId: string, revision?: string) => h.admin.call("POST", "/admin/v1/builds", { configurationId, ...(revision && { revision }) });
const show = async (h: Harness, id: string) => (await h.admin.call("GET", `/admin/v1/builds/${id}`)).body;
const files = (h: Harness, kind: string) => readdirSync(join(h.dir, "builds", kind)).sort();

test("without a builds section there is no builder listener, no directory, and every command says how to turn builds on", async t => {
  const h = await harness(t);
  assert.equal(h.api.builderUrl, null);
  const answer = await h.admin.call("GET", "/admin/v1/builds");
  assert.deepEqual([answer.status, answer.body.code], [409, "builds_off"]);
  assert.equal((await h.admin.status()).builds, null);
  assert.equal(existsSync(join(h.dir, "builds")), false);
});

test("the opt-in: a listed repository by its id, one of its branches, a fixed recipe", async t => {
  const { h, configuration } = await setup(t);
  assert.deepEqual(
    [configuration.name, configuration.server, configuration.repositoryId, configuration.branch, configuration.timeoutMs, configuration.recipe.platform],
    ["windows-x86_64", "local", ID, "main", 3_600_000, "windows-x86_64"], "defaults: a Windows build of the default branch, one hour",
  );
  for (const [change, code] of [
    [{ repository: "nope" }, "repository_not_found"], [{ server: "nope" }, "unknown_server"], [{ branch: "nope" }, "branch_not_found"], [{ engineVersion: "4" }, "bad_request"],
    [{ timeoutMinutes: 0 }, "bad_request"], [{ timeoutMinutes: null }, "bad_request"], [{ command: "make" }, "bad_request"], [{ name: "../up" }, "bad_request"],
  ] as const) assert.equal((await h.admin.call("POST", "/admin/v1/builds/configurations", { ...GODOT, ...change })).body.code, code, JSON.stringify(change));

  // The repository is deleted and another one is made under its name: it was never opted in.
  h.lore.repositoryId = "9".repeat(32);
  assert.deepEqual([(await run(h, configuration.id)).body.code, (await h.admin.call("GET", "/admin/v1/builds")).body.builds], ["repository_not_found", []]);
});

test("a build from request to package: claim, log, a package in parts, result", async t => {
  const { h, token, builder, configuration } = await setup(t);
  const queued = await run(h, configuration.id);
  assert.deepEqual([queued.status, queued.body.build.revision, queued.body.build.waiting], [201, REV, "no_builder"], "the head of the trusted branch");
  assert.deepEqual([(await run(h, configuration.id)).status, (await builder.claim({ godot: ["4.4.1"] })).status], [200, 204], "asked twice, queued once; nothing for another engine version");

  const claimed = (await builder.claim()).body;
  assert.deepEqual(claimed.build, {
    id: "1", server: SERVER_KEYS.local, repositoryId: ID, repositoryName: "game", revision: REV, recipe: configuration.recipe, timeoutMs: 3_600_000, maxPackageBytes: 2048 * 1024 * 1024,
  }, "server key and ids, no URL and no credential");
  assert.equal((await builder.claim()).status, 204, "one build at a time");
  assert.deepEqual((await builder.post("builds/1/heartbeat", { leaseToken: claimed.leaseToken, phase: "export" })).body, { cancel: false });
  await builder.part("log", claimed, 0, Buffer.from("\x1b[31mERROR\x1b[0m: Löwe\n"));

  const game = Buffer.from("not really a game ".repeat(1000)), half = 9000;
  assert.deepEqual((await builder.part("package", claimed, 0, game.subarray(0, half))).body, { size: half });
  const again = await builder.part("package", claimed, 0, game.subarray(0, half));
  assert.deepEqual([again.status, again.body.code, again.body.size], [409, "offset", half], "a part sent twice is not added twice, and the builder learns where to go on");
  await builder.part("package", claimed, half, game.subarray(half));
  assert.deepEqual([(await show(h, "1")).build.phase, (await show(h, "1")).packagePath], ["export", null], "nothing to download yet");

  assert.equal((await builder.result(claimed, game)).body.state, "succeeded");
  assert.equal((await builder.result(claimed, game)).body.state, "succeeded", "the same result again gets the same answer");
  const { build, packagePath } = await show(h, "1");
  assert.deepEqual([build.state, build.engineBuild, build.package], ["succeeded", "4.8.stable", { name: "game-windows-x86_64-" + REV.slice(0, 8) + ".zip", bytes: game.length, sha256: sha256(game), removedAt: null }]);
  assert.deepEqual(readFileSync(packagePath), game);
  assert.equal((await h.admin.call("GET", "/admin/v1/builds/1/log")).text, " [31mERROR [0m: Löwe\n", "no escape sequence reaches a terminal");
  assert.equal((await run(h, configuration.id)).body.build.id, "1", "the revision is built already");

  // The two kinds of runner token, each on the other's listener.
  const runner = (await h.admin.call("POST", "/admin/v1/runners", { name: "reports", servers: ["local"] })).body.token as string;
  const claimBody = { protocol: 1, servers: [SERVER_KEYS.local], engines: {} };
  const headers = (bearer: string) => ({ authorization: `Bearer ${bearer}`, "x-lorehub-protocol": "1" });
  assert.equal((await call(h.api.builderUrl!, "POST", "/builder/v1/claim", { headers: headers(runner), body: claimBody })).status, 401);
  assert.equal((await call(h.api.runnerUrl!, "POST", "/runner/v1/claim", { headers: headers(token), body: { protocol: 1, processorVersion: "11", handlers: ["uasset-diff"], servers: [SERVER_KEYS.local] } })).status, 401);
  assert.equal((await call(h.api.builderUrl!, "GET", "/admin/v1/status", { headers: headers(token) })).status, 404, "the builder's port has nothing else");
});

test("Unity: its builds wait for a builder that has it, and a failed one leaves the package before it", async t => {
  const { h, builder } = await setup(t);
  const UNITY = { ...GODOT, engine: "unity", engineVersion: "6000.3.19f1", name: "unity" }, installed = { unity: ["6000.3.19f1"] };
  assert.equal((await h.admin.call("POST", "/admin/v1/builds/configurations", { ...UNITY, platform: "web" })).body.code, "bad_request", "refused when it is configured");
  const { configuration } = (await h.admin.call("POST", "/admin/v1/builds/configurations", UNITY)).body;
  await run(h, configuration.id);
  // What an isolated builder offers, and a builder from before LoreHub knew Unity.
  assert.deepEqual([(await builder.claim()).status, (await show(h, "1")).build.waiting], [204, "no_builder"]);
  // A newer builder's engine that this API doesn't know changes nothing about the others.
  const good = (await builder.claim({ ...installed, unreal: ["5.6"] })).body, game = Buffer.from("game");
  assert.deepEqual([good.build.recipe.engine, good.build.recipe.engineVersion], ["unity", "6000.3.19f1"]);
  await builder.part("package", good, 0, game);
  assert.equal((await builder.result(good, game)).body.state, "succeeded");

  await run(h, configuration.id, OTHER_REV);
  const bad = (await builder.claim(installed)).body;
  await builder.post(`builds/${bad.build.id}/failure`, { leaseToken: bad.leaseToken, code: "scenes_missing", summary: "Assets/Scenes/Gone.unity" });
  const { build } = await show(h, bad.build.id);
  assert.deepEqual([build.code, build.message, build.summary], ["scenes_missing", "The project's list of scenes to build is empty, or a scene in it is missing.", "Assets/Scenes/Gone.unity"]);
  assert.deepEqual(files(h, "packages"), ["1.zip"]);

  const allowed = await h.admin.call("POST", "/admin/v1/builds/permissions", { server: "local", repository: "game" });
  assert.deepEqual([allowed.body.permission.engine, allowed.body.configurations.map((c: { name: string; ownersCanChange: boolean }) => [c.name, c.ownersCanChange])], ["godot", [["unity", false], ["windows-x86_64", true]]]);
});

test("a failed build says why, keeps the last package, and can be retried; a cancelled one ends as cancelled", async t => {
  const { h, builder, configuration } = await setup(t);
  await run(h, configuration.id);
  await builder.build(Buffer.from("good"));
  await run(h, configuration.id, OTHER_REV);
  const claimed = (await builder.claim()).body;
  await builder.part("package", claimed, 0, Buffer.from("half a game"));
  const mismatch = await builder.result(claimed, Buffer.from("other bytes"));
  assert.deepEqual([mismatch.status, mismatch.body.code, files(h, "incoming")], [422, "package_mismatch", []]);
  await builder.post(`builds/${claimed.build.id}/failure`, { leaseToken: claimed.leaseToken, code: "script_errors", summary: "scripts/main.gd:4: \x1b[1mno\x1b[0m" });
  const { build } = await show(h, claimed.build.id);
  assert.deepEqual([build.state, build.code, build.message, build.summary], ["failed", "script_errors", "The game's scripts don't compile.", "scripts/main.gd:4: no"]);
  assert.deepEqual(files(h, "packages"), ["1.zip"], "the last good package stays");
  assert.equal((await builder.post(`builds/${claimed.build.id}/heartbeat`, { leaseToken: claimed.leaseToken })).body.code, "stale");

  const retried = await h.admin.call("POST", `/admin/v1/builds/${build.id}/retry`);
  assert.deepEqual([retried.status, retried.body.build.retryOf, retried.body.build.trigger], [201, build.id, "retry"]);
  const second = (await builder.claim()).body;
  assert.equal((await h.admin.call("POST", `/admin/v1/builds/${second.build.id}/cancel`)).body.build.state, "running");
  assert.deepEqual((await builder.post(`builds/${second.build.id}/heartbeat`, { leaseToken: second.leaseToken })).body, { cancel: true });
  assert.equal((await builder.post(`builds/${second.build.id}/failure`, { leaseToken: second.leaseToken, code: "cancelled" })).body.state, "cancelled");
  assert.equal((await show(h, second.build.id)).build.code, null);
});

test("a build that was asked to stop ends as cancelled, even once its package has arrived: that package goes, and no older one", async t => {
  const { h, builder, configuration } = await setup(t, { keepPackages: 1 });
  await run(h, configuration.id);
  await builder.build(Buffer.from("good"));
  const store = h.api.builds!.files, publish = store.publish.bind(store), game = Buffer.from("too late");
  let revision = 0;
  // Before the result, or while the package is moved into place; by a cancel, or by removing the configuration.
  for (const by of ["cancel", "remove"]) for (const publishing of [false, true]) {
    const { id } = (await h.admin.call("POST", "/admin/v1/builds/configurations", GODOT)).body.configuration; // a new one once it was removed
    await run(h, id, String(++revision).repeat(64));
    const claimed = (await builder.claim()).body, what = `${by}, ${publishing ? "while its package is published" : "before its result"}`;
    await builder.part("package", claimed, 0, game);
    const stop = async () => {
      const answer = await h.admin.call("POST", by === "cancel" ? `/admin/v1/builds/${claimed.build.id}/cancel` : `/admin/v1/builds/configurations/${id}/remove`);
      assert.equal((answer.body.build ?? answer.body.cancelled[0]).cancelRequested, true, what);
    };
    if (publishing) store.publish = async build => { await publish(build); await stop(); };
    else await stop();
    for (const _ of ["the result", "again, because its answer was lost"]) assert.deepEqual((await builder.result(claimed, game)).body, { state: "cancelled" }, what);
    store.publish = publish;
    const { build, packagePath } = await show(h, claimed.build.id);
    assert.deepEqual([build.state, build.code, build.package, packagePath], ["cancelled", null, null, null], what);
    assert.deepEqual([files(h, "incoming"), files(h, "packages")], [[], ["1.zip"]], what);
  }
  assert.equal((await show(h, "1")).build.package.removedAt, null);
});

test("limits: a package over its limit is refused; older packages go, never the newest of a configuration", async t => {
  const { h, builder, configuration } = await setup(t, { keepPackages: 1, maxPackageMiB: 1, maxStoredMiB: 1 });
  await run(h, configuration.id);
  const claimed = (await builder.claim()).body;
  const big = Buffer.alloc(1024 * 1024 + 1);
  assert.deepEqual([(await builder.part("package", claimed, 0, big)).body.code], ["too_large"]);
  const first = Buffer.alloc(700_000, "a");
  await builder.part("package", claimed, 0, first);
  await builder.result(claimed, first);

  const linux = (await h.admin.call("POST", "/admin/v1/builds/configurations", { ...GODOT, platform: "linux-x86_64" })).body.configuration;
  await run(h, linux.id);
  const second = (await builder.claim()).body;
  assert.equal((await builder.part("package", second, 0, first)).body.code, "storage_full", "the other target's only package is not given up for it");
  await builder.post(`builds/${second.build.id}/failure`, { leaseToken: second.leaseToken, code: "storage_full" });

  await run(h, configuration.id, OTHER_REV);
  await builder.build(Buffer.alloc(300_000, "b"));
  assert.deepEqual([files(h, "packages"), (await show(h, "1")).packagePath], [["3.zip"], null]);
  assert.ok((await show(h, "1")).build.package.removedAt, "the record stays and says so");
  assert.deepEqual((await h.admin.status()).builds.packages, { count: 1, bytes: 300_000 });
});

test("builds that finish together don't share the same free room: the second is admitted once the first is stored", { timeout: 30_000 }, async t => {
  const { h, builder, configuration } = await setup(t, { concurrent: 2, maxPackageMiB: 1, maxStoredMiB: 1 });
  const linux = (await h.admin.call("POST", "/admin/v1/builds/configurations", { ...GODOT, platform: "linux-x86_64" })).body.configuration;
  const game = Buffer.alloc(700_000, "a"), claims: any[] = [];
  for (const c of [configuration, linux]) {
    await run(h, c.id);
    claims.push((await builder.claim()).body);
  }
  for (const c of claims) assert.equal((await builder.part("package", c, 0, game)).status, 200, "each of them fits alone");

  // Neither is moved into place before both were read: that also shows that a checksum doesn't wait for another build's publication.
  const store = h.api.builds!.files, received = store.received.bind(store), publish = store.publish.bind(store);
  let read = 0, bothRead!: () => void;
  const ready = new Promise<void>(resolve => { bothRead = resolve; });
  store.received = async id => { const found = await received(id); if (++read === 2) setImmediate(bothRead); return found; };
  store.publish = async id => { await ready; await publish(id); };
  const answers = await Promise.all(claims.map(c => builder.result(c, game)));
  assert.deepEqual(answers.map(a => [a.status, a.body.state ?? a.body.code]).sort(), [[200, "succeeded"], [507, "storage_full"]]);

  const [stored, refused] = answers[0]!.status === 200 ? claims : [claims[1], claims[0]];
  await builder.post(`builds/${refused.build.id}/failure`, { leaseToken: refused.leaseToken, code: "storage_full" });
  assert.deepEqual([(await show(h, refused.build.id)).build.code, files(h, "incoming"), files(h, "packages")], ["storage_full", [], [`${stored.build.id}.zip`]]);
  assert.deepEqual((await h.admin.status()).builds.packages, { count: 1, bytes: 700_000 });
});

test("a queued build waits its turn only if a connected builder may build its repository, also after a restart", async t => {
  const { h, configuration } = await setup(t);
  const added = await h.admin.call("POST", "/admin/v1/runners", { name: "scoped", kind: "builds", servers: ["local"], repositories: [ID] });
  const scoped = new FakeBuilder(h.api.builderUrl!, added.body.token), OTHER = "9".repeat(32);
  await run(h, configuration.id);
  assert.equal((await scoped.claim()).body.build.id, "1", "it is connected, and at work");
  await run(h, configuration.id, OTHER_REV);
  h.lore.repositoryId = OTHER;
  await run(h, (await h.admin.call("POST", "/admin/v1/builds/configurations", GODOT)).body.configuration.id);
  const waiting = async () => (await h.admin.call("GET", "/admin/v1/builds?state=queued")).body.builds.map((b: any) => [b.repositoryId, b.waiting]);
  assert.deepEqual(await waiting(), [[OTHER, "no_builder"], [ID, "queued"]]);
  await h.api.stop();
  await h.restart();
  assert.deepEqual(await waiting(), [[OTHER, "no_builder"], [ID, "queued"]], "it is known only by the build it holds then");
});

describe("automatic builds (reports are not discovered here: there is no processing.discovery)", () => {
  const [R1, R2, R3] = ["1", "2", "3"].map(d => d.repeat(64)) as [string, string, string];
  const automatic = (h: Harness, id: string, enabled: unknown) => h.admin.call("POST", `/admin/v1/builds/configurations/${id}/automatic`, { enabled });
  const listed = async (h: Harness) => (await h.admin.call("GET", "/admin/v1/builds")).body.builds.reverse().map((b: any) => `${b.id} ${b.revision[0]} ${b.trigger} ${b.state}`);
  const push = async (h: Harness, revision: string) => { h.lore.head = revision; await h.api.buildDiscovery!.check(); };

  test("off by default; on, the present head and each new one it sees, once, also across a restart", async t => {
    const { h, builder, configuration } = await setup(t);
    assert.equal(h.api.discovery, null);
    await push(h, R1);
    assert.deepEqual([configuration.automatic, await listed(h)], [false, []]);
    const on = await automatic(h, configuration.id, true);
    assert.deepEqual([on.body.configuration.automatic, on.body.configuration.head.revision, on.body.configuration.head.buildId, on.body.configuration.lastCheck.code], [true, R1, "1", null]);
    const failing = (await builder.claim()).body;
    await builder.post("builds/1/failure", { leaseToken: failing.leaseToken, code: "script_errors" });
    await push(h, R1);
    await push(h, R2);
    await Promise.all([h.api.buildDiscovery!.check(), h.api.buildDiscovery!.check()]);
    assert.deepEqual(await listed(h), ["1 1 automatic failed", "2 2 automatic queued"]);
    await h.api.stop();
    await h.restart();
    await push(h, R2);
    assert.deepEqual(await listed(h), ["1 1 automatic failed", "2 2 automatic queued"]);

    await push(h, R3);
    const { build } = await show(h, "2");
    assert.deepEqual([build.state, build.summary, build.waiting, /moved on/.test(build.message)], ["skipped", `Superseded by revision ${R3}.`, null, true]);
    assert.equal((await run(h, configuration.id)).body.build.skippable, false, "a request for the waiting head takes it over");
    await push(h, R1);
    assert.deepEqual((await listed(h)).slice(2), ["3 3 automatic queued", "4 1 automatic queued"], "back at the revision that failed: a new head");
    assert.equal((await automatic(h, configuration.id, false)).body.configuration.automatic, false);
    await push(h, R2);
    assert.equal((await listed(h)).length, 4);
    for (const enabled of ["on", undefined]) assert.equal((await automatic(h, configuration.id, enabled)).body.code, "bad_request");
    assert.equal((await automatic(h, "99", true)).body.code, "configuration_not_found");
  });

  test("nothing is built of a repository that took the name, nor while Lore can't say where the branch is", async t => {
    const { h, configuration } = await setup(t), OTHER = "9".repeat(32);
    await automatic(h, configuration.id, true);
    const outcome = async () => [(await listed(h)).length, ...(await h.admin.status()).builds.automatic.configurations.map((c: any) => c.lastCheck.code)];
    h.lore.repositoryId = OTHER;
    await push(h, R1);
    assert.deepEqual(await outcome(), [1, "repository_not_found"], "only the build of the head before");
    assert.equal((await automatic(h, configuration.id, true)).body.code, "repository_not_found");
    assert.equal((await h.admin.call("POST", "/admin/v1/builds/configurations", GODOT)).body.configuration.automatic, false, "the new repository's own opt-in is manual");
    // Replaced between the listing and the branch lookup.
    let asked = 0;
    Object.defineProperty(h.lore, "repositoryId", { configurable: true, get: () => (asked++ ? OTHER : ID) });
    await push(h, R1);
    assert.deepEqual([await outcome(), asked], [[1, "repository_not_found"], 2]);
    Object.defineProperty(h.lore, "repositoryId", { value: ID });
    h.lore.down = true;
    await push(h, R1);
    assert.deepEqual(await outcome(), [1, "lore_unavailable"]);
    h.lore.down = false;
    await push(h, R1);
    assert.deepEqual(await outcome(), [2, null], "the original repository is there again");
  });

  test("the package of the newest successful head stays: after a failure, after an older revision's retry, and until a rollback is built", async t => {
    const { h, builder, configuration } = await setup(t, { keepPackages: 1 });
    const last = async () => (await h.admin.call("GET", "/admin/v1/builds/configurations")).body.configurations[0].lastSuccessfulBuildId;
    await push(h, R1);
    await automatic(h, configuration.id, true);
    await builder.build(Buffer.from("one"));
    await push(h, R2);
    await builder.build(Buffer.from("two"));
    assert.deepEqual([files(h, "packages"), await last()], [["2.zip"], "2"]);
    await push(h, R3);
    const failing = (await builder.claim()).body;
    await builder.post("builds/3/failure", { leaseToken: failing.leaseToken, code: "engine_failed" });
    assert.deepEqual([files(h, "packages"), await last()], [["2.zip"], "2"]);
    await h.admin.call("POST", "/admin/v1/builds/1/retry");
    await builder.build(Buffer.from("one again"));
    assert.deepEqual([files(h, "packages"), await last(), (await show(h, "4")).build.state], [["2.zip"], "2", "succeeded"]);
    await push(h, R1);
    assert.deepEqual([files(h, "packages"), await last(), (await listed(h)).at(-1)], [["2.zip"], "2", "5 1 automatic queued"]);
    await builder.build(Buffer.from("one once more"));
    assert.deepEqual([files(h, "packages"), await last()], [["5.zip"], "5"]);
  });

  test("two branches with one recipe each keep the package of their own head, also when it was built for the other", async t => {
    const { h, builder, configuration } = await setup(t, { keepPackages: 1 });
    h.lore.head = h.lore.release = R1;
    const release = (await h.admin.call("POST", "/admin/v1/builds/configurations", { ...GODOT, name: "release", branch: "release" })).body.configuration;
    for (const c of [configuration, release]) await automatic(h, c.id, true);
    const failing = (await builder.claim()).body;
    await builder.post("builds/1/failure", { leaseToken: failing.leaseToken, code: "engine_failed" });
    await push(h, R2);
    await builder.build(Buffer.from("two"));
    await h.admin.call("POST", "/admin/v1/builds/1/retry");
    await builder.build(Buffer.from("one"));
    const last = async () => Object.fromEntries((await h.admin.call("GET", "/admin/v1/builds/configurations")).body.configurations.map((c: any) => [c.branch, c.lastSuccessfulBuildId]));
    assert.deepEqual([files(h, "packages"), await last()], [["2.zip", "3.zip"], { main: "2", release: "3" }]);
    await h.api.stop();
    await h.restart();
    assert.deepEqual([files(h, "packages"), await last()], [["2.zip", "3.zip"], { main: "2", release: "3" }]);
    // Without the configuration it was built through, it is still release's.
    await h.admin.call("POST", `/admin/v1/builds/configurations/${configuration.id}/remove`);
    await h.api.stop();
    await h.restart();
    assert.deepEqual([files(h, "packages").includes("3.zip"), await last()], [true, { release: "3" }]);
  });
});

describe("restarts and lost builders", () => {
  test("a running build goes on after an API restart; what the stop left half done is cleared", async t => {
    const { h, token, builder, configuration } = await setup(t);
    await run(h, configuration.id);
    await builder.build(Buffer.from("one"));
    await run(h, configuration.id, OTHER_REV);
    const claimed = (await builder.claim()).body;
    await builder.part("package", claimed, 0, Buffer.from("tw"));
    await h.api.stop();
    const dir = join(h.dir, "builds");
    writeFileSync(join(dir, "incoming", "77.part"), "left");
    writeFileSync(join(dir, "packages", "88.zip"), "moved but never recorded");
    writeFileSync(join(dir, "logs", "99.log"), "of a build this job store never ran");
    rmSync(join(dir, "packages", "1.zip"));

    await h.restart();
    assert.deepEqual([files(h, "incoming"), files(h, "packages"), files(h, "logs")], [["2.part"], [], []]);
    assert.equal((await show(h, "1")).packagePath, null, "a package that is gone is not offered");
    const again = await run(h, configuration.id);
    assert.deepEqual([again.status, again.body.build.waiting], [201, "queued"], "it is built again, once the busy builder is done");
    writeFileSync(join(dir, "packages", "1.zip"), "one");
    assert.equal((await show(h, "1")).packagePath, join(dir, "packages", "1.zip"), "its disk was only away");
    const after = new FakeBuilder(h.api.builderUrl!, token), two = Buffer.from("two");
    assert.equal((await after.part("package", claimed, 2, two.subarray(2))).body.size, 3);
    assert.equal((await after.result(claimed, two)).body.state, "succeeded");
  });

  test("a builder that stops responding loses the build, which is queued once more", async t => {
    const clock = new FakeClock(T0);
    const { h, builder, configuration } = await setup(t, {}, { processing: { clock } });
    await run(h, configuration.id);
    const lost = (await builder.claim()).body;
    await builder.part("package", lost, 0, Buffer.from("half"));
    clock.advance(60_000);
    h.api.builds!.sweep();
    await h.api.builds!.files.idle();
    const { builds } = (await h.admin.call("GET", "/admin/v1/builds")).body;
    assert.deepEqual(builds.map((b: any) => [b.id, b.state, b.code, b.trigger]), [["2", "queued", null, "requeue"], ["1", "failed", "builder_lost", "manual"]]);
    assert.deepEqual(files(h, "incoming"), []);
    assert.equal((await builder.result(lost, Buffer.from("half"))).body.code, "stale", "its late result changes nothing");
    assert.equal((await builder.claim()).body.build.id, "2");
  });
});
