// A34.2: the API process is killed at each crash point of the publication (P1–P5, plus the
// PD-15 lock windows and a body received before P1); after a restart each case ends as the
// crash table of section 10.3 says, and no report is ever partial, missing where one existed
// before a replacement, or removed. Also: no token ever appears in the logs (debug level).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportKeyOf } from "@lorehub/jobs";
import { ReportStore, keyDirSegments, publishReport, PROCESSOR_VERSION } from "@lorehub/report-store";
import { ApiChild, writeConfig, type Ready } from "./child.ts";
import { AdminClient, FakeRunner, REV, call, makeConfig, openUpload, resultFor, sha256, SERVER_KEYS, ID } from "./harness.ts";
import { envelope } from "../report-fixtures.ts";
import type { RunningApi } from "../../src/main.ts";

const OLD_GENERATION = "0".repeat(31) + "7";

/** An admin client against a child's admin listener. */
function adminOf(ready: Ready): AdminClient {
  return new AdminClient({ adminUrl: ready.adminUrl, runnerUrl: ready.runnerUrl, processing: { adminTokenPath: ready.adminTokenPath } } as unknown as RunningApi);
}

interface Case {
  point: string;
  /** A replacement of an existing report (so that "the old report is intact" is checked). */
  replace: boolean;
  /** What is on disk right after the kill, besides the spool. */
  onDisk: { lock: boolean; staging: boolean; temporary: boolean; report: "old" | "new" | "none" };
  /** The job after the restart. */
  outcome: { state: "queued" | "succeeded"; rows: string[] };
}

const CASES: Case[] = [
  { point: "received", replace: false, onDisk: { lock: false, staging: false, temporary: false, report: "none" }, outcome: { state: "queued", rows: ["T16"] } },
  { point: "P1", replace: false, onDisk: { lock: false, staging: false, temporary: false, report: "none" }, outcome: { state: "queued", rows: ["T16"] } },
  { point: "lock-staged", replace: false, onDisk: { lock: false, staging: true, temporary: false, report: "none" }, outcome: { state: "queued", rows: ["T16"] } },
  { point: "lock-linked", replace: false, onDisk: { lock: true, staging: true, temporary: false, report: "none" }, outcome: { state: "queued", rows: ["T16"] } },
  { point: "P2", replace: true, onDisk: { lock: true, staging: false, temporary: false, report: "old" }, outcome: { state: "queued", rows: ["T16"] } },
  { point: "P3", replace: true, onDisk: { lock: true, staging: false, temporary: true, report: "old" }, outcome: { state: "queued", rows: ["T16"] } },
  { point: "renamed", replace: true, onDisk: { lock: true, staging: false, temporary: false, report: "new" }, outcome: { state: "succeeded", rows: ["T11"] } },
  { point: "P4", replace: true, onDisk: { lock: false, staging: false, temporary: false, report: "new" }, outcome: { state: "succeeded", rows: ["T11"] } },
];

for (const c of CASES) {
  test(`A34.2: killed at ${c.point}${c.replace ? " (replacing a report)" : ""}: after the restart the job is ${c.outcome.state}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), "lorehub-crash-"));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const config = await makeConfig(dir);
    const configPath = writeConfig(dir, config);
    const secrets: string[] = [];

    // Before: an old report of the key when the case replaces one.
    const store = ReportStore.open(config.reportsDir, { create: true });
    const rk = { server: SERVER_KEYS.local, repositoryId: ID, revision: REV, processorVersion: PROCESSOR_VERSION };
    const reportPath = join(store.root, ...keyDirSegments(rk), `${PROCESSOR_VERSION}.json`);
    const oldBytes = Buffer.from(JSON.stringify(envelope(undefined, { key: rk, generation: OLD_GENERATION })));
    if (c.replace) await publishReport(store, rk, OLD_GENERATION, oldBytes, { replace: false });

    let child = new ApiChild(configPath, { LOREHUB_TEST_FAULT: c.point, LOREHUB_LOG_LEVEL: "debug" });
    t.after(() => child.kill());
    let ready = await child.ready();
    let admin = adminOf(ready);
    secrets.push(readFileSync(ready.adminTokenPath, "utf8").trim());
    const runner: FakeRunner = await admin.addRunner();
    secrets.push(runner.token);
    let job = await admin.enqueue();
    if (c.replace) {
      // Ended (T19), then asked to replace exactly the old report (T27): one publication, which crashes.
      assert.equal((await admin.call("POST", `/admin/v1/jobs/${job.id}/cancel`)).status, 200);
      job = (await admin.call("POST", `/admin/v1/jobs/${job.id}/replace`)).body.job;
      assert.deepEqual([job.state, job.replace, job.replaceGeneration], ["queued", true, OLD_GENERATION]);
    }
    const claim = await runner.claim();
    secrets.push(claim.leaseToken);
    const bytes = resultFor(claim);
    void runner.result(claim, bytes).catch(() => undefined); // the answer may never come
    await child.line(l => l === `LOREHUB_FAULT ${c.point}`);
    const log = child.output.join("\n");
    await child.kill();

    // On disk right after the kill.
    const lockDir = readdirSync(join(store.root, ".locks"));
    const keyDir = join(store.root, ...keyDirSegments(rk));
    const keyFiles = existsSync(keyDir) ? readdirSync(keyDir) : [];
    assert.equal(lockDir.some(n => n.endsWith(".lock")), c.onDisk.lock, `lock after the kill: ${lockDir}`);
    assert.equal(lockDir.some(n => n.includes(".lock.tmp-")), c.onDisk.staging, `staging after the kill: ${lockDir}`);
    assert.equal(keyFiles.some(n => n.includes(".tmp-")), c.onDisk.temporary, `temporary after the kill: ${keyFiles}`);
    const reportNow = existsSync(reportPath) ? sha256(readFileSync(reportPath)) : null;
    assert.equal(reportNow, c.onDisk.report === "none" ? null : sha256(c.onDisk.report === "old" ? oldBytes : bytes), "the report is whole: old or new, never partial");

    // The operator removes the data directory lock of the killed process (D016), then starts again.
    rmSync(join(config.dataDir, "lorehub.lock"));
    child = new ApiChild(configPath, { LOREHUB_LOG_LEVEL: "debug" });
    ready = await child.ready();
    admin = adminOf(ready);
    const after = await admin.job(job.id);
    assert.equal(after.job.state, c.outcome.state);
    const rows = after.history.map((e: { row: string }) => e.row);
    for (const row of c.outcome.rows) assert.ok(rows.includes(row), `${row} in ${rows}`);
    if (c.outcome.state === "queued") assert.equal(after.job.interruptions, 1);
    assert.deepEqual(readdirSync(join(store.root, ".locks")), ["api-publisher.json"], "no lock or staging file left");
    assert.deepEqual((existsSync(keyDir) ? readdirSync(keyDir) : []).filter(n => n.includes(".tmp-")), [], "no temporary file left");
    assert.deepEqual(readdirSync(join(config.dataDir, "spool")), [], "no spool file left");
    const reportAfter = existsSync(reportPath) ? sha256(readFileSync(reportPath)) : null;
    if (c.outcome.state === "succeeded") assert.equal(reportAfter, sha256(bytes));
    else assert.equal(reportAfter, c.replace ? sha256(oldBytes) : null, "interrupted: the old report (if any) is intact");
    // The old runner's attempt is not current any more.
    assert.ok([409, 410].includes((await runner.heartbeat(claim)).status) || c.outcome.state === "succeeded");

    // The job can finish: claim again and publish (interrupted cases).
    if (c.outcome.state === "queued") {
      const again = await new FakeRunner(ready.runnerUrl, runner.token, runner.id).claim();
      assert.equal((await runner.result(again, resultFor(again))).status, 202);
      for (let i = 0; i < 200 && (await admin.job(job.id)).job.state !== "succeeded"; i++) await new Promise(r => setTimeout(r, 20));
      assert.equal((await admin.job(job.id)).job.state, "succeeded");
    }
    const lookup = await call(ready.url, "GET", `/api/repos/local/game/revisions/${REV}/report`);
    assert.deepEqual([lookup.body.state, lookup.body.report?.generation], ["available", (await admin.job(job.id)).job.publishedGeneration]);
    await child.stop();

    // No token, lease token or admin token in any log line (debug level), before or after the crash.
    const allLogs = `${log}\n${child.output.join("\n")}`;
    for (const secret of secrets) assert.ok(!allLogs.includes(secret), "a token appeared in the log");
    void reportKeyOf;
  });
}

// ---------------------------------------------------------------- other windows, by process kill and restart

/** A child API on a fresh directory with a runner, and helpers to kill and restart it. */
async function killable(t: { after(fn: () => unknown): void }) {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-kill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const config = await makeConfig(dir);
  const configPath = writeConfig(dir, config);
  const children: ApiChild[] = [];
  t.after(async () => { for (const c of children) await c.kill(); });
  const start = async (env: Record<string, string> = {}) => {
    const child = new ApiChild(configPath, env);
    children.push(child);
    const ready = await child.ready();
    return { child, ready, admin: adminOf(ready) };
  };
  const crash = async (child: ApiChild) => {
    await child.kill();
    rmSync(join(config.dataDir, "lorehub.lock")); // the operator's step after a crash (D016)
  };
  return { dir, config, configPath, start, crash };
}

test("kill/restart: cancel committed during an upload, then the API dies: the job is cancelled at restart; the old runner gets 410", async t => {
  const k = await killable(t);
  let { child, admin } = await k.start({ LOREHUB_TEST_FAULT: "received" });
  const runner = await admin.addRunner();
  const job = await admin.enqueue();
  const claim = await runner.claim();
  const bytes = resultFor(claim);
  const upload = openUpload(runner.url, `/runner/v1/jobs/${job.id}/result`, runner.resultHeaders(claim, bytes));
  await upload.write(bytes.subarray(0, 10));
  await new Promise(r => setTimeout(r, 100)); // admitted, receiving
  assert.equal((await admin.call("POST", `/admin/v1/jobs/${job.id}/cancel`)).status, 202);
  upload.end(bytes.subarray(10));
  await child.line(l => l === "LOREHUB_FAULT received"); // body complete, before validation and T6
  void upload.answer;
  await k.crash(child);
  ({ child, admin } = await k.start());
  const after = (await admin.job(job.id)).job;
  assert.deepEqual([after.state, after.failures, after.interruptions], ["cancelled", 0, 0]);
  const again = new FakeRunner(adminOf((await child.ready())).api.runnerUrl!, runner.token, runner.id);
  assert.equal((await again.heartbeat(claim)).status, 410);
  assert.equal((await again.result(claim, resultFor(claim))).status, 410);
  assert.deepEqual(readdirSync(join(k.config.dataDir, "spool")), []);
  await child.stop();
});

test("kill/restart: the lease expired while the API was down: rule E at restart (lost, a failure with backoff); duplicates of the old attempt get 409", async t => {
  const k = await killable(t);
  let { child, admin } = await k.start();
  const runner = await admin.addRunner();
  const job = await admin.enqueue();
  const claim = await runner.claim();
  await k.crash(child);
  ({ child, admin } = await k.start({ LOREHUB_TEST_CLOCK_OFFSET_MS: "61000" }));
  const after = (await admin.job(job.id)).job;
  assert.deepEqual([after.state, after.failures, after.code], ["queued", 1, "lost"]);
  const old = new FakeRunner((await child.ready()).runnerUrl, runner.token, runner.id);
  assert.equal((await old.heartbeat(claim)).status, 409);
  assert.equal((await old.result(claim, resultFor(claim))).status, 409);
  await child.stop();
});

test("kill/restart: the publisher thread died (in-process recovery done), then the API is killed: the recovered state is durable", async t => {
  const k = await killable(t);
  let { child, admin } = await k.start({ LOREHUB_TEST_FAULT: "P3:exit" });
  const runner = await admin.addRunner();
  const job = await admin.enqueue();
  const claim = await runner.claim();
  assert.equal((await runner.result(claim, resultFor(claim))).status, 202);
  for (let i = 0; i < 200 && (await admin.job(job.id)).job.state !== "queued"; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal((await admin.job(job.id)).job.state, "queued", "recovered in process: interrupted");
  await k.crash(child);
  ({ child, admin } = await k.start());
  const after = (await admin.job(job.id)).job;
  assert.deepEqual([after.state, after.interruptions], ["queued", 1]);
  assert.deepEqual(readdirSync(join(k.config.reportsDir, ".locks")), ["api-publisher.json"]);
  await child.stop();
});

test("kill/restart: an old publisher still alive (its lock names a live pid) refuses the restart with nothing changed; once it is gone, recovery proceeds", async t => {
  const k = await killable(t);
  let { child, admin } = await k.start({ LOREHUB_TEST_FAULT: "P2" });
  const runner = await admin.addRunner();
  const job = await admin.enqueue();
  const claim = await runner.claim();
  void runner.result(claim, resultFor(claim)).catch(() => undefined);
  await child.line(l => l === "LOREHUB_FAULT P2");
  // The operator deletes lorehub.lock by mistake while the old API still runs (hung at P2): a new start is refused by R1.
  rmSync(join(k.config.dataDir, "lorehub.lock"));
  const snapshotFiles = () => {
    const out: Record<string, string> = {};
    for (const root of [k.config.dataDir, k.config.reportsDir]) {
      const walk = (d: string) => {
        for (const name of readdirSync(d, { withFileTypes: true })) {
          const p = join(d, name.name);
          if (name.isDirectory()) walk(p);
          else if (name.name !== "lorehub.lock" && !name.name.startsWith("jobs.db-")) out[p] = sha256(readFileSync(p));
        }
      };
      walk(root);
    }
    return out;
  };
  const before = snapshotFiles();
  const second = new ApiChild(k.configPath);
  await assert.rejects(second.ready(), /another LoreHub process seems to be publishing .*Nothing was changed/);
  await second.exited;
  assert.deepEqual(snapshotFiles(), before, "R1 changed nothing");
  // The old API dies; then the restart recovers (lock G of a dead pid: removed, interrupted).
  await child.kill();
  ({ child, admin } = await k.start());
  assert.deepEqual([(await admin.job(job.id)).job.state, (await admin.job(job.id)).job.interruptions], ["queued", 1]);
  await child.stop();
});

test("kill/restart: a job store backup taken during a valid lease is restored after the attempt published and the API was killed: old token 409, report byte-identical", async t => {
  const k = await killable(t);
  let { child, admin } = await k.start();
  const runner = await admin.addRunner();
  const job = await admin.enqueue();
  const claim = await runner.claim();
  const { backupJobStore } = await import("@lorehub/jobs-sqlite");
  const backup = join(k.dir, "jobs.backup.db");
  backupJobStore(join(k.config.dataDir, "jobs.db"), backup); // online, while the API runs and the lease is valid
  const bytes = resultFor(claim);
  assert.equal((await runner.result(claim, bytes)).status, 202);
  for (let i = 0; i < 200 && (await admin.job(job.id)).job.state !== "succeeded"; i++) await new Promise(r => setTimeout(r, 20));
  const reportPath = join(k.config.reportsDir, SERVER_KEYS.local, ID, REV, `${PROCESSOR_VERSION}.json`);
  const published = sha256(readFileSync(reportPath));
  await k.crash(child);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(k.config.dataDir, `jobs.db${suffix}`), { force: true });
  const { copyFileSync } = await import("node:fs");
  copyFileSync(backup, join(k.config.dataDir, "jobs.db"));
  assert.ok(Date.now() < claim.leaseExpiresAt, "restarted within the original lease");
  let ready: Ready;
  ({ child, admin, ready } = await k.start());
  assert.deepEqual(ready.startup.r0.map((s: { row: string }) => s.row), ["T16"]);
  const old = new FakeRunner(ready.runnerUrl, runner.token, runner.id);
  assert.equal((await old.heartbeat(claim)).status, 409);
  assert.equal((await old.result(claim, bytes)).status, 409);
  assert.equal(sha256(readFileSync(reportPath)), published);
  await child.stop();
});
