/**
 * Stage 1 of docs/design/report-processing-pipeline.md, with the fake worker (no Lore server):
 *
 * - (b) the worker's stdout and stderr are pipes the parent drains, never the parent's own
 *   stderr (on Windows a process that loaded the Lore SDK exits 127 when its stderr is the
 *   null device; the live suite checks that with the real worker);
 * - (c) the worker's environment is an allow-list (criterion A36.1);
 * - (d) the producer: an envelope from one worker in a caller-owned work directory, without
 *   a store or a lock, returning only once the worker has exited or has been reported as
 *   surviving.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serverKey } from "@lorehub/lore-client/server-url";
import { keyDirSegments, validateStoredReport, type ReportKey, type StoredReport, PROCESSOR_VERSION } from "@lorehub/report-store";
import { EXIT, generateReport } from "../src/report/generate.ts";
import { produceEnvelope, type ProduceOptions, type ProduceRequest } from "../src/report/produce.ts";
import { WINDOWS_SPAWN_ADDS, WORKER_ENVIRONMENT, workerEnvironment } from "../src/report/worker-environment.ts";

type Ctx = { after(fn: () => void | Promise<void>): void };
const FAKE = fileURLToPath(new URL("./fixtures/fake-worker.ts", import.meta.url));
const HARNESS = fileURLToPath(new URL("./fixtures/parent-harness.ts", import.meta.url));
const PRELOAD = new URL("./fixtures/mark-preloaded.mjs", import.meta.url).href;
const NODE_FLAGS = ["--experimental-strip-types", "--no-warnings"];
const URL_ = "lore://127.0.0.1:41337/fake";
const KEY: ReportKey = { server: serverKey("lore://127.0.0.1:41337"), repositoryId: "a".repeat(32), revision: "b".repeat(64), processorVersion: PROCESSOR_VERSION };
const LIMITS = { maxHandledFiles: 10, maxFileBytes: 1024, timeoutMs: 30_000, heapMiB: 128 };
const FAKE_CONTROLS = ["LOREHUB_FAKE_WORKER", "LOREHUB_FAKE_PIDS"];
const WINDOWS = process.platform === "win32";

/** A directory removed after the test, once `beforeRemove` (stopping what may use it) has finished; if that throws, it stays. */
function tempDir(t: Ctx, beforeRemove?: () => Promise<void>): string {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-produce-test-"));
  t.after(async () => {
    await beforeRemove?.();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  return dir;
}
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
/** The pids a fake worker, its child or the harness's filler appended to a pids file. */
function pidsIn(file: string): number[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split(/\s+/).filter(w => /^\d+$/.test(w)).map(Number);
}
/**
 * Kills these processes (on POSIX their process groups too) and waits until they are gone, so
 * a failed test never removes a work directory a worker may still use. Throws if one survives.
 */
async function reap(pids: number[]): Promise<void> {
  for (const pid of pids) {
    // Its process tree (Windows) or its process group (POSIX), then the process itself.
    if (WINDOWS) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 10_000 });
    for (const target of WINDOWS ? [pid] : [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  const deadline = performance.now() + 15_000;
  while (pids.some(isAlive)) {
    if (performance.now() > deadline) throw new Error(`still running after the kill: ${pids.filter(isAlive).join(", ")}; their directories are left`);
    await new Promise(r => setTimeout(r, 50));
  }
}
/** Sets variables in this process's environment for one test. */
function setEnv(t: Ctx, vars: Record<string, string>): void {
  const before = Object.fromEntries(Object.keys(vars).map(n => [n, process.env[n]]));
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [n, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  });
}

interface Inherited { names: string[]; preloaded: boolean; stdout: string; stderr: string }

// ---------------------------------------------------------------- (c) the environment allow-list

test("A36.1: the worker environment keeps only allow-listed variables, never NODE_OPTIONS", () => {
  const parent = {
    PATH: "/bin", HOME: "/home/x", LANG: "C.UTF-8", TMPDIR: "/tmp", NODE_OPTIONS: "--require=/evil.js",
    LOREHUB_CONFIG: "/etc/lorehub.json", LORE_TOKEN: "secret", AWS_SECRET_ACCESS_KEY: "secret", Path: "posix-names-are-case-sensitive",
  };
  assert.deepEqual(workerEnvironment(parent, {}, "linux"), { PATH: "/bin", HOME: "/home/x", LANG: "C.UTF-8", TMPDIR: "/tmp" });
  assert.deepEqual(workerEnvironment(parent, { LOREHUB_MEASURE_OUT: "/tmp/out" }, "linux"),
    { PATH: "/bin", HOME: "/home/x", LANG: "C.UTF-8", TMPDIR: "/tmp", LOREHUB_MEASURE_OUT: "/tmp/out" });
  assert.throws(() => workerEnvironment(parent, { NODE_OPTIONS: "--inspect" }, "linux"), /NODE_OPTIONS is never passed/);
});

test("A36.1: on Windows the allow-list ignores case and keeps the parent's spelling", () => {
  const parent = {
    Path: "C:\\Windows", SYSTEMROOT: "C:\\Windows", temp: "C:\\T", TMP: "C:\\T", USERPROFILE: "C:\\Users\\x",
    node_options: "--require=evil", APPDATA: "C:\\Users\\x\\AppData\\Roaming", LOREHUB_ADMIN_TOKEN: "secret",
  };
  assert.deepEqual(workerEnvironment(parent, {}, "win32"),
    { Path: "C:\\Windows", SYSTEMROOT: "C:\\Windows", temp: "C:\\T", TMP: "C:\\T", USERPROFILE: "C:\\Users\\x" });
  assert.throws(() => workerEnvironment(parent, { Node_Options: "x" }, "win32"), /NODE_OPTIONS is never passed/);
});

test("A36.1: a variable outside the allow-list, including NODE_OPTIONS, is absent in the worker", async t => {
  const dir = tempDir(t);
  const pids = join(dir, "pids");
  // The preload marks any process it runs in; check that it does, so its absence below means something.
  const check = spawnSync(process.execPath, ["-e", "process.stdout.write(String(globalThis.LOREHUB_PRELOADED === true))"],
    { env: { ...process.env, NODE_OPTIONS: `--import=${PRELOAD}` }, encoding: "utf8" });
  assert.equal(check.stdout, "true", `the preload works when NODE_OPTIONS reaches a process: ${check.stderr}`);
  setEnv(t, { LOREHUB_STAGE1_SECRET: "do-not-inherit", LORE_ACCESS_TOKEN: "do-not-inherit", NODE_OPTIONS: `--import=${PRELOAD}` });

  const logs: string[] = [];
  const code = await generateReport({ url: URL_, repositoryId: KEY.repositoryId, revision: KEY.revision, store: join(dir, "reports"), replace: false, limits: LIMITS }, {
    workerScript: FAKE, minFreeBytes: 0, workerEnv: { LOREHUB_FAKE_WORKER: "inherit", LOREHUB_FAKE_PIDS: pids },
    workerOutput: () => {}, log: l => logs.push(l), out: () => {},
  });
  assert.equal(code, EXIT.published, logs.join(" | "));
  const inherited = JSON.parse(readFileSync(`${pids}.inherit.json`, "utf8")) as Inherited;
  const fold = (n: string) => (WINDOWS ? n.toUpperCase() : n);
  // On Windows libuv adds its required system variables to every child; nothing else may appear.
  const allowed = new Set([...WORKER_ENVIRONMENT, ...FAKE_CONTROLS, ...(WINDOWS ? WINDOWS_SPAWN_ADDS : [])].map(fold));
  const names = inherited.names;
  assert.deepEqual(names.filter(n => !allowed.has(fold(n))), [], `only allow-listed variables: ${names.join(", ")}`);
  for (const absent of ["LOREHUB_STAGE1_SECRET", "LORE_ACCESS_TOKEN", "NODE_OPTIONS"]) {
    assert.equal(names.map(fold).includes(fold(absent)), false, `${absent} is absent`);
  }
  assert.equal(inherited.preloaded, false, "NODE_OPTIONS did not preload anything into the worker");
  assert.ok(names.map(fold).includes(fold("PATH")), "allow-listed variables are passed");
});

// ---------------------------------------------------------------- (b) the worker's stdout and stderr

test("the worker's stdout and stderr are pipes, drained by the parent", async t => {
  const dir = tempDir(t);
  const pids = join(dir, "pids");
  const output: Buffer[] = [];
  const code = await generateReport({ url: URL_, repositoryId: KEY.repositoryId, revision: KEY.revision, store: join(dir, "reports"), replace: false, limits: LIMITS }, {
    workerScript: FAKE, minFreeBytes: 0, workerEnv: { LOREHUB_FAKE_WORKER: "inherit", LOREHUB_FAKE_PIDS: pids },
    workerOutput: chunk => { output.push(chunk); }, log: () => {}, out: () => {},
  });
  assert.equal(code, EXIT.published);
  const inherited = JSON.parse(readFileSync(`${pids}.inherit.json`, "utf8")) as Inherited;
  // libuv makes child stdio pipes with a named pipe on Windows and a socket pair on POSIX.
  for (const kind of [inherited.stdout, inherited.stderr]) assert.ok(kind === "pipe" || kind === "socket", kind);
  const text = Buffer.concat(output).toString("utf8");
  assert.match(text, /^fake worker: stdout marker$/m, "stdout is drained");
  assert.match(text, /^fake worker: stderr marker$/m, "stderr is drained");
});

test("with the parent's stderr on the null device, the worker still gets a pipe and the report is published", async t => {
  const dir = tempDir(t);
  const pids = join(dir, "pids");
  const store = join(dir, "reports");
  // "ignore" gives the parent the null device (NUL on Windows, /dev/null on POSIX) as its stderr.
  const parent = spawn(process.execPath, [...NODE_FLAGS, HARNESS, store], {
    env: { ...process.env, LOREHUB_FAKE_WORKER: "inherit", LOREHUB_FAKE_PIDS: pids }, stdio: ["ignore", "pipe", "ignore"],
  });
  let stdout = "";
  parent.stdout!.on("data", d => { stdout += d; });
  const code = await new Promise<number | null>(r => parent.once("exit", c => r(c)));
  assert.equal(code, EXIT.published, stdout);
  assert.match(stdout, /^published /m);
  const inherited = JSON.parse(readFileSync(`${pids}.inherit.json`, "utf8")) as Inherited;
  assert.ok(inherited.stderr === "pipe" || inherited.stderr === "socket", `the worker's stderr is a pipe, not the parent's null device (${inherited.stderr})`);
  assert.ok(existsSync(join(store, ...keyDirSegments({ ...KEY, server: serverKey("lore://127.0.0.1:1") }), `${PROCESSOR_VERSION}.json`)));
});

// ---------------------------------------------------------------- F039: worker output and the parent's stderr

const HARNESS_KEY = { ...KEY, server: serverKey("lore://127.0.0.1:1") };
const MAX_SHOWN = 32 * 1024;

interface HarnessRun { code: number | null; timedOut: boolean; ms: number; stdout: string; stderr: string; store: string }

/**
 * Runs the parent harness as its own process with a noisy fake worker, its stderr on a pipe
 * this test reads slowly, or not at all until the parent has exited ("blocked"). However the
 * test ends, the parent, the worker and the harness's filler are killed and gone before the
 * test's directory (the store and its work directories) is removed.
 */
async function runNoisy(t: Ctx, mode: string, reader: "blocked" | "slow", harnessOptions: object, limitMs: number): Promise<HarnessRun> {
  let parent: ReturnType<typeof spawn> | undefined;
  const dir = tempDir(t, async () => {
    parent?.stdout!.destroy();
    parent?.stderr!.destroy();
    await reap([...(parent?.pid ? [parent.pid] : []), ...pidsIn(join(dir, "pids"))]);
  });
  const store = join(dir, "reports");
  const started = performance.now();
  parent = spawn(process.execPath, [...NODE_FLAGS, HARNESS, store, JSON.stringify(harnessOptions)], {
    env: { ...process.env, LOREHUB_FAKE_WORKER: mode, LOREHUB_FAKE_PIDS: join(dir, "pids") }, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  parent.stdout!.on("data", d => { stdout += d; });
  const err = parent.stderr!;
  // A listener from the start: Node discards a child's unread stdio at its exit when nothing listens.
  err.on("data", d => {
    stderr += d;
    if (reader === "slow") {
      // One chunk every 100 ms.
      err.pause();
      setTimeout(() => err.resume(), 100);
    }
  });
  // Blocked: nothing is read until the parent has exited (beyond what the stream buffers itself).
  if (reader === "blocked") err.pause();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([
    new Promise<{ code: number | null }>(r => parent.once("exit", code => r({ code }))),
    new Promise<null>(r => { timer = setTimeout(() => r(null), limitMs); }),
  ]);
  clearTimeout(timer);
  const ms = Math.round(performance.now() - started);
  // What the parent wrote is still in the pipe: read all of it now (bounded: a process left
  // holding the pipe must not hang the test).
  err.resume();
  if (exited) await Promise.race([new Promise(r => (err.readableEnded ? r(null) : err.once("end", r))), new Promise(r => setTimeout(r, 10_000))]);
  return { code: exited?.code ?? null, timedOut: exited === null, ms, stdout, stderr, store };
}

/** The parent's stderr (a pipe or socket here) got none of the worker's output; the loss is counted in the operator log. */
function assertNoWorkerOutput(run: HarnessRun, operatorLog: string): void {
  const noise = (run.stderr.match(/noise /g) ?? []).length;
  assert.equal(noise, 0, "no worker output is passed on to a stderr that is a pipe or socket");
  assert.match(operatorLog, /^\d+ bytes of worker output were not shown \(stderr is a (pipe|socket); worker output is passed on only to a terminal or a file\)$/m,
    "the loss is counted");
  assert.deepEqual(readdirSync(join(run.store, ".locks")), [], "the lock is released");
  assert.deepEqual(readdirSync(join(run.store, ".work")), [], "the work directory is removed");
}

for (const reader of ["blocked", "slow"] as const) {
  const sink = reader === "blocked" ? "unread" : "read slowly";
  test(`F039: a worker writing megabytes, with the parent's stderr ${sink}: published, and the parent exits by itself`, async t => {
    const run = await runNoisy(t, "noisy", reader, {}, 60_000);
    assert.equal(run.timedOut, false, `the parent did not exit within ${run.ms} ms`);
    assert.equal(run.code, EXIT.published, run.stderr.slice(-2000));
    assert.match(run.stdout, /^published /m);
    assert.ok(existsSync(join(run.store, ...keyDirSegments(HARNESS_KEY), `${PROCESSOR_VERSION}.json`)));
    assertNoWorkerOutput(run, run.stderr);
    assert.match(run.stderr, new RegExp(`^${5 << 20} bytes of worker output were not shown`, "m"));
  });

  test(`F039: a worker writing without end, with the parent's stderr ${sink}: still killed at the wall clock`, async t => {
    const run = await runNoisy(t, "noisy-hang", reader, { timeoutMs: 2000 }, 30_000);
    assert.equal(run.timedOut, false, `the parent did not exit within ${run.ms} ms`);
    assert.equal(run.code, EXIT.failed, run.stderr.slice(-2000));
    assert.match(run.stderr, /generation failed: the wall-clock limit of 2 s was reached; killing the worker/);
    assert.ok(run.ms < 20_000, `the parent took ${run.ms} ms`);
    assertNoWorkerOutput(run, run.stderr);
  });
}

// The reviewer's case: a stderr that takes little or nothing more. Before the run, the
// harness fills its stderr until it takes nothing more. Its own lines go to stdout, because an
// operator log on a full stderr waits, as any program's does; that is a separate, existing
// limitation. Before this policy the parent passed up to 32 KiB of worker output on to that
// stderr and then could not exit. POSIX only: see parent-harness.ts. On Windows the
// unread-pipe tests above show that no worker byte reaches a pipe at all.
const prefill = { skip: WINDOWS && "a full pipe with no blocked writer can't be made on Windows (parent-harness.ts)" };
for (const [mode, options] of [["noisy", {}], ["noisy-hang", { timeoutMs: 2000 }]] as const) {
  test(`F039: with the parent's stderr full and unread, a ${mode} worker adds nothing to it, and the parent exits by itself`, prefill, async t => {
    const run = await runNoisy(t, mode, "blocked", { ...options, prefill: true }, 60_000);
    assert.equal(run.timedOut, false, `the parent did not exit within ${run.ms} ms: ${run.stdout.slice(-2000)}`);
    assert.equal(run.code, mode === "noisy" ? EXIT.published : EXIT.failed, run.stdout.slice(-2000));
    assert.ok(run.stderr.length > 0, "the filler filled the parent's stderr");
    assert.equal(run.stderr.replaceAll("f", ""), "", "nothing but the filler's bytes is in the parent's stderr");
    if (mode === "noisy") assert.match(run.stdout, /^published /m);
    else assert.match(run.stdout, /generation failed: the wall-clock limit of 2 s was reached; killing the worker/);
    assertNoWorkerOutput(run, run.stdout);
  });
}

test("F039: with the parent's stderr a regular file, at most 32 KiB of worker output are passed on to it", async t => {
  const dir = tempDir(t);
  const store = join(dir, "reports");
  const file = join(dir, "stderr.log");
  const fd = openSync(file, "w");
  let parent: ReturnType<typeof spawn>;
  try {
    parent = spawn(process.execPath, [...NODE_FLAGS, HARNESS, store], {
      env: { ...process.env, LOREHUB_FAKE_WORKER: "noisy", LOREHUB_FAKE_PIDS: join(dir, "pids") }, stdio: ["ignore", "ignore", fd],
    });
  } finally {
    closeSync(fd);
  }
  t.after(() => reap([parent.pid!, ...pidsIn(join(dir, "pids"))]));
  const code = await new Promise<number | null>(r => parent.once("exit", c => r(c)));
  const text = readFileSync(file, "utf8");
  assert.equal(code, EXIT.published, text.slice(-2000));
  const noise = (text.match(/noise /g) ?? []).length * "noise ".length;
  assert.ok(noise > MAX_SHOWN - 1024 && noise <= MAX_SHOWN, `about ${MAX_SHOWN} bytes of worker output are passed on, not ${noise}`);
  assert.match(text, new RegExp(`^${(5 << 20) - MAX_SHOWN} bytes of worker output were not shown \\(more than 32768 bytes in this run, or the output was not taken\\)$`, "m"));
});

// ---------------------------------------------------------------- (d) the producer on its own

function request(t: Ctx, overrides: Partial<ProduceRequest> = {}): ProduceRequest & { root: string } {
  const root = tempDir(t);
  const workDir = join(root, "work");
  mkdirSync(workDir);
  return { url: URL_, key: KEY, generation: "f".repeat(32), workDir, limits: LIMITS, maxStoredBytes: 1 << 20, root, ...overrides };
}
function options(mode: string, extra: ProduceOptions = {}): ProduceOptions & { logs: string[] } {
  const logs: string[] = [];
  return { workerScript: FAKE, workerEnv: { LOREHUB_FAKE_WORKER: mode }, workerOutput: () => {}, log: l => logs.push(l), killWaitMs: 15_000, logs, ...extra };
}

test("the producer returns a valid envelope for the key and generation, and touches nothing but its work directory", async t => {
  const req = request(t);
  const opts = options("valid");
  const production = await produceEnvelope(req, opts);
  assert.ok(production.ok, opts.logs.join(" | "));
  assert.deepEqual(production.worker, { state: "exited" });
  const envelope = JSON.parse(production.bytes.toString("utf8")) as StoredReport;
  assert.deepEqual(envelope, production.envelope);
  assert.deepEqual(validateStoredReport(envelope, KEY), { ok: true, malformed: [] });
  assert.equal(envelope.generation, req.generation);
  assert.deepEqual(envelope.key, KEY);
  assert.ok(production.durationMs >= 0);
  assert.deepEqual(readdirSync(req.root), ["work"], "no store, lock or other file was made");
  assert.deepEqual(readdirSync(req.workDir), ["report.json"], "the work directory is left to its owner");
});

test("the producer refuses what the generator refused: a report with a private directory, an invalid one, a worker failure", async t => {
  const req = request(t);
  const leak = await produceEnvelope({ ...req, privateDirectories: [tmpdir()] }, options("leak:temp"));
  assert.equal(leak.ok, false);
  assert.equal(!leak.ok && leak.message, "the report contains a server URL or a local directory; nothing was published");
  for (const [mode, expected] of [["wrong-repo", /^the worker's report is invalid \(key_mismatch/], ["fail", /^identity_mismatch: /], ["crash", /exited with code 3/]] as const) {
    const opts = options(mode);
    const production = await produceEnvelope(request(t), opts);
    assert.equal(production.ok, false, mode);
    assert.match(!production.ok ? production.message : "", expected, mode);
    assert.ok(opts.logs.includes(`generation failed: ${!production.ok && production.message}`), `${mode}: logged once as a failed generation`);
    assert.deepEqual(production.worker, { state: "exited" }, mode);
  }
});

test("#72: a project with folders named like the server's gets its report; the server's own paths are still refused", async t => {
  // The directories of a LoreHub on Linux that runs as root in a container, whatever this platform is.
  const produce = (env: Record<string, string>) => produceEnvelope({ ...request(t), privateDirectories: ["/tmp", "/root", "/config"] },
    options("valid", { workerEnv: { LOREHUB_FAKE_WORKER: "valid", ...env } }));
  for (const [path, text] of [
    ["Assets/TextMesh Pro/Resources/TMP Settings.asset", "Assets/tmp: directory added"],
    ["Game/Config/DefaultEngine.ini", `target: NodePath("/root/Global")`],
  ] as const) {
    const made = await produce({ LOREHUB_FAKE_PATH: path, LOREHUB_FAKE_TEXT: text });
    assert.ok(made.ok, path);
    assert.ok(made.ok && made.envelope.report.files.some(f => f.path === path) && made.envelope.report.warnings.includes(text), "stored as it is");
  }
  for (const text of ["cannot read /tmp/lorehub-lore-a1/content-3", "open '/root/lorehub/jobs.db'", `cannot read "/root/private/backup"`, "at file:///config/runner.config.json"]) {
    const refused = await produce({ LOREHUB_FAKE_TEXT: text });
    assert.equal(!refused.ok && refused.code, "forbidden_content", text);
  }
});

test("aborting the producer kills the worker and waits for its exit", async t => {
  const controller = new AbortController();
  const opts = options("hang", { signal: controller.signal, onWorkerStart: () => { setTimeout(() => controller.abort("SIGTERM"), 300); } });
  const production = await produceEnvelope(request(t), opts);
  assert.equal(production.ok, false);
  assert.equal(!production.ok && production.message, "interrupted (SIGTERM); killing the worker");
  assert.deepEqual(production.worker, { state: "exited" });

  const already = new AbortController();
  already.abort("SIGINT");
  const before = await produceEnvelope(request(t), options("valid", { signal: already.signal }));
  assert.equal(!before.ok && before.message, "interrupted (SIGINT) before the worker started");
  assert.deepEqual(before.worker, { state: "none" });
});

test("a worker that does not exit after the kill is reported as surviving, with its pid", async t => {
  let pid = 0;
  t.after(async () => { if (pid) await reap([pid]); }); // before request(t) removes its work directory
  const opts = options("stuck", { killTree: async () => {}, killWaitMs: 500, onWorkerStart: p => { pid = p; } });
  const production = await produceEnvelope(request(t, { limits: { ...LIMITS, timeoutMs: 2000 } }), opts);
  assert.equal(production.ok, false);
  assert.deepEqual(production.worker, { state: "survived", pid, killWaitMs: 500 });
  assert.equal(isAlive(pid), true);
});

test("the producer does not throw: a failing callback, log or kill is a result, and the worker is still stopped", async t => {
  const thrown = await produceEnvelope(request(t), options("hang", { onWorkerStart: () => { throw new Error("callback failed"); } }));
  assert.equal(!thrown.ok && thrown.message, "callback failed");
  assert.deepEqual(thrown.worker, { state: "exited" });

  const quiet = await produceEnvelope(request(t, { limits: { ...LIMITS, timeoutMs: 1000 } }), {
    ...options("hang"), log: () => { throw new Error("log failed"); },
    killTree: pid => { process.kill(pid, "SIGKILL"); throw new Error("kill failed synchronously"); },
  });
  assert.equal(quiet.ok, false);
  assert.deepEqual(quiet.worker, { state: "exited" });

  const refused = await produceEnvelope(request(t), options("valid", { workerEnv: { NODE_OPTIONS: "--inspect" } }));
  assert.equal(!refused.ok && refused.message, "NODE_OPTIONS is never passed to a worker");
  assert.deepEqual(refused.worker, { state: "none" });
});

// ---------------------------------------------------------------- F039/F040: the output sink and the start hook

test("F039: at most maxWorkerOutputBytes reach the sink; the rest, and what the sink doesn't take, is counted once", async t => {
  const chunks: Buffer[] = [];
  const opts = options("noisy", { maxWorkerOutputBytes: 1000, workerOutput: chunk => { chunks.push(chunk); } });
  const production = await produceEnvelope(request(t), opts);
  assert.ok(production.ok, opts.logs.join(" | "));
  const received = Buffer.concat(chunks);
  assert.equal(received.length, 1001, "1000 bytes, then a newline that ends the cut line");
  assert.equal(received.subarray(0, 1000).toString().replace(/noise /g, "").length, 1000 % 6);
  assert.equal(received[1000], 0x0a);
  const dropped = (5 << 20) - 1000;
  assert.deepEqual(opts.logs.filter(l => /worker output/.test(l)),
    [`${dropped} bytes of worker output were not shown (more than 1000 bytes in this run, or the output was not taken)`]);

  const refusing = options("noisy", { workerOutput: () => false });
  assert.ok((await produceEnvelope(request(t), refusing)).ok);
  assert.ok(refusing.logs.includes(`${5 << 20} bytes of worker output were not shown (more than 32768 bytes in this run, or the output was not taken)`),
    refusing.logs.join(" | "));
});

test("F040: an output sink that throws ends the run as a failure; the worker is still stopped", async t => {
  let calls = 0;
  const opts = options("noisy-hang", { workerOutput: () => { calls++; throw new Error("sink failed"); } });
  const production = await produceEnvelope(request(t), opts);
  assert.equal(!production.ok && production.message, "the worker's output could not be passed on (sink failed); killing the worker");
  assert.deepEqual(production.worker, { state: "exited" });
  assert.equal(calls, 1, "a sink that threw is not called again");
});

test("F040: a start hook that never settles doesn't hold up the wall clock, the abort signal or a finished worker", async t => {
  const never = () => new Promise<void>(() => {});
  const timedOut = await produceEnvelope(request(t, { limits: { ...LIMITS, timeoutMs: 1500 } }), options("hang", { onWorkerStart: never }));
  assert.equal(!timedOut.ok && timedOut.message, "the wall-clock limit of 1.5 s was reached; killing the worker");
  assert.deepEqual(timedOut.worker, { state: "exited" });

  const controller = new AbortController();
  setTimeout(() => controller.abort("SIGTERM"), 1000);
  const aborted = await produceEnvelope(request(t), options("hang", { onWorkerStart: never, signal: controller.signal }));
  assert.equal(!aborted.ok && aborted.message, "interrupted (SIGTERM); killing the worker");
  assert.deepEqual(aborted.worker, { state: "exited" });

  const finished = await produceEnvelope(request(t), options("valid", { onWorkerStart: never }));
  assert.ok(finished.ok);

  // A hook that fails after the run has ended is not an unhandled rejection.
  const late = await produceEnvelope(request(t), options("valid", {
    onWorkerStart: () => new Promise<void>((_, reject) => setTimeout(() => reject(new Error("too late")), 3000)),
  }));
  assert.ok(late.ok);
  await new Promise(r => setTimeout(r, 3500));
});

test("F040: once the producer has returned, its output sink is never called again, even by a surviving worker", async t => {
  let pid = 0;
  t.after(async () => { if (pid) await reap([pid]); }); // before request(t) removes its work directory
  let calls = 0;
  const opts = options("noisy-stuck", {
    killTree: async () => {}, killWaitMs: 500, onWorkerStart: p => { pid = p; }, workerOutput: () => { calls++; },
  });
  const production = await produceEnvelope(request(t, { limits: { ...LIMITS, timeoutMs: 1500 } }), opts);
  assert.equal(production.worker.state, "survived");
  assert.ok(calls > 0, "the worker's output reached the sink during the run");
  const atReturn = calls;
  await new Promise(r => setTimeout(r, 1000));
  assert.equal(isAlive(pid), true, "the worker is still writing");
  assert.equal(calls, atReturn, "the sink is not called after the producer returned");
});

test("F040: a sink that fails after the run's outcome is settled is reported, and the result stands", async t => {
  const pids = join(tempDir(t, () => reap(pidsIn(pids))), "pids");
  let failed = 0;
  const opts = options("late-output", {
    workerEnv: { LOREHUB_FAKE_WORKER: "late-output", LOREHUB_FAKE_PIDS: pids },
    workerOutput: chunk => {
      if (!chunk.includes("late output")) return;
      failed++;
      throw new Error("sink gone");
    },
  });
  const production = await produceEnvelope(request(t), opts);
  assert.ok(production.ok, opts.logs.join(" | "));
  assert.deepEqual(production.worker, { state: "exited" });
  assert.equal(failed, 1, "the sink is not called again after it threw");
  assert.ok(opts.logs.includes("the worker's output could not be passed on after the run had ended (sink gone); the rest was dropped"), opts.logs.join(" | "));
});

// ---------------------------------------------------------------- operational readiness: Lore token and PD-10

test("F073: the Lore access token never leaves the producer: worker output (split between chunks), log lines and failure messages are redacted", async t => {
  const token = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJsb3JlaHViIn0.c2lnbmF0dXJlLXRoYXQtaXMtbG9uZw";
  const signature = token.slice(token.lastIndexOf(".") + 1);
  const chunks: Buffer[] = [];
  const opts = options("leak-token", { workerOutput: c => { chunks.push(Buffer.from(c)); }, loreAccessToken: token });
  const production = await produceEnvelope(request(t), opts);
  assert.equal(production.ok, false);
  assert.ok(chunks.length >= 2, "the worker's output arrived in several chunks");
  const output = Buffer.concat(chunks).toString("utf8");
  for (const line of ["lore said: [redacted] and its signature [redacted]", "sdk debug: [redacted] and its signature [redacted]", "authentication failed for [redacted]"]) assert.ok(output.includes(line), output);
  // A failure in the producer itself, quoting the token.
  const hook = options("valid", { loreAccessToken: token, onWorkerStart: () => { throw new Error(`token ${token}`); } });
  const failed = await produceEnvelope(request(t), hook);
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.message, "token [redacted]");
  for (const text of [output, ...opts.logs, ...hook.logs, production.ok ? "" : production.message]) {
    assert.equal(text.includes(signature), false, text);
  }
});

test("the Lore access token and the download budget reach the worker in its IPC job only: never its environment or arguments", async t => {
  const token = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJsb3JlaHViIn0.c2lnbmF0dXJl";
  const req = request(t, { maxDownloadBytes: 12345 });
  const pids = join(req.root, "pids");
  const production = await produceEnvelope(req, { ...options("inherit"), workerEnv: { LOREHUB_FAKE_WORKER: "inherit", LOREHUB_FAKE_PIDS: pids }, loreAccessToken: token });
  assert.equal(production.ok, true);
  if (production.ok) assert.equal(production.bytes.includes(token), false);
  const seen = JSON.parse(readFileSync(`${pids}.inherit.json`, "utf8")) as { job: { accessToken: string | null; maxDownloadBytes: number | null }; argv: string[]; execArgv: string[]; envValues: string[] };
  assert.deepEqual(seen.job, { accessToken: token, maxDownloadBytes: 12345 });
  for (const where of [seen.argv, seen.execArgv, seen.envValues]) assert.equal(where.some(v => v.includes(token)), false);
});
