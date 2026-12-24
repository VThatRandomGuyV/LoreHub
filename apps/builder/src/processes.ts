/** Child processes of the builder and of the engine process: what they inherit, what their output may show, and how they end. */
import { execFile, spawn } from "node:child_process";
import { chmod, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

export const POSIX = process.platform !== "win32";

/** What a program needs to run at all, and nothing that could carry a secret or preload code. */
const INHERITED = POSIX ? ["PATH", "LANG", "TZ"] : ["PATH", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "ALLUSERSPROFILE", "PROGRAMDATA", "PROGRAMFILES"];

export function environment(extra: Readonly<Record<string, string>>, parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parent)) if (value !== undefined && INHERITED.includes(POSIX ? name : name.toUpperCase())) env[name] = value;
  return { ...env, ...extra };
}

/** The last line an engine's editor prints when asked for its version, such as `4.8.stable.official.6b1d9928d`. */
export function printedVersion(editor: string, flag: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(editor, [flag], { env: environment({}), timeout: 30_000, windowsHide: true }, (error, stdout) => {
      const line = stdout.trim().split("\n").at(-1)?.trim() ?? "";
      if (line) resolve(line);
      else reject(error ?? new Error("it printed no version"));
    });
  });
}

/**
 * Replaces the build's directories in a program's output by what they are, so a log shows
 * `<project>/scenes/main.tscn` and no path of the machine it was made on.
 */
export function pathNames(names: ReadonlyArray<readonly [path: string, name: string]>, platform: NodeJS.Platform = process.platform): (line: string) => string {
  const rules = names.flatMap(([path, name]) => [...new Set([path, path.replaceAll("\\", "/")])].map(p => [p, name] as const))
    .sort(([a], [b]) => b.length - a.length)
    .map(([path, name]) => [new RegExp(path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), platform === "win32" ? "gi" : "g"), name] as const);
  return line => rules.reduce((out, [path, name]) => out.replace(path, () => name), line);
}

/** Removes a directory that a project's code could write to, also when it holds directories that can't be opened. */
export async function removeTree(path: string): Promise<void> {
  if (POSIX) for (const queue = [path]; queue.length;) {
    const directory = queue.pop()!;
    await chmod(directory, 0o700);
    for (const entry of await readdir(directory, { withFileTypes: true })) if (entry.isDirectory()) queue.push(join(directory, entry.name));
  }
  await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/** Kills a process and everything it started. On POSIX the process must lead its own group (`detached`). */
export async function killTree(pid: number): Promise<void> {
  if (POSIX) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch { /* the group is gone */ }
    return;
  }
  await new Promise<void>(done => {
    const kill = spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    kill.once("error", () => done());
    kill.once("exit", () => done());
  });
}
