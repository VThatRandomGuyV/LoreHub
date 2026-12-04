/**
 * The report generator's parent process: `lorehub-lore report --store`
 * (docs/design/semantic-diff-integration.md, section 5).
 *
 * The parent never loads the Lore SDK and never parses asset bytes. It checks the store,
 * takes the per-key lock before any Lore call, owns the work directory, runs one worker
 * process, and publishes only what it has read boundedly, validated and checked for
 * operational text.
 *
 * Termination (section 5.3): on the wall-clock limit, SIGINT/SIGTERM, or a message from the
 * worker, the worker's whole process tree is killed (Windows: taskkill /T /F; POSIX: the
 * worker leads its own process group and the group gets SIGKILL). The parent then waits for
 * the worker's exit. Only after the worker has exited is the work directory removed and the
 * lock released. If the worker does not exit within the wait, the parent keeps the lock
 * and the work directory (fail closed: the worker may still own them), prints both, and
 * exits 4; the operator removes them after checking that the worker process is gone. It also
 * lets go of the worker's handles, because a child process that Node still references would
 * keep this process from exiting.
 *
 * Publication (section 5.2 step 12): the rename is the point of no return. Nothing after it
 * may report that generation failed or that nothing was published; a later problem is
 * reported as its own message and exit 4.
 */
import { fork, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, statfsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommitReport } from "@lorehub/core";
import { parseRepositoryUrl, serverKey } from "@lorehub/lore-client/server-url";
import {
  KeyLock, LOCKS_DIR, LockHeldError, MAX_STORED_BYTES, PROCESSOR_VERSION, ReportExistsError, ReportStore, STORED_REPORT_SCHEMA, StoreError, WORK_DIR,
  isReportKey, keyDirSegments, publishReport, readBounded, validateCommitReport, validateStoredReport,
  type LockEnvironment, type PublishOptions, type ReportKey, type ReportLimits, type StoredReport,
} from "@lorehub/report-store";
import { HANDLERS } from "./handlers.ts";
import { FAILURE_FILE, REPORT_FILE, WORKER_FAILURES, type WorkerJob } from "./protocol.ts";
import { findForbidden, forbiddenStrings, storedCommitReport } from "./sanitize.ts";

/**
 * 4, cleanupIncomplete: the run ended (published or not) but something needs the operator: a
 * leftover lock or work directory, or a published report whose directory sync failed. The
 * stdout line "published …" is printed exactly when the report was published.
 */
export const EXIT = { published: 0, failed: 1, usage: 2, refused: 3, cleanupIncomplete: 4 } as const;

export const DEFAULT_MAX_STORED_BYTES = MAX_STORED_BYTES;
export const DEFAULT_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;

export interface GenerateRequest {
  /** lore://host:port/<repository> */
  url: string;
  repositoryId: string;
  revision: string;
  /** The reports directory. */
  store: string;
  replace: boolean;
  limits: ReportLimits;
}

/** Defaults are the production values; tests change them. */
export interface GenerateOptions {
  /** The worker entry. Default: worker.ts next to this file. */
  workerScript?: string;
  /** Operator messages (stderr). */
  log?: (line: string) => void;
  /** The one result line on success (stdout). */
  out?: (line: string) => void;
  /** How long to wait for the worker to exit after killing it. Default 30 s. */
  killWaitMs?: number;
  /** Largest worker report and stored file. Default 16 MiB. */
  maxStoredBytes?: number;
  /** Refuse to start with less free disk than this. Default 2 GiB. */
  minFreeBytes?: number;
  /** fs.rm retries when removing the work directory (linear backoff, 100 ms more each time). Default 10 (about 5.5 s). */
  cleanupRetries?: number;
  lockEnvironment?: LockEnvironment;
  /** Kills the worker's process tree. Default: taskkill /T /F, or SIGKILL to its process group. Tests replace it to model a worker that won't die. */
  killTree?: (pid: number) => Promise<void>;
  /** Passed on to publishReport (tests make the sync after the rename fail). */
  syncDirectory?: PublishOptions["syncDirectory"];
  /** Called once the worker runs (tests use it to act during a run). */
  onWorkerStart?: (info: { pid: number; workDir: string; lockPath: string; reportPath: string }) => void | Promise<void>;
}

const POSIX = process.platform !== "win32";
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

type Outcome =
  | { kind: "exited"; code: number | null; signal: NodeJS.Signals | null }
  | { kind: "timeout" } | { kind: "interrupted"; signal: string } | { kind: "protocol" } | { kind: "spawn_failed"; error: string };

interface Worker {
  pid: number | undefined;
  /** First of: exit, wall clock, signal to the parent, a message from the worker. */
  outcome: Promise<Outcome>;
  /** Resolves when the worker has exited. */
  exit: Promise<void>;
  hasExited(): boolean;
  /** Stops listening and drops every reference that would keep this process alive, whether or not the worker has exited. */
  dispose(): void;
}

function startWorker(script: string, job: WorkerJob, limits: ReportLimits): Worker {
  const child: ChildProcess = fork(script, [], {
    execArgv: ["--experimental-strip-types", "--no-warnings", `--max-old-space-size=${limits.heapMiB}`],
    // The worker's stdout (the SDK may write there) goes to the operator's stderr, unbuffered by the parent.
    stdio: ["ignore", 2, "inherit", "ipc"],
    serialization: "json",
    // POSIX: its own process group, so the whole tree can be killed; Ctrl-C reaches the parent only.
    detached: POSIX,
    windowsHide: true,
  });
  let exited = false;
  let settle!: (o: Outcome) => void;
  const outcome = new Promise<Outcome>(r => { settle = r; });
  const exit = new Promise<void>(r => {
    child.once("exit", (code, signal) => {
      exited = true;
      settle({ kind: "exited", code, signal });
      r();
    });
  });
  child.on("error", e => {
    if (child.pid === undefined) {
      exited = true;
      settle({ kind: "spawn_failed", error: e.message });
    }
  });
  child.on("message", () => settle({ kind: "protocol" }));
  const timer = setTimeout(() => settle({ kind: "timeout" }), limits.timeoutMs);
  const onSignal = (signal: string) => settle({ kind: "interrupted", signal });
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  if (child.pid !== undefined) child.send(job, e => { if (e) settle({ kind: "protocol" }); });
  return {
    pid: child.pid,
    outcome,
    exit: child.pid === undefined ? Promise.resolve() : exit,
    hasExited: () => exited,
    dispose() {
      clearTimeout(timer);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      if (child.connected) child.disconnect();
      // A worker that survived the kill would otherwise keep this process alive as long as it
      // lives (F026). disconnect() alone is not enough: the worker may be unable to react.
      child.unref();
    },
  };
}

/**
 * Kills the worker's whole process tree. Doesn't wait for the worker's exit. The taskkill
 * process is unreferenced, so one that never returns can't keep this process alive either.
 */
async function killTree(pid: number): Promise<void> {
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

/** Whether `exit` settles within `ms`. */
function exitsWithin(exit: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<boolean>(r => { timer = setTimeout(() => r(false), ms); });
  return Promise.race([exit.then(() => true), expired]).finally(() => clearTimeout(timer));
}

function describeOutcome(o: Outcome, limits: ReportLimits): string {
  switch (o.kind) {
    case "timeout": return `the wall-clock limit of ${limits.timeoutMs / 1000} s was reached; killing the worker`;
    case "interrupted": return `interrupted (${o.signal}); killing the worker`;
    case "protocol": return "the worker broke the protocol (it sent a message); killing it";
    case "spawn_failed": return `the worker could not be started: ${o.error}`;
    case "exited": return o.signal
      ? `the worker was killed by ${o.signal}`
      : `the worker exited with code ${o.code} (a crash: for example the ${limits.heapMiB} MiB heap limit)`;
  }
}

/** Runs one generation. Returns the exit code (EXIT). */
export async function generateReport(request: GenerateRequest, options: GenerateOptions = {}): Promise<number> {
  const log = options.log ?? (line => console.error(line));
  const out = options.out ?? (line => console.log(line));
  const maxStoredBytes = options.maxStoredBytes ?? DEFAULT_MAX_STORED_BYTES;
  const { serverUrl } = parseRepositoryUrl(request.url);
  const key: ReportKey = { server: serverKey(serverUrl), repositoryId: request.repositoryId, revision: request.revision, processorVersion: PROCESSOR_VERSION };

  if (!isReportKey(key)) {
    log("not a valid report key: the repository id must be 32 and the revision 64 lower-case hex characters");
    return EXIT.usage;
  }

  // 1. The store: trusted, no links on any path we use; leftovers reported; enough free disk.
  let store: ReportStore;
  let workRoot: string;
  try {
    store = ReportStore.open(request.store, { create: true });
    store.checkExisting([LOCKS_DIR]);
    store.checkExisting(keyDirSegments(key));
    workRoot = store.ensureDir([WORK_DIR]);
    const leftovers = readdirSync(workRoot);
    if (leftovers.length) {
      log(`warning: ${leftovers.length} work director${leftovers.length === 1 ? "y" : "ies"} left from earlier runs in ${workRoot}: ${leftovers.join(", ")}. `
        + "They are not removed automatically, because a worker that did not exit may still use them. Delete them once no generator runs.");
    }
    const minFree = options.minFreeBytes ?? DEFAULT_MIN_FREE_BYTES;
    const disk = statfsSync(store.root);
    const free = Number(disk.bavail) * Number(disk.bsize);
    if (free < minFree) {
      log(`refused: ${Math.floor(free / 2 ** 20)} MiB free on the report store's disk, less than the required ${Math.floor(minFree / 2 ** 20)} MiB`);
      return EXIT.refused;
    }
  } catch (e) {
    log(`refused: ${e instanceof StoreError ? `untrusted report store (${e.reason}): ${e.message}` : errorText(e)}`);
    return e instanceof StoreError ? EXIT.refused : EXIT.failed;
  }

  // 2. The lock, before any Lore call.
  const generation = randomBytes(16).toString("hex");
  let lock: KeyLock;
  try {
    lock = KeyLock.acquire(store, key, generation, options.lockEnvironment);
  } catch (e) {
    log(`refused: ${errorText(e)}`);
    return e instanceof LockHeldError ? EXIT.refused : EXIT.failed;
  }

  const workDir = join(workRoot, generation);
  let workDirMade = false;
  let worker: Worker | null = null;
  let keepLock = false;
  let cleanupIncomplete = false;
  /** The report's path, once the rename has happened. */
  let published: string | null = null;
  let code: number = EXIT.failed;
  try {
    code = await (async () => {
      // 3. An existing report without --replace: refused before any heavy work.
      if (!request.replace && store.reportExists(key)) {
        log(`refused: a report already exists (use --replace to replace it): ${store.reportPath(key)}`);
        return EXIT.refused;
      }
      // 4–5. The work directory, then the worker.
      store.ensureDir([WORK_DIR, generation]);
      workDirMade = true;
      const job: WorkerJob = {
        url: request.url, repositoryId: key.repositoryId, revision: key.revision, workDir,
        maxHandledFiles: request.limits.maxHandledFiles, maxFileBytes: request.limits.maxFileBytes, maxStoredBytes,
      };
      const started = performance.now();
      worker = startWorker(options.workerScript ?? fileURLToPath(new URL("./worker.ts", import.meta.url)), job, request.limits);
      log(`worker pid ${worker.pid ?? "(none)"}; work directory ${workDir}`);
      if (worker.pid !== undefined) await options.onWorkerStart?.({ pid: worker.pid, workDir, lockPath: lock.path, reportPath: store.reportPath(key) });
      const outcome = await worker.outcome;
      const durationMs = Math.round(performance.now() - started);

      // 9. Only an exit 0 with a report goes on.
      if (outcome.kind !== "exited" || outcome.signal !== null || (outcome.code !== 0 && outcome.code !== 1)) {
        log(`generation failed: ${describeOutcome(outcome, request.limits)}`);
        return EXIT.failed;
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
        log(failureCode
          ? `generation failed: ${failureCode}: ${WORKER_FAILURES[failureCode as keyof typeof WORKER_FAILURES]}`
          : "generation failed: the worker exited with code 1 without a readable failure code");
        return EXIT.failed;
      }
      const read = readBounded(join(workDir, REPORT_FILE), maxStoredBytes);
      if (read.kind !== "ok") {
        log(`generation failed: the worker's report is ${read.kind === "missing" ? "missing" : `unusable (${read.reason})`}`);
        return EXIT.failed;
      }
      let workerReport: unknown;
      try {
        workerReport = JSON.parse(read.bytes.toString("utf8"));
      } catch {
        log("generation failed: the worker's report is not valid JSON");
        return EXIT.failed;
      }

      // 10. Validate as the API would, plus the key.
      const checked = validateCommitReport(workerReport, key);
      if (!checked.ok) {
        log(`generation failed: the worker's report is invalid (${checked.reason}: ${checked.detail})`);
        return EXIT.failed;
      }
      if (checked.malformed.length) {
        log(`generation failed: malformed handler output for ${checked.malformed.length} file(s): ${checked.malformed.slice(0, 5).join(", ")}`);
        return EXIT.failed;
      }

      // 11. Diagnostic rules, then the forbidden-string check on the whole envelope.
      const report = storedCommitReport(workerReport as CommitReport);
      const client = typeof report.source.client === "string" && report.source.client.length <= 64 ? report.source.client : "unknown";
      const envelope: StoredReport = {
        schema: STORED_REPORT_SCHEMA, key, generation,
        processor: { version: PROCESSOR_VERSION, handlers: HANDLERS.map(h => h.id), client },
        limits: request.limits, generatedAt: Date.now(), durationMs, report,
      };
      const final = validateStoredReport(envelope, key);
      if (!final.ok || final.malformed.length) {
        log(`generation failed: the stored report would be invalid (${final.ok ? "malformed output" : `${final.reason}: ${final.detail}`})`);
        return EXIT.failed;
      }
      const forbidden = forbiddenStrings({
        url: request.url, serverUrl,
        directories: [workDir, store.root, resolve(request.store), homedir(), tmpdir()],
      });
      const hit = findForbidden(envelope, forbidden);
      if (hit !== null) {
        log("generation failed: the report contains a server URL or a local directory; nothing was published");
        return EXIT.failed;
      }
      const bytes = Buffer.from(JSON.stringify(envelope), "utf8");
      if (bytes.length > maxStoredBytes) {
        log(`generation failed: the stored report would be ${bytes.length} bytes, more than ${maxStoredBytes}`);
        return EXIT.failed;
      }

      // 12. Publish, still holding the lock.
      if (!lock.isHeld()) {
        log(`generation failed: the lock file no longer holds this run's generation ${generation}; nothing was published: ${lock.path}`);
        return EXIT.failed;
      }
      const result = await publishReport(store, key, generation, bytes, {
        replace: request.replace, ...(options.syncDirectory && { syncDirectory: options.syncDirectory }),
      });
      published = result.path;
      const counts = new Map<string, number>();
      for (const f of report.files) counts.set(f.processing.status, (counts.get(f.processing.status) ?? 0) + 1);
      out(`published ${result.path} (generation ${generation}, status ${report.status}, ${report.files.length} files: `
        + `${[...counts].map(([s, n]) => `${n} ${s}`).join(", ") || "none"}, ${durationMs} ms)`);
      if (!result.directorySync.ok) {
        log("warning: the report was published, and any older report was replaced, but syncing its directory to disk failed "
          + `(${result.directorySync.error}). Readers see the new report now; a power loss or system crash could still undo it. `
          + `Check the disk, then run again with --replace: ${result.path}`);
        return EXIT.cleanupIncomplete;
      }
      return EXIT.published;
    })();
  } catch (e) {
    if (published !== null) {
      // After the rename, so never a failed generation (F029).
      log(`warning: the report was published, but a later step failed (${errorText(e)}): ${published}`);
      code = EXIT.cleanupIncomplete;
    } else if (e instanceof ReportExistsError) {
      log(`refused: a report appeared during the run; it was not replaced (use --replace): ${e.path}`);
      code = EXIT.refused;
    } else if (e instanceof StoreError) {
      log(`refused: untrusted report store (${e.reason}): ${e.message}`);
      code = EXIT.refused;
    } else {
      log(`generation failed: ${errorText(e)}`);
      code = EXIT.failed;
    }
  } finally {
    // 13. Stop the worker, wait for its exit, then clean up; release the lock only after.
    const w = worker as Worker | null;
    if (w) {
      if (!w.hasExited() && w.pid !== undefined) {
        // The kill is not trusted to succeed, or even to return: one wait covers both.
        const killWait = options.killWaitMs ?? 30_000;
        const killed = (options.killTree ?? killTree)(w.pid).catch(e => log(`killing the worker (pid ${w.pid}) failed: ${errorText(e)}`));
        await exitsWithin(Promise.all([killed, w.exit]), killWait);
        if (!w.hasExited()) {
          keepLock = true;
          log(`the worker (pid ${w.pid}) did not exit within ${killWait / 1000} s of being killed. `
            + `The lock and the work directory are kept, because it may still use them. Once that process is gone, delete:\n  ${lock.path}\n  ${workDir}`);
        }
      } else if (POSIX && w.pid !== undefined) {
        await killTree(w.pid); // anything left in the worker's process group
      }
      w.dispose();
    }
    if (workDirMade && !keepLock) {
      try {
        await rm(workDir, { recursive: true, force: true, maxRetries: options.cleanupRetries ?? 10, retryDelay: 100 });
      } catch (e) {
        cleanupIncomplete = true;
        log(`cleanup incomplete: the work directory could not be removed (${(e as NodeJS.ErrnoException).code ?? "error"}); delete it by hand: ${workDir}`);
      }
    }
    if (!keepLock) {
      try {
        lock.release();
      } catch (e) {
        cleanupIncomplete = true;
        log(`cleanup incomplete: the lock could not be removed (${(e as NodeJS.ErrnoException).code ?? "error"}); delete it by hand: ${lock.path}`);
      }
    }
  }
  return keepLock || cleanupIncomplete ? EXIT.cleanupIncomplete : code;
}
