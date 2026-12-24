/** Child processes of the builder and of the engine process: what they inherit, what their output may show, and how they end. */
import { execFile } from "node:child_process";
import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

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
  if (POSIX) return rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  // A scanner has a new file open for a moment.
  for (const wait of [100, 400]) {
    if (await removeAll(path).then(() => true, () => false)) return;
    await sleep(wait);
  }
  await removeAll(path);
}

/**
 * Removes all that can be removed, and then fails for what can't. Windows keeps a file that is open and
 * a directory that a process works in; `rm` would leave everything beside them, too. And it applies its
 * `maxRetries` at every level again: with a file in use some levels down, it doesn't end for hours.
 */
async function removeAll(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (e) {
    // Never through a link: what it leads to is not the build's.
    if ((await lstat(path)).isDirectory()) for (const name of await readdir(path)) await removeAll(join(path, name)).catch(() => {});
    throw e;
  }
}

/**
 * Programs that a build can start on Windows and that are not its own: one process serves everything
 * its user runs. Ending Unity's licensing process with a build would cut off the editor that the user
 * has open. It ends by itself once nothing uses it.
 */
const SHARED = ["Unity.Licensing.Client.exe"];

/**
 * Ends a process, then what it started, then what those have started meanwhile, but no shared program.
 * `taskkill /T` can't leave one out. A process id is only one together with its start time: Windows
 * uses them again. As a command, because a script file may not be allowed to run.
 */
const windowsKill = (pid: number): string => `$ErrorActionPreference = 'Stop'; $shared = ${SHARED.map(name => `'${name}'`).join(", ")}; $tree = [ordered]@{}
for ($pass = 0; $pass -lt 10; $pass++) {
  $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, CreationDate)
  do {
    $before = $tree.Count
    foreach ($p in $all) {
      $id = [string]$p.ProcessId; $parent = [string]$p.ParentProcessId
      if ($tree.Contains($id) -or $shared -contains $p.Name) { continue }
      if ($id -eq '${pid}' -or ($tree.Contains($parent) -and $p.CreationDate -ge $tree[$parent])) { $tree[$id] = $p.CreationDate }
    }
  } while ($tree.Count -gt $before)
  $left = @($tree.Keys | Where-Object { $id = $_; $all | Where-Object { [string]$_.ProcessId -eq $id -and $_.CreationDate -eq $tree[$id] } })
  if ($left.Count -eq 0) { exit 0 }
  foreach ($id in $left) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
}
exit 1`;

const system32 = (...path: string[]) => join(process.env.SystemRoot ?? "C:\\Windows", "System32", ...path);
const ends = (program: string, args: string[], timeout: number) => new Promise<boolean>(done => execFile(program, args, { windowsHide: true, timeout }, error => done(!error)));

const kills = new Set<Promise<void>>();
/** Resolves once every `killTree` that has begun is done: on Windows, a process that ends takes the programs it started with it, also the one that kills. */
export const killed = async (): Promise<void> => void (await Promise.all(kills));

/** Kills a process and everything it started. On POSIX the process must lead its own group (`detached`). */
export function killTree(pid: number): Promise<void> {
  const kill = (async () => {
    if (POSIX) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch { /* the group is gone */ }
      return;
    }
    // A build that was cancelled must end, whatever else that takes.
    if (!await ends(system32("WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", windowsKill(pid)], 15_000)) await ends(system32("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], 15_000);
  })().finally(() => kills.delete(kill));
  kills.add(kill);
  return kill;
}
