/** Child processes of the builder and of the engine process: what they inherit, what their output may show, and how they end. */
import { execFile, type ChildProcess } from "node:child_process";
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
 * uses them again. As a command, because a script file may not be allowed to run. It exits with 0 once
 * nothing is left, with 3 if the process was gone already, and else prints what it could not end.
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
  if ($tree.Count -eq 0) { exit 3 }
  $left = @($all | Where-Object { $tree.Contains([string]$_.ProcessId) -and $_.CreationDate -eq $tree[[string]$_.ProcessId] })
  if ($left.Count -eq 0) { exit 0 }
  foreach ($p in $left) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
}
[Console]::Out.Write(($left | ForEach-Object { "$($_.Name) ($($_.ProcessId))" }) -join ', ')
exit 1`;

/** What became of a program that was to end together with all it had started. */
export interface Ending {
  /** Whether the program itself still runs. */
  running: boolean;
  /** For the operator: what may still run, and why that isn't known or could not be ended. Null once all has ended. */
  left: string | null;
}
const ENDED: Ending = { running: false, left: null };

/** One of the builder's own processes can't be ended. Nothing goes on beside it: a person has to look. */
export class StillRuns extends Error {}

/** How a program is ended on Windows. Tests replace parts of it. */
export interface Killing {
  /** The command that ends a program and all it has started, but nothing shared. */
  tree: (pid: number) => [program: string, ...args: string[]];
  treeMs: number;
  /** Ends one program, without another one's help. */
  one: (pid: number) => void;
  /** How long a program may take to be gone after that. */
  goneMs: number;
}
const KILLING: Killing = {
  tree: pid => [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoProfile", "-NonInteractive", "-Command", windowsKill(pid)],
  treeMs: 15_000,
  one: pid => void process.kill(pid, "SIGKILL"),
  goneMs: 2000,
};

/** Runs the command for a tree. Null if it has ended all; otherwise why not. It never takes longer than `ms`. */
function endTree([program, ...args]: [string, ...string[]], ms: number): Promise<string | null> {
  return new Promise<string | null>(done => {
    const shell = execFile(program, args, { windowsHide: true }, (error, stdout, stderr) => {
      clearTimeout(timer);
      if (!error) return done(null);
      const line = (text: string) => text.trim().split("\n")[0]!.trim().slice(0, 300);
      if (typeof error.code !== "number") done(`PowerShell could not be run (${error.code ?? error.message})`);
      else if (error.code === 3) done("it had ended by itself before");
      else done(stdout.trim() ? `these could not be ended: ${line(stdout)}` : `PowerShell failed (exit code ${error.code}${stderr.trim() && `: ${line(stderr)}`})`);
    });
    const timer = setTimeout(() => {
      done(`PowerShell gave no answer within ${ms / 1000} s`);
      shell.kill("SIGKILL");
    }, ms);
  }).catch((e: unknown) => `PowerShell could not be run (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`); // execFile throws if a policy forbids it
}

const kills = new Set<Promise<Ending>>();
/** Resolves once every `killTree` that has begun is done: on Windows, a process that ends takes the programs it started with it, also the one that kills. */
export const killed = (): Promise<Ending[]> => Promise.all(kills);

/**
 * Kills a child and everything it started, and says what became of it. It always resolves, on Windows
 * within about 17 seconds. On POSIX the child must lead its own group (`detached`).
 */
export function killTree(child: ChildProcess, how: Partial<Killing> = {}): Promise<Ending> {
  const { pid } = child;
  const kill = (async (): Promise<Ending> => {
    if (pid === undefined) return ENDED; // it never started
    if (POSIX) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch { /* the group is gone */ }
      return ENDED;
    }
    const { tree, treeMs, one, goneMs } = { ...KILLING, ...how };
    // Until Node.js has told of its exit, Windows gives its pid to no other process.
    const running = () => child.exitCode === null && child.signalCode === null;
    const why = running() ? await endTree(tree(pid), treeMs) : "it had ended by itself before";
    if (why === null) return ENDED;
    // Now nobody can say which other programs are its own. `taskkill /T` would also end the licensing
    // process of the user's open editor. So only the program itself is ended, and the rest is reported.
    try {
      if (running()) one(pid);
    } catch { /* it still runs then, which is reported */ }
    for (const until = Date.now() + goneMs; running() && Date.now() < until;) await sleep(50);
    return { running: running(), left: `${why}. Process ${pid} ${running() ? "still runs" : "has ended"}; programs it had started may still run` };
  })().finally(() => kills.delete(kill));
  kills.add(kill);
  return kill;
}
