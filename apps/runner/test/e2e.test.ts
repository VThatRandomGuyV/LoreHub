// Stage 4b end to end with the real runner (in-process) and the real stage 4a API (fake Lore
// browser, fake worker; no Lore server): admin enqueue → runner claim → worker → result →
// fenced publication → succeeded → visible through the existing lookup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { call, harness, sha256, REV, ID, SERVER_KEYS } from "../../api/test/processing/harness.ts";
import { runnerFor, until } from "./helpers.ts";
import { PROCESSOR_VERSION } from "@lorehub/report-store";

test("E2E: admin enqueue → the real runner → worker → result → published → lookup", async t => {
  const h = await harness(t, { processing: { claimWaitMs: 500 } });
  const r = await runnerFor(t, h, { workerEnv: { LOREHUB_FAKE_WORKER: "valid" }, heartbeatMs: 200 });
  const job = await h.admin.enqueue();

  const ended = await r.event("ended", e => e.jobId === job.id);
  assert.equal(ended.outcome, "done", `${ended.reason}\n${r.lines.join("\n")}`);
  await h.api.processing!.idle();

  const done = await h.admin.job(job.id);
  assert.equal(done.job.state, "succeeded");
  assert.deepEqual(done.history.map((e: { row: string }) => e.row).filter((row: string) => row !== "T4"), ["T1", "T3", "T6", "T11"]);
  const claimed = await r.event("claimed");
  assert.equal(done.job.publishedGeneration, claimed.generation);

  // The stored report is what the runner sent: the generation and key of the claim.
  const reportPath = join(h.reportsDir, SERVER_KEYS.local, ID, REV, `${PROCESSOR_VERSION}.json`);
  const stored = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.equal(stored.generation, claimed.generation);
  assert.deepEqual(stored.key, { server: SERVER_KEYS.local, repositoryId: ID, revision: REV, processorVersion: PROCESSOR_VERSION });
  const result = r.events.find(e => e.kind === "result")!;
  assert.deepEqual([result.status, result.receipt], [202, "done"]);

  // Through the existing lookup.
  const lookup = await call(h.api.url, "GET", `/api/repos/local/game/revisions/${REV}/report`);
  assert.equal(lookup.status, 200);
  assert.equal(lookup.body.state, "available");
  assert.equal(lookup.body.report.generation, claimed.generation);

  // The work directory and its owner record are gone; only the lock remains while the runner runs.
  assert.deepEqual(readdirSync(r.config.workRoot), ["runner.lock"]);
  r.runner.stop("test");
  const outcome = await r.done;
  assert.equal(outcome.code, 0);
  assert.equal(existsSync(join(r.config.workRoot, "runner.lock")), false, "a graceful stop releases the work root");
  assert.ok(sha256(readFileSync(reportPath)).length === 64);
  await until(() => h.api.processing!.stats().waitingClaims === 0, "the runner's claim to end");
});
