/**
 * Optional change records in the stored envelope (docs/design/replay-findings-bulk-plan.md,
 * section 7.1, "Producer and publisher"; processor version 7). Runs last, after the semantic
 * envelope E0 has passed every check and graph views were attached or not (E1); it never changes
 * E1 and never fails a run. It returns the envelope with records (E2) and its bytes when E2 passes
 * the same checks and fits, or why E1 stands.
 *
 * - Each file's candidate records are rebuilt field by field (sanitize.ts) and validated by
 *   report-store against that file's stored output. A file whose records fail validation or hold a
 *   forbidden string gets none; other files are unaffected.
 * - Budget: B = max(0, min(4 MiB, M − S − 64 KiB)), S being the size of E1 with its run-dependent
 *   numbers (generatedAt, durationMs) at their widest. Records are added in report order, each
 *   file's whole section or nothing; the first file that doesn't fit gets none, and neither does any
 *   later file.
 * - E2 then goes through validateStoredReport, the whole-envelope forbidden check and the actual
 *   serialized size check against M. If any fails, E1 is published. No marker is stored: the
 *   reason goes to the operator log.
 */
import type { CommitReport } from "@lorehub/core";
import { GRAPH_VIEW_LIMITS, RECORD_LIMITS, findForbidden, validateRecords, validateStoredReport, type StoredReport } from "@lorehub/report-store";
import { storedRecords } from "./sanitize.ts";

export type RecordsOutcome =
  | { kind: "records"; envelope: StoredReport; bytes: Buffer; files: number; leftOut: RecordsLeftOut }
  /** E1 stands. `reason` is a fixed code for the operator's log. */
  | { kind: "without_records"; reason: "no_records" | "invalid_envelope" | "forbidden_content" | "too_large" | "failed"; leftOut?: RecordsLeftOut };

/** Files whose candidate records were left out, by why. */
export interface RecordsLeftOut { budget: number; invalid: number; withheld: number }

const bytesOf = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");
/** `,"records":` added to an entry that gets a section. */
const MEMBER_BYTES = Buffer.byteLength(',"records":', "utf8");

/** The records budget for an envelope E1 under the effective limit M. */
export function recordsBudget(e1: StoredReport, maxStoredBytes: number): number {
  const widest = bytesOf({ ...e1, generatedAt: Number.MAX_SAFE_INTEGER, durationMs: Number.MAX_SAFE_INTEGER });
  return Math.max(0, Math.min(RECORD_LIMITS.reportBytes, maxStoredBytes - widest - GRAPH_VIEW_LIMITS.reserve));
}

/**
 * Attaches records to `e1`, which has passed every check; `worker` is the worker's report E0 was
 * built from. `testBudget` replaces B (tests only, as in graph-section.ts).
 */
export function attachRecords(e1: StoredReport, worker: CommitReport, maxStoredBytes: number, forbidden: string[], testBudget?: number): RecordsOutcome {
  try {
    let left = testBudget ?? recordsBudget(e1, maxStoredBytes);
    const leftOut: RecordsLeftOut = { budget: 0, invalid: 0, withheld: 0 };
    let stopped = false;
    const sections: unknown[] = e1.report.files.map((stored, i) => {
      const w = worker.files[i];
      // storedCommitReport keeps the worker's entries one for one; anything else is not this report.
      if (!w || w.path !== stored.path || w.kind !== stored.kind) return null;
      const records = storedRecords(w);
      if (records === null) return null;
      if (!validateRecords(records, stored.processing)) { leftOut.invalid++; return null; }
      if (findForbidden(records, forbidden) !== null) { leftOut.withheld++; return null; }
      if (stopped) { leftOut.budget++; return null; }
      const cost = MEMBER_BYTES + bytesOf(records);
      if (cost > left) { stopped = true; leftOut.budget++; return null; }
      left -= cost;
      return records;
    });
    const files = sections.filter(s => s !== null).length;
    if (files === 0) return { kind: "without_records", reason: "no_records", leftOut };

    const e2: StoredReport = {
      ...e1,
      report: { ...e1.report, files: e1.report.files.map((f, i) => (sections[i] !== null ? { ...f, records: sections[i] } : f)) },
    };
    const checked = validateStoredReport(e2, e1.key);
    if (!checked.ok || checked.malformed.length) return { kind: "without_records", reason: "invalid_envelope", leftOut };
    if (findForbidden(e2, forbidden) !== null) return { kind: "without_records", reason: "forbidden_content", leftOut };
    const bytes = Buffer.from(JSON.stringify(e2), "utf8");
    if (bytes.length > maxStoredBytes) return { kind: "without_records", reason: "too_large", leftOut };
    return { kind: "records", envelope: e2, bytes, files, leftOut };
  } catch {
    return { kind: "without_records", reason: "failed" };
  }
}

/** The operator's log line for the files whose records were left out, or null when none was. */
export function leftOutLine(leftOut: RecordsLeftOut | undefined): string | null {
  if (!leftOut) return null;
  const parts = [
    leftOut.budget && `${leftOut.budget} over the stored budget`,
    leftOut.invalid && `${leftOut.invalid} failed validation`,
    leftOut.withheld && `${leftOut.withheld} withheld (forbidden content)`,
  ].filter(Boolean);
  return parts.length ? `change records left out for ${parts.join(", ")} file(s)` : null;
}
