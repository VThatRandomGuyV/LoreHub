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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serverKey } from "@lorehub/lore-client/server-url";
import { keyDirSegments, validateStoredReport, type ReportKey, type StoredReport } from "@lorehub/report-store";
import { EXIT, generateReport } from "../src/report/generate.ts";
import { produceEnvelope, type ProduceOptions, type ProduceRequest } from "../src/report/produce.ts";
import { WINDOWS_SPAWN_ADDS, WORKER_ENVIRONMENT, workerEnvironment } from "../src/report/worker-environment.ts";

type Ctx = { after(fn: () => void | Promise<void>): void };
const FAKE = fileURLToPath(new URL("./fixtures/fake-worker.ts", import.meta.url));
const HARNESS = fileURLToPath(new URL("./fixtures/parent-harness.ts", import.meta.url));
const PRELOAD = new URL("./fixtures/mark-preloaded.mjs", import.meta.url).href;
const NODE_FLAGS = ["--experimental-strip-types", "--no-warnings"];
const URL_ = "lore://127.0.0.1:41337/fake";
const KEY: ReportKey = { server: serverKey("lore://127.0.0.1:41337"), repositoryId: "a".repeat(32), revision: "b".repeat(64), processorVersion: "1" };
const LIMITS = { maxHandledFiles: 10, maxFileBytes: 1024, timeoutMs: 30_000, heapMiB: 128 };
const FAKE_CONTROLS = ["LOREHUB_FAKE_WORKER", "LOREHUB_FAKE_PIDS"];
const WINDOWS = process.platform === "win32";

function tempDir(t: Ctx): string {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-produce-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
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
    workerOutput: chunk => output.push(chunk), log: () => {}, out: () => {},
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
  assert.ok(existsSync(join(store, ...keyDirSegments({ ...KEY, server: serverKey("lore://127.0.0.1:1") }), "1.json")));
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
  t.after(() => { if (pid) try { process.kill(pid); } catch { /* gone */ } });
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
