// Stage 5: the worker's real progress reaches the page. The worker writes progress.json in its
// work directory; the runner reads it at each heartbeat and sends it; the API keeps it in memory
// for the running attempt and shows it through the status endpoint and the report lookup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { call, harness, REV, ID, SERVER_KEYS } from "../../api/test/processing/harness.ts";
import { FakeApi, fakeClaim, runnerFor, startRunner, tempDir, until, writeRunnerFiles } from "./helpers.ts";

const STATUS = `/api/repos/local/game/revisions/${REV}/processing?repositoryId=${ID}`;
const LOOKUP = `/api/repos/local/game/revisions/${REV}/report`;

test("stage 5: heartbeats carry what the worker's progress file says, and nothing before it exists", async t => {
  const api = new FakeApi();
  let release: string | null = null;
  Object.assign(api.script, {
    claim: [{ status: 200, body: fakeClaim(SERVER_KEYS.local) }, { status: 204, delayMs: 200 }],
    heartbeat: [{ status: 200, body: { state: "running", leaseExpiresAt: 0 } }],
    result: [{ status: 202, body: { receipt: "done" } }],
  });
  await api.listen();
  t.after(() => api.close());
  const token = "f".repeat(64);
  const r = await startRunner(t, writeRunnerFiles(tempDir(t), api.url, token), api.url, token, { workerEnv: { LOREHUB_FAKE_WORKER: "progress" }, heartbeatMs: 100 });
  const worker = await r.event("worker");
  release = join(worker.workDir, "release");
  const bodies = () => api.callsOf("heartbeat").map(c => JSON.parse(c.body.toString("utf8")));
  await until(() => bodies().some(b => b.progress?.filesDone === 2), "a heartbeat with the worker's count");
  for (const b of bodies()) {
    // Before the file exists a heartbeat has no progress; after, exactly one of the two shapes.
    if (!("progress" in b)) continue;
    assert.ok(
      JSON.stringify(b.progress) === JSON.stringify({ phase: "cloning" })
        || (b.progress.phase === "comparing" && Object.keys(b.progress).length === 3 && b.progress.filesTotal === 5),
      JSON.stringify(b.progress),
    );
  }
  writeFileSync(release, "");
  const ended = await r.event("ended");
  assert.equal(ended.outcome, "done", ended.reason);
});

test("stage 5 end to end: the real runner's progress shows in the status endpoint and the lookup, then the published report", async t => {
  const h = await harness(t, { processing: { claimWaitMs: 500 } });
  const r = await runnerFor(t, h, { workerEnv: { LOREHUB_FAKE_WORKER: "progress" }, heartbeatMs: 100 });
  const before = await call(h.api.url, "GET", STATUS);
  assert.deepEqual([before.status, before.body.processing], [200, null], "not generated: no job");

  const job = await h.admin.enqueue();
  const worker = await r.event("worker", e => e.jobId === job.id);
  let status: any = null;
  await until(async () => {
    status = (await call(h.api.url, "GET", STATUS)).body.processing;
    return status?.progress?.filesDone === 2;
  }, "the worker's count in the status");
  assert.deepEqual(status.progress, { phase: "comparing", filesDone: 2, filesTotal: 5 });
  assert.deepEqual([status.state, status.claims, status.code, status.replacing], ["running", 1, null, false]);
  const missing = await call(h.api.url, "GET", LOOKUP);
  assert.equal(missing.body.state, "missing");
  assert.deepEqual(missing.body.processing.progress, status.progress, "the lookup says the same");

  writeFileSync(join(worker.workDir, "release"), "");
  const ended = await r.event("ended", e => e.jobId === job.id);
  assert.equal(ended.outcome, "done", ended.reason);
  await h.api.processing!.idle();
  const done = (await call(h.api.url, "GET", STATUS)).body.processing;
  assert.deepEqual([done.state, done.progress, done.code], ["succeeded", null, null], "no progress once the attempt has ended");
  const available = await call(h.api.url, "GET", LOOKUP);
  assert.deepEqual([available.body.state, available.body.processing.state], ["available", "succeeded"]);
  assert.ok(h.api.processing!.stats().progressEntries <= 1, "at most the ended attempt's, until the next sweep");

  r.runner.stop("test");
  assert.equal((await r.done).code, 0);
});
