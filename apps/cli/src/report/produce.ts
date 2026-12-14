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
 * - stdout and stderr: pipes, which the producer always drains. The worker never gets the
 *   parent's stderr: on Windows a process that loaded the Lore SDK exits 127 when its stderr
 *   is the null device (measurements, M§8.2). By default that output is passed on to this
 *   process's stderr only when it is a terminal or a regular file, at most 32 KiB per run and
 *   only while earlier output isn't still waiting. When stderr is a pipe, a socket, the null
 *   device or anything else, none of it is passed on, because nothing guarantees how much a
 *   pipe or socket takes unread. Whatever isn't passed on is dropped and counted in one line
 *   of the operator log (F039). Worker output therefore never adds to a stderr that can fill up.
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
import { fstatSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isatty } from "node:tty";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommitReport } from "@lorehub/core";
import { redactSecret, SecretRedactor } from "@lorehub/lore-client/credentials";
import { parseRepositoryUrl } from "@lorehub/lore-client/server-url";
import {
  PROCESSOR_VERSION, STORED_REPORT_SCHEMA, readBounded, validateCommitReport, validateStoredReport,
  type ReportKey, type ReportLimits, type StoredReport,
} from "@lorehub/report-store";
import { HANDLERS } from "./handlers.ts";
import { FAILURE_FILE, REPORT_FILE, WORKER_FAILURES, type WorkerFailureCode, type WorkerJob } from "./protocol.ts";
import { findForbidden, forbiddenStrings, storedCommitReport } from "./sanitize.ts";
import { attachGraphViews } from "./graph-section.ts";
import { attachRecords, leftOutLine } from "./records-section.ts";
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
  /**
   * The job's download budget (PD-10; core `maxDownloadBytes`). Not part of the envelope's
   * `limits`: files over it are coded `download_limit`. Unset: no budget.
   */
  maxDownloadBytes?: number;
  /** Local directories that must not appear in the envelope, besides the work directory and the home and temp directories (a report store, for example). */
  privateDirectories?: string[];
  /**
   * Strings that must not appear in the envelope, used as given (a supervising API's own forbidden
   * list, so that a view the API's publisher would refuse is withheld here first). Default: none.
   */
  forbiddenStrings?: string[];
  /**
   * Whether optional Blueprint graph views may be added (docs/design/blueprint-graph-visualization.md,
   * section 5.4). false: the semantic envelope only, as before views existed. Default true.
   */
  graphViews?: boolean;
}

/** Defaults are the production values; tests change them. */
export interface ProduceOptions {
  /** The worker entry. Default: worker.ts next to this file. */
  workerScript?: string;
  /**
   * Operator messages: the producer's own few lines per run (none of them worker output). It
   * is called synchronously; a throw is ignored. Default: console.error, which, as for any
   * program, waits on a stderr that is full and never read.
   */
  log?: (line: string) => void;
  /**
   * Receives the worker's stdout and stderr as they arrive, at most `maxWorkerOutputBytes` in
   * all. Trusted and synchronous: it is called from the pipes' data listener and must return
   * promptly. The producer limits how many bytes it is given, not how long a call takes, so a
   * sink that blocks (a synchronous write to a pipe nobody reads, say) holds up the producer,
   * its wall clock included. It must copy a chunk it keeps. Returning false means the chunk
   * was not taken (counted as not shown). It is called only until the producer returns.
   * A throw stops forwarding. Before the run's outcome is settled, the throw ends the run as a
   * failure. Afterwards, for example while the producer waits for the worker's last output
   * after its exit, the throw is logged and the result stands.
   * Default: this process's stderr if it is a terminal or a regular file (skipped while
   * earlier output is still waiting to be written); otherwise nothing is passed on.
   */
  workerOutput?: (chunk: Buffer) => boolean | void;
  /** The most worker output passed to `workerOutput` in one run; the rest is read and dropped. Default 32 KiB. */
  maxWorkerOutputBytes?: number;
  /**
   * The Lore access token the worker sends with its SDK calls (docs/operations.md). Given to the
   * worker in its IPC job message only: never in its environment, arguments or files. Default: none.
   */
  loreAccessToken?: string;
  /** Variables set in the worker's environment besides the allow-list (never NODE_OPTIONS). Default: none. */
  workerEnv?: Readonly<Record<string, string>>;
  /** How long to wait for the worker to exit after killing it. Default 30 s. */
  killWaitMs?: number;
  /** Kills the worker's process tree. Default: taskkill /T /F, or SIGKILL to its process group. Tests replace it to model a worker that won't die. */
  killTree?: (pid: number) => Promise<void>;
  /** Aborting it ends the run like the wall-clock limit; its reason (a string, such as "SIGINT") is printed. */
  signal?: AbortSignal;
  /**
   * Called once the worker runs, beside it. Trusted: it must not block the event loop
   * (synchronous work delays the wall clock and the abort signal with everything else), and
   * after the producer returns it must not use the pid, the work directory or anything else
   * of the run, nor keep handles open for it. The caller may remove the work directory then,
   * and an exited worker's pid can be reused. Its promise is not waited for past the end of
   * the run: the wall clock, the abort signal and the worker's exit take effect whether or not
   * it has settled. A throw or rejection before the run's outcome is settled ends the run as a
   * failure; a later one is ignored (never left unhandled) and does not change the result.
   */
  onWorkerStart?: (pid: number) => void | Promise<void>;
}

/** What became of the worker. */
export type WorkerState =
  /** None was started. */
  | { state: "none" }
  | { state: "exited" }
  /** It did not exit within `killWaitMs` of being killed: it may still use the work directory. */
  | { state: "survived"; pid: number; killWaitMs: number };

/**
 * Why there is no envelope, as a code (stage 4b: a runner reports it through its `failure` call;
 * the CLI prints only the message). Every code but `interrupted` is a runner failure code of
 * `@lorehub/jobs` (section 8.1). `interrupted`: the caller's abort signal ended the run, so the
 * caller decides (a runner that was cancelled, lost its lease or is stopping reports nothing).
 */
export type ProductionFailureCode = WorkerFailureCode | "timeout" | "worker_crashed" | "invalid_report" | "forbidden_content" | "interrupted";

export type Production = (
  | { ok: true; envelope: StoredReport; bytes: Buffer; durationMs: number }
  /** `message` has already been logged as "generation failed: <message>". */
  | { ok: false; message: string; code: ProductionFailureCode }
) & { worker: WorkerState };

export const DEFAULT_KILL_WAIT_MS = 30_000;
/**
 * The most worker output forwarded in one run (F039), to a terminal, a regular file or the
 * caller's sink. It bounds volume only. It is not what keeps a full stderr from holding up the
 * parent: writing to a pipe nobody reads blocks a Windows process (its stdio pipe writes are
 * synchronous) and keeps a POSIX one from exiting (queued writes), whatever the pipe's size,
 * so by default worker output never goes to a pipe or socket at all.
 */
export const DEFAULT_MAX_WORKER_OUTPUT_BYTES = 32 * 1024;
/** How long to wait, after the worker's exit, for the rest of its output (a process it started may hold the pipes). */
const OUTPUT_WAIT_MS = 2000;

const POSIX = process.platform !== "win32";
export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Writes to this process's stderr and ignores write errors (a closed stderr must not end the
 * run), as Console does. Backpressure: while earlier output is still waiting to be written
 * (an asynchronous stream whose reader is slow), the chunk is not written (false), so
 * nothing piles up in this process.
 */
function toStderr(chunk: Buffer): boolean {
  if (process.stderr.writableLength > 0) return false;
  try {
    process.stderr.write(chunk, e => {
      if (e && process.stderr.listenerCount("error") === 0) process.stderr.once("error", () => {});
    });
  } catch {
    // The stream is gone.
  }
  return true;
}

/**
 * What this process's stderr is, by its file type bits (on Windows isFIFO() is false even for a
 * pipe). It doesn't touch process.stderr: on Windows, creating that stream queries the pipe,
 * and the query waits as long as another process sharing the pipe is blocked writing to it.
 */
export function stderrKind(): "terminal" | "file" | "pipe" | "socket" | "device" | "unknown" {
  try {
    if (isatty(2)) return "terminal";
    const type = fstatSync(2).mode & 0o170000;
    return ({ 0o100000: "file", 0o010000: "pipe", 0o140000: "socket", 0o020000: "device" } as const)[type] ?? "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * The default worker-output policy (F039): forward to stderr only where a write can't wait on
 * a reader. A terminal (whose output the operator can pause, as with any program's) and a
 * regular file take it. A pipe or socket may be full or never read, whatever its size. The null
 * device discards it anyway, and anything else is unknown, so none of these get it.
 */
function defaultWorkerOutput(): { write: OutputSink["write"]; refused: string | null } {
  const kind = stderrKind();
  if (kind === "terminal" || kind === "file") return { write: toStderr, refused: null };
  return { write: null, refused: kind === "device" ? "the null device or another device" : kind === "unknown" ? "of an unknown type" : `a ${kind}` };
}

type Outcome =
  | { kind: "exited"; code: number | null; signal: NodeJS.Signals | null }
  | { kind: "timeout" } | { kind: "interrupted"; reason: string } | { kind: "protocol" } | { kind: "spawn_failed"; error: string }
  | { kind: "output_failed"; error: string };

interface Worker {
  pid: number | undefined;
  /** First of: exit, wall clock, the abort signal, a message from the worker. */
  outcome: Promise<Outcome>;
  /** Resolves when the worker has exited. */
  exit: Promise<void>;
  /** Resolves when the worker has exited and its stdout and stderr have ended. */
  closed: Promise<void>;
  hasExited(): boolean;
  /** Worker output bytes passed on and not passed on so far, and a sink failure after the outcome was settled. */
  output(): { shown: number; dropped: number; lateFailure: string | null };
  /**
   * Stops listening and drops every reference that would keep this process alive, whether or
   * not the worker has exited. The output sink is never called again; anything the worker
   * still writes is read and dropped.
   */
  dispose(): void;
}

/** `write: null`: nothing is passed on; all of it is read and dropped. */
interface OutputSink { write: ((chunk: Buffer) => boolean | void) | null; maxBytes: number }

/**
 * `secret`: the Lore access token. Each output stream passes through its own SecretRedactor
 * before the sink sees it (F073), so the token is replaced even when the pipe splits it between
 * chunks; a stream's held-back tail is passed on when that stream ends.
 */
function startWorker(script: string, job: WorkerJob, limits: ReportLimits, env: Record<string, string>, sink: OutputSink, signal: AbortSignal | undefined, secret?: string): Worker {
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
  let exited = false;
  let resolve!: (o: Outcome) => void;
  const outcome = new Promise<Outcome>(r => { resolve = r; });
  let settled = false;
  /** The first call decides the outcome; later ones change nothing. */
  const settle = (o: Outcome) => {
    if (settled) return;
    settled = true;
    resolve(o);
  };
  // Worker output (F039, F040): the pipes are always read, so the worker never blocks on them;
  // at most sink.maxBytes are passed on (none without a sink), only while the sink takes them
  // and only until dispose. A sink's throw never escapes this listener; it is not called again.
  const write = sink.write;
  let shown = 0, dropped = 0, forwarding = write !== null;
  let lateFailure: string | null = null;
  /** Whether what the sink has taken ends a line (so the caller's next line starts on its own). */
  let endsLine = true;
  const onOutput = (chunk: Buffer) => {
    if (!forwarding) {
      dropped += chunk.length;
      return;
    }
    const room = sink.maxBytes - shown;
    const part = room <= 0 ? null : chunk.length > room ? chunk.subarray(0, room) : chunk;
    if (part === null) {
      dropped += chunk.length;
      return;
    }
    let taken: boolean;
    try {
      taken = write!(part) !== false;
    } catch (e) {
      forwarding = false;
      dropped += chunk.length;
      // Before the outcome is settled the run fails; after it (the worker's last output after
      // its exit, say) the result stands and the failure is only reported.
      if (settled) lateFailure = errorText(e);
      else settle({ kind: "output_failed", error: errorText(e) });
      return;
    }
    if (taken) {
      shown += part.length;
      endsLine = part[part.length - 1] === 0x0a;
    }
    dropped += chunk.length - (taken ? part.length : 0);
  };
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    if (secret === undefined) {
      stream.on("data", onOutput);
      continue;
    }
    const redactor = new SecretRedactor(secret);
    stream.on("data", (chunk: Buffer) => {
      const part = redactor.push(chunk);
      if (part.length) onOutput(part);
    });
    stream.once("end", () => {
      const rest = redactor.end();
      if (rest.length) onOutput(rest);
    });
  }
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
    output: () => ({ shown, dropped, lateFailure }),
    dispose() {
      if (forwarding && !endsLine) {
        try {
          write!(Buffer.from([0x0a]));
        } catch {
          // Only cosmetic.
        }
      }
      forwarding = false;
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

/** The code of a worker outcome that is not "exited 0 or 1". */
function outcomeCode(o: Outcome): ProductionFailureCode {
  switch (o.kind) {
    case "timeout": return "timeout";
    case "interrupted": return "interrupted";
    case "exited": return "worker_crashed";
    case "protocol":
    case "spawn_failed":
    case "output_failed": return "internal_error";
  }
}

function describeOutcome(o: Outcome, limits: ReportLimits): string {
  switch (o.kind) {
    case "timeout": return `the wall-clock limit of ${limits.timeoutMs / 1000} s was reached; killing the worker`;
    case "interrupted": return `interrupted (${o.reason}); killing the worker`;
    case "protocol": return "the worker broke the protocol (it sent a message); killing it";
    case "spawn_failed": return `the worker could not be started: ${o.error}`;
    case "output_failed": return `the worker's output could not be passed on (${o.error}); killing the worker`;
    case "exited": return o.signal
      ? `the worker was killed by ${o.signal}`
      : `the worker exited with code ${o.code} (a crash: for example the ${limits.heapMiB} MiB heap limit)`;
  }
}

/** Runs one worker and returns the envelope it produced, or why there is none. */
export async function produceEnvelope(request: ProduceRequest, options: ProduceOptions = {}): Promise<Production> {
  const callerLog = options.log ?? (line => console.error(line));
  const secret = options.loreAccessToken;
  // A log that throws must not skip stopping the worker below. Every line, and every failure
  // message returned, is without the access token (F073), whatever error text it quotes.
  const log = (line: string) => {
    try {
      callerLog(redactSecret(line, secret));
    } catch {
      // Nothing better to do with the message.
    }
  };
  const { url, key, generation, workDir, limits, maxStoredBytes } = request;
  let worker: Worker | null = null;
  const maxBytes = options.maxWorkerOutputBytes ?? DEFAULT_MAX_WORKER_OUTPUT_BYTES;
  /** Why the default policy passes nothing on, if it doesn't. */
  let stderrRefused: string | null = null;
  let result: { ok: true; envelope: StoredReport; bytes: Buffer; durationMs: number } | { ok: false; message: string; code: ProductionFailureCode };
  const fail = (rawMessage: string, code: ProductionFailureCode) => {
    const message = redactSecret(rawMessage, secret);
    log(`generation failed: ${message}`);
    return { ok: false as const, message, code };
  };
  try {
    result = await (async () => {
      const { serverUrl } = parseRepositoryUrl(url);
      const env = workerEnvironment(process.env, options.workerEnv);
      if (options.signal?.aborted) return fail(`interrupted (${String(options.signal.reason)}) before the worker started`, "interrupted");
      const job: WorkerJob = {
        url, repositoryId: key.repositoryId, revision: key.revision, workDir,
        maxHandledFiles: limits.maxHandledFiles, maxFileBytes: limits.maxFileBytes, maxStoredBytes,
        ...(request.maxDownloadBytes !== undefined && { maxDownloadBytes: request.maxDownloadBytes }),
        ...(options.loreAccessToken !== undefined && { accessToken: options.loreAccessToken }),
        ...(request.graphViews === false && { graphViews: false }),
      };
      const started = performance.now();
      const policy = options.workerOutput ? { write: options.workerOutput, refused: null } : defaultWorkerOutput();
      stderrRefused = policy.refused;
      worker = startWorker(options.workerScript ?? fileURLToPath(new URL("./worker.ts", import.meta.url)), job, limits, env, { write: policy.write, maxBytes }, options.signal, secret);
      log(`worker pid ${worker.pid ?? "(none)"}; work directory ${workDir}`);
      const onWorkerStart = options.onWorkerStart;
      if (worker.pid !== undefined && onWorkerStart) {
        // The hook runs beside the worker; the run's end doesn't wait for it (F040). A failure
        // before the run has ended fails it; a later one is ignored, never left unhandled.
        const pid = worker.pid;
        const hook = (async () => { await onWorkerStart(pid); })().then(() => null, (e: unknown) => ({ error: e }));
        const first = await Promise.race([worker.outcome.then(() => null), hook]);
        if (first !== null) return fail(errorText(first.error), "internal_error");
      }
      const outcome = await worker.outcome;
      const durationMs = Math.round(performance.now() - started);

      // Only an exit 0 with a report goes on.
      if (outcome.kind !== "exited" || outcome.signal !== null || (outcome.code !== 0 && outcome.code !== 1)) {
        return fail(describeOutcome(outcome, limits), outcomeCode(outcome));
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
          : "the worker exited with code 1 without a readable failure code", (failureCode as WorkerFailureCode | null) ?? "internal_error");
      }
      const read = readBounded(join(workDir, REPORT_FILE), maxStoredBytes);
      if (read.kind !== "ok") return fail(`the worker's report is ${read.kind === "missing" ? "missing" : `unusable (${read.reason})`}`, read.kind === "missing" ? "internal_error" : "invalid_report");
      let workerReport: unknown;
      try {
        workerReport = JSON.parse(read.bytes.toString("utf8"));
      } catch {
        return fail("the worker's report is not valid JSON", "invalid_report");
      }

      // Validate as the API would, plus the key.
      const checked = validateCommitReport(workerReport, key);
      if (!checked.ok) return fail(`the worker's report is invalid (${checked.reason}: ${checked.detail})`, "invalid_report");
      if (checked.malformed.length) return fail(`malformed handler output for ${checked.malformed.length} file(s): ${checked.malformed.slice(0, 5).join(", ")}`, "invalid_report");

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
        return fail(`the stored report would be invalid (${final.ok ? "malformed output" : `${final.reason}: ${final.detail}`})`, "invalid_report");
      }
      const forbidden = forbiddenStrings({ url, serverUrl, directories: [workDir, ...(request.privateDirectories ?? []), homedir(), tmpdir()] });
      for (const s of request.forbiddenStrings ?? []) if (s.length > 0) forbidden.push(s);
      if (options.loreAccessToken !== undefined) forbidden.push(options.loreAccessToken); // never published, whatever a handler wrote
      if (findForbidden(envelope, forbidden) !== null) return fail("the report contains a server URL or a local directory; nothing was published", "forbidden_content");
      const bytes = Buffer.from(JSON.stringify(envelope), "utf8");
      if (bytes.length > maxStoredBytes) return fail(`the stored report would be ${bytes.length} bytes, more than ${maxStoredBytes}`, "report_too_large");
      // The semantic envelope (E0) has passed every check above, exactly as before graph views.
      // Optional views are added only if the result passes the same checks again; otherwise E0 stands.
      let e1: { envelope: StoredReport; bytes: Buffer } = { envelope, bytes };
      if (request.graphViews !== false) {
        const withViews = attachGraphViews(envelope, workerReport as CommitReport, maxStoredBytes, forbidden);
        if (withViews.kind === "views") {
          log(`graph views: ${withViews.views} in ${withViews.sections} file(s)`);
          e1 = { envelope: withViews.envelope, bytes: withViews.bytes };
        } else if (withViews.reason !== "no_views") log(`graph views left out (${withViews.reason}); the semantic report is published without them`);
      }
      // Change records last (E2, processor 7): the same way, never displacing E0 or the views.
      const withRecords = attachRecords(e1.envelope, workerReport as CommitReport, maxStoredBytes, forbidden);
      const leftOut = leftOutLine(withRecords.leftOut);
      if (leftOut) log(leftOut);
      if (withRecords.kind === "records") {
        log(`change records: ${withRecords.files} file(s)`);
        return { ok: true as const, envelope: withRecords.envelope, bytes: withRecords.bytes, durationMs };
      }
      if (withRecords.reason !== "no_records") log(`change records left out (${withRecords.reason}); the report is published without them`);
      return { ok: true as const, ...e1, durationMs };
    })();
  } catch (e) {
    result = fail(errorText(e), "internal_error");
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
  const { dropped, lateFailure } = w.output();
  if (lateFailure !== null) log(`the worker's output could not be passed on after the run had ended (${lateFailure}); the rest was dropped`);
  if (dropped > 0) {
    log(stderrRefused !== null
      ? `${dropped} bytes of worker output were not shown (stderr is ${stderrRefused}; worker output is passed on only to a terminal or a file)`
      : `${dropped} bytes of worker output were not shown (more than ${maxBytes} bytes in this run, or the output was not taken)`);
  }
  return { ...result, worker: state };
}
