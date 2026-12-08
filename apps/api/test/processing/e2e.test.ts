// Stage 4a end to end with a scripted fake runner (no Lore server): admin enqueue → claim →
// heartbeat → validated upload → fenced publication → succeeded → the report is visible through
// the existing lookup, and the revision page's endpoints answer as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { call, harness, resultFor, sha256, until, REV, BASE, ID, SERVER_KEYS } from "./harness.ts";
import { PROCESSOR_VERSION } from "@lorehub/report-store";

test("E2E: enqueue → claim → heartbeat → upload → publication → succeeded → visible through the lookup", async t => {
  const h = await harness(t);
  const runner = await h.admin.addRunner();

  const enqueued = await h.admin.call("POST", "/admin/v1/jobs", { server: "local", repository: "game", revision: REV });
  assert.equal(enqueued.status, 201);
  assert.equal(enqueued.body.state, "queued");
  const job = enqueued.body.job;
  assert.deepEqual(job.key, { server: SERVER_KEYS.local, repositoryId: ID, revision: REV, baseline: `first-parent:${BASE}`, processorVersion: PROCESSOR_VERSION });
  assert.equal(job.repositoryName, "game");
  const again = await h.admin.call("POST", "/admin/v1/jobs", { server: "local", repository: "game", revision: REV });
  assert.equal(again.status, 200, "enqueue is idempotent by key (T2)");
  assert.equal(again.body.job.id, job.id);
  assert.equal(again.body.state, "queued");

  const claim = await runner.claim();
  assert.equal(claim.job.id, job.id);
  assert.equal(claim.job.repositoryName, "game");
  assert.equal(claim.job.baseline, `first-parent:${BASE}`);
  assert.match(claim.generation, /^[0-9a-f]{32}$/);
  // The claim carries no Lore URL or credential (section 12): only the server key.
  const claimText = JSON.stringify(claim);
  assert.ok(!claimText.includes("lore://") && !claimText.includes("lore.example.test"), claimText);

  const hb = await runner.heartbeat(claim);
  assert.equal(hb.status, 200);
  assert.equal(hb.body.state, "running");
  assert.ok(hb.body.leaseExpiresAt >= claim.leaseExpiresAt);

  const bytes = resultFor(claim);
  const answer = await runner.result(claim, bytes);
  assert.equal(answer.status, 202, answer.text);
  assert.equal(answer.body.state, "publishing");
  await h.api.processing!.idle();

  const done = await h.admin.job(job.id);
  assert.equal(done.job.state, "succeeded");
  assert.equal(done.job.publishedGeneration, claim.generation);
  assert.equal(done.job.external, false);
  assert.deepEqual(done.history.map((e: { row: string }) => e.row), ["T1", "T3", "T4", "T6", "T11"]);

  // The stored report: exactly the uploaded bytes, at the store's path, nothing else left.
  const reportPath = join(h.reportsDir, SERVER_KEYS.local, ID, REV, `${PROCESSOR_VERSION}.json`);
  assert.equal(sha256(readFileSync(reportPath)), sha256(bytes));
  assert.deepEqual(readdirSync(join(h.reportsDir, ".locks")), ["api-publisher.json"]);
  assert.deepEqual(h.spoolFiles(), []);

  // The existing lookup (browser listener) and the revision endpoint the page uses.
  const lookup = await call(h.api.url, "GET", `/api/repos/local/game/revisions/${REV}/report`);
  assert.equal(lookup.status, 200);
  assert.equal(lookup.body.state, "available");
  assert.equal(lookup.body.report.generation, claim.generation);
  const revision = await call(h.api.url, "GET", `/api/repos/local/game/revisions/${REV}`);
  assert.equal(revision.status, 200);
  assert.equal(revision.body.base, BASE);

  // The same result again after success: 200 with the generation (section 9), body not needed.
  const repeat = await runner.result(claim, bytes);
  assert.equal(repeat.status, 200);
  assert.deepEqual([repeat.body.published, repeat.body.generation], ["attempt", claim.generation]);
  // A heartbeat for the finished attempt is stale.
  assert.equal((await runner.heartbeat(claim)).status, 409);

  const status = await h.admin.status();
  assert.equal(status.jobs.succeeded, 1);
  assert.equal(status.store.publisherRegistered, true);
  assert.deepEqual([status.capacity.receiving, status.capacity.downstream, status.capacity.bytes], [0, 0, 0]);
  assert.equal(existsSync(join(h.dataDir, "jobs.db")), true);
});

test("an idle claim long-polls and answers 204; an enqueue wakes it", async t => {
  const h = await harness(t, { processing: { claimWaitMs: 400 } });
  const runner = await h.admin.addRunner();
  const started = Date.now();
  const idle = await runner.claimRaw();
  assert.equal(idle.status, 204);
  assert.ok(Date.now() - started >= 350, "it waited");

  const h2 = await harness(t, { processing: { claimWaitMs: 20_000 } });
  const r2 = await h2.admin.addRunner();
  const waiting = r2.claimRaw();
  await new Promise(r => setTimeout(r, 200));
  const t0 = Date.now();
  await h2.admin.enqueue();
  const woken = await waiting;
  assert.equal(woken.status, 200);
  assert.ok(Date.now() - t0 < 2000, "woken by the enqueue, not by the timeout");
  await until(() => h2.api.processing!.stats().waitingClaims === 0, "the claim to end");
});
