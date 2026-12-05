/**
 * Producing a stored-report envelope: the generator's half that runs the worker
 * (docs/design/report-processing-pipeline.md, stage 1 (d)). It is shared by
 * `lorehub-lore report --store` (generate.ts, which publishes the result under its key
 * lock) and, later, a runner (which sends it to the API to publish).
 *
 * The producer never loads the Lore SDK, never parses asset bytes, and never touches a
 * report store or a lock. It runs one worker in a work directory the caller owns, reads the
 * worker's result boundedly, validates it as the API would, applies the diagnostic rules
 * and the forbidden-string check, and returns the envelope's bytes.
 *
 * Worker process (docs/design/semantic-diff-integration.md, 5.3):
 * - Environment: an allow-list only (worker-environment.ts).
 * - stdout and stderr: pipes, which the producer drains (by default to its own stderr). The
 *   worker never gets the parent's stderr: on Windows a process that loaded the Lore SDK
 *   exits 127 when its stderr is the null device (measurements, M§8.2).
 * - Termination: on the wall-clock limit, the caller's abort signal, or a message from the
 *   worker, its whole process tree is killed (Windows: taskkill /T /F; POSIX: the worker
 *   leads its own process group and the group gets SIGKILL), then the producer waits for its
 *   exit. A worker that hasn't exited within the wait is reported as `survived`: the caller
 *   must then keep the work directory (and anything else the worker may use). In every
 *   case the producer lets go of the worker's handles (IPC, pipes, the process), so a
 *   surviving worker can't keep the caller's process alive.
 *
 * The producer returns only after the worker has exited or has been reported as surviving,
 * and it does not throw once it has started (a failure is a result). It does not remove the
 * work directory: only its owner does, and only after the worker's exit (measurements, M§7).
 */
import { fork, spawn, type ChildProcess } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommitReport } from "@lorehub/core";
import { parseRepositoryUrl } from "@lorehub/lore-client/server-url";
import {
  PROCESSOR_VERSION, STORED_REPORT_SCHEMA, readBounded, validateCommitReport, validateStoredReport,
  type ReportKey, type ReportLimits, type StoredReport,
} from "@lorehub/report-store";
import { HANDLERS } from "./handlers.ts";
import { FAILURE_FILE, REPORT_FILE, WORKER_FAILURES, type WorkerJob } from "./protocol.ts";
import { findForbidden, forbiddenStrings, storedCommitReport } from "./sanitize.ts";
import { workerEnvironment } from "./worker-environment.ts";

export interface ProduceRequest {
  /** lore://host:port/<repository> */
  url: string;
  key: ReportKey;
  /** This attempt's generation (32 hex); it goes into the envelope. */
  generation: string;
  /** An existing, empty directory the caller owns. The caller removes it, and only after the worker has exited. */
  workDir: string;
  limits: ReportLimits;
  /** Largest worker report and envelope. */
  maxStoredBytes: number;
  /** Local directories that must not appear in the envelope, besides the work directory and the home and temp directories (a report store, for example). */
  privateDirectories?: string[];
}

/** Defaults are the production values; tests change them. */
export interface ProduceOptions {
  /** The worker entry. Default: worker.ts next to this file. */
  workerScript?: string;
  /** Operator messages. Default: stderr. */
  log?: (line: string) => void;
  /** Receives the worker's stdout and stderr as they arrive. Default: this process's stderr (write errors ignored). */
  workerOutput?: (chunk: Buffer) => void;
  /** Variables set in the worker's environment besides the allow-list (never NODE_OPTIONS). Default: none. */
  workerEnv?: Readonly<Record<string, string>>;
  /** How long to wait for the worker to exit after killing it. Default 30 s. */
  killWaitMs?: number;
  /** Kills the worker's process tree. Default: taskkill /T /F, or SIGKILL to its process group. Tests replace it to model a worker that won't die. */
  killTree?: (pid: number) => Promise<void>;
  /** Aborting it ends the run like the wall-clock limit; its reason (a string, such as "SIGINT") is printed. */
  signal?: AbortSignal;
  /** Called once the worker runs. A throw ends the run as a failure. */
  onWorkerStart?: (pid: number) => void | Promise<void>;
}

/** What became of the worker. */
export type WorkerState =
  /** None was started. */
  | { state: "none" }
  | { state: "exited" }
  /** It did not exit within `killWaitMs` of being killed: it may still use the work directory. */
  | { state: "survived"; pid: number; killWaitMs: number };

export type Production = (
  | { ok: true; envelope: StoredReport; bytes: Buffer; durationMs: number }
  /** `message` has already been logged as "generation failed: <message>". */
  | { ok: false; message: string }
) & { worker: WorkerState };

export const DEFAULT_KILL_WAIT_MS = 30_000;
/** How long to wait, after the worker's exit, for the rest of its output (a process it started may hold the pipes). */
const OUTPUT_WAIT_MS = 2000;

const POSIX = process.platform !== "win32";
export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Writes to this process's stderr and ignores write errors (a closed stderr must not end the run), as Console does. */
function toStderr(chunk: Buffer): void {
  try {
    process.stderr.write(chunk, e => {
      if (e && process.stderr.listenerCount("error") === 0) process.stderr.once("error", () => {});
    });
  } catch {
    // The stream is gone.
  }
}

type Outcome =
  | { kind: "exited"; code: number | null; signal: NodeJS.Signals | null }
  | { kind: "timeout" } | { kind: "interrupted"; reason: string } | { kind: "protocol" } | { kind: "spawn_failed"; error: string };

interface Worker {
  pid: number | undefined;
  /** First of: exit, wall clock, the abort signal, a message from the worker. */
  outcome: Promise<Outcome>;
  /** Resolves when the worker has exited. */
  exit: Promise<void>;
  /** Resolves when the worker has exited and its stdout and stderr have ended. */
  closed: Promise<void>;
  hasExited(): boolean;
  /** Stops listening and drops every reference that would keep this process alive, whether or not the worker has exited. */
  dispose(): void;
}

function startWorker(script: string, job: WorkerJob, limits: ReportLimits, env: Record<string, string>, output: (chunk: Buffer) => void, signal: AbortSignal | undefined): Worker {
  const child: ChildProcess = fork(script, [], {
    execArgv: ["--experimental-strip-types", "--no-warnings", `--max-old-space-size=${limits.heapMiB}`],
    env,
    // Pipes, drained below, never the parent's own stdout or stderr (M§8.2).
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    serialization: "json",
    // POSIX: its own process group, so the whole tree can be killed; Ctrl-C reaches the parent only.
    detached: POSIX,
    windowsHide: true,
  });
  child.stdout?.on("data", output);
  child.stderr?.on("data", output);
  let exited = false;
  let settle!: (o: Outcome) => void;
  const outcome = new Promise<Outcome>(r => { settle = r; });
  const exit = new Promise<void>(r => {
    child.once("exit", (code, sig) => {
      exited = true;
      settle({ kind: "exited", code, signal: sig });
      r();
    });
  });
  const closed = new Promise<void>(r => child.once("close", () => r()));
  child.on("error", e => {
    if (child.pid === undefined) {
      exited = true;
      settle({ kind: "spawn_failed", error: e.message });
    }
  });
  child.on("message", () => settle({ kind: "protocol" }));
  const timer = setTimeout(() => settle({ kind: "timeout" }), limits.timeoutMs);
  const onAbort = () => settle({ kind: "interrupted", reason: String(signal!.reason) });
  signal?.addEventListener("abort", onAbort, { once: true });
  if (child.pid !== undefined) child.send(job, e => { if (e) settle({ kind: "protocol" }); });
  return {
    pid: child.pid,
    outcome,
    exit: child.pid === undefined ? Promise.resolve() : exit,
    closed: child.pid === undefined ? Promise.resolve() : closed,
    hasExited: () => exited,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (child.connected) child.disconnect();
      // A worker that survived the kill would otherwise keep this process alive as long as it
      // lives (F026). disconnect() alone is not enough: the worker may be unable to react.
      // The pipes stay open and drained while this process lives, so a surviving worker
      // never blocks on a full pipe, but they don't keep it alive either.
      child.unref();
      for (const stream of [child.stdout, child.stderr]) (stream as { unref?: () => void } | null)?.unref?.();
    },
  };
}

/**
 * Kills the worker's whole process tree. Doesn't wait for the worker's exit. The taskkill
 * process is unreferenced, so one that never returns can't keep this process alive either.
 */
export async function killTree(pid: number): Promise<void> {
  if (POSIX) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
    return;
  }
  const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  await new Promise<void>(r => {
    const kill = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    kill.once("error", () => r());
    kill.once("exit", () => r());
    kill.unref();
  });
}

/** Whether `p` settles within `ms`. */
export function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>(r => { timer = setTimeout(() => r(false), ms); });
  return Promise.race([p.then(() => true), expired]).finally(() => clearTimeout(timer));
}

function describeOutcome(o: Outcome, limits: ReportLimits): string {
  switch (o.kind) {
    case "timeout": return `the wall-clock limit of ${limits.timeoutMs / 1000} s was reached; killing the worker`;
    case "interrupted": return `interrupted (${o.reason}); killing the worker`;
    case "protocol": return "the worker broke the protocol (it sent a message); killing it";
    case "spawn_failed": return `the worker could not be started: ${o.error}`;
    case "exited": return o.signal
      ? `the worker was killed by ${o.signal}`
      : `the worker exited with code ${o.code} (a crash: for example the ${limits.heapMiB} MiB heap limit)`;
  }
}

/** Runs one worker and returns the envelope it produced, or why there is none. */
export async function produceEnvelope(request: ProduceRequest, options: ProduceOptions = {}): Promise<Production> {
  const callerLog = options.log ?? (line => console.error(line));
  // A log that throws must not skip stopping the worker below.
  const log = (line: string) => {
    try {
      callerLog(line);
    } catch {
      // Nothing better to do with the message.
    }
  };
  const { url, key, generation, workDir, limits, maxStoredBytes } = request;
  let worker: Worker | null = null;
  let result: { ok: true; envelope: StoredReport; bytes: Buffer; durationMs: number } | { ok: false; message: string };
  const fail = (message: string) => {
    log(`generation failed: ${message}`);
    return { ok: false as const, message };
  };
  try {
    result = await (async () => {
      const { serverUrl } = parseRepositoryUrl(url);
      const env = workerEnvironment(process.env, options.workerEnv);
      if (options.signal?.aborted) return fail(`interrupted (${String(options.signal.reason)}) before the worker started`);
      const job: WorkerJob = {
        url, repositoryId: key.repositoryId, revision: key.revision, workDir,
        maxHandledFiles: limits.maxHandledFiles, maxFileBytes: limits.maxFileBytes, maxStoredBytes,
      };
      const started = performance.now();
      worker = startWorker(options.workerScript ?? fileURLToPath(new URL("./worker.ts", import.meta.url)), job, limits, env,
        options.workerOutput ?? toStderr, options.signal);
      log(`worker pid ${worker.pid ?? "(none)"}; work directory ${workDir}`);
      if (worker.pid !== undefined) await options.onWorkerStart?.(worker.pid);
      const outcome = await worker.outcome;
      const durationMs = Math.round(performance.now() - started);

      // Only an exit 0 with a report goes on.
      if (outcome.kind !== "exited" || outcome.signal !== null || (outcome.code !== 0 && outcome.code !== 1)) {
        return fail(describeOutcome(outcome, limits));
      }
      if (outcome.code === 1) {
        const failure = readBounded(join(workDir, FAILURE_FILE), 4096);
        let failureCode: string | null = null;
        if (failure.kind === "ok") {
          try {
            const c = (JSON.parse(failure.bytes.toString("utf8")) as { code?: unknown }).code;
            if (typeof c === "string" && Object.hasOwn(WORKER_FAILURES, c)) failureCode = c;
          } catch { /* reported below */ }
        }
        return fail(failureCode
          ? `${failureCode}: ${WORKER_FAILURES[failureCode as keyof typeof WORKER_FAILURES]}`
          : "the worker exited with code 1 without a readable failure code");
      }
      const read = readBounded(join(workDir, REPORT_FILE), maxStoredBytes);
      if (read.kind !== "ok") return fail(`the worker's report is ${read.kind === "missing" ? "missing" : `unusable (${read.reason})`}`);
      let workerReport: unknown;
      try {
        workerReport = JSON.parse(read.bytes.toString("utf8"));
      } catch {
        return fail("the worker's report is not valid JSON");
      }

      // Validate as the API would, plus the key.
      const checked = validateCommitReport(workerReport, key);
      if (!checked.ok) return fail(`the worker's report is invalid (${checked.reason}: ${checked.detail})`);
      if (checked.malformed.length) return fail(`malformed handler output for ${checked.malformed.length} file(s): ${checked.malformed.slice(0, 5).join(", ")}`);

      // Diagnostic rules, then the forbidden-string check on the whole envelope.
      const report = storedCommitReport(workerReport as CommitReport);
      const client = typeof report.source.client === "string" && report.source.client.length <= 64 ? report.source.client : "unknown";
      const envelope: StoredReport = {
        schema: STORED_REPORT_SCHEMA, key, generation,
        processor: { version: PROCESSOR_VERSION, handlers: HANDLERS.map(h => h.id), client },
        limits, generatedAt: Date.now(), durationMs, report,
      };
      const final = validateStoredReport(envelope, key);
      if (!final.ok || final.malformed.length) {
        return fail(`the stored report would be invalid (${final.ok ? "malformed output" : `${final.reason}: ${final.detail}`})`);
      }
      const forbidden = forbiddenStrings({ url, serverUrl, directories: [workDir, ...(request.privateDirectories ?? []), homedir(), tmpdir()] });
      if (findForbidden(envelope, forbidden) !== null) return fail("the report contains a server URL or a local directory; nothing was published");
      const bytes = Buffer.from(JSON.stringify(envelope), "utf8");
      if (bytes.length > maxStoredBytes) return fail(`the stored report would be ${bytes.length} bytes, more than ${maxStoredBytes}`);
      return { ok: true as const, envelope, bytes, durationMs };
    })();
  } catch (e) {
    result = fail(errorText(e));
  }

  // Stop the worker and wait for its exit. The kill is not trusted to succeed, or even to return: one wait covers both.
  const w = worker as Worker | null;
  if (!w) return { ...result, worker: { state: "none" } };
  let state: WorkerState = { state: "exited" };
  if (!w.hasExited() && w.pid !== undefined) {
    const killWaitMs = options.killWaitMs ?? DEFAULT_KILL_WAIT_MS;
    const kill = options.killTree ?? killTree;
    const killed = (async () => kill(w.pid!))().catch(e => log(`killing the worker (pid ${w.pid}) failed: ${errorText(e)}`));
    await settlesWithin(Promise.all([killed, w.exit]), killWaitMs);
    if (!w.hasExited()) state = { state: "survived", pid: w.pid, killWaitMs };
  } else if (POSIX && w.pid !== undefined) {
    await killTree(w.pid); // anything left in the worker's process group
  }
  // The worker's last output before anything the caller prints next.
  if (state.state === "exited") await settlesWithin(w.closed, OUTPUT_WAIT_MS);
  w.dispose();
  return { ...result, worker: state };
}
