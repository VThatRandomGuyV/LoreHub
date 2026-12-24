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

describe("automatic builds", () => {
  /** `see(c, n)`: discovery saw c's branch at revision n. `build(...)`: the next builds are claimed together and succeed in the order given. */
  function automatic(t: { after(fn: () => void): void }) {
    const s = open(t), { builds, claim, clock } = s;
    const see = (c: { id: string; branch: string }, n: number, available = true) => builds.observe({ configurationId: c.id, branch: c.branch, revision: rev(n) }, () => available);
    const follow = (change: Partial<ConfigurationInput> = {}) => builds.setAutomatic(s.configure(change).id, true)!;
    const run = (c: { id: string }, n: number, trigger: "manual" | "retry" = "manual") => builds.enqueue({ configurationId: c.id, revision: rev(n), trigger, reuse: trigger === "manual" })!.build;
    const succeed = (id: string) => { clock.advance(1); assert.equal(builds.succeed(id, `t${id}`, RESULT)!.state, "succeeded"); };
    const start = () => { const next = builds.list({ state: "queued" }).at(-1)!; assert.equal(claim(`t${next.id}`, { concurrent: 9 })!.id, next.id); return next.id; };
    const last = (c: { id: string }) => builds.lastSuccessful().get(c.id)?.[0]?.id;
    const states = () => builds.list().reverse().map(b => `${b.id} ${b.trigger} ${b.state}`);
    return { ...s, see, follow, run, succeed, start, last, states };
  }

  test("off until it is turned on; then one build per head, however that build ends and whatever the settings become", t => {
    const { builds, configure, claim, see, states } = automatic(t);
    const manual = configure();
    assert.deepEqual([manual.automatic, see(manual, 1), states()], [false, null, []]);
    const c = builds.setAutomatic(manual.id, true)!;
    const first = see(c, 1)!;
    assert.deepEqual([first.created, first.build.trigger, first.build.revision, first.skipped, builds.head(c.id)!.buildId], [true, "automatic", rev(1), [], first.build.id]);
    assert.equal(see(c, 1), null, "seen again while it waits");
    claim("t1");
    builds.fail(first.build.id, "t1", FAILED);
    configure({ recipe: { ...recipe, projectDir: "game" }, timeoutMs: 5000 });
    assert.equal(builds.configuration(c.id)!.automatic, true, "configuring it again leaves the switch alone");
    assert.equal(see(c, 1), null, "nor after it failed or the recipe changed");
    assert.equal(builds.observe({ configurationId: c.id, branch: "dev", revision: rev(2) }, () => true), null, "a check of a branch it no longer follows");
    builds.setAutomatic(c.id, false);
    assert.equal(see(c, 2), null, "a check that was under way when it was turned off");
    builds.setAutomatic(c.id, true);
    assert.equal(see(c, 1), null, "off and on again is no new head");
    assert.deepEqual(states(), ["1 automatic failed"]);
    builds.removeConfiguration(c.id);
    assert.deepEqual([see(c, 3), builds.setAutomatic(c.id, true), configure().automatic], [null, null, false], "a new opt-in starts with it off");
  });

  test("a newer head skips waiting builds that only discovery asked for", t => {
    const { builds, clock, claim, follow, see, run, states } = automatic(t);
    const c = follow(), linux = follow({ name: "linux", recipe: { ...recipe, platform: "linux-x86_64" } });
    see(c, 1);
    claim("t1");
    run(c, 7); // 2: a revision of its own
    see(c, 2); // 3
    see(linux, 2); // 4
    see(c, 3); // 5
    assert.equal(run(c, 3).id, "5", "asked for by hand as well");
    const { build, skipped } = see(c, 4)!; // 6
    assert.deepEqual([build.id, skipped], ["6", []]);
    assert.deepEqual(states(), ["1 automatic running", "2 manual queued", "3 automatic skipped", "4 automatic queued", "5 automatic queued", "6 automatic queued"]);
    const gone = builds.get("3")!;
    assert.deepEqual([gone.summary, gone.code, gone.startedAt, gone.finishedAt], [`Superseded by revision ${rev(3)}.`, null, null, T0]);
    // Asked for again on purpose, it is no longer discovery's to skip.
    assert.equal(run(c, 2, "retry").id, "7");
    // The running build's builder is lost: the branch has moved on, so it is not queued again.
    clock.advance(1000);
    assert.equal(builds.sweep(0)[0]!.requeued, null);
    see(c, 5); // 8
    assert.deepEqual(states().slice(4), ["5 automatic queued", "6 automatic skipped", "7 retry queued", "8 automatic queued"]);
  });

  test("a lost build of the present head is queued again, and is still only discovery's", t => {
    const { builds, clock, claim, follow, see } = automatic(t);
    const c = follow();
    see(c, 1);
    claim("t1");
    clock.advance(1000);
    const again = builds.sweep(0)[0]!.requeued!;
    assert.deepEqual([again.trigger, again.skippable, builds.head(c.id)!.buildId], ["requeue", true, again.id]);
    assert.equal(see(c, 1), null);
    assert.deepEqual(see(c, 2)!.skipped.map(b => b.id), [again.id]);
  });

  test("two configurations with one recipe share a build, and neither takes it from the other", t => {
    const { builds, follow, see, start, succeed, last } = automatic(t);
    const main = follow(), release = follow({ name: "release", branch: "release" });
    const shared = see(main, 1)!.build;
    assert.deepEqual([see(release, 1)!.created, builds.head(release.id)!.buildId], [false, shared.id]);
    assert.deepEqual(see(main, 2)!.skipped, [], "it is still release's newest head");
    assert.equal(start(), shared.id);
    succeed(shared.id);
    assert.deepEqual([last(main), last(release)], [shared.id, shared.id]);
    // The configuration a waiting build belongs to is removed: the other one gets its own.
    const next = see(main, 3)!.build;
    see(release, 3);
    builds.removeConfiguration(main.id);
    assert.equal(builds.get(next.id)!.state, "cancelled");
    const own = see(release, 3)!;
    assert.deepEqual([own.created, own.build.configurationId, see(release, 3)], [true, release.id, null]);
    builds.cancel(own.build.id);
    assert.equal(see(release, 3), null, "cancelled on purpose: not queued again");
  });

  test("a success of a shared head counts for every configuration that has the head and the recipe, whoever asked for it", t => {
    const { builds, configure, follow, see, run, start, succeed, last } = automatic(t);
    const main = follow(), release = follow({ name: "release", branch: "release" });
    const linux = follow({ name: "linux", branch: "release", recipe: { ...recipe, platform: "linux-x86_64" } });
    see(main, 1);
    see(release, 1);
    builds.fail(start(), "t1", FAILED);
    see(linux, 1);
    builds.fail(start(), "t2", FAILED);
    see(main, 2);
    const two = start();
    succeed(two);
    run(main, 1, "retry");
    const again = start();
    succeed(again);
    assert.deepEqual([last(main), last(release), last(linux)], [two, again, undefined], "release is still at the retried revision; linux has another recipe");
    // The same through a configuration that has no heads of its own, and for a head release has had before.
    see(release, 3);
    builds.fail(start(), `t${builds.head(release.id)!.buildId}`, FAILED);
    const hand = configure({ name: "hand", branch: "dev" });
    run(hand, 3);
    const three = start();
    succeed(three);
    run(main, 1, "retry");
    succeed(start());
    assert.deepEqual([last(main), last(release), last(hand)], [two, three, three], "and an older shared head doesn't replace it");
  });

  test("a shared build that was cancelled on purpose stays cancelled when its configuration is removed", t => {
    for (const how of ["waiting", "running", "running, cancelled after the removal"]) {
      const { builds, follow, see, start } = automatic(t);
      const main = follow(), release = follow({ name: "release", branch: "release" });
      const { id } = see(main, 1)!.build;
      see(release, 1);
      if (how !== "waiting") start();
      if (how.endsWith("removal")) builds.removeConfiguration(main.id);
      builds.cancel(id);
      builds.removeConfiguration(main.id);
      if (how !== "waiting") builds.fail(id, `t${id}`, FAILED);
      assert.deepEqual([builds.get(id)!.state, see(release, 1), builds.list().length], ["cancelled", null, 1], how);
    }
    // Stopped by the removal alone: release gets a build of its own, once the running one has ended.
    const { builds, follow, see, start } = automatic(t);
    const main = follow(), release = follow({ name: "release", branch: "release" });
    see(main, 1);
    see(release, 1);
    const id = start();
    builds.removeConfiguration(main.id);
    assert.equal(see(release, 1), null, "it is still stopping");
    builds.fail(id, `t${id}`, FAILED);
    assert.equal(see(release, 1)!.build.configurationId, release.id);
  });

  test("a waiting build goes when the last configuration that needs it is removed, unless it runs or somebody asked for it", t => {
    for (const how of ["waiting", "running", "asked for"]) {
      const { builds, follow, see, start, run } = automatic(t);
      const main = follow(), release = follow({ name: "release", branch: "release" });
      const { id } = see(main, 1)!.build;
      see(release, 1);
      if (how === "running") start();
      if (how === "asked for") run(release, 1);
      see(main, 2);
      const removed = builds.removeConfiguration(release.id)!;
      const { state, summary } = builds.get(id)!;
      assert.deepEqual([removed.cancelled, removed.skipped.map(b => b.id), state, summary],
        how === "waiting" ? [[], [id], "skipped", `Superseded by revision ${rev(2)}.`] : [[], [], how === "running" ? "running" : "queued", null], how);
      assert.equal(builds.get(builds.head(main.id)!.buildId)!.state, "queued", "main's own head still waits");
    }
  });

  test("the last successful build is the one of the newest head that has one, whichever finishes last", t => {
    const { builds, follow, see, run, start, succeed, last } = automatic(t);
    const c = follow();
    see(c, 1);
    const one = start();
    see(c, 2);
    const two = start();
    succeed(two);
    succeed(one);
    assert.equal(last(c), two, "the older head finished later");
    run(c, 1, "retry");
    succeed(start());
    run(c, 9);
    succeed(start());
    assert.equal(last(c), two, "nor a retry of it, nor a revision that never was a head");
    builds.setAutomatic(c.id, false);
    run(c, 1, "retry");
    succeed(start());
    assert.equal(last(c), two, "nor once automatic builds are off");
    builds.setAutomatic(c.id, true);
    see(c, 3);
    builds.fail(start(), builds.head(c.id)!.buildId.replace(/^/, "t"), FAILED);
    assert.equal(last(c), two, "a failure changes nothing");
    run(c, 2, "retry");
    const again = start();
    succeed(again);
    assert.equal(last(c), again, "a second success of the same head");
  });

  test("a branch that returns to an older revision is a new head: its package counts again, or it is built again", t => {
    const { builds, follow, see, start, succeed, last } = automatic(t);
    const c = follow();
    for (const n of [1, 2]) { see(c, n); succeed(start()); }
    const back = see(c, 1)!;
    assert.deepEqual([back.created, back.build.id, last(c)], [false, "1", "1"], "its package is still there");
    const forward = see(c, 2, false)!;
    assert.deepEqual([forward.created, forward.build.id, last(c)], [true, "3", "1"], "this one's is not, so the one before stays until the new build is done");
    succeed(start());
    assert.equal(last(c), "3");
    assert.deepEqual([see(c, 4)!.created, see(c, 2)!.skipped.map(b => b.revision)], [true, [rev(4)]], "back again before the newer head was built");
    assert.throws(() => builds.observe({ configurationId: c.id, branch: "main", revision: "main" }, () => true), /full revision hash/);
  });

  test("without automatic builds the one that finished last counts; turning them on keeps it until a head succeeds", t => {
    const { builds, configure, see, run, start, succeed, last } = automatic(t);
    const c = configure();
    for (const n of [5, 4]) run(c, n);
    const [five, four] = [start(), start()];
    succeed(four);
    succeed(five);
    assert.equal(last(c), five);
    builds.setAutomatic(c.id, true);
    see(c, 6);
    run(c, 7);
    const six = start();
    succeed(start());
    assert.equal(last(c), five, "a revision that is no head doesn't replace it");
    succeed(six);
    assert.equal(last(c), six);
    // A later success by hand while it is off, then an old head's: the old head doesn't take over.
    builds.setAutomatic(c.id, false);
    run(c, 8);
    const eight = start();
    succeed(eight);
    run(c, 6, "retry");
    succeed(start());
    assert.equal(last(c), eight);
  });
});

test("what the pages ask: one repository's builds by page, each target's newest build, and the revisions it was built from", t => {
  const { builds, configure, claim } = open(t);
  const windows = configure(), twin = configure({ name: "twin", branch: "release" }), linux = configure({ name: "linux", recipe: { ...recipe, platform: "linux-x86_64" } });
  const elsewhere = configure({ repositoryId: OTHER });
  const run = (configurationId: string, revision: string, end?: "succeed" | "fail" | "cancel") => {
    const { id } = builds.enqueue({ configurationId, revision, trigger: "manual" })!.build;
    if (end === "cancel") builds.cancel(id);
    else if (end) { claim(`t${id}`); if (end === "succeed") builds.succeed(id, `t${id}`, RESULT); else builds.fail(id, `t${id}`, FAILED); }
    return id;
  };
  const ok1 = run(windows.id, rev(1), "succeed"), ok2 = run(windows.id, rev(2), "succeed"), failed = run(windows.id, rev(3), "fail"), again = run(windows.id, rev(1), "succeed");
  run(elsewhere.id, rev(9), "succeed");
  const stopped = run(windows.id, rev(3), "cancel"), waiting = run(linux.id, rev(3));

  const repository = { server: SERVER, repositoryId: REPO }, ids = (page: { before?: string; limit: number }) => builds.ofRepository(repository, page).map(b => b.id);
  assert.deepEqual(ids({ limit: 3 }), [waiting, stopped, again]);
  assert.deepEqual(ids({ limit: 9, before: again }), [failed, ok2, ok1]);

  // A cancelled build doesn't hide the one that says how the target is. The twin has the same recipe, so the same builds.
  const newest = (revision?: string) => Object.fromEntries([...builds.newest(repository, revision)].map(([c, b]) => [c, b.id]));
  assert.deepEqual(newest(rev(3)), { [windows.id]: failed, [twin.id]: failed, [linux.id]: waiting });
  assert.deepEqual(newest(rev(2)), { [windows.id]: ok2, [twin.id]: ok2 });
  assert.equal(newest()[windows.id], again);
  assert.deepEqual([...builds.successes(windows.id)], [[rev(1), again], [rev(2), ok2]]);
  assert.deepEqual([...builds.successes(twin.id, again)], [[rev(2), ok2], [rev(1), ok1]]);
  assert.equal(builds.successes(linux.id).size, 0);

  // Set up differently, a target answers for a revision with what it builds now, once there is such a build that wasn't stopped.
  configure({ recipe: { ...recipe, platform: "linux-x86_64" } });
  const other = run(windows.id, rev(2), "succeed");
  assert.equal(newest(rev(2))[windows.id], other);
  configure();
  assert.equal(newest(rev(2))[windows.id], ok2, "set back: the first one fits again, although it is older");
  configure({ recipe: { ...recipe, engineVersion: "4.4.1" } });
  assert.equal(newest(rev(2))[windows.id], other, "neither fits: the newest one");
});

describe("what owners may set up", () => {
  const web = parseRecipe({ ...recipe, platform: "web" }), linux = parseRecipe({ ...recipe, platform: "linux-x86_64" });
  const HERE = { server: SERVER, repositoryId: REPO };
  const allowed = { ...HERE, repositoryName: "game", branch: "main", engine: "godot" as const, platforms: ["windows-x86_64", "linux-x86_64"] as const, timeoutMs: 60_000, automatic: false };

  test("a target is added only where nothing is in its way, and changed only if it is the one that the permission describes", t => {
    const { builds, configure } = open(t);
    /** What is addable and editable with these targets of the operator's, by name. */
    const rule = (targets: Array<Partial<ConfigurationInput> & { automatic?: boolean }>, permission: Partial<typeof allowed> = {}) => {
      for (const { automatic, ...target } of targets) { const { id } = configure(target); if (automatic) builds.setAutomatic(id, true); }
      builds.allowOwners({ ...allowed, ...permission });
      const { addable, editable } = builds.ownerSetup(HERE)!, found = [addable, editable.map(c => c.name)];
      for (const c of builds.configurations()) builds.removeConfiguration(c.id);
      return found;
    };
    assert.deepEqual(rule([]), [["windows-x86_64", "linux-x86_64"], []], "the web isn't allowed");
    assert.deepEqual(rule([{ name: "steam" }]), [["linux-x86_64"], ["steam"]], "the operator's own, as the permission has it");
    assert.deepEqual(rule([{ name: "steam", branch: "release" }]), [["windows-x86_64", "linux-x86_64"], []], "another branch");
    assert.deepEqual(rule([{ name: "steam", timeoutMs: 90_000 }]), [["linux-x86_64"], []], "another time limit: not changed, and no second one beside it");
    assert.deepEqual(rule([{ name: "steam" }, { name: "itch" }]), [["linux-x86_64"], []], "two that fit: neither");
    assert.deepEqual(rule([{ name: "steam", automatic: true }]), [["linux-x86_64"], []], "automatic builds aren't allowed");
    assert.deepEqual(rule([{ name: "steam", automatic: true }], { automatic: true }), [["linux-x86_64"], ["steam"]]);
    assert.deepEqual(rule([{ name: "windows-x86_64", branch: "release" }]), [["linux-x86_64"], []], "the name is taken");
    assert.deepEqual(rule([{ name: "windows-x86_64", recipe: linux }]), [[], []], "it is called by another platform's name");
    assert.deepEqual(rule([{ name: "web", recipe: web }]), [["windows-x86_64", "linux-x86_64"], []], "a platform that isn't allowed");
    assert.deepEqual(rule([{ name: "steam", repositoryId: OTHER }]), [["windows-x86_64", "linux-x86_64"], []], "another repository");
  });

  test("a permission for Godot covers no Unity target: not to change, not to add, not to turn a Godot target into", t => {
    const { builds, configure } = open(t);
    const unity = parseRecipe({ engine: "unity", engineVersion: "6000.3.19f1", platform: "windows-x86_64" });
    const game = configure({ name: "game", recipe: unity }), godot = configure({ name: "steam" });
    builds.allowOwners({ ...allowed, automatic: true });
    const { permission, version, addable, editable } = builds.ownerSetup(HERE)!, before = builds.configurations();
    assert.deepEqual([permission.engine, addable, editable.map(c => c.id)], ["godot", ["linux-x86_64"], [godot.id]]);
    const save = (id: string | null, wanted: typeof recipe) => builds.configureAsOwner({ ...HERE, repositoryName: "game", version, id, recipe: wanted });
    const linuxUnity = parseRecipe({ ...unity, platform: "linux-x86_64" });
    for (const [id, wanted] of [[game.id, unity], [game.id, recipe], [godot.id, unity], [null, linuxUnity]] as const) assert.equal(save(id, wanted), "not_allowed", `${id} ${wanted.engine} ${wanted.platform}`);
    assert.deepEqual(builds.configurations(), before);
  });

  test("an owner's change writes the recipe and nothing else, and never from an outdated view", t => {
    const { builds, configure, claim } = open(t);
    const version = () => builds.ownerSetup(HERE)!.version;
    const save = (id: string | null, wanted: typeof recipe, seen = version()) => builds.configureAsOwner({ ...HERE, repositoryName: "game now", version: seen, id, recipe: wanted });
    const all = () => builds.configurations(true);
    assert.equal(save(null, recipe, "0".repeat(64)), "not_allowed", "nobody allowed it");

    const steam = configure({ name: "steam" });
    builds.enqueue({ configurationId: steam.id, revision: rev(1), trigger: "manual" });
    claim("t1");
    builds.succeed("1", "t1", RESULT);
    builds.allowOwners({ ...allowed, automatic: true });
    const seen = version(), moved = parseRecipe({ ...recipe, projectDir: "game", options: { preset: "Demo" } });
    const changed = save(steam.id, moved);
    assert.ok(typeof changed === "object");
    assert.deepEqual([changed.created, { ...changed.configuration, updatedAt: 0 }], [false, { ...steam, recipe: moved, updatedAt: 0 }], "name, branch, time limit, switch and repository stay");
    assert.deepEqual([builds.lastSuccessful().get(steam.id)!.map(b => b.id), builds.get("1")!.recipe], [["1"], recipe], "its builds and its last package too");

    const before = all();
    assert.equal(save(steam.id, recipe, seen), "changed", "somebody saved meanwhile");
    assert.equal(save(steam.id, linux), "not_allowed", "a target keeps its platform");
    assert.equal(save(null, moved), "not_allowed", "Windows has a target");
    assert.equal(save(null, web), "not_allowed");
    assert.equal(save("99", recipe), "not_allowed");
    const stale = version();
    builds.allowOwners({ ...allowed, branch: "release" });
    assert.equal(save(null, linux, stale), "changed", "the operator moved the permission to another branch");
    assert.equal(save(steam.id, recipe), "not_allowed", "and with it away from this target");
    assert.deepEqual(all(), before);

    builds.allowOwners({ ...allowed, automatic: true, timeoutMs: 5000 });
    const added = save(null, linux);
    assert.ok(typeof added === "object" && added.created);
    const { name, branch, timeoutMs, automatic, repositoryName } = added.configuration;
    assert.deepEqual([name, branch, timeoutMs, automatic, repositoryName], ["linux-x86_64", "main", 5000, true, "game now"]);

    const last = version();
    assert.deepEqual([builds.disallowOwners(HERE), builds.disallowOwners(HERE), builds.ownerSetup(HERE)], [true, false, null]);
    assert.equal(save(added.configuration.id, linux, last), "not_allowed");
    assert.deepEqual(builds.configurations().map(c => [c.name, c.automatic]), [["steam", false], ["linux-x86_64", true]], "what is set up stays");
  });
});

test("migration 9 changes nothing about existing configurations: manual, and the package that finished last stays the protected one", () => {
  const path = join(dir, "v8.db");
  const { DatabaseSync } = loadSqlite();
  const old = new DatabaseSync(path);
  migrateWith(old, MIGRATIONS.slice(0, 8), () => T0);
  const json = JSON.stringify(recipe);
  old.prepare("INSERT INTO runners (id, name, token_hash, servers, repositories, created_at, revoked_at, kind) VALUES (?, 'b', ?, ?, NULL, ?, NULL, 'builds')").run("f".repeat(32), "2".repeat(64), JSON.stringify([SERVER]), T0);
  for (const [name, removed] of [["windows", null], ["empty", null], ["gone", T0]] as const) {
    old.prepare("INSERT INTO build_configurations (server, repository_id, repository_name, name, branch, recipe, timeout_ms, created_at, updated_at, removed_at) VALUES (?, ?, 'game', ?, 'main', ?, 60000, ?, ?, ?)").run(SERVER, REPO, name, json, T0, T0, removed);
  }
  const build = (configuration: number, n: number, finished: number | null, removedAt: number | null = null) => old.prepare(`INSERT INTO builds (configuration_id, server, repository_id, revision, recipe, recipe_key, timeout_ms, trigger, state, cancel_requested,
    queued_at, builder_id, token_hash, lease_expires_at, started_at, finished_at, package_name, package_bytes, package_sha256, package_removed_at) VALUES (?, ?, ?, ?, ?, ?, 60000, 'manual', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(configuration, SERVER, REPO, rev(n), json, "3".repeat(64), finished ? "succeeded" : "queued", T0, ...(finished ? ["f".repeat(32), "4".repeat(64), T0, T0, finished, "g.zip", 1, "5".repeat(64), removedAt] : Array<null>(9).fill(null)));
  build(1, 1, T0 + 30);
  build(1, 2, T0 + 20);
  build(1, 3, T0 + 40, T0 + 50);
  build(1, 4, null);
  build(3, 5, T0 + 10);
  old.close();
  const jobs = new SqliteJobStore({ path, clock: new FakeClock(T0) });
  try {
    const builds = new SqliteBuildStore(jobs);
    assert.deepEqual([SCHEMA_VERSION, builds.configurations(true).map(c => [c.name, c.automatic])], [10, [["empty", false], ["gone", false], ["windows", false]]]);
    assert.deepEqual([builds.permissions(), builds.ownerSetup({ server: SERVER, repositoryId: REPO })], [[], null], "migration 10 lets no owner set anything up");
    assert.deepEqual([...builds.lastSuccessful()].map(([id, found]) => [id, found.map(b => b.id)]), [["1", ["1", "2"]]]);
    assert.deepEqual([builds.get("4")!.state, builds.get("4")!.skippable, builds.head("1")], ["queued", false, null], "what the operator queued is never skipped");
    assert.equal(connectionOf(jobs).prepare("SELECT last_successful_id AS id FROM build_configurations WHERE id = 1").get()!.id, 1);
  } finally {
    jobs.close();
  }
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
    assert.deepEqual([SCHEMA_VERSION, new SqliteBuildStore(jobs).configurations()], [10, []]);
  } finally {
    jobs.close();
  }
});
