// Stage 4b, profile A (sections 13.2, 13.3): the API supervises one runner child. The child is
// a fixture (apps/runner/test/fixtures/supervised.ts) that runs the real runner with the fake
// worker, or inspects what it inherited, or exits as told. Plus the supervised runner's record and
// token file, and on Linux the real runner child's /proc view (A36.1, A36.2).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hashToken, systemClock } from "@lorehub/jobs";
import { machineDirectories } from "@lorehub/report-store";
import { WINDOWS_SPAWN_ADDS, WORKER_ENVIRONMENT } from "../../../cli/src/report/worker-environment.ts";
import { BoundedLines, MAX_LINE, RUNNER_ENVIRONMENT, RunnerSupervisor, SUPERVISED_TOKEN_FILE, parseProcStat, runnerEnvironment, type SupervisorOptions } from "../../src/processing/supervisor.ts";
import { SERVERS } from "../report-fixtures.ts";
import { POSIX, call, harness, until, REV } from "./harness.ts";

const FIXTURE = fileURLToPath(new URL("../../../runner/test/fixtures/supervised.ts", import.meta.url));

/** A runner configuration for a supervised runner (no api, no tokenFile) and the fixture's mode. */
function runnerFiles(dir: string, fixture: object): string {
  const runnerDir = join(dir, "runner");
  mkdirSync(runnerDir, { recursive: true });
  writeFileSync(join(runnerDir, "fixture.json"), JSON.stringify(fixture));
  const path = join(runnerDir, "runner.config.json");
  writeFileSync(path, JSON.stringify({ workRoot: "work", servers: SERVERS.map(s => ({ url: s.url })), limits: { minFreeMiB: 0 } }));
  return path;
}

const starts = (config: string) => {
  const path = join(config, "..", "starts.log");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
};

async function supervised(t: Parameters<typeof harness>[0], fixture: object, over: { parentEnv?: NodeJS.ProcessEnv; restartBackoffMs?: number[]; stopWaitMs?: number; script?: string } & Pick<SupervisorOptions, "killWaitMs" | "signal" | "treeKill"> = {}) {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const outer = mkdtempSync(join(tmpdir(), "lorehub-supervised-"));
  const { rmSync } = await import("node:fs");
  t.after(() => rmSync(outer, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const config = runnerFiles(outer, fixture);
  const h = await harness(t, {
    supervise: { config },
    processing: {
      claimWaitMs: 500,
      supervisor: {
        script: over.script ?? FIXTURE, restartBackoffMs: over.restartBackoffMs ?? [100], stopWaitMs: over.stopWaitMs ?? 30_000, ...(over.parentEnv && { parentEnv: over.parentEnv }),
        ...(over.killWaitMs !== undefined && { killWaitMs: over.killWaitMs }), ...(over.signal && { signal: over.signal }), ...(over.treeKill && { treeKill: over.treeKill }),
      },
    },
  });
  return { h, config };
}

test("profile A end to end: the API starts the runner, which claims, produces and publishes; the API's stop stops it and its work root is released", async t => {
  const { h, config } = await supervised(t, { mode: "real" });
  assert.equal(h.api.supervisor!.stats().state, "running");
  const job = await h.admin.enqueue();
  await until(async () => (await h.admin.job(job.id)).job.state === "succeeded", "the job to succeed", 30_000);
  const done = await h.admin.job(job.id);
  const runners = (await h.admin.call("GET", "/admin/v1/runners")).body.runners;
  assert.equal(done.attempts.at(-1).runnerId, runners.find((r: { name: string }) => r.name === "supervised").id);
  const lookup = await call(h.api.url, "GET", `/api/repos/local/game/revisions/${REV}/report`);
  assert.equal(lookup.body.state, "available");
  // Stage 5: the admin status says the supervised runner works.
  const health = (await h.admin.status()).supervisedRunner;
  assert.deepEqual([health.name, health.condition, health.operational, health.held, health.pid], ["supervised", "running", true, null, h.api.supervisor!.stats().pid]);

  const pid = h.api.supervisor!.stats().pid!;
  await h.api.stop();
  const stats = h.api.supervisor!.stats();
  assert.deepEqual([stats.state, stats.lastExit?.code], ["stopped", 0], "it stopped by itself when stdin ended");
  assert.ok(pid > 0);
  assert.equal(existsSync(join(config, "..", "work", "runner.lock")), false, "the runner released its work root");
});

test("A36.1 and A36.2: the runner child gets only the allow-list (no NODE_OPTIONS, no secret) and its token only on stdin", async t => {
  const SECRET = "LOREHUB-TEST-SECRET-6c1d";
  const parentEnv = { ...process.env, NODE_OPTIONS: "--max-old-space-size=99", LOREHUB_TEST_SECRET: SECRET, LOREHUB_CONFIG: "/somewhere/lorehub.config.json" };
  const { h, config } = await supervised(t, { mode: "inspect" }, { parentEnv });
  const inspectPath = join(config, "..", "inspect.json");
  await until(() => existsSync(inspectPath), "the child to report what it inherited");
  const seen = JSON.parse(readFileSync(inspectPath, "utf8")) as { argv: string[]; execArgv: string[]; env: Record<string, string>; handshake: { api: string; token: string; forbidden?: string[] } };
  const token = readFileSync(join(h.dataDir, SUPERVISED_TOKEN_FILE), "utf8").trim();

  assert.equal(seen.handshake.token, token, "the token arrives on stdin");
  assert.equal(seen.handshake.api, h.api.runnerUrl);
  // Graph views: the API's own forbidden strings (its directories, server URLs), so the runner's producer withholds
  // a view the publisher would refuse (design 5.4). On stdin like the token, never in argv or the environment.
  assert.deepEqual(seen.handshake.forbidden, [...h.api.processing!.forbiddenStrings]);
  for (const dir of [h.dataDir, ...machineDirectories()]) assert.ok(seen.handshake.forbidden!.includes(dir.replace(/[\\/]+$/, "")), `${dir} is in the list`);
  for (const text of [...seen.argv, ...seen.execArgv, ...Object.values(seen.env)]) assert.ok(!text.includes(h.dataDir), "the list is not in argv or the environment");
  for (const text of [...seen.argv, ...seen.execArgv, ...Object.values(seen.env)]) assert.ok(!text.includes(token), "never in argv or the environment");
  assert.deepEqual(seen.argv.slice(2), ["--supervised"]);

  const fold = (n: string) => (POSIX ? n : n.toUpperCase());
  const allowed = new Set([...RUNNER_ENVIRONMENT, "LOREHUB_RUNNER_CONFIG", ...(POSIX ? [] : WINDOWS_SPAWN_ADDS)].map(fold));
  const outside = Object.keys(seen.env).filter(n => !allowed.has(fold(n)));
  assert.deepEqual(outside, [], "only allow-listed variables");
  assert.equal(seen.env.NODE_OPTIONS, undefined);
  assert.ok(!JSON.stringify(seen.env).includes(SECRET));
  assert.equal(seen.env.LOREHUB_RUNNER_CONFIG, config);
});

test("the runner child's allow-list is the worker's (section 13.3), plus the configuration path", () => {
  assert.deepEqual([...RUNNER_ENVIRONMENT], [...WORKER_ENVIRONMENT]);
  const env = runnerEnvironment({ PATH: "/bin", NODE_OPTIONS: "--require x", Path: "p", home: "h", HOME: "/home/u", SECRET: "s" }, "/c.json", "linux");
  assert.deepEqual(env, { PATH: "/bin", HOME: "/home/u", LOREHUB_RUNNER_CONFIG: "/c.json" });
  assert.deepEqual(runnerEnvironment({ Path: "p", node_options: "x", SystemRoot: "C:\\Windows" }, "c", "win32"), { Path: "p", SystemRoot: "C:\\Windows", LOREHUB_RUNNER_CONFIG: "c" });
});

describe("restarts", () => {
  test("an unexpected exit is restarted after a backoff", async t => {
    const { h, config } = await supervised(t, { mode: "exit", code: 1 });
    await until(() => starts(config) >= 3, "two restarts");
    assert.ok(h.api.supervisor!.stats().starts >= 3);
    assert.equal(h.api.supervisor!.stats().held, null);
  });
  for (const code of [2, 3, 4]) {
    test(`exit ${code} needs an operator: not restarted`, async t => {
      const { h, config } = await supervised(t, { mode: "exit", code });
      await until(() => h.api.supervisor!.stats().lastExit !== null, "the exit");
      await new Promise(r => setTimeout(r, 500));
      const stats = h.api.supervisor!.stats();
      assert.deepEqual([stats.state, stats.lastExit?.code, starts(config)], ["stopped", code, 1]);
      assert.match(stats.held!, new RegExp(`exit ${code}`));
      // Stage 5: held, and why, in the admin status (behind the admin token) and in the CLI's words.
      const health = (await h.admin.status()).supervisedRunner;
      assert.deepEqual([health.condition, health.operational, health.state, health.lastExit.code], ["held", false, "stopped", code]);
      assert.equal(health.held, stats.held);
      const { main: adminMain } = await import("../../../cli/src/lorehub-admin.ts");
      const out: string[] = [], err: string[] = [];
      const exit = await adminMain(["--url", h.api.adminUrl!, "--token-file", h.api.processing!.adminTokenPath, "status"], { env: {}, out: l => out.push(l), err: l => err.push(l), fetch });
      assert.equal(exit, 0);
      assert.match(err.join("\n"), new RegExp(`supervised runner "supervised" is held and is not restarted \\(exit ${code}`));
    });
  }
  test("stage 5: a runner waiting for its restart is `restarting`, not operational", async t => {
    const { h } = await supervised(t, { mode: "exit", code: 1 }, { restartBackoffMs: [60_000] });
    await until(() => h.api.supervisor!.stats().state === "restarting", "the first exit");
    const health = (await h.admin.status()).supervisedRunner;
    assert.deepEqual([health.condition, health.operational, health.held, health.lastExit.code, health.starts], ["restarting", false, null, 1, 1]);
  });
  test("a runner that ignores the end of stdin is killed after stopWaitMs; the API's stop completes", async t => {
    const { h } = await supervised(t, { mode: "deaf" }, { stopWaitMs: 500 });
    await until(() => h.api.supervisor!.stats().state === "running", "the start");
    const started = Date.now();
    await h.api.stop();
    assert.ok(Date.now() - started < 15_000);
    assert.equal(h.api.supervisor!.stats().state, "stopped");
    assert.notEqual(h.api.supervisor!.stats().lastExit, null);
  });
});

describe("the supervised runner's record and token file", () => {
  test("created at the first start (0600), reused by the next; the record keeps its id", async t => {
    const { h } = await supervised(t, { mode: "exit", code: 2 });
    const path = join(h.dataDir, SUPERVISED_TOKEN_FILE);
    const token = readFileSync(path, "utf8").trim();
    if (POSIX) assert.equal(statSync(path).mode & 0o777, 0o600);
    const record = h.api.processing!.jobs.listRunners().find(r => r.name === "supervised")!;
    assert.equal(record.tokenHash, hashToken(token));
    await h.api.stop();
    await h.restart();
    assert.equal(readFileSync(path, "utf8").trim(), token);
    assert.equal(h.api.processing!.jobs.listRunners().filter(r => r.name === "supervised").length, 1);
  });
  test("a revoked record, a missing or foreign token file refuse the start; a file without a record is replaced", async t => {
    const { h } = await supervised(t, { mode: "exit", code: 2 });
    const path = join(h.dataDir, SUPERVISED_TOKEN_FILE);
    const { rmSync } = await import("node:fs");
    // A token file without a record (a job store restored from before the record): replaced.
    await h.api.stop();
    const before = readFileSync(path, "utf8");
    for (const f of ["jobs.db", "jobs.db-wal", "jobs.db-shm"]) rmSync(join(h.dataDir, f), { force: true });
    await h.restart();
    assert.notEqual(readFileSync(path, "utf8"), before);
    assert.equal(h.api.processing!.jobs.listRunners().find(r => r.name === "supervised")!.tokenHash, hashToken(readFileSync(path, "utf8").trim()));
    await h.api.stop();
    writeFileSync(path, `${"0".repeat(64)}\n`, { mode: 0o600 });
    await assert.rejects(h.restart(), /does not hold the token of the record "supervised"/);
    rmSync(path);
    await assert.rejects(h.restart(), /token file is missing/);
    // Revoked (here through the store, as the admin route would).
    const { SqliteJobStore } = await import("@lorehub/jobs-sqlite");
    const store = new SqliteJobStore({ path: join(h.dataDir, "jobs.db"), clock: systemClock });
    store.revokeRunner("supervised");
    store.close();
    await assert.rejects(h.restart(), /is revoked/);
  });
});

test("Linux: the real runner child's /proc cmdline and environ hold neither the token nor NODE_OPTIONS", { skip: process.platform !== "linux" }, async t => {
  const realMain = fileURLToPath(new URL("../../../runner/src/main.ts", import.meta.url));
  const { h } = await supervised(t, { mode: "real" }, { script: realMain, parentEnv: { ...process.env, NODE_OPTIONS: "--max-old-space-size=99" } });
  await until(() => h.api.supervisor!.stats().state === "running", "the start");
  const pid = h.api.supervisor!.stats().pid!;
  const token = readFileSync(join(h.dataDir, SUPERVISED_TOKEN_FILE), "utf8").trim();
  const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
  const environ = readFileSync(`/proc/${pid}/environ`, "utf8");
  assert.ok(!cmdline.includes(token) && !environ.includes(token));
  assert.ok(!environ.split("\0").some(v => v.startsWith("NODE_OPTIONS=")));
  assert.ok(cmdline.includes("--supervised"));
});

// ---------------------------------------------------------------- F060: a forced stop, verified

/** Linux: the process's stat from /proc (null: gone). */
function procStat(pid: number) {
  try {
    return parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return null;
  }
}
/** Whether a process has exited: on Linux gone from /proc or a zombie, elsewhere signal 0 says ESRCH. */
function hasExited(pid: number): boolean {
  if (process.platform === "linux") {
    const stat = procStat(pid);
    return stat === null || stat.state === "Z" || stat.state === "X";
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}
/** Kills what a test left (best effort). */
function killLeft(pids: number[]): void {
  for (const pid of pids) {
    if (POSIX) for (const target of [-pid, pid]) try { process.kill(target, "SIGKILL"); } catch { /* gone */ }
    else try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
}

/** A supervised real runner whose fake worker blocks (it never sees the IPC disconnect) and that blocks itself when stdin ends. */
async function stuckRunner(t: Parameters<typeof harness>[0], over: Parameters<typeof supervised>[2] = {}) {
  const { h, config } = await supervised(t, { mode: "real", worker: "stuck", pids: true, blockOnStop: true }, { stopWaitMs: 1000, killWaitMs: 5000, ...over });
  const runnerDir = join(config, "..");
  const job = await h.admin.enqueue();
  await until(() => existsSync(join(runnerDir, "pids.log")) && readFileSync(join(runnerDir, "pids.log"), "utf8").includes("blocked"), "the worker to block", 30_000);
  const worker = Number(/worker ([0-9]+)/.exec(readFileSync(join(runnerDir, "pids.log"), "utf8"))![1]);
  const runner = h.api.supervisor!.stats().pid!;
  t.after(() => killLeft([worker, runner]));
  assert.equal((await h.admin.job(job.id)).job.state, "running");
  return { h, runnerDir, worker, runner };
}

test("F060: an unresponsive runner whose real worker leads its own process group and ignores the IPC disconnect: the forced stop kills both and verifies it; the lock and work directory stay", async t => {
  const { h, runnerDir, worker, runner } = await stuckRunner(t);
  if (POSIX) {
    const stat = procStat(worker);
    if (stat) assert.deepEqual([stat.pgrp, stat.ppid], [worker, runner], "the worker leads its own group, so SIGKILL to the runner's group alone would miss it");
  }
  const started = Date.now();
  await h.api.stop();
  const stats = h.api.supervisor!.stats();
  assert.equal(existsSync(join(runnerDir, "blocked.log")), true, "the runner was unresponsive (blocked when stdin ended)");
  assert.equal(stats.held, null, "the kill was verified");
  assert.equal(stats.state, "stopped");
  assert.ok(Date.now() - started < 15_000);
  await until(() => hasExited(worker) && hasExited(runner), "both to be gone", 5000);
  // A kill outright: the runner could not release its work root or remove the attempt's directory.
  const work = join(runnerDir, "work");
  const left = readdirSync(work);
  assert.ok(left.includes("runner.lock"), "the lock stays until an operator removes it");
  assert.equal(left.filter(n => n.endsWith(".owner.json")).length, 1, "the owner record stays");
  assert.equal(left.filter(n => /^[0-9a-f]{32}$/.test(n)).length, 1, "the work directory stays");
});

test("F060 (Linux): a worker that survives the forced stop fails closed: held and not verified, with its pid, never restarted", { skip: process.platform !== "linux" }, async t => {
  let runnerPid = 0;
  // Every SIGKILL but the runner group's is accepted and lost: the worker survives (frozen).
  const signal = (target: number, sig: NodeJS.Signals) => {
    if (sig === "SIGKILL" && target !== -runnerPid) return;
    process.kill(target, sig);
  };
  const { h, worker, runner } = await stuckRunner(t, { signal, killWaitMs: 1000 });
  runnerPid = runner;
  await h.api.stop();
  const stats = h.api.supervisor!.stats();
  assert.match(stats.held ?? "", new RegExp(`^not verified: .*pid ${worker} \\(group ${worker}\\) still runs`));
  assert.equal(hasExited(worker), false, "the survivor is reported, not hidden");
  assert.equal(stats.state, "stopped");
  await new Promise(r => setTimeout(r, 300));
  assert.equal(h.api.supervisor!.stats().starts, 1, "not restarted");
});

test("F060: a runner that survives the forced stop fails closed: held, never restarted; the API lets go of its pipes", async t => {
  const { h, config } = await supervised(t, { mode: "deaf" }, { stopWaitMs: 300, killWaitMs: 500, signal: () => {}, treeKill: async () => ({ ok: true }) });
  await until(() => h.api.supervisor!.stats().state === "running" && starts(config) === 1, "the runner to run (the fixture loaded)");
  const runner = h.api.supervisor!.stats().pid!;
  t.after(() => killLeft([runner]));
  const pipes = () => process.getActiveResourcesInfo().filter(r => r === "PipeWrap").length;
  const before = pipes();
  await h.api.stop();
  const stats = h.api.supervisor!.stats();
  assert.match(stats.held ?? "", new RegExp(`^not verified: .*the runner \\(pid ${runner}\\) has not exited`));
  assert.equal(hasExited(runner), false);
  assert.equal(starts(config), 1);
  await until(() => pipes() <= before - 3, "the API's ends of the runner's three pipes to be closed", 2000);
});

test("F060 (Windows): a taskkill that fails is not verified, even when the runner then exits", { skip: process.platform !== "win32" }, async t => {
  // The seam ends the runner (its job object ends what it started) but reports taskkill's failure.
  const treeKill = async (pid: number) => {
    process.kill(pid, "SIGKILL");
    return { ok: false as const, why: "exit 128" };
  };
  const { h, config } = await supervised(t, { mode: "deaf" }, { stopWaitMs: 300, killWaitMs: 5000, treeKill });
  await until(() => h.api.supervisor!.stats().state === "running" && starts(config) === 1, "the runner to run (the fixture loaded)");
  const runner = h.api.supervisor!.stats().pid!;
  t.after(() => killLeft([runner]));
  await h.api.stop();
  const stats = h.api.supervisor!.stats();
  assert.equal(stats.held, `not verified: taskkill /T /F on the runner (pid ${runner}) failed (exit 128); the runner exited, but whether its workers ended with it (through its job object) can't be checked here`);
  assert.equal(hasExited(runner), true);
  assert.equal(starts(config), 1);
});

// The forced stop's verification against simulated /proc, signals and taskkill: force-stop.test.ts.

// ---------------------------------------------------------------- F061: spawn failures, bounded lines

describe("F061: a runner child that can't be started", () => {
  const cases: Array<[string, string]> = [
    ["the spawn's error is emitted (no such executable): no exit event follows", join(process.cwd(), `no-such-node-${process.pid}`)],
    ["the spawn throws (a path with a NUL byte)", "no\0node"],
  ];
  for (const [what, execPath] of cases) {
    test(`${what}: settled once per start, restarted with the backoff, and a stop is immediate`, async () => {
      const lines: Array<{ level: string; message: string }> = [];
      const supervisor = new RunnerSupervisor({
        name: "s", config: "runner.config.json", api: "http://127.0.0.1:9", token: "0".repeat(64), execPath, restartBackoffMs: [100], stopWaitMs: 30_000,
        log: (level, _fields, message) => { lines.push({ level, message }); },
      });
      supervisor.start();
      await until(() => supervisor.stats().starts >= 3, "two starts again", 5000);
      const stats = supervisor.stats();
      assert.equal(stats.held, null);
      assert.equal(stats.pid, null);
      assert.ok(stats.lastExit?.error, "the spawn error is recorded");
      const started = Date.now();
      await supervisor.stop();
      assert.ok(Date.now() - started < 1000, "nothing to wait for");
      await new Promise(r => setTimeout(r, 400));
      const after = supervisor.stats();
      assert.equal(after.state, "stopped");
      const failed = lines.filter(l => l.message === "the supervised runner could not be started").length;
      const restarts = lines.filter(l => l.message === "starting the supervised runner again").length;
      assert.equal(failed, after.starts, "exactly one settlement per start");
      assert.ok(restarts === failed || restarts === failed - 1, `one restart per failure (${restarts}/${failed})`);
      assert.equal(lines.filter(l => l.message.includes("exited; restarting")).length, 0);
      await new Promise(r => setTimeout(r, 300));
      assert.equal(supervisor.stats().starts, after.starts, "no start after the stop");
    });
  }
});

test("F061 (unit): the runner's output is split into lines without holding more than the limit", () => {
  const got: string[] = [];
  const lines = new BoundedLines(10, line => got.push(line));
  lines.push("abc");
  lines.push("defghijklmnop");
  lines.push("qrs\nxyz\r\n0123456789\n");
  lines.push("x".repeat(5_000_000));
  lines.push("tail\nlast");
  lines.end();
  assert.deepEqual(got, ["abcdefghij…", "xyz", "0123456789", "xxxxxxxxxx…", "last"]);
  assert.equal(MAX_LINE, 2048);
});

test("stage 5 (unit): supervisedRunnerHealth for every supervisor state, held first", async () => {
  const { supervisedRunnerHealth } = await import("../../src/processing/admin-routes.ts");
  const stats = (over: object) => ({ name: "s", state: "running" as const, pid: 7, starts: 1, lastExit: null, held: null, ...over });
  assert.deepEqual(supervisedRunnerHealth("s", null), { name: "s", condition: "starting", operational: false, state: null, pid: null, starts: 0, lastExit: null, held: null });
  for (const state of ["starting", "running", "restarting", "stopping", "stopped"] as const) {
    const h = supervisedRunnerHealth("s", stats({ state }));
    assert.deepEqual([h.condition, h.operational], [state, state === "running"]);
  }
  const held = supervisedRunnerHealth("s", stats({ state: "stopped", held: "not verified: pid 9 still runs" }));
  assert.deepEqual([held.condition, held.operational, held.held], ["held", false, "not verified: pid 9 still runs"]);
});
