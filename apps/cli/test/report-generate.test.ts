/**
 * The report generator's parent (report/generate.ts) with a fake worker: process isolation,
 * termination and cleanup, locks, publication, diagnostics and store trust.
 * docs/design/semantic-diff-integration.md, section 14, criteria 6–13. No Lore server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { serverKey } from "@lorehub/lore-client/server-url";
import {
  LOCKS_DIR, PROCESSING_MESSAGES, PROCESSOR_VERSION, WORK_DIR, keyDirSegments, lockFileName, validateStoredReport,
  type ReportKey, type StoredReport,
} from "@lorehub/report-store";
import { EXIT, generateReport, type GenerateOptions, type GenerateRequest } from "../src/report/generate.ts";

const POSIX = process.platform !== "win32";
const FAKE = fileURLToPath(new URL("./fixtures/fake-worker.ts", import.meta.url));
const HARNESS = fileURLToPath(new URL("./fixtures/parent-harness.ts", import.meta.url));
const SECRET = "SECRET-LORE-DIAGNOSTIC-7f3a"; // fake-worker.ts injects it into operational text
const URL_ = "lore://127.0.0.1:41337/fake";
const KEY: ReportKey = { server: serverKey("lore://127.0.0.1:41337"), repositoryId: "a".repeat(32), revision: "b".repeat(64), processorVersion: PROCESSOR_VERSION };
const OTHER_GENERATION = "e".repeat(32);

function tempDir(t: { after(fn: () => void | Promise<void>): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-gen-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  return dir;
}

interface Run { code: number; logs: string[]; outs: string[]; started: number; store: string; pidFile: string }

async function generate(t: { after(fn: () => void | Promise<void>): void }, mode: string, request: Partial<GenerateRequest> = {}, options: GenerateOptions = {}, store?: string): Promise<Run> {
  const dir = tempDir(t);
  const storePath = store ?? join(dir, "reports");
  const pidFile = join(dir, "pids");
  process.env.LOREHUB_FAKE_WORKER = mode;
  process.env.LOREHUB_FAKE_PIDS = pidFile;
  const logs: string[] = [], outs: string[] = [];
  let started = 0;
  const code = await generateReport({
    url: URL_, repositoryId: KEY.repositoryId, revision: KEY.revision, store: storePath, replace: false,
    limits: { maxHandledFiles: 10, maxFileBytes: 1024, timeoutMs: 30_000, heapMiB: 128 },
    ...request,
  }, {
    workerScript: FAKE, minFreeBytes: 0, killWaitMs: 15_000,
    // The worker's environment is an allow-list: the fake worker's controls are passed explicitly.
    workerEnv: { LOREHUB_FAKE_WORKER: mode, LOREHUB_FAKE_PIDS: pidFile },
    log: line => logs.push(line), out: line => outs.push(line),
    ...options,
    onWorkerStart: async info => {
      started++;
      await options.onWorkerStart?.(info);
    },
  });
  return { code, logs, outs, started, store: storePath, pidFile };
}

const reportPath = (store: string) => join(store, ...keyDirSegments(KEY), `${PROCESSOR_VERSION}.json`);
const lockPath = (store: string) => join(store, LOCKS_DIR, lockFileName(KEY));
const workEntries = (store: string) => (existsSync(join(store, WORK_DIR)) ? readdirSync(join(store, WORK_DIR)) : []);
const pidsOf = (run: Run, role: string) => (existsSync(run.pidFile) ? readFileSync(run.pidFile, "utf8") : "")
  .split("\n").filter(l => l.startsWith(`${role} `)).map(l => Number(l.split(" ")[1]));
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
async function waitUntil(condition: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (condition()) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return condition();
}
/** The store left clean: no lock, no work directory. */
function assertClean(run: Run): void {
  assert.equal(existsSync(lockPath(run.store)), false, "the lock is released");
  assert.deepEqual(workEntries(run.store), [], "the work directory is removed");
}
function assertNothingPublished(run: Run): void {
  assert.equal(existsSync(reportPath(run.store)), false, "nothing is published");
  assert.deepEqual(readdirSync(run.store).filter(e => e !== LOCKS_DIR && e !== WORK_DIR), [], "no key directories or temporary files");
}

// ---------------------------------------------------------------- publication and diagnostics

test("a valid worker report is published at the key path, wrapped in a valid envelope", async t => {
  const run = await generate(t, "valid");
  assert.equal(run.code, EXIT.published, run.logs.join("\n"));
  assert.equal(run.started, 1);
  const envelope = JSON.parse(readFileSync(reportPath(run.store), "utf8")) as StoredReport;
  assert.deepEqual(validateStoredReport(envelope, KEY), { ok: true, malformed: [] });
  assert.deepEqual(envelope.key, KEY);
  assert.match(envelope.generation, /^[0-9a-f]{32}$/);
  assert.deepEqual(envelope.limits, { maxHandledFiles: 10, maxFileBytes: 1024, timeoutMs: 30_000, heapMiB: 128 });
  assert.deepEqual(envelope.processor, { version: PROCESSOR_VERSION, handlers: ["uasset-diff", "godot-diff", "unity-diff", "unreal-config-diff"], client: "@lore-vcs/sdk 0.14.0" });
  assert.deepEqual(envelope.report.files.map(f => [f.path, f.processing.status, f.processing.code ?? null]), [
    ["a.fake", "skipped", "added"], ["b.fake", "error", "read_failed"], ["c.fake", "diffed", null],
    ["d.fake", "error", "handler_error"], ["e.txt", "unsupported", "no_handler"],
  ]);
  assert.match(run.outs[0], new RegExp(`published .*${PROCESSOR_VERSION}\\.json \\(generation ${envelope.generation}, status partial, 5 files`));
  assertClean(run);
});

test("criterion 11: stored reasons are the fixed messages; no URL, local directory or injected Lore message is stored", async t => {
  const run = await generate(t, "valid");
  assert.equal(run.code, EXIT.published, run.logs.join("\n"));
  const text = readFileSync(reportPath(run.store), "utf8");
  const envelope = JSON.parse(text) as StoredReport;
  for (const f of envelope.report.files) {
    if (f.processing.code) assert.equal(f.processing.reason, PROCESSING_MESSAGES[f.processing.code], f.path);
    else assert.equal(f.processing.reason, undefined, f.path);
  }
  assert.deepEqual(envelope.report.source, { system: "lore", client: "@lore-vcs/sdk 0.14.0", access: "temporary bare clone" });
  assert.equal(envelope.report.repository.url, undefined);
  const failed = envelope.report.files.find(f => f.processing.code === "handler_error")!;
  assert.deepEqual(failed.processing.output!.summary, [PROCESSING_MESSAGES.handler_error]);
  assert.equal((failed.processing.output!.result as Record<string, unknown>).error, undefined);
  const lower = text.toLowerCase().replace(/\\\\/g, "/");
  for (const s of [SECRET, URL_, "127.0.0.1:41337", run.store, homedir(), tmpdir()]) {
    assert.equal(lower.includes(s.toLowerCase().replace(/\\/g, "/")), false, `stored file contains ${s}`);
  }
});

test("criterion 11: a report with a URL or local directory in repository content is not published", async t => {
  for (const what of ["url", "host", "workdir", "home", "temp"]) {
    const run = await generate(t, `leak:${what}`);
    assert.equal(run.code, EXIT.failed, what);
    assert.ok(run.logs.some(l => /contains a server URL or a local directory; nothing was published/.test(l)), what);
    assertNothingPublished(run);
    assertClean(run);
  }
});

test("criterion 12: a worker report whose repository, revision or base disagrees with the key is not published", async t => {
  for (const [mode, reason] of [["wrong-repo", "key_mismatch"], ["wrong-revision", "key_mismatch"], ["wrong-base", "baseline_mismatch"]]) {
    const run = await generate(t, mode);
    assert.equal(run.code, EXIT.failed, mode);
    assert.ok(run.logs.some(l => l.includes(`invalid (${reason}`)), `${mode}: ${run.logs.join(" | ")}`);
    assertNothingPublished(run);
    assertClean(run);
  }
});

test("malformed handler output, an oversized or missing report, a failure code, a crash and a protocol breach publish nothing", async t => {
  const cases: [string, RegExp, GenerateOptions?][] = [
    ["malformed", /malformed handler output for 1 file\(s\): c\.fake/],
    ["big", /report is unusable \(too_large\)/, { maxStoredBytes: 4096 }],
    ["fail", /generation failed: identity_mismatch: /],
    ["crash", /exited with code 3 \(a crash/],
    ["message", /broke the protocol/],
  ];
  for (const [mode, expected, options] of cases) {
    const run = await generate(t, mode, {}, options);
    assert.equal(run.code, EXIT.failed, mode);
    assert.ok(run.logs.some(l => expected.test(l)), `${mode}: ${run.logs.join(" | ")}`);
    assertNothingPublished(run);
    assertClean(run);
  }
});

test("the stored envelope is bounded too: over maxStoredBytes, nothing is published", async t => {
  // The worker's report fits; the envelope around it (about 500 bytes more) does not.
  const probe = await generate(t, "plain");
  const size = readFileSync(reportPath(probe.store)).length;
  const run = await generate(t, "plain", {}, { maxStoredBytes: size - 100 });
  assert.equal(run.code, EXIT.failed);
  assert.ok(run.logs.some(l => /stored report would be \d+ bytes, more than/.test(l)), run.logs.join(" | "));
  assertNothingPublished(run);
});

// ---------------------------------------------------------------- termination and cleanup

test("criterion 6: a worker that never finishes is tree-killed at the wall-clock limit; the parent waits, cleans up and unlocks", async t => {
  const run = await generate(t, "hang-tree", { limits: { maxHandledFiles: 10, maxFileBytes: 1024, timeoutMs: 2000, heapMiB: 128 } });
  assert.equal(run.code, EXIT.failed);
  assert.ok(run.logs.some(l => /wall-clock limit of 2 s was reached; killing the worker/.test(l)), run.logs.join(" | "));
  const [worker] = pidsOf(run, "worker"), [child] = pidsOf(run, "child");
  assert.ok(worker && child, "the worker and its child recorded their pids");
  assert.equal(isAlive(worker), false, "the worker has exited when generateReport returns");
  assert.ok(await waitUntil(() => !isAlive(child), 5000), "the worker's child process was killed with it (tree kill)");
  assertNothingPublished(run);
  assertClean(run);
});

test("SIGHUP (the terminal closed) ends a run like SIGTERM: worker killed, work directory removed, lock released (#84)", async t => {
  const run = await generate(t, "hang", {}, { onWorkerStart: () => { setTimeout(() => process.emit("SIGHUP", "SIGHUP"), 300); } });
  assert.equal(run.code, EXIT.failed);
  assert.ok(run.logs.some(l => l.includes("interrupted (SIGHUP); killing the worker")), run.logs.join(" | "));
  assertNothingPublished(run);
  assertClean(run);
});

test("a worker that does not exit after the kill keeps the lock and the work directory (fail closed): exit 4", async t => {
  let workerPid = 0;
  t.after(() => { if (workerPid) try { process.kill(workerPid); } catch { /* gone */ } });
  const run = await generate(t, "stuck", { limits: { maxHandledFiles: 10, maxFileBytes: 1024, timeoutMs: 2500, heapMiB: 128 } }, {
    killTree: async () => {}, // models a process the OS kill did not stop
    killWaitMs: 500,
    onWorkerStart: info => { workerPid = info.pid; },
  });
  assert.equal(run.code, EXIT.cleanupIncomplete);
  assert.equal(isAlive(workerPid), true);
  assert.ok(existsSync(lockPath(run.store)), "the lock is kept");
  assert.equal(workEntries(run.store).length, 1, "the work directory is kept");
  assert.ok(run.logs.some(l => l.includes(`pid ${workerPid}) did not exit`) && l.includes(lockPath(run.store))), run.logs.join(" | "));
  // The next run is refused while the lock stays, and warns about the leftover work directory.
  const next = await generate(t, "valid", {}, {}, run.store);
  assert.equal(next.code, EXIT.refused);
  assert.equal(next.started, 0);
  assert.ok(next.logs.some(l => /1 work directory left from earlier runs/.test(l)));
});

const ROOT = POSIX && process.getuid?.() === 0;
test("criterion 7: a work directory held after the worker's exit is retried, then reported as leftover (exit 4)", { skip: ROOT && "root ignores the directory permissions this test uses on POSIX" }, async t => {
  const holders: ChildProcess[] = [];
  // Each holder is waited for: its current directory is inside the store, which a later hook
  // removes, and a holder that has only been signalled can still hold it (EBUSY on Windows).
  t.after(() => Promise.all(holders.map(h => (h.exitCode !== null || h.signalCode !== null ? null : new Promise(r => { h.once("exit", r); h.kill(); })))));
  // Registered before any store is made: hooks run in this order, and the store's removal needs it.
  let readOnly = "";
  t.after(() => { if (readOnly) chmodSync(readOnly, 0o700); });
  const hold = (workDir: string, seconds: number) => async () => {
    assert.ok(await waitUntil(() => existsSync(join(workDir, "ready")), 10_000), "the fake worker got ready");
    const held = join(workDir, "held");
    if (POSIX) {
      chmodSync(held, 0o500); // its file can't be removed
      readOnly = held;
      return;
    }
    // Windows: a process whose current directory is inside the work directory blocks its removal.
    const h = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${seconds * 1000})`], { cwd: held, stdio: "ignore" });
    holders.push(h);
    await new Promise(r => h.once("spawn", r));
  };
  const limits = { maxHandledFiles: 10, maxFileBytes: 1024, timeoutMs: 1500, heapMiB: 128 };

  let workDir = "";
  const leftover = await generate(t, "hold", { limits }, {
    cleanupRetries: 2,
    onWorkerStart: info => { workDir = info.workDir; return hold(info.workDir, 60)(); },
  });
  assert.equal(leftover.code, EXIT.cleanupIncomplete, leftover.logs.join(" | "));
  assert.ok(leftover.logs.some(l => l.startsWith("cleanup incomplete") && l.includes(workDir)), leftover.logs.join(" | "));
  assert.equal(existsSync(lockPath(leftover.store)), false, "the worker exited, so the lock is released");
  assertNothingPublished(leftover);

  if (!POSIX) {
    // The holder goes away while the parent retries: cleanup succeeds.
    const retried = await generate(t, "hold", { limits }, { cleanupRetries: 10, onWorkerStart: info => hold(info.workDir, 2.5)() });
    assert.equal(retried.code, EXIT.failed, retried.logs.join(" | "));
    assertClean(retried);
  }
});

// Two things can end the worker here, and this test doesn't tell them apart: the IPC disconnect,
// and on Windows the OS, which kills a non-detached child when its parent exits.
test("criterion 8: killing the parent makes the worker exit", async t => {
  const dir = tempDir(t);
  const parent = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", HARNESS, join(dir, "reports")], {
    env: { ...process.env, LOREHUB_FAKE_WORKER: "hang", LOREHUB_FAKE_PIDS: join(dir, "pids") }, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  parent.stderr!.on("data", d => { stderr += d; });
  assert.ok(await waitUntil(() => /worker pid \d+/.test(stderr), 15_000), stderr);
  const worker = Number(/worker pid (\d+)/.exec(stderr)![1]);
  await new Promise(r => setTimeout(r, 500)); // let the worker take its job
  assert.equal(isAlive(worker), true);
  parent.kill("SIGKILL"); // Windows: TerminateProcess; no cleanup code runs in the parent
  await new Promise(r => parent.once("exit", r));
  assert.ok(await waitUntil(() => !isAlive(worker), 10_000), "the worker exited after its parent was killed");
});

// ---------------------------------------------------------------- locks

test("criterion 9: a held lock refuses with exit 3 before any worker (or Lore call) starts", async t => {
  const dir = tempDir(t);
  const store = join(dir, "reports");
  mkdirSync(join(store, LOCKS_DIR), { recursive: true });
  const held = JSON.stringify({ pid: process.pid, hostname: hostname(), startedAt: "now", generation: OTHER_GENERATION });
  writeFileSync(lockPath(store), held);
  const run = await generate(t, "valid", {}, {}, store);
  assert.equal(run.code, EXIT.refused);
  assert.equal(run.started, 0);
  assert.ok(run.logs.some(l => l.includes(`process ${process.pid}`) && l.includes("Wait for that run to finish")));
  assert.equal(readFileSync(lockPath(store), "utf8"), held, "the lock is untouched");
  assert.deepEqual(workEntries(store), []);
});

test("criterion 9: a stale lock is reported, not removed", async t => {
  const dir = tempDir(t);
  const store = join(dir, "reports");
  mkdirSync(join(store, LOCKS_DIR), { recursive: true });
  const gone = spawn(process.execPath, ["-e", ""]);
  await new Promise(r => gone.once("exit", r));
  writeFileSync(lockPath(store), JSON.stringify({ pid: gone.pid, hostname: hostname(), startedAt: "then", generation: OTHER_GENERATION }));
  const run = await generate(t, "valid", {}, {}, store);
  assert.equal(run.code, EXIT.refused);
  assert.equal(run.started, 0);
  assert.ok(run.logs.some(l => /no longer seems to run/.test(l)), run.logs.join(" | "));
  assert.ok(existsSync(lockPath(store)));
});

test("criterion 9: a finishing run doesn't remove (or publish under) a lock that holds another generation", async t => {
  const run = await generate(t, "valid", {}, {
    onWorkerStart: info => writeFileSync(info.lockPath, JSON.stringify({ pid: 1, hostname: "other", startedAt: "x", generation: OTHER_GENERATION })),
  });
  assert.equal(run.code, EXIT.failed);
  assert.ok(run.logs.some(l => /no longer holds this run's generation/.test(l)));
  assert.match(readFileSync(lockPath(run.store), "utf8"), new RegExp(OTHER_GENERATION));
  assertNothingPublished(run);
});

// ---------------------------------------------------------------- replacement

test("criterion 10: an existing report without --replace is refused before any worker starts", async t => {
  const first = await generate(t, "valid");
  assert.equal(first.code, EXIT.published);
  const before = readFileSync(reportPath(first.store), "utf8");
  const again = await generate(t, "valid", {}, {}, first.store);
  assert.equal(again.code, EXIT.refused);
  assert.equal(again.started, 0);
  assert.equal(readFileSync(reportPath(first.store), "utf8"), before);
  assertClean(again);
});

test("criterion 10: a report that appears during the run is not overwritten without --replace", async t => {
  const run = await generate(t, "valid", {}, {
    onWorkerStart: info => {
      mkdirSync(join(info.reportPath, ".."), { recursive: true });
      writeFileSync(info.reportPath, "planted");
    },
  });
  assert.equal(run.code, EXIT.refused);
  assert.ok(run.logs.some(l => /appeared during the run; it was not replaced/.test(l)));
  assert.equal(readFileSync(reportPath(run.store), "utf8"), "planted");
  assert.deepEqual(readdirSync(join(reportPath(run.store), "..")), [`${PROCESSOR_VERSION}.json`], "the temporary file is removed");
  assertClean(run);
});

test("criterion 10: --replace publishes a new generation and the old content is gone", async t => {
  const first = await generate(t, "valid");
  const old = JSON.parse(readFileSync(reportPath(first.store), "utf8")) as StoredReport;
  const replaced = await generate(t, "valid", { replace: true }, {}, first.store);
  assert.equal(replaced.code, EXIT.published, replaced.logs.join(" | "));
  const now = JSON.parse(readFileSync(reportPath(first.store), "utf8")) as StoredReport;
  assert.notEqual(now.generation, old.generation);
  assert.equal(readFileSync(reportPath(first.store), "utf8").includes(old.generation), false);
  assertClean(replaced);
});

// ---------------------------------------------------------------- after the rename (F029)

const syncFails = () => { throw Object.assign(new Error("simulated"), { code: "EIO" }); };

test("F029: a directory sync that fails after the rename is reported as published, not as a failed generation", async t => {
  const first = await generate(t, "valid");
  const old = JSON.parse(readFileSync(reportPath(first.store), "utf8")) as StoredReport;
  const run = await generate(t, "valid", { replace: true }, { syncDirectory: syncFails }, first.store);
  assert.equal(run.code, EXIT.cleanupIncomplete);
  const now = JSON.parse(readFileSync(reportPath(run.store), "utf8")) as StoredReport;
  assert.notEqual(now.generation, old.generation, "the new report is visible and the old one is gone");
  assert.equal(run.outs.length, 1);
  assert.ok(run.outs[0].startsWith("published ") && run.outs[0].includes(now.generation), run.outs[0]);
  assert.ok(run.logs.some(l => l.startsWith("warning: the report was published") && l.includes("syncing its directory to disk failed (EIO)")), run.logs.join(" | "));
  assert.equal(run.logs.some(l => /generation failed|nothing was published|refused/.test(l)), false, run.logs.join(" | "));
  assertClean(run);
});

test("F029: an error in any other step after the rename is not a failed generation either", async t => {
  const run = await generate(t, "valid", {}, { out: () => { throw new Error("stdout is gone"); } });
  assert.equal(run.code, EXIT.cleanupIncomplete);
  assert.ok(existsSync(reportPath(run.store)));
  assert.ok(run.logs.some(l => /^warning: the report was published, but a later step failed \(stdout is gone\)/.test(l)), run.logs.join(" | "));
  assert.equal(run.logs.some(l => /generation failed/.test(l)), false, run.logs.join(" | "));
  assertClean(run);
});

test("F029: an error before the rename is a failed generation: the old report stays", async t => {
  const first = await generate(t, "valid");
  const before = readFileSync(reportPath(first.store), "utf8");
  const run = await generate(t, "valid", { replace: true }, {
    // The generation's temporary file already exists, so the exclusive create fails.
    onWorkerStart: info => writeFileSync(`${info.reportPath}.tmp-${basename(info.workDir)}`, "in the way"),
  }, first.store);
  assert.equal(run.code, EXIT.failed);
  assert.ok(run.logs.some(l => /^generation failed: EEXIST/.test(l)), run.logs.join(" | "));
  assert.deepEqual(run.outs, []);
  assert.equal(readFileSync(reportPath(first.store), "utf8"), before);
  assertClean(run);
});

test("F026: a worker that has exited is cleaned up and unlocked even if the kill command fails or never returns", async t => {
  const limits = { maxHandledFiles: 10, maxFileBytes: 1024, timeoutMs: 1500, heapMiB: 128 };
  for (const then of [() => Promise.reject(new Error("the kill failed")), () => new Promise<void>(() => {})]) {
    const run = await generate(t, "hang", { limits }, {
      killWaitMs: 3000,
      killTree: pid => { process.kill(pid, "SIGKILL"); return then(); },
    });
    assert.equal(run.code, EXIT.failed, run.logs.join(" | "));
    assertClean(run);
  }
});

test("F027: an invalid key is refused before the store is touched", async t => {
  for (const bad of [{ repositoryId: "../../outside" }, { revision: "B".repeat(64) }, { revision: `${"b".repeat(64)}/..` }]) {
    const run = await generate(t, "valid", bad);
    assert.equal(run.code, EXIT.usage);
    assert.equal(run.started, 0);
    assert.equal(existsSync(run.store), false, "the store was not created");
  }
});

// ---------------------------------------------------------------- store trust

const linkDir = (target: string, path: string) => symlinkSync(target, path, POSIX ? "dir" : "junction");

test("criterion 13: a store with a link is refused with exit 3 before any worker starts", async t => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "real"));
  linkDir(join(dir, "real"), join(dir, "linked-root"));
  const root = await generate(t, "valid", {}, {}, join(dir, "linked-root"));
  assert.equal(root.code, EXIT.refused);
  assert.equal(root.started, 0);

  for (const below of [[KEY.server], [LOCKS_DIR], [WORK_DIR], [KEY.server, KEY.repositoryId]]) {
    const store = join(dir, `store-${below.join("-")}`);
    mkdirSync(join(store, ...below.slice(0, -1)), { recursive: true });
    mkdirSync(join(dir, `target-${below.join("-")}`));
    linkDir(join(dir, `target-${below.join("-")}`), join(store, ...below));
    const run = await generate(t, "valid", {}, {}, store);
    assert.equal(run.code, EXIT.refused, below.join("/"));
    assert.equal(run.started, 0, below.join("/"));
    assert.ok(run.logs.some(l => /untrusted report store \(store_link\)/.test(l)), run.logs.join(" | "));
    assert.deepEqual(readdirSync(join(dir, `target-${below.join("-")}`)), [], "nothing was written through the link");
  }
});

test("criterion 13 (POSIX): a group-writable store is refused with exit 3", { skip: !POSIX && "POSIX permission bits only" }, async t => {
  const dir = tempDir(t);
  const store = join(dir, "reports");
  mkdirSync(store, { mode: 0o700 });
  chmodSync(store, 0o770);
  const run = await generate(t, "valid", {}, {}, store);
  assert.equal(run.code, EXIT.refused);
  assert.equal(run.started, 0);
  assert.ok(run.logs.some(l => /store_untrusted/.test(l)));
});

test("too little free disk is refused with exit 3 before taking the lock", async t => {
  const run = await generate(t, "valid", {}, { minFreeBytes: Number.MAX_SAFE_INTEGER });
  assert.equal(run.code, EXIT.refused);
  assert.equal(run.started, 0);
  assert.ok(run.logs.some(l => /MiB free on the report store's disk/.test(l)));
  assertClean(run);
});
