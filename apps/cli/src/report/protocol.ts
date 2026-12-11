/**
 * The generator's parent/worker protocol (docs/design/semantic-diff-integration.md, 5.2–5.3).
 *
 * The parent forks the worker with an IPC channel and sends exactly one job. The worker never
 * sends anything back: a message from the worker is a protocol error and the parent kills it.
 * Results go through files in the parent-owned work directory, which the parent reads with
 * a bounded read:
 *
 *   report.json   the CommitReport, on worker exit 0
 *   failure.json  { "code": WorkerFailureCode }, on worker exit 1
 *   progress.json how far the worker is, while it works (progress.ts; stage 5). Best effort:
 *                 a runner passes it on with its heartbeats; nothing depends on it.
 *
 * Any other exit is a crash (for example V8 aborting at the heap limit).
 */
export interface WorkerJob {
  /** lore://host:port/<repository> */
  url: string;
  repositoryId: string;
  /** Full 64-hex revision hash. */
  revision: string;
  /** The parent-owned work directory (exists, empty). */
  workDir: string;
  maxHandledFiles: number;
  maxFileBytes: number;
  /** The worker refuses to write a report.json larger than this. */
  maxStoredBytes: number;
  /** The job's download budget in bytes (PD-10). Unset: none. */
  maxDownloadBytes?: number;
  /** The Lore access token for the SDK calls. Only in this IPC message; never logged or written. */
  accessToken?: string;
  /** false: candidate graph views are dropped as soon as a handler returns them. Default true. */
  graphViews?: boolean;
}

export const REPORT_FILE = "report.json";
export const FAILURE_FILE = "failure.json";

/** Worker failure codes, each with the fixed message the parent prints. Not stored anywhere. */
export const WORKER_FAILURES = {
  identity_mismatch: "the repository at this URL does not have the expected --repository-id",
  revision_not_found: "the revision was not found in the repository",
  repository_not_found: "the repository was not found on the server",
  lore_unavailable: "the Lore server could not be reached",
  lore_error: "a Lore call failed",
  report_too_large: "the report is larger than the stored-report limit",
  internal_error: "the worker failed",
} as const;
export type WorkerFailureCode = keyof typeof WORKER_FAILURES;

/** Worker exit code when the parent's IPC channel closed (the parent died or disconnected). */
export const EXIT_PARENT_GONE = 70;

export function isWorkerJob(v: unknown): v is WorkerJob {
  if (!v || typeof v !== "object") return false;
  const j = v as Record<string, unknown>;
  return ["url", "repositoryId", "revision", "workDir"].every(f => typeof j[f] === "string")
    && ["maxHandledFiles", "maxFileBytes", "maxStoredBytes"].every(f => Number.isSafeInteger(j[f]) && (j[f] as number) >= 0)
    && (j.maxDownloadBytes === undefined || (Number.isSafeInteger(j.maxDownloadBytes) && (j.maxDownloadBytes as number) >= 0))
    && (j.accessToken === undefined || (typeof j.accessToken === "string" && j.accessToken !== ""))
    && (j.graphViews === undefined || typeof j.graphViews === "boolean");
}
