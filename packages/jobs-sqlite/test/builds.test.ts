/** The build store (docs/builds.md) on a real job store file: identity, claims, leases, ends and the migration. */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRecipe } from "@lorehub/builds";
import { FakeClock, hashToken } from "@lorehub/jobs";
import { MIGRATIONS, SCHEMA_VERSION, SqliteBuildStore, SqliteJobStore, type ClaimOffer, type ConfigurationInput } from "@lorehub/jobs-sqlite";
import { connectionOf, loadSqlite, migrateWith } from "@lorehub/jobs-sqlite/testing";

const SERVER = "a".repeat(16), REPO = "b".repeat(32), OTHER = "c".repeat(32), T0 = 1_800_000_000_000;
const rev = (n: number) => n.toString(16).padStart(64, "0");
const recipe = parseRecipe({ engine: "godot", engineVersion: "4.8", platform: "windows-x86_64" });
const RESULT = { package: { name: "game.zip", bytes: 10, sha256: "d".repeat(64) }, engineBuild: "4.8.stable", warnings: 0 };
const FAILED = { code: "engine_failed" as const, summary: "no", engineBuild: null };

let dir: string, n = 0;
before(() => { dir = mkdtempSync(join(tmpdir(), "lorehub-builds-")); });
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

function open(t: { after(fn: () => void): void }) {
  const clock = new FakeClock(T0);
  const jobs = new SqliteJobStore({ path: join(dir, `b-${++n}.db`), clock });
  t.after(() => jobs.close());
  const builder = jobs.addRunner({ name: "builder", kind: "builds", tokenHash: "1".repeat(64), servers: [SERVER] });
  const builds = new SqliteBuildStore(jobs);
  const configure = (change: Partial<ConfigurationInput> = {}) => builds.configure({
    server: SERVER, repositoryId: REPO, repositoryName: "game", name: "windows", branch: "main", recipe, timeoutMs: 60_000, ...change,
  }).configuration;
  const claim = (token: string, change: Partial<ClaimOffer> = {}) => builds.claim({
    builderId: builder.id, servers: [SERVER], repositories: null, engines: { godot: ["4.8"] }, tokenHash: hashToken(token), leaseMs: 1000, concurrent: 1, ...change,
  });
  return { clock, jobs, builds, configure, claim };
}

describe("queueing", () => {
  test("one queued or running build per repository id, revision and recipe; a finished one is reused only when asked", t => {
    const { builds, configure, claim } = open(t);
    const c = configure();
    const first = builds.enqueue({ configurationId: c.id, revision: rev(1), trigger: "manual" })!;
    assert.deepEqual([first.created, first.build.state, first.build.configurationName], [true, "queued", "windows"]);
    // Another configuration with the same recipe asks for the same build.
    const twin = configure({ name: "twin" });
    assert.deepEqual(builds.enqueue({ configurationId: twin.id, revision: rev(1), trigger: "manual" }), { build: first.build, created: false });
    // Another revision, recipe or repository is another build.
    const linux = configure({ name: "linux", recipe: { ...recipe, platform: "linux-x86_64" } });
    const other = configure({ repositoryId: OTHER, repositoryName: "game" });
    for (const [configuration, revision] of [[c, rev(2)], [linux, rev(1)], [other, rev(1)]] as const) assert.equal(builds.enqueue({ configurationId: configuration.id, revision, trigger: "manual" })!.created, true);

    claim("t1");
    assert.equal(builds.enqueue({ configurationId: c.id, revision: rev(1), trigger: "manual" })!.created, false, "running");
    builds.succeed(first.build.id, "t1", RESULT);
    assert.deepEqual(builds.enqueue({ configurationId: c.id, revision: rev(1), trigger: "manual", reuse: true })!.build.id, first.build.id);
    const again = builds.enqueue({ configurationId: c.id, revision: rev(1), trigger: "retry", retryOf: first.build.id })!;
    assert.deepEqual([again.created, again.build.retryOf], [true, first.build.id]);
  });

  test("a build keeps the recipe it was queued with; a removed configuration queues nothing and gives up its builds", t => {
    const { builds, configure, claim } = open(t);
    const c = configure();
    const { build } = builds.enqueue({ configurationId: c.id, revision: rev(1), trigger: "manual" })!;
    const changed = configure({ recipe: { ...recipe, projectDir: "game" }, timeoutMs: 5000 });
    assert.deepEqual([changed.id, changed.recipe.projectDir], [c.id, "game"], "the same name is the same configuration");
    assert.deepEqual([builds.get(build.id)!.recipe.projectDir, builds.get(build.id)!.timeoutMs], ["", 60_000]);

    claim("t1");
    const waiting = builds.enqueue({ configurationId: c.id, revision: rev(2), trigger: "manual" })!.build;
    const { cancelled } = builds.removeConfiguration(c.id)!;
    assert.deepEqual(cancelled.map(b => [b.id, b.state, b.cancelRequested]), [[build.id, "running", true], [waiting.id, "cancelled", true]]);
    assert.equal(builds.enqueue({ configurationId: c.id, revision: rev(3), trigger: "manual" }), null);
    assert.equal(builds.removeConfiguration(c.id), null);
    assert.notEqual(configure().id, c.id, "configuring it again is a new opt-in");
  });
});

describe("claims", () => {
  test("oldest first, only what the builder can run and may see, up to the limit", t => {
    const { builds, configure, claim } = open(t);
    const c = configure();
    for (const i of [1, 2]) builds.enqueue({ configurationId: c.id, revision: rev(i), trigger: "manual" });
    assert.equal(claim("t", { engines: { godot: ["4.4.1"] } }), null, "another engine version");
    assert.equal(claim("t", { engines: {} }), null);
    assert.equal(claim("t", { servers: ["e".repeat(16)] }), null, "another server");
    assert.equal(claim("t", { repositories: [OTHER] }), null, "outside the token's scope");
    const first = claim("t1", { repositories: [REPO] })!;
    assert.deepEqual([first.revision, first.state, first.builder, first.leaseExpiresAt], [rev(1), "running", "builder", T0 + 1000]);
    assert.equal(claim("t2"), null, "one at a time");
    assert.equal(claim("t2", { concurrent: 2 })!.revision, rev(2));
  });

  test("a lost builder's build is queued once more, and its token can't touch the new run", t => {
    const { clock, builds, configure, claim } = open(t);
    const c = configure();
    const lost = builds.enqueue({ configurationId: c.id, revision: rev(1), trigger: "manual" })!.build;
    claim("t1");
    clock.advance(900);
    assert.equal(builds.heartbeat(lost.id, "t1", "export", 1000)!.phase, "export");
    clock.advance(999);
    assert.deepEqual(builds.sweep(0), [], "the heartbeat renewed the lease");
    clock.advance(1);
    const [ended] = builds.sweep(0);
    assert.deepEqual([ended!.build.state, ended!.build.code, ended!.requeued!.trigger, ended!.requeued!.retryOf], ["failed", "builder_lost", "requeue", lost.id]);
    for (const call of [() => builds.held(lost.id, "t1"), () => builds.heartbeat(lost.id, "t1", null, 1000), () => builds.succeed(lost.id, "t1", RESULT)]) assert.equal(call(), null);
    assert.equal(builds.get(lost.id)!.state, "failed");

    claim("t2");
    clock.advance(1000);
    assert.equal(builds.sweep(0)[0]!.requeued, null, "lost twice: not again");
  });

  test("running over the time limit ends the build, however alive the builder is", t => {
    const { clock, builds, configure, claim } = open(t);
    const build = builds.enqueue({ configurationId: configure().id, revision: rev(1), trigger: "manual" })!.build;
    claim("t1", { leaseMs: 10_000_000 });
    clock.advance(60_000 + 499);
    assert.deepEqual(builds.sweep(500), []);
    clock.advance(1);
    assert.deepEqual(builds.sweep(500).map(e => [e.build.id, e.build.code, e.requeued]), [[build.id, "timeout", null]]);
  });
});

describe("ends", () => {
  test("the same result twice is one end; a cancelled build is cancelled whatever the builder reports", t => {
    const { builds, configure, claim } = open(t);
    const c = configure();
    const build = builds.enqueue({ configurationId: c.id, revision: rev(1), trigger: "manual" })!.build;
    claim("t1");
    assert.equal(builds.succeed(build.id, "wrong", RESULT), null);
    const done = builds.succeed(build.id, "t1", RESULT)!;
    assert.deepEqual([done.state, done.package], ["succeeded", { ...RESULT.package, removedAt: null }]);
    assert.deepEqual(builds.succeed(build.id, "t1", RESULT), done);
    assert.equal(builds.succeed(build.id, "t1", { ...RESULT, package: { ...RESULT.package, sha256: "e".repeat(64) } }), null);
    assert.equal(builds.fail(build.id, "t1", FAILED), null, "a success is final");
    assert.equal(builds.cancel(build.id)!.state, "succeeded");

    const stopped = builds.enqueue({ configurationId: c.id, revision: rev(2), trigger: "manual" })!.build;
    claim("t2");
    assert.deepEqual([builds.cancel(stopped.id)!.state, builds.heartbeat(stopped.id, "t2", null, 1000)!.cancelRequested], ["running", true]);
    assert.deepEqual([builds.fail(stopped.id, "t2", FAILED)!.state, builds.get(stopped.id)!.code], ["cancelled", null]);
  });

  test("a build that was asked to stop never succeeds, whether it was cancelled itself or its configuration removed", t => {
    const { builds, configure, claim } = open(t);
    const c = configure();
    const stops = [(id: string) => builds.cancel(id), () => builds.removeConfiguration(c.id)];
    for (const [i, stop] of stops.entries()) {
      const { id } = builds.enqueue({ configurationId: c.id, revision: rev(i), trigger: "manual" })!.build;
      claim(`t${i}`);
      stop(id);
      assert.equal(builds.succeed(id, "wrong", RESULT), null);
      const ended = builds.succeed(id, `t${i}`, RESULT)!;
      assert.deepEqual([ended.state, ended.package, ended.code], ["cancelled", null, null]);
      assert.deepEqual(builds.succeed(id, `t${i}`, RESULT), ended, "the same result again gets the same answer");
    }
    assert.deepEqual(builds.packages(), []);
  });

  test("an ended build never changes, except that its package may be removed once", t => {
    const { jobs, builds, configure, claim } = open(t);
    const build = builds.enqueue({ configurationId: configure().id, revision: rev(1), trigger: "manual" })!.build;
    claim("t1");
    builds.succeed(build.id, "t1", RESULT);
    const db = connectionOf(jobs);
    for (const sql of ["UPDATE builds SET state = 'failed', code = 'x'", "UPDATE builds SET package_sha256 = '" + "e".repeat(64) + "'", "UPDATE builds SET finished_at = 1", "DELETE FROM builds", "DELETE FROM build_configurations"]) {
      assert.throws(() => db.exec(sql), /never changes|are kept/, sql);
    }
    assert.deepEqual(builds.packages().map(p => [p.build.id, p.inUse]), [[build.id, true]]);
    builds.packageRemoved(build.id);
    assert.deepEqual(builds.packages(), []);
    assert.ok(builds.get(build.id)!.package!.removedAt);
  });
});

test("migration 8 keeps what version 7 has: its runners stay report runners", () => {
  const path = join(dir, "v7.db");
  const { DatabaseSync } = loadSqlite();
  const old = new DatabaseSync(path);
  migrateWith(old, MIGRATIONS.slice(0, 7), () => T0);
  old.prepare("INSERT INTO runners (id, name, token_hash, servers, repositories, created_at, revoked_at) VALUES (?, 'r', ?, ?, NULL, ?, NULL)").run("f".repeat(32), "2".repeat(64), JSON.stringify([SERVER]), T0);
  old.close();
  const jobs = new SqliteJobStore({ path, clock: new FakeClock(T0) });
  try {
    assert.deepEqual(jobs.listRunners().map(r => [r.name, r.kind]), [["r", "reports"]]);
    assert.throws(() => connectionOf(jobs).exec("UPDATE runners SET kind = 'builds'"), /only by revocation/);
    assert.deepEqual([SCHEMA_VERSION, new SqliteBuildStore(jobs).configurations()], [8, []]);
  } finally {
    jobs.close();
  }
});
