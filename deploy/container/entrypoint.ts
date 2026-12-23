/**
 * Entry point of the LoreHub image (docs/operations-compose.md; design
 * docs/design/docker-compose-distribution.md §12.2). No dependencies.
 *
 *   entrypoint.ts api | runner | builder   run that service under the wrapper
 *   entrypoint.ts health <service>         the Compose healthcheck: 0 only while the service runs
 *   entrypoint.ts <command> [args…]        pass-through, for one-off tools: runs the command, nothing else
 *
 * Docker's restart policies can't exclude exit codes, so a service that needs an operator would
 * restart in a loop. The wrapper holds instead: the container stays up, reports unhealthy, and
 * the service is not started again until an operator restarts the container.
 *
 * **Start**, in order; the first that applies decides:
 * 1. `LOREHUB_TEST_FAULT` is removed from the service's environment (as systemd's
 *    `UnsetEnvironment=`). The runner and the builder run under `nice -n 10`.
 * 2. The role's hold flag exists (`/run/lorehub-hold/<role>`, a read-only mount): held,
 *    `maintenance`. The flag is set and cleared by a maintenance operation, never by the wrapper.
 * 3. API only: a `.restore-staging-*` directory in the state directory (the parent of `dataDir`):
 *    a restore failed or was interrupted. Held.
 * 4. The service's lock exists (`<dataDir>/lorehub.lock`, `<workRoot>/runner.lock`): no process of
 *    a new container can hold it, so it is stale or someone else's, and the service would refuse
 *    anyway. Held, with the lock's record. The wrapper never deletes a lock.
 * 5. Otherwise the service starts: `running <pid>`.
 *
 * **Exits of the service** (not after a stop the wrapper forwarded): 0 → held (it stopped without
 * being asked, e.g. the runner on the API's request); 1 → held if the service's lock now exists,
 * otherwise the wrapper exits 1 and Docker restarts the container; 2, 3, 4 → held (usage or
 * configuration, refused, operator required); killed by a signal → exits 128 + n, so Docker
 * restarts it (the next start holds on a lock it left); any other code → exits with it.
 *
 * **Held**: every other process of the container is killed (`kill -KILL -1`: the PID namespace,
 * except PID 1 and the wrapper), so no worker survives; the status becomes `held <reason>`; one
 * line is logged; the wrapper waits for a signal. **Stop** (SIGTERM or SIGINT): while running it is
 * forwarded to the service and the wrapper exits with the service's code; while held it exits 0
 * at once.
 *
 * The status (`starting`, `running <pid>`, `held <reason>`) is a file on a tmpfs, so none
 * survives the container.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type Role = "api" | "runner" | "builder";
/** Each service, and the environment variable that names its configuration file. */
const CONFIG_ENV: { readonly [R in Role]: string } = { api: "LOREHUB_CONFIG", runner: "LOREHUB_RUNNER_CONFIG", builder: "LOREHUB_BUILDER_CONFIG" };
export const ROLES = Object.keys(CONFIG_ENV) as readonly Role[];

/** The environment variable that arms the API's test faults (apps/api/src/processing/faults.ts). */
export const FAULT_ENV = "LOREHUB_TEST_FAULT";
export const DEFAULT_HOLD_DIR = "/run/lorehub-hold";
export const DEFAULT_STATUS_FILE = "/run/lorehub/status";
const APP = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const NODE_FLAGS = ["--experimental-strip-types", "--no-warnings"];
const MAX_LOCK_RECORD = 4096;

/** Where a role's start checks look. */
export interface RolePaths {
  /** The service's lock file. */
  lock: string;
  /** The directory a failed restore leaves `.restore-staging-*` in (API only). */
  restoreState: string | null;
  holdFlag: string;
}

/** A lock as found: its path and a one-line description of its record. */
export interface LockInfo { path: string; record: string }

export interface StartFacts {
  holdFlag: boolean;
  /** Names of `.restore-staging-*` entries, or an error if the state directory can't be listed. */
  restoreStaging: string[] | { error: string };
  lock: LockInfo | null;
}

/** The reason to hold at start, or null to start the service. */
export function startCheck(role: Role, facts: StartFacts): string | null {
  if (facts.holdFlag) return `maintenance: the hold flag for ${role} is set`;
  if (role === "api") {
    if ("error" in facts.restoreStaging) return `cannot check for an incomplete restore: ${facts.restoreStaging.error}`;
    if (facts.restoreStaging.length) return `incomplete restore: ${facts.restoreStaging.join(", ")} exists (docs/operations.md, Backup and restore)`;
  }
  if (facts.lock) return `lock: ${facts.lock.path} exists (${facts.lock.record})`;
  return null;
}

export type ExitAction = { kind: "exit"; code: number } | { kind: "hold"; reason: string };

const HELD_EXITS: Readonly<Record<number, string>> = {
  2: "usage or configuration",
  3: "refused",
  4: "an operator must look",
};

/** What the wrapper does when its service exits. `signal` wins over `code`, as Node reports one or the other. */
export function onServiceExit(role: Role, code: number | null, signal: NodeJS.Signals | null, stopRequested: boolean, lockNow: LockInfo | null): ExitAction {
  if (signal !== null) return { kind: "exit", code: 128 + (constants.signals[signal] ?? 0) };
  const c = code ?? 1;
  if (stopRequested) return { kind: "exit", code: c };
  if (c === 0) return { kind: "hold", reason: `the ${role} exited 0 without being asked to stop${role === "runner" ? " (stopped on the API's request)" : ""}` };
  if (c === 1) return lockNow ? { kind: "hold", reason: `lock: exit 1 and ${lockNow.path} exists (${lockNow.record})` } : { kind: "exit", code: 1 };
  const held = HELD_EXITS[c];
  return held ? { kind: "hold", reason: `exit ${c}: ${held}` } : { kind: "exit", code: c };
}

/** The lock at `path`, or null if there is none. Any entry counts, a link or a directory too. */
export function readLock(path: string): LockInfo | null {
  try {
    lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { path, record: `cannot inspect it: ${(e as Error).message}` };
  }
  try {
    const text = readFileSync(path, "utf8").slice(0, MAX_LOCK_RECORD);
    const v = JSON.parse(text) as { pid?: unknown; hostname?: unknown; startedAt?: unknown };
    return { path, record: `pid ${String(v.pid)} on ${String(v.hostname)} since ${String(v.startedAt)}` };
  } catch {
    return { path, record: "its record is unreadable or incomplete" };
  }
}

/** The facts startCheck decides on. */
export function gatherFacts(paths: RolePaths): StartFacts {
  let holdFlag = true;
  try {
    lstatSync(paths.holdFlag);
  } catch (e) {
    // Fail closed: only a flag that is certainly absent lets the service start.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") holdFlag = false;
  }
  let restoreStaging: StartFacts["restoreStaging"] = [];
  if (paths.restoreState !== null) {
    try {
      restoreStaging = readdirSync(paths.restoreState).filter(n => n.startsWith(".restore-staging-")).sort();
    } catch (e) {
      restoreStaging = { error: (e as Error).message };
    }
  }
  return { holdFlag, restoreStaging, lock: readLock(paths.lock) };
}

/** A role's paths, from its configuration file (relative paths resolve against the file's directory, as the services do). */
export function rolePaths(role: Role, env: NodeJS.ProcessEnv): RolePaths {
  const holdFlag = join(env.LOREHUB_HOLD_DIR ?? DEFAULT_HOLD_DIR, role);
  const configPath = env[CONFIG_ENV[role]];
  if (!configPath) throw new Error(`set ${CONFIG_ENV[role]}`);
  const config = JSON.parse(readFileSync(configPath, "utf8")) as { dataDir?: unknown; workRoot?: unknown };
  const base = dirname(resolve(configPath));
  if (role === "api") {
    const dataDir = resolve(base, typeof config.dataDir === "string" ? config.dataDir : ".lorehub-data");
    return { lock: join(dataDir, "lorehub.lock"), restoreState: dirname(dataDir), holdFlag };
  }
  if (typeof config.workRoot !== "string") throw new Error(`the ${role} configuration has no workRoot`);
  return { lock: join(resolve(base, config.workRoot), "runner.lock"), restoreState: null, holdFlag };
}

/** The service's command line. */
export function serviceCommand(role: Role, node = process.execPath): string[] {
  return role === "api"
    ? [node, ...NODE_FLAGS, join(APP, "apps/api/src/main.ts")]
    : ["nice", "-n", "10", node, ...NODE_FLAGS, join(APP, `apps/${role}/src/main.ts`)];
}

/** The environment of anything the wrapper starts: never the test fault switch. */
export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out[FAULT_ENV];
  return out;
}

/** Atomic within the tmpfs: write, then rename. One line. */
export function writeStatus(file: string, status: string): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${status.replace(/[\r\n]+/g, " ")}\n`, { mode: 0o644 });
  renameSync(tmp, file);
}

/**
 * Kills every other process of the container (kill(-1): the caller's PID namespace, except PID 1
 * and the caller). Only when PID 1 is Docker's init and the wrapper is its child, so that the
 * wrapper run anywhere else never signals the host's processes.
 */
export function killContainerProcesses(log: (line: string) => void): void {
  let init = "";
  try {
    init = readFileSync("/proc/1/comm", "utf8").trim();
  } catch { /* not Linux */ }
  if (process.ppid !== 1 || (init !== "docker-init" && init !== "tini")) {
    log("wrapper: not directly under the container's init (init: true); other processes were not killed");
    return;
  }
  try {
    process.kill(-1, "SIGKILL");
  } catch (e) {
    // ESRCH: no other process. Anything else is reported; holding goes on.
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") log(`wrapper: could not kill the container's other processes: ${(e as Error).message}`);
  }
}

export interface SuperviseOptions {
  role: Role;
  command: string[];
  paths: RolePaths;
  statusFile: string;
  env: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  killOthers?: () => void;
  exit?: (code: number) => void;
}

/** Runs the role's service under the rules above. Returns once the service runs or is held. */
export function supervise(o: SuperviseOptions): void {
  const log = o.log ?? ((line: string) => console.error(line));
  const exit = o.exit ?? ((code: number) => process.exit(code));
  const killOthers = o.killOthers ?? (() => killContainerProcesses(log));
  let child: ChildProcess | null = null;
  let held = false;
  let stopRequested = false;
  let keepAlive: NodeJS.Timeout | null = null;

  const hold = (reason: string) => {
    held = true;
    killOthers();
    writeStatus(o.statusFile, `held ${reason}`);
    log(`held: ${reason}; see docs/operations-compose.md`);
    keepAlive = setInterval(() => {}, 1 << 30);
  };
  const onSignal = (signal: NodeJS.Signals) => {
    if (held || child === null) {
      if (keepAlive) clearInterval(keepAlive);
      exit(0);
      return;
    }
    stopRequested = true;
    child.kill(signal);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  writeStatus(o.statusFile, "starting");
  const reason = startCheck(o.role, gatherFacts(o.paths));
  if (reason !== null) {
    hold(reason);
    return;
  }
  child = spawn(o.command[0]!, o.command.slice(1), { stdio: "inherit", env: childEnvironment(o.env) });
  child.once("error", e => {
    log(`wrapper: cannot start the ${o.role}: ${e.message}`);
    exit(1);
  });
  if (child.pid !== undefined) writeStatus(o.statusFile, `running ${child.pid}`);
  child.once("exit", (code, signal) => {
    const action = onServiceExit(o.role, code, signal, stopRequested, readLock(o.paths.lock));
    if (action.kind === "exit") {
      exit(action.code);
      return;
    }
    hold(action.reason);
  });
}

/** Runs a one-off command, forwarding SIGTERM and SIGINT; exits with its code (128 + n after a signal). */
function passThrough(argv: string[]): void {
  const child = spawn(argv[0]!, argv.slice(1), { stdio: "inherit", env: childEnvironment(process.env) });
  const forward = (signal: NodeJS.Signals) => child.kill(signal);
  process.on("SIGTERM", forward);
  process.on("SIGINT", forward);
  child.once("error", e => {
    console.error(`wrapper: cannot run ${argv[0]}: ${e.message}`);
    process.exit(127);
  });
  child.once("exit", (code, signal) => process.exit(signal !== null ? 128 + (constants.signals[signal] ?? 0) : code ?? 1));
}

/** The healthcheck: 0 only while the status is `running <pid>`, that pid is alive and, for the API, its listener answers HTTP at all. */
export async function health(role: Role, env: NodeJS.ProcessEnv, statusFile: string): Promise<number> {
  let status = "";
  try {
    status = readFileSync(statusFile, "utf8").trim();
  } catch (e) {
    console.error(`no status: ${(e as Error).message}`);
    return 1;
  }
  const m = /^running (\d+)$/.exec(status);
  if (!m) {
    console.error(status);
    return 1;
  }
  try {
    process.kill(Number(m[1]), 0);
  } catch {
    console.error(`${status}, but that process is gone`);
    return 1;
  }
  if (role !== "api") return 0;
  // The API: any HTTP answer means it is alive (cloudflare-access mode answers 401 without a token).
  const config = JSON.parse(readFileSync(env.LOREHUB_CONFIG!, "utf8")) as { listen?: { host?: string; port?: number } };
  const host = config.listen?.host ?? "127.0.0.1";
  const url = `http://${host === "::1" ? "[::1]" : host}:${config.listen?.port ?? 4300}/api/health`;
  try {
    await fetch(url, { signal: AbortSignal.timeout(5000) });
    return 0;
  } catch (e) {
    console.error(`${url}: ${(e as Error).message}`);
    return 1;
  }
}

function main(argv: string[]): void {
  const [first, ...rest] = argv;
  const statusFile = process.env.LOREHUB_STATUS_FILE ?? DEFAULT_STATUS_FILE;
  if (first === "health") {
    const role = rest[0] as Role;
    if (!ROLES.includes(role)) {
      console.error(`usage: entrypoint.ts health ${ROLES.join("|")}`);
      process.exit(2);
    }
    health(role, process.env, statusFile).then(code => process.exit(code), e => {
      console.error(String(e));
      process.exit(1);
    });
    return;
  }
  if (ROLES.includes(first as Role)) {
    const role = first as Role;
    if (rest.length) {
      console.error(`usage: entrypoint.ts ${role} (no arguments)`);
      process.exit(2);
    }
    let paths: RolePaths;
    try {
      paths = rolePaths(role, process.env);
    } catch (e) {
      // The service itself reports configuration errors (exit 2), which the wrapper then holds.
      console.error(`wrapper: cannot read the ${role} configuration for its start checks: ${(e as Error).message}`);
      paths = { lock: "/nonexistent/lock", restoreState: null, holdFlag: join(process.env.LOREHUB_HOLD_DIR ?? DEFAULT_HOLD_DIR, role) };
    }
    supervise({ role, command: serviceCommand(role), paths, statusFile, env: process.env });
    return;
  }
  if (!first) {
    console.error(`usage: entrypoint.ts ${ROLES.join(" | ")} | health ${ROLES.join("|")} | <command> [args…]`);
    process.exit(2);
  }
  passThrough(argv);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2));
