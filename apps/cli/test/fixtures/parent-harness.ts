/**
 * Runs the generator's parent with the fake worker as its own process, so a test can kill the
 * parent (criterion 8) or watch how it really exits. Like the CLI, it only sets
 * `process.exitCode`: anything that keeps its event loop alive keeps it from exiting.
 *
 * Arguments: <store directory> [JSON: { timeoutMs, killWaitMs, kill, prefill }]. `kill` replaces the
 * OS kill to model one that fails: "none" does nothing, "throws" rejects, "hangs" never settles.
 * With `kill`, the worker is also started detached: Windows kills a non-detached child when its
 * parent exits, and these tests model a worker that outlives it. (POSIX workers always are.)
 * The worker's behaviour comes from LOREHUB_FAKE_WORKER (and LOREHUB_FAKE_PIDS), which this
 * harness passes on explicitly: the worker's environment is an allow-list. Parent messages go
 * to stderr.
 *
 * `prefill`: before the run, a filler process sharing this process's stderr writes to it until
 * it takes nothing more (no progress for a second), and is then killed: what it wrote stays in
 * the pipe. If the reader never reads, this process's stderr is a full pipe or socket, whatever
 * its size, with no writer left blocked on it, and anything written to it waits for ever. The
 * harness's own messages go to stdout instead, never through `console` (which sets up a
 * stderr stream too). The filler's pid goes to LOREHUB_FAKE_PIDS as "filler <pid>".
 *
 * POSIX only. On Windows a process blocked writing to a full pipe can't be killed until the
 * write ends, and while it is blocked, a process sharing the pipe stalls once it starts a
 * child with stdio pipes. A child with ignored stdio doesn't stall it. Both were measured.
 * Such a test would exercise the platform rather than the producer.
 */
import childProcess, { type ForkOptions } from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { generateReport } from "../../src/report/generate.ts";

const store = process.argv[2];
const options = JSON.parse(process.argv[3] ?? "{}") as { timeoutMs?: number; killWaitMs?: number; kill?: "none" | "throws" | "hangs"; prefill?: boolean };
if (options.kill) {
  const fork = childProcess.fork;
  childProcess.fork = ((script: string, args: string[], o: ForkOptions) => fork(script, args, { ...o, detached: true })) as typeof fork;
  syncBuiltinESMExports();
}
const kills = {
  none: async () => {},
  throws: async () => { throw new Error("the kill failed"); },
  hangs: () => new Promise<void>(() => {}),
};
/** Writes to fd 2 (shared with this process) until it takes nothing more; reports each write on stdout. */
const FILLER = `
const fs = require("fs"), wait = new Int32Array(new SharedArrayBuffer(4)), bytes = Buffer.alloc(1024, "f");
let size = 1024;
for (;;) {
  try { fs.writeSync(2, bytes, 0, size); fs.writeSync(1, "."); }
  catch (e) { if (e.code !== "EAGAIN") process.exit(1); size = 1; Atomics.wait(wait, 0, 0, 10); }
}`;
async function fillStderr(): Promise<void> {
  if (process.platform === "win32") throw new Error("prefill is POSIX only");
  const filler = childProcess.spawn(process.execPath, ["-e", FILLER], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  if (process.env.LOREHUB_FAKE_PIDS) appendFileSync(process.env.LOREHUB_FAKE_PIDS, `filler ${filler.pid}${String.fromCharCode(10)}`);
  let last = 0;
  filler.stdout!.on("data", () => { last = performance.now(); });
  while (last === 0 || performance.now() - last < 1000) {
    if (filler.exitCode !== null) throw new Error(`the filler exited with code ${filler.exitCode}`);
    await new Promise(r => setTimeout(r, 100));
  }
  filler.stdout!.destroy();
  const gone = new Promise(r => filler.once("exit", r));
  filler.kill("SIGKILL");
  await gone;
}
if (options.prefill) await fillStderr();
/** Not console.log, which sets up the console's stderr stream too: nothing of the harness's touches the full stderr. */
const toStdout = (line: string) => { process.stdout.write(line + String.fromCharCode(10)); };

process.exitCode = await generateReport({
  url: "lore://127.0.0.1:1/fake",
  repositoryId: "a".repeat(32),
  revision: "b".repeat(64),
  store,
  replace: false,
  limits: { maxHandledFiles: 10, maxFileBytes: 1024, timeoutMs: options.timeoutMs ?? 60_000, heapMiB: 128 },
}, {
  workerScript: fileURLToPath(new URL("./fake-worker.ts", import.meta.url)),
  minFreeBytes: 0,
  ...(options.prefill && { log: toStdout, out: toStdout }),
  workerEnv: Object.fromEntries(["LOREHUB_FAKE_WORKER", "LOREHUB_FAKE_PIDS"].flatMap(n => (process.env[n] === undefined ? [] : [[n, process.env[n]!]]))),
  ...(options.killWaitMs !== undefined && { killWaitMs: options.killWaitMs }),
  ...(options.kill && { killTree: kills[options.kill] }),
});
