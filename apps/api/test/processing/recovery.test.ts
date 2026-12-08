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
import { KeyLock, LOCKS_DIR, ReportStore, keyDirSegments, lockFileName, lockStagingName, publishReport, type ReportKey, PROCESSOR_VERSION } from "@lorehub/report-store";
import { generateReport, EXIT } from "../../../cli/src/report/generate.ts";
import { startApi } from "../../src/main.ts";
import { BASE, ID, POSIX, REV, SERVER_KEYS, call, fakeBrowser, harness, resultFor, sha256, until, type FakeLore, type FakeRunner } from "./harness.ts";
import { envelope, rev } from "../report-fixtures.ts";
import { cleanupStack } from "../cleanup.ts";

const KEY = (revision = REV): JobKey => ({ server: SERVER_KEYS.local, repositoryId: ID, revision, baseline: `first-parent:${BASE}`, processorVersion: PROCESSOR_VERSION });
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
  const info = { id: runner.id, servers: [SERVER_KEYS.local], repositories: null, processorVersion: PROCESSOR_VERSION };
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
      rk, keyDir, report: join(keyDir, `${PROCESSOR_VERSION}.json`), lock: join(store.root, LOCKS_DIR, lockFileName(rk)),
      temp: (g: string) => join(keyDir, `${PROCESSOR_VERSION}.json.tmp-${g}`), staging: (g: string) => join(store.root, LOCKS_DIR, lockStagingName(rk, g)),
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

// ---------------------------------------------------------------- F054: observations are exact, whatever the directory size

/** More entries than the old bounded listing (10,000) looked at; names sort before any generation but 0…. */
const DECOYS = 10_001;
const decoyGeneration = (n: number) => `0${n.toString(16).padStart(31, "0")}`;
/** Writes many small files into one existing directory (no mkdir per file). */
function decoys(dir: string, name: (n: number) => string, content: (n: number) => string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let n = 0; n < DECOYS; n++) writeFileSync(join(dir, name(n)), content(n));
}
const fileHash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

test("F054: R1 finds a live G staging file among more than 10,000 other entries of the lock directory; the start is refused and nothing changes", async t => {
  const p = prepared(t);
  const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  p.defer(() => { live.kill(); });
  await new Promise(r => live.once("spawn", r));
  const a = p.publishing(rev(1)), pa = p.paths(rev(1));
  assert.ok(!a.generation.startsWith("0") || a.generation > decoyGeneration(DECOYS), "G sorts after the decoys (NTFS lists names in order)");
  const locksDir = join(p.reportsDir, LOCKS_DIR);
  decoys(locksDir, n => lockStagingName(pa.rk, decoyGeneration(n)), n => lockRecord(decoyGeneration(n)));
  p.put(pa.staging(a.generation), lockRecord(a.generation, live.pid!)); // an old publisher between stage and link
  p.close();
  const state = () => ({ locks: readdirSync(locksDir).sort(), jobs: fileHash(join(p.dataDir, "jobs.db")), staging: fileHash(pa.staging(a.generation)), data: readdirSync(p.dataDir).filter(n => lstatSync(join(p.dataDir, n)).isFile()).sort() });
  const before = state();
  await assert.rejects(start(p), (e: Error) => /another LoreHub process seems to be publishing/.test(e.message) && e.message.includes(String(live.pid)));
  assert.deepEqual(state(), before, "nothing created, removed or changed: the lock directory, the job store, G's staging file");
});

test("F054: R2 removes G's temporary and staging files among more than 10,000 other entries; every other entry is left", async t => {
  const p = prepared(t);
  const a = p.publishing(rev(1)), pa = p.paths(rev(1));
  decoys(pa.keyDir, n => `${PROCESSOR_VERSION}.json.tmp-${decoyGeneration(n)}`, () => "other generation");
  decoys(join(p.reportsDir, LOCKS_DIR), n => lockStagingName(pa.rk, decoyGeneration(n)), n => lockRecord(decoyGeneration(n)));
  p.put(pa.temp(a.generation), "partial");
  p.put(pa.staging(a.generation), lockRecord(a.generation));
  p.put(pa.lock, lockRecord(a.generation));
  const { api } = await start(p);
  const recovered = api.processing!.startup.recovered;
  assert.deepEqual(recovered.map(r => [r.jobId, r.row, r.actions]), [[a.job.id, "T16", 3]]);
  assert.equal(existsSync(pa.temp(a.generation)), false);
  assert.equal(existsSync(pa.staging(a.generation)), false);
  assert.equal(existsSync(pa.lock), false);
  assert.equal(readdirSync(pa.keyDir).length, DECOYS, "every other generation's temporary file is left");
  assert.equal(readdirSync(join(p.reportsDir, LOCKS_DIR)).filter(n => n !== "api-publisher.json").length, DECOYS, "every other staging file is left");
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

test("reconciliation fence: an observation made before the job was republished (another generation) changes nothing (RC.stale)", async t => {
  let during: (() => Promise<void>) | null = null;
  let failure: unknown = null;
  const h = await harness(t, { processing: { hooks: { afterReconcileRead: async () => {
    const step = during;
    during = null;
    try { await step?.(); } catch (e) { failure = e; }
  } } } });
  const p = h.api.processing!;
  const runner = await h.admin.addRunner();
  const job = await h.admin.enqueue();
  const first = await runner.claim();
  assert.equal((await runner.result(first, resultFor(first))).status, 202);
  await p.idle();
  const reportPath = join(h.reportsDir, ...keyDirSegments({ ...first.job.key }), `${PROCESSOR_VERSION}.json`);
  rmSync(reportPath); // report G1 missing: what the periodic reconciliation will read
  // Between that read and its decisions: the job is replaced and republished as G2.
  let second!: Awaited<ReturnType<FakeRunner["claim"]>>;
  during = async () => {
    const replaced = await h.admin.call("POST", `/admin/v1/jobs/${job.id}/replace`);
    assert.equal(replaced.status, 200, replaced.text);
    second = await runner.claim();
    assert.equal((await runner.result(second, resultFor(second))).status, 202);
    await p.idle();
    assert.equal((await h.admin.job(job.id)).job.publishedGeneration, second.generation);
  };
  const changed = await p.reconcile();
  if (failure) throw failure;
  assert.equal(during, null, "the interleaving ran");
  assert.deepEqual(changed, [], "the stale observation (G1 missing) is fenced on G1: nothing changes");
  const after = await h.admin.job(job.id);
  assert.deepEqual([after.job.state, after.job.publishedGeneration], ["succeeded", second.generation]);
  assert.ok(!after.history.some((e: { row: string }) => e.row.startsWith("RC.")), "no reconciliation row");
  assert.equal(JSON.parse(readFileSync(reportPath, "utf8")).generation, second.generation, "report G2 untouched");
});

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
    assert.deepEqual(files, expected === "succeeded" ? [`${PROCESSOR_VERSION}.json`] : [], `${point}: no temporary file; the report only if renamed`);
    if (expected === "succeeded") assert.equal(sha256(readFileSync(join(keyDir, `${PROCESSOR_VERSION}.json`))), sha256(bytes));
    assert.ok(h.api.processing!.publisher.starts >= 2, `${point}: a new thread after the exit`);
    await h.api.stop();
  }
});

test("F053: after the rename, the lock's removal (EPERM) or its directory sync (EIO) fails: P5 is not committed; in-process recovery ends the job succeeded with lock G removed", async t => {
  for (const point of ["release", "release-sync"] as const) {
    const action = point === "release" ? "eperm" : "eio";
    const h = await harness(t, { processing: { fault: { point, action } }, logLevel: "silent" });
    const runner = await h.admin.addRunner();
    await h.admin.enqueue();
    const c = await runner.claim();
    const bytes = resultFor(c);
    assert.equal((await runner.result(c, bytes)).status, 202, point);
    await h.api.processing!.idle();
    const { job, history } = await h.admin.job(c.job.id);
    assert.equal(job.state, "succeeded", point);
    assert.equal(job.publishedGeneration, c.generation);
    const rows = history.map((e: { row: string }) => e.row);
    assert.deepEqual(rows, ["T1", "T3", "T6", "T11"], `${point}: one publication event, committed by recovery (not a deferral)`);
    assert.ok(!rows.includes("T13") && !rows.includes("T14"), "never a deferral");
    assert.deepEqual(readdirSync(join(h.reportsDir, LOCKS_DIR)), ["api-publisher.json"], `${point}: lock G removed by recovery`);
    assert.equal(sha256(readFileSync(join(h.reportsDir, ...keyDirSegments(reportKeyOf(job.key)), `${PROCESSOR_VERSION}.json`))), sha256(bytes));
    assert.equal(h.api.processing!.stuck.size, 0);
    await h.api.stop();
  }
});

// ---------------------------------------------------------------- F053: recovery's durability barrier
//
// The real sequence: observe → plan → perform (removals, then the barrier's directory syncs) →
// fenced completion. A removal whose directory sync failed leaves a file that is missing but not
// durably gone; a fresh plan has no removal for it, and must still not complete before a sync
// succeeds. `recovery-sync` fails recovery's syncs (`times`: the first n of them, per thread).

/** The job store, read after the API has stopped (or refused to start). */
function readJobs(p: Prepared, id: string) {
  const jobs = new SqliteJobStore({ path: join(p.dataDir, "jobs.db"), clock: systemClock });
  try {
    return { state: jobs.get(id)!.state, rows: jobs.history(id).map(e => e.row), interruptions: jobs.get(id)!.interruptions };
  } finally {
    jobs.close();
  }
}

test("F053 in process: lock G unlinked but its sync failed after the rename; recovery's barrier fails twice (job stays publishing), then syncs → T11", async t => {
  const h = await harness(t, {
    processing: { fault: [{ point: "release-sync", action: "eio", times: 1 }, { point: "recovery-sync", action: "eio", times: 2 }] }, logLevel: "silent",
  });
  const p = h.api.processing!;
  const runner = await h.admin.addRunner();
  await h.admin.enqueue();
  const c = await runner.claim();
  const bytes = resultFor(c);
  assert.equal((await runner.result(c, bytes)).status, 202);
  await p.idle();
  const locksDir = join(h.reportsDir, LOCKS_DIR);
  const report = join(h.reportsDir, ...keyDirSegments(reportKeyOf({ ...c.job.key, baseline: c.job.baseline })), `${PROCESSOR_VERSION}.json`);
  // Cleanup unlinked lock G and failed to sync; recovery then planned no removal (lock missing) and its barrier failed.
  let { job, history } = await h.admin.job(c.job.id);
  assert.deepEqual([job.state, history.map((e: { row: string }) => e.row)], ["publishing", ["T1", "T3", "T6"]], "not completed with an unsynced removal");
  assert.deepEqual([readdirSync(locksDir), sha256(readFileSync(report))], [["api-publisher.json"], sha256(bytes)]);
  assert.ok(p.stuck.has(c.job.id));
  await p.recoverInProcess(c.job.id); // the second failed sync
  assert.equal((await h.admin.job(c.job.id)).job.state, "publishing", "a repeated sync failure still completes nothing");
  await p.recoverInProcess(c.job.id); // the sync succeeds
  ({ job, history } = await h.admin.job(c.job.id));
  assert.deepEqual([job.state, job.publishedGeneration, history.map((e: { row: string }) => e.row)], ["succeeded", c.generation, ["T1", "T3", "T6", "T11"]]);
  assert.equal(p.stuck.size, 0);
  assert.equal(sha256(readFileSync(report)), sha256(bytes), "the report is untouched");
});

test("F053 in process: interrupted at P3; removals of temporary G and lock G each fail their sync, then the barrier alone fails, then → T16; another generation's files are left", async t => {
  const h = await harness(t, {
    processing: { fault: [{ point: "P3", action: "exit" }, { point: "recovery-sync", action: "eio", times: 3 }] }, logLevel: "silent",
  });
  const p = h.api.processing!;
  const runner = await h.admin.addRunner();
  await h.admin.enqueue();
  const c = await runner.claim();
  const rk = reportKeyOf({ ...c.job.key, baseline: c.job.baseline });
  const keyDir = join(h.reportsDir, ...keyDirSegments(rk)), locksDir = join(h.reportsDir, LOCKS_DIR);
  const OTHER = "e".repeat(32), otherRecord = lockRecord(OTHER);
  const foreign = { temp: join(keyDir, `${PROCESSOR_VERSION}.json.tmp-${OTHER}`), staging: join(locksDir, lockStagingName(rk, OTHER)) };
  mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  writeFileSync(foreign.temp, "another generation's temporary file");
  writeFileSync(foreign.staging, otherRecord);
  const tempG = join(keyDir, `${PROCESSOR_VERSION}.json.tmp-${c.generation}`), lockG = join(locksDir, lockFileName(rk));
  assert.equal((await runner.result(c, resultFor(c))).status, 202);
  await p.idle();
  const state = async () => (await h.admin.job(c.job.id)).job.state;
  // 1: temporary G removed, its sync failed; lock G is still there.
  assert.deepEqual([await state(), existsSync(tempG), existsSync(lockG)], ["publishing", false, true]);
  await p.recoverInProcess(c.job.id); // 2: lock G removed, its sync failed
  assert.deepEqual([await state(), existsSync(lockG)], ["publishing", false]);
  await p.recoverInProcess(c.job.id); // 3: nothing left to remove; the barrier's sync fails
  assert.equal(await state(), "publishing", "no removal planned, barrier failed: not completed");
  await p.recoverInProcess(c.job.id); // 4: the barrier syncs
  const { job, history } = await h.admin.job(c.job.id);
  assert.deepEqual([job.state, job.interruptions, history.map((e: { row: string }) => e.row)], ["queued", 1, ["T1", "T3", "T6", "T16"]]);
  assert.deepEqual([readFileSync(foreign.temp, "utf8"), readFileSync(foreign.staging, "utf8")], ["another generation's temporary file", otherRecord], "never removed");
  assert.equal(p.stuck.size, 0);
});

test("F053 at start-up: report G valid and lock G already unlinked (sync not done): each start with a failing sync is refused with the job publishing; then T11", async t => {
  const p = prepared(t);
  const a = p.publishing(), pa = p.paths();
  p.put(pa.report, a.bytes); // the rename happened; lock G was unlinked, its sync failed
  const fault = { point: "recovery-sync" as const, action: "eio" as const };
  for (let n = 0; n < 2; n++) {
    await assert.rejects(start(p, undefined, { processing: { fault } }), (e: Error) => /could not complete \(incomplete: EIO/.test(e.message), `start ${n}`);
    assert.deepEqual(readJobs(p, a.job.id), { state: "publishing", rows: ["T1", "T3", "T6"], interruptions: 0 }, `start ${n}: nothing completed without the barrier`);
  }
  const { api } = await start(p);
  const job = (await adminCall(api, "GET", `/admin/v1/jobs/${a.job.id}`)).body;
  assert.deepEqual([job.job.state, job.history.map((e: { row: string }) => e.row)], ["succeeded", ["T1", "T3", "T6", "T11"]]);
  assert.equal(sha256(readFileSync(pa.report)), sha256(a.bytes));
});

test("F053 at start-up: temporary G and lock G; each removal's sync fails, then the barrier alone fails, each start refused; then T16; another generation's files are left", async t => {
  const p = prepared(t);
  const a = p.publishing(), pa = p.paths();
  const OTHER = "e".repeat(32), otherRecord = lockRecord(OTHER);
  p.put(pa.temp(a.generation), "partial");
  p.put(pa.lock, lockRecord(a.generation));
  p.put(pa.temp(OTHER), "another generation's temporary file");
  p.put(pa.staging(OTHER), otherRecord);
  const fault = { point: "recovery-sync" as const, action: "eio" as const };
  const refused = async (what: string) => {
    await assert.rejects(start(p, undefined, { processing: { fault } }), /could not complete \(incomplete: EIO/, what);
    assert.deepEqual(readJobs(p, a.job.id).state, "publishing", what);
  };
  await refused("temporary G removed, sync failed");
  assert.deepEqual([existsSync(pa.temp(a.generation)), existsSync(pa.lock)], [false, true]);
  await refused("lock G removed, sync failed");
  assert.equal(existsSync(pa.lock), false);
  await refused("nothing left to remove, the barrier's sync failed");
  const { api } = await start(p);
  const job = (await adminCall(api, "GET", `/admin/v1/jobs/${a.job.id}`)).body;
  assert.deepEqual([job.job.state, job.job.interruptions, job.history.map((e: { row: string }) => e.row)], ["queued", 1, ["T1", "T3", "T6", "T16"]]);
  assert.deepEqual([readFileSync(pa.temp(OTHER), "utf8"), readFileSync(pa.staging(OTHER), "utf8")], ["another generation's temporary file", otherRecord], "never removed");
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
  const reportPath = join(h.reportsDir, ...keyDirSegments(reportKeyOf({ ...c.job.key, baseline: c.job.baseline })), `${PROCESSOR_VERSION}.json`);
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
