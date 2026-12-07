/**
 * Job status for the revision page (stage 5; docs/design/report-processing-pipeline.md,
 * section 16; docs/processing.md, "Status and progress").
 *
 * - `processingView`: what the browser API shows of a job. Built from the job as the store
 *   returns it (rule E already applied, section 6.3) and the attempt's latest progress. Only
 *   lifecycle fields and codes: never a runner, attempt, generation, token or path.
 * - `parseProgress`: the strict reading of a heartbeat's `progress` (runner protocol, section 12).
 *   Anything else is ignored rather than refused: a refused heartbeat would end the attempt.
 * - `ProgressMemory`: the latest progress per running attempt, in memory only. Progress is never
 *   written to the job store: it changes far more often than the lifecycle, and a restart ends
 *   every attempt anyway (R0).
 */
import type { JobCode, ProcessingProgress, ProcessingState, ReportProcessing } from "@lorehub/api-types";
import { LIMITS, type FailureCode, type Job, type JobState } from "@lorehub/jobs";

// The browser API's lists equal the lifecycle's; these fail to compile if they drift apart.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _statesMatch: Same<JobState, ProcessingState> = true;
const _codesMatch: Same<FailureCode, JobCode> = true;
void _statesMatch;
void _codesMatch;

/** The largest file count a progress report may carry; a revision lists far fewer changes. */
export const MAX_PROGRESS_FILES = 10_000_000;

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_PROGRESS_FILES;

/** A heartbeat's progress, or null when it is absent or not exactly one of the two shapes. */
export function parseProgress(value: unknown): ProcessingProgress | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).sort().join(",");
  if (v.phase === "cloning" && keys === "phase") return { phase: "cloning" };
  if (v.phase === "comparing" && keys === "filesDone,filesTotal,phase" && isCount(v.filesDone) && isCount(v.filesTotal) && v.filesDone <= v.filesTotal) {
    return { phase: "comparing", filesDone: v.filesDone, filesTotal: v.filesTotal };
  }
  return null;
}

/** What the page sees of `job` at `now`. `progress` is shown only for the attempt it came from, while it runs. */
export function processingView(job: Job, now: number, progress: { attemptId: string; progress: ProcessingProgress } | null): ReportProcessing {
  const running = job.state === "running" ? job.attempt : null;
  return {
    state: job.state,
    replacing: job.replace,
    cancelRequested: running?.cancelRequested ?? false,
    claims: job.claims,
    failures: job.failures,
    maxAttempts: LIMITS.failures,
    retryAt: job.state === "queued" && job.availableAt > now ? job.availableAt : null,
    code: job.code,
    progress: running && progress && progress.attemptId === running.id ? progress.progress : null,
  };
}

/** Running attempts are at most one per runner; this bounds the memory whatever happens. */
export const MAX_PROGRESS_ENTRIES = 256;

/** The latest progress of each running attempt, by job id. Bounded; stale entries are ignored and pruned. */
export class ProgressMemory {
  readonly #entries = new Map<string, { attemptId: string; progress: ProcessingProgress }>();

  get size(): number {
    return this.#entries.size;
  }

  record(jobId: string, attemptId: string, progress: ProcessingProgress): void {
    this.#entries.delete(jobId); // re-inserted last: the oldest entry is the first
    if (this.#entries.size >= MAX_PROGRESS_ENTRIES) this.#entries.delete(this.#entries.keys().next().value!);
    this.#entries.set(jobId, { attemptId, progress });
  }

  of(jobId: string): { attemptId: string; progress: ProcessingProgress } | null {
    return this.#entries.get(jobId) ?? null;
  }

  /** Drops every entry whose job is no longer running that attempt (`current` reads the job). */
  prune(current: (jobId: string) => Job | null): void {
    for (const [jobId, entry] of this.#entries) {
      const job = current(jobId);
      if (job?.state !== "running" || job.attempt?.id !== entry.attemptId) this.#entries.delete(jobId);
    }
  }
}
