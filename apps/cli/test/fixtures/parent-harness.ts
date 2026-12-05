/**
 * Runs the generator's parent with the fake worker as its own process, so a test can kill the
 * parent (criterion 8) or watch how it really exits. Like the CLI, it only sets
 * `process.exitCode`: anything that keeps its event loop alive keeps it from exiting.
 *
 * Arguments: <store directory> [JSON: { timeoutMs, killWaitMs, kill }]. `kill` replaces the
 * OS kill to model one that fails: "none" does nothing, "throws" rejects, "hangs" never settles.
 * With `kill`, the worker is also started detached: Windows kills a non-detached child when its
 * parent exits, and these tests model a worker that outlives it. (POSIX workers always are.)
 * The worker's behaviour comes from LOREHUB_FAKE_WORKER (and LOREHUB_FAKE_PIDS), which this
 * harness passes on explicitly: the worker's environment is an allow-list. Parent messages go
 * to stderr.
 */
import childProcess, { type ForkOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { generateReport } from "../../src/report/generate.ts";

const store = process.argv[2];
const options = JSON.parse(process.argv[3] ?? "{}") as { timeoutMs?: number; killWaitMs?: number; kill?: "none" | "throws" | "hangs" };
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
  workerEnv: Object.fromEntries(["LOREHUB_FAKE_WORKER", "LOREHUB_FAKE_PIDS"].flatMap(n => (process.env[n] === undefined ? [] : [[n, process.env[n]!]]))),
  ...(options.killWaitMs !== undefined && { killWaitMs: options.killWaitMs }),
  ...(options.kill && { killTree: kills[options.kill] }),
});
