/**
 * Preloaded (NODE_OPTIONS=--import) into the real CLI, to model a worker that survives
 * termination without changing either program. The worker's environment is an allow-list
 * without NODE_OPTIONS, so this preload adds itself to the worker's execArgv instead:
 *
 * - in the worker: blocks the thread before anything loads, so the worker never reads its
 *   job and can't process the IPC disconnect (no SDK, no network);
 * - in the parent: makes the OS kill do nothing (taskkill on Windows, a process-group
 *   signal on POSIX), and reports on stderr whether the worker is alive when this process
 *   exits. (Windows kills a non-detached worker right after its parent's exit, so a later
 *   check can't tell.)
 *
 * The block is capped so that a failed test can't leave the process behind for long.
 */
import childProcess from "node:child_process";
import { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

if (process.send) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
  process.exit(9);
}
const fork = childProcess.fork;
childProcess.fork = (script, args, options = {}) => {
  const child = fork(script, args, { ...options, execArgv: [...(options.execArgv ?? process.execArgv), `--import=${import.meta.url}`] });
  process.on("exit", () => writeSync(2, `worker at exit: ${child.exitCode === null && child.signalCode === null && isAlive(child.pid) ? "alive" : "gone"}\n`));
  return child;
};
function isAlive(pid) {
  try {
    return kill(pid, 0);
  } catch {
    return false;
  }
}
const isTaskkill = file => /taskkill(\.exe)?$/i.test(String(file));
for (const name of ["spawn", "execFile"]) {
  const real = childProcess[name];
  childProcess[name] = (file, args, ...rest) => isTaskkill(file)
    ? real(process.execPath, ["-e", ""], { ...rest[0], env: {} }, ...rest.slice(1))
    : real(file, args, ...rest);
}
const kill = process.kill.bind(process);
process.kill = (pid, signal) => (pid < 0 ? true : kill(pid, signal));
syncBuiltinESMExports();
