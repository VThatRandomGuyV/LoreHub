/**
 * The report job's state on the revision page (stage 5; docs/design/report-processing-pipeline.md,
 * section 16): the polling policy and the words for every state and code. Without React.
 *
 * The API and its job store are the only source of a job's state. The page shows what the last
 * report lookup or status answer said, and asks again only while the state is active.
 */
import type { JobCode, ReportProcessing } from "@lorehub/api-types";
import { ACTIVE } from "@lorehub/jobs/states";
import { formatTime } from "./format.ts";

/** Design 16.1. Polling is limited to the job's status; branch metadata is still never polled (F011). */
export const POLL = Object.freeze({
  /** Between two status requests while the state is active. */
  intervalMs: 3000,
  /** The longest a status request may take; then it is aborted and counts as a failure (F063). */
  requestTimeoutMs: 10_000,
  /** After this long, the page stops asking and says so. */
  maxMs: 30 * 60_000,
  /** This long after the first of a run of failed requests, the polling stops (a success ends the run). */
  errorWindowMs: 2 * 60_000,
  /** The waits after the 1st, 2nd, 3rd and later failures in a row. */
  backoffMs: Object.freeze([3000, 6000, 12_000, 30_000]),
});

/** The shared classification (A38.1); never a list of its own. */
export const isActiveState = (state: ReportProcessing["state"]): boolean => (ACTIVE as readonly string[]).includes(state);

/** Timers the poller uses: the browser's, or a test's. */
export interface PollClock {
  /** Milliseconds on a monotonic clock: elapsed time, never moved back by a change of the wall clock. */
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: PollClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

/** How long to wait after the `n`th failure in a row (n ≥ 1). */
export const backoffAfter = (n: number): number => POLL.backoffMs[Math.min(n, POLL.backoffMs.length) - 1]!;

/**
 * Why a job failed or was put back in the queue, by code; never free text from the API or the
 * runner, so nothing from a log, a path or a stack reaches the page. A Record, so that a code
 * added to the contract fails to compile until it has words.
 */
export const JOB_CODE_WORDING: Readonly<Record<JobCode, string>> = Object.freeze({
  lore_unavailable: "the Lore server could not be reached",
  lore_error: "the Lore server reported an error",
  timeout: "it took longer than the time allowed",
  worker_crashed: "the report generator stopped unexpectedly",
  internal_error: "the runner ran into an internal error",
  operator_required: "the runner needs an operator's attention",
  lost: "the runner stopped answering",
  store_locked: "another report for this revision was being published",
  store_busy: "the earlier report was in use and could not be replaced yet",
  publication_interrupted: "publishing was interrupted",
  identity_mismatch: "the repository on the Lore server is no longer the one that was asked for",
  repository_not_found: "the repository was not found on the Lore server",
  revision_not_found: "the revision was not found on the Lore server",
  baseline_mismatch: "the revision's parent on the Lore server was not the expected one",
  report_too_large: "the report was larger than allowed",
  invalid_report: "the generated report was not valid",
  forbidden_content: "the generated report held content that is not allowed",
  digest_mismatch: "the report was damaged on its way to the server",
  store_error: "the report could not be stored",
  store_conflict: "an unusable report was in the way and was left alone for an operator",
  recovery_blocked: "publishing could not be finished safely after a restart; an operator must look",
});

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "attempt 2 of 3" after a failure; nothing before one. */
function attempt(p: ReportProcessing): string {
  return p.failures > 0 && p.failures < p.maxAttempts ? ` (attempt ${p.failures + 1} of ${p.maxAttempts})` : "";
}

/** One line for the job's state: what it is doing, or how it ended. */
export function stateText(p: ReportProcessing): string {
  switch (p.state) {
    case "queued": {
      const why = p.code === null ? "" : `: ${JOB_CODE_WORDING[p.code]}`;
      const when = p.retryAt === null ? "" : ` Not before ${formatTime(p.retryAt)}.`;
      return p.code === null && p.failures === 0 ? `Waiting for a runner.${when}` : `Waiting to try again${attempt(p)}${why}.${when}`;
    }
    case "running": return p.cancelRequested ? "Being cancelled." : `Being generated${attempt(p)}.`;
    case "publishing": return "Being published.";
    case "succeeded": return "Generated.";
    case "failed": return p.code === null ? "Failed." : `Failed: ${JOB_CODE_WORDING[p.code]}.`;
    case "cancelled": return "Cancelled by an operator.";
  }
}

/** Why the job ended without a report, as a sentence; null while it is active or after it succeeded. */
export function endedText(p: ReportProcessing): string | null {
  if (p.state === "failed") return p.code === null ? "It failed." : `${sentence(JOB_CODE_WORDING[p.code])}.`;
  if (p.state === "cancelled") return "An operator cancelled it.";
  return null;
}

/** The running attempt's progress in words, from the worker's own counts; null when there is none. */
export function progressText(p: ReportProcessing): string | null {
  if (p.state !== "running" || p.progress === null) return null;
  if (p.progress.phase === "cloning") return "Opening the revision on the Lore server…";
  const { filesDone, filesTotal } = p.progress;
  return `${filesDone} of ${filesTotal} changed ${filesTotal === 1 ? "file" : "files"} processed`;
}
