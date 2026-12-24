/** Game builds in the web app: the words for every state, and what the client accepts and sends. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { BuildChanges, GameBuild } from "@lorehub/api-types";
import { ApiFailure, createApi } from "../src/lib/api.ts";
import { buildStatus, canRepeat, changesLead, earlierNote, formatAge, formatDuration, keptText, madeFor, packageNote, platformName, projectDirectory, repeatLabel, setupNote, targetDetail, targetName, versionChoices } from "../src/lib/builds.ts";
import { RepositoryIdentities } from "../src/lib/identity.ts";

const ID = "a".repeat(32), REV = "1".repeat(64), OLD = "2".repeat(64);
const PACKAGE = { bytes: 1024, sha256: "d".repeat(64), state: "available" as const };
const build = (change: Partial<GameBuild> = {}): GameBuild => ({
  id: "7", targetId: "1", targetName: "windows-x86_64", engine: "godot", engineVersion: "4.8", platform: "windows-x86_64", earlierSettings: false, revision: REV, trigger: "manual", retryOf: null,
  state: "succeeded", cancelRequested: false, waiting: null, phase: null, message: null, summary: null, warnings: 0,
  queuedAt: 1000, startedAt: 2000, finishedAt: 13_000, durationMs: 11_000, package: PACKAGE, hasLog: true, ...change,
});

test("a target is named by the operator or its platform; a platform or engine LoreHub adds later needs no new page", () => {
  const windows = { name: "windows-x86_64", platform: "windows-x86_64", engine: "godot", engineVersion: "4.8" };
  assert.deepEqual([targetName(windows), targetDetail(windows)], ["Windows", "Godot 4.8"]);
  const demo = { ...windows, name: "itch-demo", platform: "web", engine: "unity", engineVersion: "6000.1" };
  assert.deepEqual([targetName(demo), targetDetail(demo)], ["itch-demo", "Web · Unity 6000.1"]);
  assert.deepEqual([platformName("amiga"), targetDetail({ ...demo, engine: "stride" })], ["amiga", "Web · stride 6000.1"]);
});

test("a build from before its target was set up differently is called what it is", () => {
  const target = { id: "1", name: "playtest", branch: "main", engine: "godot", engineVersion: "4.8", platform: "windows-x86_64", automatic: true };
  const linux = build({ targetName: "playtest", platform: "linux-x86_64", earlierSettings: true });
  assert.deepEqual([targetDetail(target), targetDetail(madeFor(linux, target.name))], ["Windows · Godot 4.8", "Linux · Godot 4.8"]);
  assert.deepEqual([earlierNote(linux, target), repeatLabel(linux), repeatLabel(build())], ["Made with this target's earlier settings. It now builds Windows · Godot 4.8.", "Build with current settings", "Build again"]);
  assert.match(earlierNote(build({ earlierSettings: true }), target), /which have changed since/, "another preset, for example");
});

test("each state has its own words, and only a build without a package can be built again", () => {
  const cases: Array<[Partial<GameBuild>, string, boolean]> = [
    [{ state: "queued", package: null, waiting: "no_builder" }, "Waiting for a builder", false],
    [{ state: "running", package: null, phase: "export" }, "Building: exporting", false],
    [{ state: "running", package: null, cancelRequested: true }, "Stopping", false],
    [{ state: "failed", package: null }, "Failed", true],
    [{}, "Succeeded", false],
    [{ package: { ...PACKAGE, state: "expired" } }, "Succeeded", true],
  ];
  for (const [change, text, repeat] of cases) assert.deepEqual([buildStatus(build(change)).text, canRepeat(build(change))], [text, repeat]);
  assert.deepEqual([packageNote(build(), true), packageNote(build(), false), packageNote(build({ package: { ...PACKAGE, state: "expired" } }), false), packageNote(build({ state: "failed", package: null }), false)],
    [null, "Downloads are off", "Package expired", null]);
  assert.deepEqual([formatDuration(11_400), formatDuration(185_000), formatDuration(3_840_000), formatAge(0, 30_000), formatAge(0, 7_300_000)], ["11 s", "3 min 5 s", "1 h 4 min", "just now", "2 hours ago"]);
  assert.match(keptText({ packagesPerTarget: 5, packageBytes: 20 * 1024 ** 3, logs: 200 }), /newest 5 packages.*20 GiB.*never expires/);
});

test("what changed since is claimed only for a proven line of history", async () => {
  const changes: BuildChanges = { repositoryId: ID, build: "7", revision: REV, state: "found", previous: build({ id: "3", revision: OLD }), settingsChanged: false, count: 1, revisions: [{ revision: REV, number: 2, parents: [OLD], message: "m", timestamp: 0, author: null }] };
  assert.match(changesLead(changes), /one revision earlier/);
  assert.match(changesLead({ ...changes, state: "not_in_history" }), /another line of history/);
  assert.match(changesLead({ ...changes, state: "unknown" }), /could not establish/);
  const ask = (body: object) => client(body).api.buildChanges("local", "game", ID, "7");
  assert.equal((await ask(changes)).count, 1);
  await assert.rejects(ask({ ...changes, state: "unknown" }), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response", "a list without proof is refused");
  await assert.rejects(ask({ ...changes, repositoryId: "b".repeat(32) }), (e: unknown) => e instanceof ApiFailure && e.code === "invalid_response");
});

test("an owner's request names the repository by its id and is marked as LoreHub's own", async () => {
  const { api, sent } = client({ build: build({ state: "queued", package: null, startedAt: null, finishedAt: null, durationMs: null }), created: true });
  await api.startBuild("local", ID, "1", REV);
  await api.cancelBuild("local", ID, "7");
  assert.deepEqual(sent.map(r => [r.init.method, r.url, r.init.body]), [
    ["POST", `/api/servers/local/repositories/${ID}/builds`, JSON.stringify({ target: "1", revision: REV })], ["POST", `/api/servers/local/repositories/${ID}/builds/7/cancel`, "{}"],
  ]);
  assert.equal(new Headers(sent[0]!.init.headers).get("x-lorehub-request"), "1");
});

test("an owner's settings: the directory is checked before it is sent, a version that is gone is still named, and a change names the setup it was made from", async () => {
  assert.deepEqual(["", " . ", "game/", " client/game "].map(projectDirectory), ["", "", "game", "client/game"]);
  assert.deepEqual(["/", "/game", "../game", "a//b", "a\\b"].map(projectDirectory), [null, null, null, null, null]);
  assert.deepEqual(versionChoices(["4.8"], "4.4.1"), [{ version: "4.4.1", label: "4.4.1 (not available right now)" }, { version: "4.8", label: "4.8" }]);

  const target = { id: "2", name: "web", branch: "main", engine: "godot", engineVersion: "4.8", platform: "web", automatic: true };
  const { api, sent } = client({ repositoryId: ID, target, created: true });
  const settings = { version: "v", engineVersion: "4.8", projectDir: "game" };
  assert.match(setupNote(await api.addBuildTarget("local", ID, { ...settings, platform: "web" })), /newest revision of main, and every new one/);
  await api.changeBuildTarget("local", ID, "2", settings);
  await assert.rejects(api.changeBuildTarget("local", ID, "3", settings), "an answer about another target");
  assert.deepEqual(sent.slice(0, 2).map(r => [r.url, r.init.body]), [
    [`/api/servers/local/repositories/${ID}/build-targets`, JSON.stringify({ ...settings, platform: "web" })], [`/api/servers/local/repositories/${ID}/build-targets/2`, JSON.stringify(settings)],
  ]);
});

function client(body: object) {
  const sent: Array<{ url: string; init: RequestInit }> = [];
  const api = createApi(async (url, init) => { sent.push({ url, init }); return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }); }, new RepositoryIdentities());
  return { api, sent };
}
