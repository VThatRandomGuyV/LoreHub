// Stage 5: job status on the browser listener (docs/design/report-processing-pipeline.md, section
// 16; docs/processing.md, "Status and progress"). The report lookup's `processing` and the light
// `/processing` endpoint, through the real API and its job store, with a scripted runner: every
// lifecycle state, replacement beside an available report (A38.7), rule E, progress fencing, the
// endpoint's input checks and what it never touches or shows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FakeClock, InMemoryJobStore, LEASE_MS, LIMITS, type Job, type JobKey } from "@lorehub/jobs";
import { MAX_PROGRESS_ENTRIES, ProgressMemory, parseProgress, processingView } from "../../src/processing/status.ts";
import { withProcessing } from "../../src/reports.ts";
import { BASE, ID, REV, SERVER_KEYS, call, harness, resultFor, sha256, type Claim, type FakeRunner, type Harness } from "./harness.ts";
import { PROCESSOR_VERSION } from "@lorehub/report-store";

const STATUS = `/api/repos/local/game/revisions/${REV}/processing?repositoryId=${ID}`;
const LOOKUP = `/api/repos/local/game/revisions/${REV}/report`;
const REPORT_PATH = (h: Harness) => join(h.reportsDir, SERVER_KEYS.local, ID, REV, `${PROCESSOR_VERSION}.json`);

const status = async (h: Harness) => {
  const r = await call(h.api.url, "GET", STATUS);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.body.repositoryId, r.body.revision], [ID, REV]);
  return r.body.processing;
};
const lookup = async (h: Harness) => {
  const r = await call(h.api.url, "GET", LOOKUP);
  assert.equal(r.status, 200, r.text);
  return r.body;
};
const heartbeat = (runner: FakeRunner, c: Claim, progress?: unknown) =>
  runner.post(`/runner/v1/jobs/${c.job.id}/heartbeat`, progress === undefined ? { leaseToken: c.leaseToken } : { leaseToken: c.leaseToken, progress });

/** The exact fields the browser sees: nothing of runners, attempts, generations, tokens or paths. */
const FIELDS = ["claims", "cancelRequested", "code", "failures", "maxAttempts", "progress", "replacing", "retryAt", "state"].sort();

// ---------------------------------------------------------------- pure parts

test("parseProgress: exactly the two shapes; anything else is ignored", () => {
  assert.deepEqual(parseProgress({ phase: "cloning" }), { phase: "cloning" });
  assert.deepEqual(parseProgress({ phase: "comparing", filesDone: 2, filesTotal: 5 }), { phase: "comparing", filesDone: 2, filesTotal: 5 });
  for (const bad of [undefined, null, [], "x", { files: 1 }, { phase: "comparing", filesDone: 6, filesTotal: 5 }, { phase: "cloning", extra: 1 },
    { phase: "comparing", filesDone: 1, filesTotal: 1e8 }, { phase: "comparing", filesDone: -1, filesTotal: 1 }, { phase: "publishing" }]) {
    assert.equal(parseProgress(bad), null, JSON.stringify(bad));
  }
});

test("processingView: every state of the lifecycle, rule E as the store applied it, progress only for its own running attempt", () => {
  const clock = new FakeClock(1_000_000);
  const store = new InMemoryJobStore({ clock });
  const key: JobKey = { server: SERVER_KEYS.local, repositoryId: ID, revision: REV, baseline: `first-parent:${BASE}`, processorVersion: PROCESSOR_VERSION };
  const runner = { id: "r", servers: [key.server], processorVersion: PROCESSOR_VERSION };
  const progress = { phase: "comparing" as const, filesDone: 1, filesTotal: 2 };
  const view = (job: Job, attemptId?: string) => {
    const current = store.get(job.id)!;
    return processingView(current, clock.now(), { attemptId: attemptId ?? current.attempt?.id ?? "", progress });
  };

  const { job } = store.enqueue(key);
  assert.deepEqual(view(job), { state: "queued", replacing: false, cancelRequested: false, claims: 0, failures: 0, maxAttempts: LIMITS.failures, retryAt: null, code: null, progress: null });
  const first = store.claim(runner, { lockExists: () => false })!;
  assert.deepEqual(view(job).progress, progress);
  assert.equal(view(job, "another attempt").progress, null, "a progress of another attempt is never shown");
  store.apply(job.id, { kind: "cancel" });
  assert.equal(view(job).cancelRequested, true);
  assert.equal(view(job).state, "running");

  // Rule E: past the lease, a read shows the attempt lost and the job waiting for its retry.
  const second = store.enqueue({ ...key, revision: "e".repeat(64) }).job;
  store.claim(runner, { lockExists: () => false });
  clock.advance(LEASE_MS + 1);
  const lost = view(second);
  assert.deepEqual([lost.state, lost.code, lost.failures, lost.progress], ["queued", "lost", 1, null]);
  assert.equal(lost.retryAt, store.get(second.id)!.availableAt);
  assert.ok(lost.retryAt! > clock.now());
  clock.advance(10 * 60_000);
  assert.equal(view(second).retryAt, null, "due: no retry time");
  // The cancelled attempt has expired too: cancelled (T8).
  assert.deepEqual([view(job).state, view(job).cancelRequested], ["cancelled", false]);
  void first;
});

test("ProgressMemory is bounded and drops entries whose attempt no longer runs", () => {
  const memory = new ProgressMemory();
  for (let i = 0; i < MAX_PROGRESS_ENTRIES + 10; i++) memory.record(String(i), "a", { phase: "cloning" });
  assert.equal(memory.size, MAX_PROGRESS_ENTRIES);
  assert.equal(memory.of("0"), null, "the oldest went first");
  memory.prune(id => (id === "200" ? ({ state: "running", attempt: { id: "a" } } as Job) : id === "201" ? ({ state: "running", attempt: { id: "b" } } as Job) : null));
  assert.deepEqual([memory.size, memory.of("200")?.attemptId, memory.of("201")], [1, "a", null]);
});

test("withProcessing adds one member to a serialized lookup without re-projecting it", () => {
  const body = Buffer.from(JSON.stringify({ state: "available", repositoryId: ID, report: { files: [] } }));
  const added = JSON.parse(withProcessing(body, { state: "queued" } as never).toString("utf8"));
  assert.deepEqual(added, { state: "available", repositoryId: ID, report: { files: [] }, processing: { state: "queued" } });
  assert.throws(() => withProcessing(Buffer.from("[1]"), { state: "queued" } as never));
});

// ---------------------------------------------------------------- the browser listener

test("without processing the lookup carries no `processing` and the status endpoint does not exist", async t => {
  const h = await harness(t);
  await h.api.stop();
  const config = structuredClone(h.config);
  config.processing = null;
  const { startApi } = await import("../../src/main.ts");
  const { fakeBrowser } = await import("./harness.ts");
  const api = await startApi(config, "silent", { browser: opened => fakeBrowser(opened, h.lore) });
  t.after(() => api.stop());
  const l = await call(api.url, "GET", LOOKUP);
  assert.equal(l.status, 200);
  assert.equal(l.body.state, "missing");
  assert.equal("processing" in l.body, false);
  const s = await call(api.url, "GET", STATUS);
  assert.deepEqual([s.status, s.body.error.code], [404, "not_found"]);
});

test("the status endpoint: no job yet, input checks, and no Lore call or report read for any of it", async t => {
  const h = await harness(t);
  const before = h.lore.calls;
  assert.equal(await status(h), null);
  const bad = async (path: string, code: string, statusCode: number) => {
    const r = await call(h.api.url, "GET", path);
    assert.deepEqual([r.status, r.body.error.code], [statusCode, code], path);
  };
  await bad(`/api/repos/local/game/revisions/${REV}/processing`, "bad_request", 400);
  await bad(`/api/repos/local/game/revisions/${REV}/processing?repositoryId=${ID.toUpperCase()}`, "bad_request", 400);
  await bad(`/api/repos/local/game/revisions/${REV}/processing?repositoryId=${ID}&repositoryId=${ID}`, "bad_request", 400);
  await bad(`/api/repos/local/game/revisions/${REV.slice(1)}/processing?repositoryId=${ID}`, "bad_request", 400);
  await bad(`/api/repos/elsewhere/game/revisions/${REV}/processing?repositoryId=${ID}`, "unknown_server", 404);
  assert.equal(h.lore.calls, before, "the status endpoint never calls Lore");
  // The lookup without a job: no `processing` member.
  const l = await lookup(h);
  assert.equal("processing" in l, false);
  // Neither other listener serves it (A36.4).
  for (const base of [h.api.runnerUrl!, h.api.adminUrl!]) assert.equal((await call(base, "GET", STATUS)).status, 404);
});

test("lifecycle: queued → running (progress) → publishing → succeeded, in the status and the lookup", async t => {
  let release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  const h = await harness(t, { processing: { hooks: { beforePublish: () => held } } });
  const runner = await h.admin.addRunner();
  await h.admin.enqueue();

  const queued = await status(h);
  assert.deepEqual(Object.keys(queued).sort(), FIELDS);
  assert.deepEqual(queued, { state: "queued", replacing: false, cancelRequested: false, claims: 0, failures: 0, maxAttempts: 3, retryAt: null, code: null, progress: null });
  const missing = await lookup(h);
  assert.deepEqual([missing.state, missing.processing.state], ["missing", "queued"]);

  const c = await runner.claim();
  assert.deepEqual([(await status(h)).state, (await status(h)).claims, (await status(h)).progress], ["running", 1, null]);
  assert.equal((await heartbeat(runner, c, { phase: "cloning" })).status, 200);
  assert.deepEqual((await status(h)).progress, { phase: "cloning" });
  assert.equal((await heartbeat(runner, c, { phase: "comparing", filesDone: 3, filesTotal: 7 })).status, 200);
  assert.deepEqual((await status(h)).progress, { phase: "comparing", filesDone: 3, filesTotal: 7 });
  // A progress of another shape is ignored, never refused (a refusal would end the attempt); the last one stays.
  const odd = await heartbeat(runner, c, { phase: "comparing", filesDone: 9, filesTotal: 7 });
  assert.equal(odd.status, 200);
  assert.deepEqual((await status(h)).progress, { phase: "comparing", filesDone: 3, filesTotal: 7 });
  // Over 2 KiB is still a malformed request (stage 4a).
  assert.equal((await heartbeat(runner, c, { phase: "x".repeat(3000) })).status, 400);

  const answer = await runner.result(c, resultFor(c));
  assert.equal(answer.status, 202, answer.text);
  const publishing = await status(h);
  assert.deepEqual([publishing.state, publishing.progress], ["publishing", null]);
  assert.equal((await lookup(h)).processing.state, "publishing");
  // The status of a publishing job is still read from the job store only.
  const calls = h.lore.calls;
  await status(h);
  assert.equal(h.lore.calls, calls);

  release();
  await h.api.processing!.idle();
  const done = await status(h);
  assert.equal(done.state, "succeeded");
  const available = await lookup(h);
  assert.equal(available.state, "available");
  assert.equal(available.report.generation, c.generation, "a succeeded job comes with its own report");
  assert.deepEqual(available.processing, done);
});

test("A38.7 and section 16.2: a replacement beside the available report; failed and cancelled replacements leave it byte-identical", async t => {
  const h = await harness(t);
  const runner = await h.admin.addRunner();
  const job = await h.admin.enqueue();
  const c1 = await runner.claim();
  assert.equal((await runner.result(c1, resultFor(c1))).status, 202);
  await h.api.processing!.idle();
  const original = readFileSync(REPORT_PATH(h));

  // Replacement queued, then running: the old report, with the job's state.
  assert.equal((await h.admin.call("POST", `/admin/v1/jobs/${job.id}/replace`)).status, 200);
  let l = await lookup(h);
  assert.deepEqual([l.state, l.report.generation, l.processing.state, l.processing.replacing], ["available", c1.generation, "queued", true]);
  const c2 = await runner.claim();
  l = await lookup(h);
  assert.deepEqual([l.state, l.report.generation, l.processing.state, l.processing.replacing], ["available", c1.generation, "running", true]);

  // Failed (a final code): the old report stays, with the reason.
  assert.equal((await runner.failure(c2, "identity_mismatch")).status, 200);
  l = await lookup(h);
  assert.deepEqual([l.state, l.report.generation, l.processing.state, l.processing.code, l.processing.replacing], ["available", c1.generation, "failed", "identity_mismatch", true]);
  assert.equal(sha256(readFileSync(REPORT_PATH(h))), sha256(original), "a failed replacement leaves the report byte-identical");

  // Cancelled while running: the same.
  assert.equal((await h.admin.call("POST", `/admin/v1/jobs/${job.id}/retry`)).status, 200);
  const c3 = await runner.claim();
  assert.equal((await h.admin.call("POST", `/admin/v1/jobs/${job.id}/cancel`)).status, 202, "T20: cancel requested");
  assert.deepEqual([(await status(h)).state, (await status(h)).cancelRequested], ["running", true]);
  assert.equal((await heartbeat(runner, c3)).status, 410);
  l = await lookup(h);
  assert.deepEqual([l.state, l.report.generation, l.processing.state, l.processing.code], ["available", c1.generation, "cancelled", null]);
  assert.equal(sha256(readFileSync(REPORT_PATH(h))), sha256(original), "a cancelled replacement leaves the report byte-identical");

  // Replaced: the lookup then has the new generation.
  assert.equal((await h.admin.call("POST", `/admin/v1/jobs/${job.id}/retry`)).status, 200);
  const c4 = await runner.claim();
  assert.equal((await runner.result(c4, resultFor(c4))).status, 202);
  await h.api.processing!.idle();
  l = await lookup(h);
  assert.deepEqual([l.state, l.report.generation, l.processing.state], ["available", c4.generation, "succeeded"]);
});

test("section 16.2: an invalid report with a replacement active; a first generation failed; a report removed by hand", async t => {
  const h = await harness(t);
  const runner = await h.admin.addRunner();
  // An unusable file where the report belongs, then a job: invalid, with the job's state.
  mkdirSync(dirname(REPORT_PATH(h)), { recursive: true });
  writeFileSync(REPORT_PATH(h), "{not json");
  const job = await h.admin.enqueue();
  let l = await lookup(h);
  assert.deepEqual([l.state, l.reason, l.processing.state], ["invalid", "malformed_json", "queued"]);

  // First generation failed (no report): missing, with the reason.
  const { rmSync } = await import("node:fs");
  rmSync(REPORT_PATH(h));
  const c = await runner.claim();
  await runner.failure(c, "repository_not_found");
  l = await lookup(h);
  assert.deepEqual([l.state, l.processing.state, l.processing.code, l.processing.replacing], ["missing", "failed", "repository_not_found", false]);

  // Retry, then the report goes missing during the attempt: the job publishes (section 10.2).
  await h.admin.call("POST", `/admin/v1/jobs/${job.id}/retry`);
  const c2 = await runner.claim();
  assert.equal((await runner.result(c2, resultFor(c2))).status, 202);
  await h.api.processing!.idle();
  l = await lookup(h);
  assert.deepEqual([l.state, l.report.generation, l.processing.state], ["available", c2.generation, "succeeded"]);
});

test("rule E and progress fencing: a lost lease shows the retry; a new attempt never shows the old attempt's progress", async t => {
  const clock = new FakeClock(Date.now());
  const h = await harness(t, { processing: { clock } });
  const runner = await h.admin.addRunner();
  await h.admin.enqueue();
  const c1 = await runner.claim();
  assert.equal((await heartbeat(runner, c1, { phase: "comparing", filesDone: 1, filesTotal: 4 })).status, 200);
  assert.deepEqual((await status(h)).progress, { phase: "comparing", filesDone: 1, filesTotal: 4 });

  clock.advance(LEASE_MS + 1);
  const lost = await status(h);
  assert.deepEqual([lost.state, lost.code, lost.failures, lost.progress], ["queued", "lost", 1, null]);
  assert.ok(lost.retryAt > clock.now(), "waiting for its backoff");
  clock.advance(5 * 60_000);
  const c2 = await runner.claim();
  assert.notEqual(c2.attempt, c1.attempt);
  const second = await status(h);
  assert.deepEqual([second.state, second.claims, second.failures, second.progress], ["running", 2, 1, null]);
  assert.equal((await heartbeat(runner, c1, { phase: "cloning" })).status, 409, "the old attempt is stale");
  assert.equal((await status(h)).progress, null, "and its progress is not recorded");
});

test("admin status: no supervised runner reports null; the browser listener never serves admin data", async t => {
  const h = await harness(t);
  const s = await h.admin.status();
  assert.equal(s.supervisedRunner, null);
  assert.equal(typeof s.progressEntries, "number");
  assert.equal((await call(h.api.url, "GET", "/admin/v1/status")).status, 404);
  assert.equal((await call(h.api.adminUrl!, "GET", "/admin/v1/status")).status, 401, "the admin token is required");
});

test("ES-6: a runner of another processor version is refused (409); jobs of another version are listed, never claimed", async t => {
  const h = await harness(t);
  const runner = await h.admin.addRunner();
  const refused = await runner.post("/runner/v1/claim", { protocol: 1, processorVersion: "1", handlers: ["uasset-diff"], servers: [SERVER_KEYS.local] });
  assert.equal(refused.status, 409, refused.text);
  assert.equal(refused.body.code, "processor_version_mismatch");

  // A job left by an older processor version (as after an upgrade without draining), and a current one.
  const old = h.api.processing!.jobs.enqueue({ server: SERVER_KEYS.local, repositoryId: ID, revision: "e".repeat(64), baseline: `first-parent:${BASE}`, processorVersion: "1" }, { repositoryName: "game" });
  assert.deepEqual((await h.admin.status()).otherProcessorVersionJobs, {
    total: 1, counts: { queued: 1 }, jobs: [{ id: old.job.id, state: "queued", processorVersion: "1", leaseActive: false }],
  });
  const { main: adminMain } = await import("../../../cli/src/lorehub-admin.ts");
  const err: string[] = [];
  const exit = await adminMain(["--url", h.api.adminUrl!, "--token-file", h.api.processing!.adminTokenPath, "status"], { env: {}, out: () => {}, err: l => err.push(l), fetch });
  assert.equal(exit, 0);
  assert.match(err.join("\n"), /^1 unfinished job\(s\) belong to another processor version and will not be claimed\. /m);
  await h.admin.enqueue();
  const c = await runner.claim();
  assert.equal(c.job.key.processorVersion, PROCESSOR_VERSION, "the current version's job is claimed, not the old one");
  assert.equal(h.api.processing!.jobs.get(old.job.id)!.state, "queued");
});
