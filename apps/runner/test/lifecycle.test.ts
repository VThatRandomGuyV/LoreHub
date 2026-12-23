// Stage 4b against the real stage 4a API (fake Lore browser, fake worker): cancellation and the
// worker kill (A34.16, also across an API restart), an API restart ending a running attempt, the
// failure codes as the API classifies them, a graceful stop, and a worker that survives its kill
// (operator_required: the work directory is kept and the runner refuses to claim).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NO_TERMINAL, harness, hasEnded, inTerminal } from "../../api/test/processing/harness.ts";
import { RunnerClient } from "../src/client.ts";
import { Runner, RUNNER_EXIT } from "../src/runner.ts";
import { WorkRoot } from "../src/work-root.ts";
import { FAKE_WORKER, POSIX, RUNNER_MAIN, alive, killNow, runnerFor, tempDir, until, writeRunnerFiles } from "./helpers.ts";

const rows = (job: { history: Array<{ row: string }> }) => job.history.map(e => e.row).filter(r => r !== "T4");

test("cancel while the worker runs: the next heartbeat gets 410, the worker's tree is killed, the work directory removed", async t => {
  const h = await harness(t, { processing: { claimWaitMs: 500 } });
  const r = await runnerFor(t, h, { workerEnv: { LOREHUB_FAKE_WORKER: "hang-tree" }, heartbeatMs: 200 });
  const job = await h.admin.enqueue();
  const worker = await r.event("worker");
  assert.equal((await h.admin.call("POST", `/admin/v1/jobs/${job.id}/cancel`)).status, 202);
  const ended = await r.event("ended");
  assert.equal(ended.outcome, "discarded");
  assert.match(ended.reason, /cancelled/);
  assert.equal(alive(worker.pid), false, "the worker was killed");
  assert.deepEqual(readdirSync(r.config.workRoot), ["runner.lock"]);
  const after = await h.admin.job(job.id);
  assert.equal(after.job.state, "cancelled");
  assert.deepEqual(rows(after), ["T1", "T3", "T20", "T5"]);
});

test("A34.16: cancel committed, the API restarts before the runner's heartbeat: R0 ends it cancelled, the next heartbeat gets 410, the worker is killed, no claim of it again", async t => {
  const h = await harness(t, { processing: { claimWaitMs: 500 } });
  const r = await runnerFor(t, h, { workerEnv: { LOREHUB_FAKE_WORKER: "hang" }, heartbeatMs: 3000 });
  const job = await h.admin.enqueue();
  const worker = await r.event("worker");
  assert.equal((await h.admin.call("POST", `/admin/v1/jobs/${job.id}/cancel`)).status, 202);
  await h.api.stop();
  assert.equal(r.events.filter(e => e.kind === "heartbeat").length, 0, "no heartbeat reached the old API after the cancel");
  await h.restart();
  const ended = await r.event("ended");
  assert.equal(ended.outcome, "discarded");
  assert.match(ended.reason, /cancelled/);
  assert.equal(alive(worker.pid), false);
  const after = await h.admin.job(job.id);
  assert.equal(after.job.state, "cancelled");
  assert.deepEqual(rows(after), ["T1", "T3", "T20", "R0.cancelled"]);
  const last = r.events.filter(e => e.kind === "heartbeat").at(-1)!;
  assert.deepEqual([last.status, last.receipt], [410, "cancelled"]);
  await new Promise(res => setTimeout(res, 1200));
  assert.equal(r.events.filter(e => e.kind === "claimed").length, 1, "a retry request is needed to run it again");
});

test("an API restart without a cancel ends the running attempt (R0 interrupted): the next heartbeat gets 409, the worker is killed; the job is claimed again", async t => {
  const h = await harness(t, { processing: { claimWaitMs: 500 } });
  const r = await runnerFor(t, h, { workerEnv: { LOREHUB_FAKE_WORKER: "hang" }, heartbeatMs: 3000 });
  const job = await h.admin.enqueue();
  const first = await r.event("worker");
  await h.api.stop();
  await h.restart();
  const ended = await r.event("ended");
  assert.equal(ended.outcome, "discarded");
  assert.match(ended.reason, /no longer current/);
  assert.equal(alive(first.pid), false);
  const again = await r.event("worker", e => e.pid !== first.pid);
  assert.ok(again.pid > 0, "the requeued job is claimed again (interrupted, not a failure)");
  const after = await h.admin.job(job.id);
  assert.equal(after.job.state, "running");
  assert.ok(rows(after).includes("T16"), JSON.stringify(rows(after)));
  r.runner.stop("test");
  await r.done;
});

test("failure codes as the API classifies them: identity_mismatch is final; worker_crashed is retried", async t => {
  const h = await harness(t, { processing: { claimWaitMs: 500 } });
  const final = await runnerFor(t, h, { workerEnv: { LOREHUB_FAKE_WORKER: "fail" }, heartbeatMs: 200 });
  const job = await h.admin.enqueue();
  assert.equal((await final.event("ended")).outcome, "failed");
  const failed = await h.admin.job(job.id);
  assert.deepEqual([failed.job.state, failed.job.code], ["failed", "identity_mismatch"]);
  final.runner.stop("test");
  await final.done;

  const h2 = await harness(t, { processing: { claimWaitMs: 500 } });
  const crash = await runnerFor(t, h2, { workerEnv: { LOREHUB_FAKE_WORKER: "crash" }, heartbeatMs: 200 });
  const job2 = await h2.admin.enqueue();
  assert.equal((await crash.event("ended")).outcome, "failed");
  const retried = await h2.admin.job(job2.id);
  assert.equal(retried.job.state, "queued", "a retryable failure requeues with backoff");
  assert.equal(retried.job.failures, 1);
  assert.equal(retried.history.find((e: { row: string }) => e.row === "T7").code, "worker_crashed");
});

test("a graceful stop while the worker runs: worker killed, work directory removed, nothing reported, work root released", async t => {
  const h = await harness(t, { processing: { claimWaitMs: 500 } });
  const r = await runnerFor(t, h, { workerEnv: { LOREHUB_FAKE_WORKER: "hang" }, heartbeatMs: 200 });
  const job = await h.admin.enqueue();
  const worker = await r.event("worker");
  r.runner.stop("SIGTERM");
  const outcome = await r.done;
  assert.equal(outcome.code, RUNNER_EXIT.stopped);
  assert.equal(alive(worker.pid), false);
  assert.deepEqual(readdirSync(r.config.workRoot), []);
  assert.equal(r.events.filter(e => e.kind === "failure" || e.kind === "result").length, 0);
  assert.equal((await h.admin.job(job.id)).job.state, "running", "its lease expires (or the next API start ends it)");
});

test("SIGHUP (its terminal closed) stops the runner like SIGTERM: exit 0, work root released (#84)", { skip: !POSIX && "Windows ends the process on this signal" }, async t => {
  const dir = tempDir(t);
  const config = writeRunnerFiles(dir, "http://127.0.0.1:9", "a".repeat(64)); // no API there: the runner keeps trying
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", RUNNER_MAIN, "--config", config], { stdio: ["ignore", "ignore", "pipe"] });
  t.after(() => { child.kill("SIGKILL"); });
  let output = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve(code ?? signal)));
  await until(() => output.includes("runner: started"), "the runner to start");
  assert.equal(existsSync(join(dir, "work", "runner.lock")), true);
  child.kill("SIGHUP");
  assert.equal(await exited, RUNNER_EXIT.stopped, output);
  assert.equal(existsSync(join(dir, "work", "runner.lock")), false);
});

test("closing the terminal while a worker runs stops the runner cleanly: worker killed, work root left empty (#84)", { skip: NO_TERMINAL, timeout: 60_000 }, async t => {
  const h = await harness(t, { processing: { claimWaitMs: 500 } });
  const dir = tempDir(t);
  const added = await h.admin.call("POST", "/admin/v1/runners", { name: "in-a-terminal", servers: ["local"] });
  const config = writeRunnerFiles(dir, h.api.runnerUrl!, added.body.token);
  writeFileSync(join(dir, "fixture.json"), JSON.stringify({ mode: "service", worker: "hang", pids: true }));
  const terminal = inTerminal(t, fileURLToPath(new URL("./fixtures/supervised.ts", import.meta.url)), { LOREHUB_RUNNER_CONFIG: config });
  await h.admin.enqueue();
  await until(() => existsSync(join(dir, "pids.log")), "the worker to start", 30_000);
  const [runner, worker] = ["starts.log", "pids.log"].map(name => Number(readFileSync(join(dir, name), "utf8").trim())) as [number, number];
  t.after(() => { for (const pid of [worker, runner]) if (!hasEnded(pid)) killNow(pid); });

  terminal.kill("SIGKILL");
  await until(() => hasEnded(runner), "the runner to exit", 30_000);
  assert.equal(hasEnded(worker), true, "the worker was killed");
  assert.deepEqual(readdirSync(join(dir, "work")), []);
});

test("a worker that survives its kill: operator_required reported, work directory kept, exit 4; a restart refuses to claim until it is gone", { timeout: 60_000 }, async t => {
  const h = await harness(t, { processing: { claimWaitMs: 500 } });
  const r = await runnerFor(t, h, {
    // "stuck" blocks its thread, so it can't even exit on the IPC disconnect.
    workerEnv: { LOREHUB_FAKE_WORKER: "stuck" }, heartbeatMs: 200, killWaitMs: 500,
    killTree: async () => { /* a kill that doesn't work */ },
  });
  const job = await h.admin.enqueue();
  const worker = await r.event("worker");
  t.after(() => killNow(worker.pid));
  // The wall clock can't be shortened from here (the API sends it), so a stop request triggers the kill.
  r.runner.stop("test: kill the worker");
  const outcome = await r.done;
  assert.equal(outcome.code, RUNNER_EXIT.operatorRequired, outcome.reason);
  assert.ok(alive(worker.pid));
  assert.equal(existsSync(worker.workDir), true, "kept: the worker may still use it");
  assert.equal(existsSync(join(r.config.workRoot, "runner.lock")), false, "the lock is released; the leftover keeps the root closed");
  assert.equal((await h.admin.job(job.id)).job.state, "running", "stopping: nothing was reported");

  // Restart: the leftover's worker still runs, so the runner refuses to claim.
  const again = await WorkRoot.open(r.config.workRoot);
  assert.equal(again.kept.length, 1);
  assert.match(again.kept[0]!.reason, /still runs/);
  const refused = await new Runner(r.config, new RunnerClient(h.api.runnerUrl!, r.token), again, { workerScript: FAKE_WORKER, log: () => {} }).run();
  again.release();
  assert.equal(refused.code, RUNNER_EXIT.operatorRequired);
  assert.match(refused.reason, /may still run/);

  // Once the worker is gone, the next start removes the leftover.
  killNow(worker.pid);
  await until(() => !alive(worker.pid), "the worker to die");
  const clean = await WorkRoot.open(r.config.workRoot);
  assert.deepEqual([clean.kept.length, clean.removed.length], [0, 1]);
  clean.release();
  assert.deepEqual(readdirSync(r.config.workRoot), []);
});
