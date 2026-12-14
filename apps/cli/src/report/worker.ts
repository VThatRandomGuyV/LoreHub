/**
 * The report generator's worker process. Started only by the parent (generate.ts), never
 * by hand. It is the only generator process that loads the Lore SDK and parses asset bytes.
 *
 *   openRevision: a bare clone into the parent's work directory, then the identity checks
 *                 (expected repository id right after the clone; the full hash resolves to
 *                 itself) before anything is listed or read
 *   buildCommitReport with the file and size budgets (sizes from the revision tree, before
 *                 any content is downloaded)
 *   report.json in the work directory
 *   progress.json in the work directory while it works (progress.ts; best effort, stage 5)
 *
 * Releasing the size lookups' revision trees and removing the clone at the end are best
 * effort (openRevision's close never rejects): on Windows, removing the clone races Lore's
 * index write, and the parent removes the whole work directory after
 * this process has exited. The worker's environment is an allow-list and its stdout and
 * stderr are pipes the parent drains (produce.ts).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCommitReport, type CommitReport } from "@lorehub/core";
import { LoreCallError, LoreErrorCodes, openRevision, RevisionOpenError, useLoreAccessToken } from "@lorehub/lore-client";
import { reportHandlers } from "./handlers.ts";
import { ProgressWriter } from "./progress.ts";
import { REPORT_FILE, type WorkerFailureCode, type WorkerJob } from "./protocol.ts";
import { runWorker, WorkerFailure } from "./worker-runtime.ts";
import { boundedViewHandlers, noRecordOmissions, recordOmissionsLine, type RecordOmissions, workerReportText } from "./worker-views.ts";

/** Codes whose `reason` carries operational text worth showing the operator. */
const DIAGNOSED = new Set(["read_failed", "size_unknown", "handler_threw", "no_content"]);

/**
 * Builds the job's report. Exported so tests can run it in-process (observeLoreCalls). Files whose
 * change records are left out while comparing are counted in `omitted` (worker-views.ts).
 */
export async function buildJobReport(
  job: WorkerJob, log: (line: string) => void = line => console.error(line), progress: ProgressWriter = new ProgressWriter(job.workDir),
  omitted: RecordOmissions = noRecordOmissions(),
): Promise<CommitReport> {
  log("worker: cloning the repository and checking its identity");
  progress.cloning(); // progress.json in the work directory, for a runner's heartbeats (stage 5)
  useLoreAccessToken(job.accessToken ?? null);
  const open = await openRevision({ url: job.url, revision: job.revision }, { workDir: job.workDir, expectedRepositoryId: job.repositoryId, log });
  try {
    log(`worker: ${open.changes.length} changed files listed; comparing`);
    // Candidate graph views are bounded as they come (worker-views.ts), or dropped when the job says so.
    const report = await buildCommitReport(open, boundedViewHandlers(reportHandlers(job.graphViews !== false), job.graphViews !== false, undefined, undefined, omitted), {
      maxHandledFiles: job.maxHandledFiles, maxFileBytes: job.maxFileBytes,
      ...(job.maxDownloadBytes !== undefined && { maxDownloadBytes: job.maxDownloadBytes }),
      onProgress: p => progress.comparing(p.filesDone, p.filesTotal),
    });
    for (const f of report.files) {
      if (f.processing.code && DIAGNOSED.has(f.processing.code)) log(`worker: ${f.path}: ${f.processing.code}: ${f.processing.reason ?? ""}`);
    }
    return report;
  } finally {
    await open.close();
  }
}

export function classifyFailure(e: unknown): WorkerFailureCode {
  if (e instanceof RevisionOpenError) return e.code;
  if (e instanceof LoreCallError) {
    if (e.code === LoreErrorCodes.DISCONNECTED) return "lore_unavailable";
    if (e.operation === "repository clone" && (e.code === LoreErrorCodes.NOT_FOUND || e.code === LoreErrorCodes.REPOSITORY_NOT_FOUND)) return "repository_not_found";
    return "lore_error";
  }
  return "internal_error";
}

async function run(job: WorkerJob): Promise<void> {
  const log = (line: string) => console.error(line);
  const omitted = noRecordOmissions();
  const report = await buildJobReport(job, log, undefined, omitted);
  // Optional graph views are trimmed to fit, or left out; only the report without them can be too large.
  const text = workerReportText(report, job.maxStoredBytes, omitted);
  // Records left out by the worker, as one aggregate line in the operator log (F173); nothing is stored.
  const leftOut = recordOmissionsLine(omitted);
  if (leftOut) log(leftOut);
  if (text === null) {
    const bytes = Buffer.byteLength(JSON.stringify(report), "utf8");
    throw new WorkerFailure("report_too_large", `the report is ${bytes} bytes, more than ${job.maxStoredBytes}`);
  }
  writeFileSync(join(job.workDir, REPORT_FILE), text, { flag: "wx" });
}

if (process.send) runWorker(run, classifyFailure);
