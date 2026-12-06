// Start-up recovery on a real filesystem (section 10.3; A34.3–A34.6, A34.8–A34.13, A34.15,
// A34.16) and in-process recovery after the publisher thread fails (A35.6). Each case prepares
// the job store and the report store as a crash would have left them, then starts the API.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { hashToken, reportKeyOf, systemClock, type JobKey, type ResultVerdict } from "@lorehub/jobs";
import { SqliteJobStore } from "@lorehub/jobs-sqlite";
import { KeyLock, LOCKS_DIR, ReportStore, keyDirSegments, lockFileName, lockStagingName, publishReport, type ReportKey } from "@lorehub/report-store";
import { generateReport, EXIT } from "../../../cli/src/report/generate.ts";
import { startApi } from "../../src/main.ts";
import { BASE, ID, POSIX, REV, SERVER_KEYS, call, fakeBrowser, harness, resultFor, sha256, until, type FakeLore, type FakeRunner } from "./harness.ts";
import { envelope, rev } from "../report-fixtures.ts";
import { cleanupStack } from "../cleanup.ts";

const KEY = (revision = REV): JobKey => ({ server: SERVER_KEYS.local, repositoryId: ID, revision, baseline: `first-parent:${BASE}`, processorVersion: "1" });
const DEAD_PID = 2_147_483_000; // no such process
const RUNNER_TOKEN = "f".repeat(64);
const lockRecord = (generation: string, pid = DEAD_PID) => JSON.stringify({ pid, hostname: hostname(), startedAt: new Date().toISOString(), generation });
const envelopeBytes = (key: ReportKey, generation: string) => Buffer.from(JSON.stringify(envelope(undefined, { key, generation })));

/** A data directory and a report store, prepared before any API starts. */
function prepared(t: { after(fn: () => unknown): void }) {
  const defer = cleanupStack(t);
  const dir = mkdtempSync(join(tmpdir(), "lorehub-recovery-"));
  defer(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const dataDir = join(dir, "data"), reportsDir = join(dir, "reports");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const store = ReportStore.open(reportsDir, { create: true });
  const jobs = new SqliteJobStore({ path: join(dataDir, "jobs.db"), clock: systemClock });
  let closed = false;
  const close = () => { if (!closed) { closed = true; jobs.close(); } };
  defer(close);
  const runner = jobs.addRunner({ name: "old-runner", tokenHash: hashToken(RUNNER_TOKEN), servers: [SERVER_KEYS.local] });
  const info = { id: runner.id, servers: [SERVER_KEYS.local], repositories: null, processorVersion: "1" };
  const running = (revision = REV) => {
    jobs.enqueue(KEY(revision), { repositoryName: "game" });
    const c = jobs.claim(info, { lockExists: () => false })!;
    return { job: c.job, token: c.token, generation: c.job.attempt!.generation };
  };
  const publishing = (revision = REV) => {
    const r = running(revision);
    const bytes = envelopeBytes(reportKeyOf(r.job.key), r.generation);
    const verdict: ResultVerdict = { kind: "valid", envelope: { key: reportKeyOf(r.job.key), generation: r.generation, baseline: r.job.key.baseline }, computedDigest: sha256(bytes) };
    const t6 = jobs.apply(r.job.id, { kind: "result_commit", runnerId: runner.id, token: r.token, digest: sha256(bytes), verdict });
    assert.equal(t6.row, "T6");
    return { ...r, job: t6.job, bytes };
  };
  const paths = (revision = REV) => {
    const rk = reportKeyOf(KEY(revision));
    const keyDir = join(store.root, ...keyDirSegments(rk));
    return {
      rk, keyDir, report: join(keyDir, "1.json"), lock: join(store.root, LOCKS_DIR, lockFileName(rk)),
      temp: (g: string) => join(keyDir, `1.json.tmp-${g}`), staging: (g: string) => join(store.root, LOCKS_DIR, lockStagingName(rk, g)),
    };
  };
  const put = (path: string, content: string | Buffer) => {
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(path, content);
  };
  return { dir, dataDir, reportsDir, store, jobs, close, runner, info, running, publishing, paths, put, defer };
}

type Prepared = ReturnType<typeof prepared>;

async function start(p: Prepared, lore: FakeLore = { repositoryId: ID, base: BASE, calls: 0 }, extra: Parameters<typeof startApi>[2] = {}) {
  p.close();
  const config = { ...(await (await import("./harness.ts")).makeConfig(p.dir)), dataDir: p.dataDir, reportsDir: p.reportsDir };
  const api = await startApi(config, "silent", { browser: o => fakeBrowser(o, lore), ...extra });
  p.defer(() => api.stop());
  return { api, config };
}

const adminCall = (api: Awaited<ReturnType<typeof startApi>>, method: string, path: string, body?: object) =>
  call(api.adminUrl!, method, path, { headers: { authorization: `Bearer ${readFileSync(api.processing!.adminTokenPath, "utf8").trim()}` }, ...(body && { body }) });

/** Every file under `root` with its SHA-256 (byte identity), except the data directory lock. */
function snapshot(...roots: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (root: string, dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (lstatSync(path).isDirectory()) walk(root, path);
      else if (name !== "lorehub.lock") out[`${root}:${relative(root, path)}`] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  for (const root of roots) walk(root, root);
  return out;
}

// ---------------------------------------------------------------- R2 (the recovery rule)

test("A34.12 / crash table: the published report decides first; lock, staging and temporary files of G are removed in order", async t => {
  const p = prepared(t);
  // 1: report G valid + lock naming G (after the rename, before P4) → succeeded, lock removed.
  const a = p.publishing(rev(1)), pa = p.paths(rev(1));
  await publishReport(p.store, pa.rk, a.generation, a.bytes, { replace: false });
  p.put(pa.lock, lockRecord(a.generation));
  // 2: report G valid + unreadable lock (damaged after the rename) → succeeded, lock left and listed.
  const b = p.publishing(rev(2)), pb = p.paths(rev(2));
  await publishReport(p.store, pb.rk, b.generation, b.bytes, { replace: false });
  p.put(pb.lock, "");
  // 3: report G invalid, lock naming G → recovery_blocked, nothing touched.
  const c = p.publishing(rev(3)), pc = p.paths(rev(3));
  p.put(pc.report, "{ not a report");
  p.put(pc.lock, lockRecord(c.generation));
  // 4: inside P3 (lock G, temp G, an older report of another generation) → both removed, interruption, old report intact.
  const d = p.publishing(rev(4)), pd = p.paths(rev(4));
  const old = envelopeBytes(pd.rk, "0".repeat(31) + "1");
  await publishReport(p.store, pd.rk, "0".repeat(31) + "1", old, { replace: false });
  p.put(pd.lock, lockRecord(d.generation));
  p.put(pd.temp(d.generation), d.bytes.subarray(0, 100));
  // 5: after P1, before P2: nothing on disk → interruption.
  const e = p.publishing(rev(5));
  // 6: PD-15, killed between the staging write and the link: staging G only → removed, interruption (A34.10).
  const f = p.publishing(rev(6)), pf = p.paths(rev(6));
  p.put(pf.staging(f.generation), lockRecord(f.generation));
  // 7: PD-15, killed after the link: lock G and staging G → both removed.
  const g = p.publishing(rev(7)), pg = p.paths(rev(7));
  p.put(pg.staging(g.generation), lockRecord(g.generation));
  p.put(pg.lock, lockRecord(g.generation));
  // 8: A34.3: an empty lock and a truncated JSON lock (pre-PD-15 locks) → recovery_blocked, left in place.
  const h = p.publishing(rev(8)), ph = p.paths(rev(8));
  p.put(ph.lock, "");
  const i = p.publishing(rev(9)), pi = p.paths(rev(9));
  p.put(pi.lock, lockRecord(i.generation).slice(0, 20));
  // 9: A34.4: a lock of another generation and a temporary file of another generation are never removed.
  const j = p.publishing(rev(10)), pj = p.paths(rev(10));
  const other = "c".repeat(32);
  p.put(pj.lock, lockRecord(other));
  p.put(pj.temp(other), "a CLI's temporary file");
  p.put(pj.staging(other), lockRecord(other));

  const { api } = await start(p);
  const state = (id: string) => api.processing!.jobs.get(id)!;
  assert.deepEqual([state(a.job.id).state, existsSync(pa.lock)], ["succeeded", false], "1");
  assert.deepEqual([state(b.job.id).state, state(b.job.id).lockLeft, existsSync(pb.lock)], ["succeeded", pb.lock, true], "2");
  assert.deepEqual([state(c.job.id).state, state(c.job.id).code, readFileSync(pc.report, "utf8"), existsSync(pc.lock)], ["failed", "recovery_blocked", "{ not a report", true], "3");
  assert.deepEqual([state(d.job.id).state, state(d.job.id).interruptions, existsSync(pd.lock), existsSync(pd.temp(d.generation))], ["queued", 1, false, false], "4");
  assert.equal(sha256(readFileSync(pd.report)), sha256(old), "4: the old report is intact");
  assert.deepEqual([state(e.job.id).state, state(e.job.id).interruptions], ["queued", 1], "5");
  assert.deepEqual([state(f.job.id).state, existsSync(pf.staging(f.generation)), existsSync(pf.lock)], ["queued", false, false], "6");
  assert.deepEqual([state(g.job.id).state, existsSync(pg.staging(g.generation)), existsSync(pg.lock)], ["queued", false, false], "7");
  assert.deepEqual([state(h.job.id).code, readFileSync(ph.lock, "utf8")], ["recovery_blocked", ""], "8: empty");
  assert.deepEqual([state(i.job.id).code, readFileSync(pi.lock, "utf8")], ["recovery_blocked", lockRecord(i.generation).slice(0, 20)], "8: truncated");
  assert.deepEqual([state(j.job.id).state, existsSync(pj.lock), existsSync(pj.temp(other)), existsSync(pj.staging(other))], ["queued", true, true, true], "9");

  // admin status lists what an operator must look at (A34.3, A34.12).
  const status = (await adminCall(api, "GET", "/admin/v1/status")).body;
  assert.deepEqual(status.blocked.map((x: { id: string }) => x.id).sort(), [c.job.id, h.job.id, i.job.id].sort());
  assert.deepEqual(status.lockLeft, [{ id: b.job.id, path: pb.lock }]);
  const unreadable = status.store.locks.filter((l: { unreadable: boolean }) => l.unreadable).map((l: { name: string }) => l.name).sort();
  assert.deepEqual(unreadable, [lockFileName(pb.rk), lockFileName(ph.rk), lockFileName(pi.rk)].sort());
  assert.ok(status.store.temporaries.some((x: { generation: string; owner: string | null }) => x.generation === other && x.owner === null), "the other generation's temporary file is listed, unknown owner");
  assert.ok(status.store.lockStaging.includes(lockStagingName(pj.rk, other)));
  assert.deepEqual(api.processing!.startup.r0, []);
});

test("A34.10: a staging file named G whose record names another generation is left (not ours)", async t => {
  const p = prepared(t);
  const a = p.publishing(), pa = p.paths();
  p.put(pa.staging(a.generation), lockRecord("d".repeat(32)));
  const { api } = await start(p);
  assert.equal(api.processing!.jobs.get(a.job.id)!.state, "queued");
  assert.equal(existsSync(pa.staging(a.generation)), true);
});

// ---------------------------------------------------------------- R1 and R0

test("A34.5/A34.15: a lock naming a publishing job's G with a live pid of another process refuses the start; every file is byte-identical", async t => {
  const p = prepared(t);
  const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  p.defer(() => { live.kill(); });
  await new Promise(r => live.once("spawn", r));
  const a = p.publishing(rev(1)), pa = p.paths(rev(1));
  p.put(pa.lock, lockRecord(a.generation, live.pid!));
  p.put(pa.temp(a.generation), "partial");
  const r1 = p.running(rev(2));
  const r2 = p.running(rev(3));
  p.jobs.apply(r2.job.id, { kind: "cancel" });
  mkdirSync(join(p.dataDir, "spool"), { mode: 0o700 });
  writeFileSync(join(p.dataDir, "spool", `${"a".repeat(32)}-${"b".repeat(32)}.part`), "spooled");
  p.close();
  const before = snapshot(p.dataDir, p.reportsDir);
  await assert.rejects(start(p), (e: Error) => /another LoreHub process seems to be publishing/.test(e.message) && e.message.includes(String(live.pid)) && /Nothing was changed/.test(e.message));
  assert.deepEqual(snapshot(p.dataDir, p.reportsDir), before, "job store, locks, temporary and spool files unchanged");
  assert.equal(existsSync(join(p.dataDir, "lorehub.lock")), false, "the data directory was released");
  void r1;
});

test("A34.13/A34.16: R0 ends every running attempt once: a committed cancel first, then rule E, else interrupted; old tokens get 410 or 409", async t => {
  const p = prepared(t);
  const cancelled = p.running(rev(1));
  p.jobs.apply(cancelled.job.id, { kind: "cancel" });
  const interrupted = p.running(rev(2));
  const queued = p.jobs.enqueue(KEY(rev(3))).job;
  const { api } = await start(p);
  const jobs = api.processing!.jobs;
  assert.deepEqual(api.processing!.startup.r0.map(s => s.row).sort(), ["R0.cancelled", "T16"].sort());
  assert.equal(jobs.get(cancelled.job.id)!.state, "cancelled");
  assert.equal(jobs.get(cancelled.job.id)!.failures + jobs.get(cancelled.job.id)!.interruptions, 0, "no counter changed");
  assert.deepEqual([jobs.get(interrupted.job.id)!.state, jobs.get(interrupted.job.id)!.interruptions], ["queued", 1]);
  assert.equal(jobs.get(queued.id)!.state, "queued");

  const old = (id: string, token: string, kind: "heartbeat" | "failure") => call(api.runnerUrl!, "POST", `/runner/v1/jobs/${id}/${kind}`, {
    headers: { authorization: `Bearer ${RUNNER_TOKEN}`, "x-lorehub-protocol": "1" }, body: { leaseToken: token, code: "lore_error" },
  });
  // A34.16: the cancelled job's old runner gets 410 (and kills its worker); the interrupted one 409.
  assert.equal((await old(cancelled.job.id, cancelled.token, "heartbeat")).status, 410);
  assert.equal((await old(interrupted.job.id, interrupted.token, "heartbeat")).status, 409);
  assert.equal((await old(interrupted.job.id, interrupted.token, "failure")).status, 409);
  // A retry is needed to run the cancelled job again.
  const retried = await adminCall(api, "POST", `/admin/v1/jobs/${cancelled.job.id}/retry`);
  assert.deepEqual([retried.status, retried.body.state], [200, "queued"]);
});

// ---------------------------------------------------------------- reconciliation

test("A34.9: reconciliation: report missing → new cycle; another valid generation → external; invalid → listed; a report with no job → ignored; no report touched", async t => {
  const p = prepared(t);
  const done = async (revision: string) => {
    const x = p.publishing(revision);
    p.jobs.apply(x.job.id, { kind: "published", generation: x.generation });
    return x;
  };
  const missing = await done(rev(1)); // its report was never written (power loss after P5)
  const replaced = await done(rev(2));
  const pr = p.paths(rev(2));
  const external = "e".repeat(32);
  await publishReport(p.store, pr.rk, external, envelopeBytes(pr.rk, external), { replace: false });
  const invalid = await done(rev(3));
  p.put(p.paths(rev(3)).report, "garbage");
  const same = await done(rev(4));
  await publishReport(p.store, p.paths(rev(4)).rk, same.generation, same.bytes, { replace: false });
  const orphan = p.paths(rev(5));
  await publishReport(p.store, orphan.rk, "f".repeat(32), envelopeBytes(orphan.rk, "f".repeat(32)), { replace: false });
  p.close();
  const reportsBefore = snapshot(p.reportsDir);

  const { api } = await start(p);
  const jobs = api.processing!.jobs;
  assert.deepEqual([jobs.get(missing.job.id)!.state, jobs.get(missing.job.id)!.cycle], ["queued", 2]);
  assert.deepEqual([jobs.get(replaced.job.id)!.state, jobs.get(replaced.job.id)!.publishedGeneration, jobs.get(replaced.job.id)!.external], ["succeeded", external, true]);
  assert.equal(jobs.get(invalid.job.id)!.state, "succeeded");
  assert.deepEqual(api.processing!.startup.invalidReports, [invalid.job.id]);
  assert.equal(jobs.get(same.job.id)!.external, false);
  assert.equal(jobs.list().length, 4, "no job for the orphan report (no discovery)");
  const after = snapshot(p.reportsDir);
  for (const [path, hash] of Object.entries(reportsBefore)) {
    if (path.includes(".locks")) continue;
    assert.equal(after[path], hash, `report ${path} byte-identical`);
  }
  // The periodic reconciliation (in the publisher thread) finds nothing more to change and is fenced.
  assert.deepEqual(await api.processing!.reconcile(), []);
  assert.deepEqual([...api.processing!.invalidReports], [invalid.job.id]);
});

// ---------------------------------------------------------------- two APIs, one store

test("A34.8: a second API on another data directory but the same report store refuses to start", async t => {
  const h = await harness(t);
  const otherData = join(h.dir, "other-data");
  await assert.rejects(startApi({ ...h.config, dataDir: otherData, listen: { ...h.config.listen, port: h.config.listen.port + 0 } }, "silent", { browser: o => fakeBrowser(o, h.lore) }),
    /registered to the LoreHub API with data directory .*Two APIs on one report store are not supported/);
  // The same data directory is refused by the data directory lock (existing behaviour).
  await assert.rejects(startApi(h.config, "silent", { browser: o => fakeBrowser(o, h.lore) }), /data directory is in use/);
});

// ---------------------------------------------------------------- CLI coexistence (section 10.5)

const limits = { maxHandledFiles: 500, maxFileBytes: 64 * 1024 * 1024, timeoutMs: 600_000, heapMiB: 1024 };

test("A34.7: the API defers on a CLI's lock (claim T15); a CLI run against the API's lock refuses with exit 3; A35.6: a hung publication is terminated and recovered", async t => {
  const h = await harness(t, { processing: { fault: { point: "P2", action: "hang" }, publisherTimeoutMs: 2500, claimWaitMs: 200 } });
  const runner = await h.admin.addRunner();
  const job = await h.admin.enqueue(rev(1));
  const rk = reportKeyOf(job.key);
  const store = ReportStore.open(h.reportsDir);
  // A CLI holds the key's lock: the claim defers the job (T15, store_locked), claims nothing.
  const cli = KeyLock.acquire(store, rk, "9".repeat(32));
  assert.equal((await runner.claimRaw()).status, 204);
  const deferred = (await h.admin.job(job.id)).job;
  assert.deepEqual([deferred.state, deferred.code, deferred.deferrals, deferred.failures], ["queued", "store_locked", 1, 0]);
  cli.release();

  // The API holds the lock (its thread hangs at P2): a CLI run refuses with exit 3, naming the API's pid.
  const job2 = await h.admin.enqueue(rev(2));
  const c = await runner.claim();
  assert.equal(c.job.id, job2.id);
  assert.equal((await runner.result(c, resultFor(c))).status, 202);
  const lockPath = join(h.reportsDir, LOCKS_DIR, lockFileName(reportKeyOf(job2.key)));
  await until(() => existsSync(lockPath), "the API's lock");
  const lines: string[] = [];
  const code = await generateReport({ url: `${"lore://lore.example.test:41337"}/game`, repositoryId: ID, revision: rev(2), store: h.reportsDir, replace: false, limits },
    { log: l => lines.push(l), out: () => undefined, minFreeBytes: 0 });
  assert.equal(code, EXIT.refused);
  assert.match(lines.join("\n"), new RegExp(`process ${process.pid} on `));
  // The hang exceeds the timeout: the thread is terminated, then (after its exit) the job is recovered: lock G removed, interrupted.
  await until(async () => (await h.admin.job(job2.id)).job.state === "queued", "recovery after the timeout", 15_000);
  const recovered = (await h.admin.job(job2.id)).job;
  assert.deepEqual([recovered.interruptions, recovered.code], [1, "publication_interrupted"]);
  assert.equal(existsSync(lockPath), false);
  assert.ok(h.api.processing!.publisher.failures >= 1);
  assert.deepEqual(h.spoolFiles(), []);
});

test("A35.6: the publisher thread exits at P3 (temp G and lock G) or after the rename: recovery gives the crash table's outcome", async t => {
  for (const [point, expected] of [["P3", "queued"], ["renamed", "succeeded"], ["lock-staged", "queued"], ["lock-linked", "queued"]] as const) {
    const h = await harness(t, { processing: { fault: { point, action: "exit" } } });
    const runner = await h.admin.addRunner();
    await h.admin.enqueue();
    const c = await runner.claim();
    const bytes = resultFor(c);
    assert.equal((await runner.result(c, bytes)).status, 202, point);
    await h.api.processing!.idle();
    const job = (await h.admin.job(c.job.id)).job;
    assert.equal(job.state, expected, point);
    const rk = reportKeyOf(job.key);
    const lockDir = readdirSync(join(h.reportsDir, LOCKS_DIR));
    assert.deepEqual(lockDir, ["api-publisher.json"], `${point}: no lock or staging file left`);
    const keyDir = join(h.reportsDir, ...keyDirSegments(rk));
    const files = existsSync(keyDir) ? readdirSync(keyDir) : [];
    assert.deepEqual(files, expected === "succeeded" ? ["1.json"] : [], `${point}: no temporary file; the report only if renamed`);
    if (expected === "succeeded") assert.equal(sha256(readFileSync(join(keyDir, "1.json"))), sha256(bytes));
    assert.ok(h.api.processing!.publisher.starts >= 2, `${point}: a new thread after the exit`);
    await h.api.stop();
  }
});

// ---------------------------------------------------------------- replace by generation (A34.6)

test("A34.6: a CLI --replace between the replace request and the job's publication is not overwritten (T12)", async t => {
  const h = await harness(t);
  const runner = await h.admin.addRunner();
  await h.admin.enqueue();
  const c1 = await runner.claim();
  assert.equal((await runner.result(c1, resultFor(c1))).status, 202);
  await h.api.processing!.idle();
  const replace = await h.admin.call("POST", `/admin/v1/jobs/${c1.job.id}/replace`);
  assert.deepEqual([replace.status, replace.body.job.replaceGeneration], [200, c1.generation]);
  // The CLI replaces the report meanwhile (its own lock, last writer wins).
  const store = ReportStore.open(h.reportsDir);
  const rk = reportKeyOf({ ...c1.job.key, baseline: c1.job.baseline });
  const cliGen = "a".repeat(32);
  const lock = KeyLock.acquire(store, rk, cliGen);
  const cliBytes = envelopeBytes(rk, cliGen);
  await publishReport(store, rk, cliGen, cliBytes, { replace: true });
  lock.release();
  const c2 = await runner.claim();
  assert.equal((await runner.result(c2, resultFor(c2))).status, 202);
  await h.api.processing!.idle();
  const job = (await h.admin.job(c1.job.id)).job;
  assert.deepEqual([job.state, job.publishedGeneration, job.external], ["succeeded", cliGen, true]);
  assert.equal(sha256(readFileSync(store.reportPath(rk))), sha256(cliBytes), "the CLI's report stays");
  // Replace of an invalid report is refused (never replaced automatically).
  writeFileSync(store.reportPath(rk), "garbage");
  assert.deepEqual([(await h.admin.call("POST", `/admin/v1/jobs/${c1.job.id}/replace`)).body.code], ["report_invalid"]);
});

// ---------------------------------------------------------------- restore (A34.11)

test("A34.11: restore a job store copied while a lease was valid, after that attempt published: the old token gets 409; the report is byte-identical", async t => {
  const h = await harness(t);
  const runner: FakeRunner = await h.admin.addRunner();
  await h.admin.enqueue();
  const c = await runner.claim();
  // The copy (VACUUM INTO) while the lease is valid.
  const backup = join(h.dir, "backup.db");
  const { backupJobStore } = await import("@lorehub/jobs-sqlite");
  backupJobStore(join(h.dataDir, "jobs.db"), backup);
  const bytes = resultFor(c);
  assert.equal((await runner.result(c, bytes)).status, 202);
  await h.api.processing!.idle();
  const reportPath = join(h.reportsDir, ...keyDirSegments(reportKeyOf({ ...c.job.key, baseline: c.job.baseline })), "1.json");
  const published = sha256(readFileSync(reportPath));
  await h.api.stop();
  // Restore (only while the API is stopped), then start within the original lease.
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(h.dataDir, `jobs.db${suffix}`), { force: true });
  copyFileSync(backup, join(h.dataDir, "jobs.db"));
  assert.ok(Date.now() < c.leaseExpiresAt, "still within the original lease");
  const api = await h.restart();
  assert.deepEqual(api.processing!.startup.r0.map(s => s.row), ["T16"], "R0: interrupted (T16)");
  for (const path of ["heartbeat", "failure"]) {
    assert.equal((await runner.post(`/runner/v1/jobs/${c.job.id}/${path}`, { leaseToken: c.leaseToken, code: "lore_error" })).status, 409, path);
  }
  assert.equal((await runner.result(c, bytes)).status, 409);
  // Reconciliation leaves the queued job; its next publication finds report A and records it (T12, external).
  const c2 = await runner.claim();
  assert.equal((await runner.result(c2, resultFor(c2))).status, 202);
  await api.processing!.idle();
  const job = (await h.admin.job(c.job.id)).job;
  assert.deepEqual([job.state, job.publishedGeneration, job.external], ["succeeded", c.generation, true]);
  assert.equal(sha256(readFileSync(reportPath)), published, "the report file is byte-identical before and after");
});

void POSIX;
