/**
 * The report generator's parent process: `lorehub-lore report --store`
 * (docs/design/semantic-diff-integration.md, section 5).
 *
 * The parent never loads the Lore SDK and never parses asset bytes. It composes two halves
 * (docs/design/report-processing-pipeline.md, stage 1):
 *
 *   produce  (produce.ts) one worker process in a work directory, its result read
 *            boundedly, validated and checked for operational text: an envelope's bytes
 *   publish  (here) under the per-key lock, which is taken before any Lore call
 *
 * Termination (section 5.3): on the wall-clock limit, SIGINT/SIGTERM/SIGHUP, or a message from the
 * worker, the worker's whole process tree is killed and the parent waits for its exit
 * (produce.ts). Only after the worker has exited is the work directory removed and the lock
 * released. If the worker does not exit within the wait, the parent keeps the lock and the
 * work directory (fail closed: the worker may still own them), prints both, and exits 4;
 * the operator removes them after checking that the worker process is gone.
 *
 * Publication (section 5.2 step 12): the rename is the point of no return. Nothing after it
 * may report that generation failed or that nothing was published; a later problem is
 * reported as its own message and exit 4.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, statfsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseRepositoryUrl, serverKey } from "@lorehub/lore-client/server-url";
import {
  KeyLock, LOCKS_DIR, LockHeldError, MAX_STORED_BYTES, PROCESSOR_VERSION, ReportExistsError, ReportStore, StoreError, WORK_DIR,
  isReportKey, keyDirSegments, publishReport,
  type LockEnvironment, type PublishOptions, type ReportKey, type ReportLimits,
} from "@lorehub/report-store";
import { errorText, produceEnvelope, type ProduceOptions } from "./produce.ts";

/**
 * 4, cleanupIncomplete: the run ended (published or not) but something needs the operator: a
 * leftover lock or work directory, or a published report whose directory sync failed. The
 * stdout line "published …" is printed exactly when the report was published.
 */
export const EXIT = { published: 0, failed: 1, usage: 2, refused: 3, cleanupIncomplete: 4 } as const;

export const DEFAULT_MAX_STORED_BYTES = MAX_STORED_BYTES;
/** The download budget per report (PD-10): 2 GiB, as the runner's default. */
export const DEFAULT_MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;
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
export interface GenerateOptions extends Pick<ProduceOptions, "workerScript" | "workerEnv" | "workerOutput" | "killWaitMs" | "killTree"> {
  /** Operator messages (stderr). */
  log?: (line: string) => void;
  /** The one result line on success (stdout). */
  out?: (line: string) => void;
  /** Largest worker report and stored file. Default 16 MiB. */
  maxStoredBytes?: number;
  /** Refuse to start with less free disk than this. Default 2 GiB. */
  minFreeBytes?: number;
  /** fs.rm retries when removing the work directory (linear backoff, 100 ms more each time). Default 10 (about 5.5 s). */
  cleanupRetries?: number;
  lockEnvironment?: LockEnvironment;
  /** Passed on to publishReport (tests make the sync after the rename fail). */
  syncDirectory?: PublishOptions["syncDirectory"];
  /** Called once the worker runs (tests use it to act during a run). */
  onWorkerStart?: (info: { pid: number; workDir: string; lockPath: string; reportPath: string }) => void | Promise<void>;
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

  // From here until the lock is released, SIGINT, SIGTERM and SIGHUP (the terminal closed) stop the
  // worker (while there is one) instead of ending this process, which would leave the lock behind.
  const interrupt = new AbortController();
  const onSignal = (signal: string) => interrupt.abort(signal);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);

  const workDir = join(workRoot, generation);
  let workDirMade = false;
  /** The worker's state is unknown (the producer threw): keep everything it might use. */
  let unknownWorker = false;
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
      // 4–11. The work directory, then the worker and the envelope. The producer has stopped
      // the worker (or reported that it survived) when it returns.
      store.ensureDir([WORK_DIR, generation]);
      workDirMade = true;
      unknownWorker = true;
      const production = await produceEnvelope(
        { url: request.url, key, generation, workDir, limits: request.limits, maxStoredBytes, maxDownloadBytes: DEFAULT_MAX_DOWNLOAD_BYTES, privateDirectories: [store.root, resolve(request.store)] },
        {
          log, signal: interrupt.signal,
          ...(options.workerScript && { workerScript: options.workerScript }),
          ...(options.workerEnv && { workerEnv: options.workerEnv }),
          ...(options.workerOutput && { workerOutput: options.workerOutput }),
          ...(options.killWaitMs !== undefined && { killWaitMs: options.killWaitMs }),
          ...(options.killTree && { killTree: options.killTree }),
          onWorkerStart: pid => options.onWorkerStart?.({ pid, workDir, lockPath: lock.path, reportPath: store.reportPath(key) }),
        },
      );
      unknownWorker = false;
      if (production.worker.state === "survived") {
        keepLock = true;
        log(`the worker (pid ${production.worker.pid}) did not exit within ${production.worker.killWaitMs / 1000} s of being killed. `
          + `The lock and the work directory are kept, because it may still use them. Once that process is gone, delete:\n  ${lock.path}\n  ${workDir}`);
      }
      if (!production.ok) return EXIT.failed; // already logged by the producer
      const { envelope, bytes, durationMs } = production;

      // 12. Publish, still holding the lock.
      if (!lock.isHeld()) {
        log(`generation failed: the lock file no longer holds this run's generation ${generation}; nothing was published: ${lock.path}`);
        return EXIT.failed;
      }
      const result = await publishReport(store, key, generation, bytes, {
        replace: request.replace, ...(options.syncDirectory && { syncDirectory: options.syncDirectory }),
      });
      published = result.path;
      const report = envelope.report;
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
    if (unknownWorker) {
      // The producer doesn't throw once it has started a worker; if it ever does, fail closed.
      keepLock = true;
      log(`the worker's state is unknown. The lock and the work directory are kept, because a worker may still use them. Once no worker runs, delete:\n  ${lock.path}\n  ${workDir}`);
    }
  } finally {
    // 13. Clean up, only after the worker's exit; release the lock only after that.
    try {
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
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      process.off("SIGHUP", onSignal);
    }
  }
  return keepLock || cleanupIncomplete ? EXIT.cleanupIncomplete : code;
}
