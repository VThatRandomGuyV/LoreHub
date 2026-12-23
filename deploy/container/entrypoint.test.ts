/**
 * The image's entry-point wrapper (entrypoint.ts; design §12.2, C1 acceptance 13): every exit
 * code, the start checks, SIGTERM while running and while held, and the status file. The
 * decisions are pure; the process tests run the wrapper in a child process around a fake service
 * (POSIX only: they need real signals).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  childEnvironment, FAULT_ENV, gatherFacts, onServiceExit, readLock, rolePaths, ROLES, serviceCommand, startCheck,
  type LockInfo, type StartFacts,
} from "./entrypoint.ts";

const POSIX = process.platform !== "win32";
const none: StartFacts = { holdFlag: false, restoreStaging: [], lock: null };
const lock: LockInfo = { path: "/x/lorehub.lock", record: "pid 7 on lorehub since t" };

test("start: nothing applies, so the service starts", () => {
  assert.equal(startCheck("api", none), null);
  assert.equal(startCheck("runner", none), null);
});

test("start: the hold flag comes first, then a failed restore (API only), then the lock", () => {
  const all: StartFacts = { holdFlag: true, restoreStaging: [".restore-staging-1"], lock };
  assert.match(startCheck("api", all)!, /^maintenance/);
  assert.match(startCheck("api", { ...all, holdFlag: false })!, /^incomplete restore: \.restore-staging-1/);
  assert.match(startCheck("api", { ...none, lock })!, /^lock: \/x\/lorehub\.lock exists \(pid 7 on lorehub since t\)/);
  assert.match(startCheck("runner", { ...none, restoreStaging: [".restore-staging-1"], lock })!, /^lock:/, "the runner has no restore check");
  assert.match(startCheck("api", { ...none, restoreStaging: { error: "EACCES" } })!, /cannot check for an incomplete restore/, "fails closed");
});

test("exit codes: after a forwarded stop the wrapper exits with the service's code", () => {
  assert.deepEqual(onServiceExit("api", 0, null, true, null), { kind: "exit", code: 0 });
  assert.deepEqual(onServiceExit("runner", 3, null, true, null), { kind: "exit", code: 3 });
  assert.deepEqual(onServiceExit("api", null, "SIGKILL", true, lock), { kind: "exit", code: 137 });
});

test("exit codes: 0 unasked, 2, 3 and 4 hold; 1 holds only on a lock; signals and other codes exit", () => {
  assert.match((onServiceExit("runner", 0, null, false, null) as { reason: string }).reason, /stopped on the API's request/);
  assert.equal(onServiceExit("api", 0, null, false, null).kind, "hold");
  for (const code of [2, 3, 4]) {
    assert.equal(onServiceExit("runner", code, null, false, null).kind, "hold", `runner exit ${code}`);
    assert.equal(onServiceExit("api", code, null, false, null).kind, "hold", `api exit ${code}`);
  }
  assert.deepEqual(onServiceExit("api", 1, null, false, null), { kind: "exit", code: 1 });
  assert.match((onServiceExit("api", 1, null, false, lock) as { reason: string }).reason, /^lock: exit 1 and \/x\/lorehub\.lock exists/);
  assert.deepEqual(onServiceExit("runner", null, "SIGKILL", false, lock), { kind: "exit", code: 137 }, "an OOM kill restarts; the next start holds on the lock");
  assert.deepEqual(onServiceExit("api", 70, null, false, null), { kind: "exit", code: 70 });
});

test("the service never gets the test fault switch; the runner and the builder run niced", () => {
  const env = childEnvironment({ [FAULT_ENV]: "P1", KEEP: "1" });
  assert.equal(env[FAULT_ENV], undefined);
  assert.equal(env.KEEP, "1");
  assert.deepEqual(serviceCommand("runner", "node").slice(0, 4), ["nice", "-n", "10", "node"]);
  assert.deepEqual(serviceCommand("builder", "node").slice(0, 4), ["nice", "-n", "10", "node"]);
  for (const role of ROLES) assert.ok(existsSync(serviceCommand(role, "node").at(-1)!), role);
  assert.match(serviceCommand("api", "node").at(-1)!, /apps[\\/]api[\\/]src[\\/]main\.ts$/);
});

test("paths come from the configuration files; locks, flags and staging directories are found", () => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-wrapper-"));
  try {
    writeFileSync(join(dir, "api.json"), JSON.stringify({ dataDir: "state/data" }));
    writeFileSync(join(dir, "runner.json"), JSON.stringify({ workRoot: join(dir, "work") }));
    const hold = join(dir, "hold");
    const api = rolePaths("api", { LOREHUB_CONFIG: join(dir, "api.json"), LOREHUB_HOLD_DIR: hold });
    const runner = rolePaths("runner", { LOREHUB_RUNNER_CONFIG: join(dir, "runner.json"), LOREHUB_HOLD_DIR: hold });
    assert.equal(api.lock, join(dir, "state", "data", "lorehub.lock"));
    assert.equal(api.restoreState, join(dir, "state"));
    assert.equal(runner.lock, join(dir, "work", "runner.lock"));
    assert.equal(runner.holdFlag, join(hold, "runner"));
    const builder = rolePaths("builder", { LOREHUB_BUILDER_CONFIG: join(dir, "runner.json"), LOREHUB_RUNNER_CONFIG: "/other", LOREHUB_HOLD_DIR: hold });
    assert.deepEqual(builder, { lock: join(dir, "work", "runner.lock"), restoreState: null, holdFlag: join(hold, "builder") }, "its work root has the same lock");
    assert.throws(() => rolePaths("builder", {}), /set LOREHUB_BUILDER_CONFIG/);

    mkdirSync(join(dir, "state", "data"), { recursive: true });
    mkdirSync(hold);
    assert.deepEqual(gatherFacts(api), none);
    writeFileSync(join(hold, "api"), "");
    mkdirSync(join(dir, "state", ".restore-staging-abc"));
    writeFileSync(api.lock, JSON.stringify({ pid: 7, hostname: "lorehub", startedAt: "2026-12-12T00:00:00Z", token: "t" }));
    const facts = gatherFacts(api);
    assert.equal(facts.holdFlag, true);
    assert.deepEqual(facts.restoreStaging, [".restore-staging-abc"]);
    assert.equal(facts.lock!.record, "pid 7 on lorehub since 2026-12-12T00:00:00Z");
    writeFileSync(api.lock, "{");
    assert.match(readLock(api.lock)!.record, /unreadable/, "a partial record still counts as a lock");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- The wrapper as a process, around a fake service ----

/** A fake service: `exit:<n>` exits with n; `wait` writes its env and waits for SIGTERM, then exits 0. */
const SERVICE = `
const [mode, out] = process.argv.slice(1);
require("node:fs").writeFileSync(out, JSON.stringify({ pid: process.pid, fault: process.env.${FAULT_ENV} ?? null }));
if (mode.startsWith("exit:")) process.exit(Number(mode.slice(5)));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`;

interface Wrapped { status(): string; serviceRan(): boolean; service(): { pid: number; fault: string | null }; kill(): void; exited: Promise<number | null> }

function wrap(dir: string, mode: string, setup: (paths: { lock: string; hold: string; state: string }) => void = () => {}): Wrapped {
  const state = join(dir, "state");
  const hold = join(dir, "hold");
  mkdirSync(join(state, "data"), { recursive: true });
  mkdirSync(hold, { recursive: true });
  const lock = join(state, "data", "lorehub.lock");
  setup({ lock, hold, state });
  const statusFile = join(dir, "status");
  const out = join(dir, "service.json");
  const options = {
    role: "api", command: [process.execPath, "-e", SERVICE, mode, out],
    paths: { lock, restoreState: state, holdFlag: join(hold, "api") }, statusFile, env: { ...process.env, [FAULT_ENV]: "P1" },
  };
  const harness = `import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "entrypoint.ts")).href)}).then(m => m.supervise({ ...${JSON.stringify(options)}, killOthers: () => {} }));`;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", harness], { stdio: ["ignore", "ignore", "pipe"] });
  child.stderr.resume();
  return {
    status: () => (existsSync(statusFile) ? readFileSync(statusFile, "utf8").trim() : ""),
    serviceRan: () => existsSync(out),
    service: () => JSON.parse(readFileSync(out, "utf8")),
    kill: () => child.kill("SIGTERM"),
    exited: new Promise(r => child.once("exit", code => r(code))),
  };
}

async function until(what: string, check: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("process: running, then SIGTERM is forwarded and the wrapper exits with the service's 0", { skip: !POSIX }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-wrapper-"));
  try {
    const w = wrap(dir, "wait");
    await until("running", () => w.status().startsWith("running ") && w.serviceRan());
    assert.equal(w.status(), `running ${w.service().pid}`);
    assert.equal(w.service().fault, null, "LOREHUB_TEST_FAULT is unset for the service");
    w.kill();
    assert.equal(await w.exited, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("process: exit 3 is held, the container would stay up, and SIGTERM ends it at once", { skip: !POSIX }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-wrapper-"));
  try {
    const w = wrap(dir, "exit:3");
    await until("held", () => w.status().startsWith("held "));
    assert.match(w.status(), /^held exit 3: refused$/);
    await new Promise(r => setTimeout(r, 200));
    const started = Date.now();
    w.kill();
    assert.equal(await w.exited, 0);
    assert.ok(Date.now() - started < 2000, "a held wrapper stops promptly");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("process: exit 1 without a lock ends the wrapper with 1, so Docker restarts it", { skip: !POSIX }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-wrapper-"));
  try {
    assert.equal(await wrap(dir, "exit:1").exited, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("process: a stale lock or a hold flag at start holds without starting the service", { skip: !POSIX }, async () => {
  for (const [name, setup, expected] of [
    ["lock", (p: { lock: string }) => writeFileSync(p.lock, JSON.stringify({ pid: 7, hostname: "lorehub", startedAt: "t", token: "x" })), /^held lock: .*\(pid 7 on lorehub since t\)$/],
    ["hold flag", (p: { hold: string }) => writeFileSync(join(p.hold, "api"), ""), /^held maintenance/],
    ["failed restore", (p: { state: string }) => mkdirSync(join(p.state, ".restore-staging-x")), /^held incomplete restore/],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), "lorehub-wrapper-"));
    try {
      const w = wrap(dir, "wait", setup as (p: { lock: string; hold: string; state: string }) => void);
      await until(`held (${name})`, () => w.status().startsWith("held "));
      assert.match(w.status(), expected, name);
      assert.equal(w.serviceRan(), false, `${name}: the service was not started`);
      w.kill();
      assert.equal(await w.exited, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
