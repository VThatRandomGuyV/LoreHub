/**
 * How the generator's process really exits when its worker survives termination (F026): the
 * parent must exit 4 on its own, with the worker still alive and the lock and the work
 * directory kept. The parent runs as a separate process here, because `generateReport`
 * returning 4 doesn't show that the process around it ends. No Lore server.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCKS_DIR, WORK_DIR } from "@lorehub/report-store";
import { EXIT } from "../src/report/generate.ts";

type Ctx = { after(fn: () => void | Promise<void>): void };
const HARNESS = fileURLToPath(new URL("./fixtures/parent-harness.ts", import.meta.url));
const CLI = fileURLToPath(new URL("../src/lorehub-lore.ts", import.meta.url));
const SURVIVE_KILL = new URL("./fixtures/survive-kill.mjs", import.meta.url).href;
const NODE_FLAGS = ["--experimental-strip-types", "--no-warnings"];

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

interface ParentRun { code: number | null; timedOut: boolean; stdout: string; stderr: string; worker: number; ms: number }

/** Runs a parent process and waits for its own exit, at most `limitMs`. The surviving worker is killed after the test. */
async function runParent(t: Ctx, args: string[], env: Record<string, string>, limitMs: number): Promise<ParentRun> {
  const started = performance.now();
  const parent = spawn(process.execPath, [...NODE_FLAGS, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  const workerPid = () => Number(/worker pid (\d+)/.exec(stderr)?.[1] ?? 0);
  t.after(() => {
    parent.kill("SIGKILL");
    if (workerPid()) try { process.kill(workerPid(), "SIGKILL"); } catch { /* gone */ }
    // The worker inherited this pipe: without this it would keep the test process waiting.
    parent.stdout.destroy();
    parent.stderr.destroy();
  });
  parent.stdout.on("data", d => { stdout += d; });
  parent.stderr.on("data", d => { stderr += d; });
  // "exit", not "close": the surviving worker holds the parent's stderr open.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([
    new Promise<{ code: number | null }>(r => parent.once("exit", code => r({ code }))),
    new Promise<null>(r => { timer = setTimeout(() => r(null), limitMs); }),
  ]);
  clearTimeout(timer);
  const ms = Math.round(performance.now() - started);
  if (exited?.code === EXIT.cleanupIncomplete) await waitUntil(() => /did not exit[^]*\.work/.test(stderr), 2000); // the pipe may deliver after the exit
  return { code: exited?.code ?? null, timedOut: exited === null, stdout, stderr, worker: workerPid(), ms };
}

/** Exit 4 by itself, with ownership kept and nothing published. */
function assertFailedClosed(run: ParentRun, store: string): void {
  assert.equal(run.timedOut, false, `the parent process did not exit on its own within ${run.ms} ms:\n${run.stderr}`);
  assert.equal(run.code, EXIT.cleanupIncomplete, run.stderr);
  const locks = readdirSync(join(store, LOCKS_DIR)), work = readdirSync(join(store, WORK_DIR));
  assert.equal(locks.length, 1, "the lock is kept");
  assert.equal(work.length, 1, "the work directory is kept");
  const lock = JSON.parse(readFileSync(join(store, LOCKS_DIR, locks[0]), "utf8")) as { generation: string };
  assert.equal(lock.generation, work[0], "the lock still belongs to this run's generation");
  assert.ok(run.stderr.includes(`pid ${run.worker}) did not exit`), run.stderr);
  assert.ok(run.stderr.includes(locks[0]) && run.stderr.includes(work[0]), "both leftover paths are printed");
  assert.equal(run.stdout, "", "nothing is reported as published");
  assert.deepEqual(readdirSync(store).sort(), [LOCKS_DIR, WORK_DIR].sort(), "nothing is published");
}

function tempStore(t: Ctx): { store: string; pids: string } {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-exit-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return { store: join(dir, "reports"), pids: join(dir, "pids") };
}

for (const [mode, kill, what] of [
  ["stuck", "none", "blocked after it took its job"],
  ["stuck-early", "none", "blocked before it read its job"],
  ["stuck", "throws", "blocked, and the kill itself fails"],
  ["stuck", "hangs", "blocked, and the kill command never returns"],
] as const) {
  test(`F026: the parent process exits 4 by itself while its worker lives on (${what})`, async t => {
    const { store, pids } = tempStore(t);
    const run = await runParent(t, [HARNESS, store, JSON.stringify({ timeoutMs: 2500, killWaitMs: 500, kill })],
      { LOREHUB_FAKE_WORKER: mode, LOREHUB_FAKE_PIDS: pids }, 20_000);
    assert.match(existsSync(pids) ? readFileSync(pids, "utf8") : "", /^blocked \d+$/m, "the worker was blocked before the kill");
    assertFailedClosed(run, store);
    assert.ok(run.worker > 0 && isAlive(run.worker), "the worker is still alive after the parent has exited");

    // The kept lock still refuses the next run.
    const next = await runParent(t, [HARNESS, store, "{}"], { LOREHUB_FAKE_WORKER: "valid", LOREHUB_FAKE_PIDS: pids }, 20_000);
    assert.equal(next.code, EXIT.refused, next.stderr);
    assert.equal(next.worker, 0, "no worker was started");
  });
}

test("F026: the real CLI (lorehub-lore report --store) exits 4 by itself while its worker lives on", async t => {
  const { store } = tempStore(t);
  // Nothing is replaced but the OS kill; the 30 s wait after the kill is the production one.
  const run = await runParent(t, [CLI, "report", "--url", "lore://127.0.0.1:1/fake", "--repository-id", "a".repeat(32),
    "--revision", "b".repeat(64), "--store", store, "--timeout-s", "1"], { NODE_OPTIONS: `--import=${SURVIVE_KILL}` }, 60_000);
  assertFailedClosed(run, store);
  assert.match(run.stderr, /^worker at exit: alive$/m, "the worker was alive when the CLI process exited");
  assert.ok(run.ms >= 30_000, `the production wait after the kill was kept (${run.ms} ms)`);
});
