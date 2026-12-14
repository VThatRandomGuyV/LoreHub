/**
 * The worker's bounds on candidate graph views (docs/design/blueprint-graph-visualization.md,
 * section 5.4, step 1). Views are optional: nothing here can make a report that would be valid
 * without them fail.
 *
 * - While files are compared, at most `viewBudget` bytes of candidate views are kept, as one prefix
 *   in report order: the first view that would go past it and every later one are dropped at once
 *   and counted `report_budget` (the handler already caps one file at `viewBudget`), so about twice
 *   the budget is held at most.
 * - At the end the views are trimmed to max(0, min(viewBudget, M − S_w − reserve)), S_w being the
 *   report's size without them, in report order and stopping at the first that doesn't fit.
 * - If the report text would still be larger than M, every view is left out; only a report too
 *   large without views fails, exactly as before views existed.
 *
 * Change records (docs/design/replay-findings-bulk-plan.md, section 7.1, step 5) are bounded the
 * same way, after the views: while comparing, one prefix of at most RECORD_LIMITS.reportBytes in
 * report order, each file's records whole or not at all (a file's records over
 * RECORD_LIMITS.fileBytes, which the producer would refuse anyway, are dropped without ending the
 * prefix); at the end, a prefix within max(0, min(reportBytes, M − S_v − reserve)), S_v being the
 * report's size with its views. Records are dropped before views.
 *
 * Files whose records are left out are counted by reason (RecordOmissions) for the worker's
 * operator log (F173); nothing about them is stored, and no job fails for them.
 */
import type { CommitReport, FileHandler, HandlerOutput } from "@lorehub/core";
import { GRAPH_VIEW_LIMITS, RECORD_LIMITS } from "@lorehub/report-store";

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const bytesOf = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");
const MEMBER_BYTES = Buffer.byteLength(',"graphViews":', "utf8");
const RECORDS_MEMBER_BYTES = Buffer.byteLength(',"records":', "utf8");

/** Files whose change records the worker left out, by reason (each file counted once). */
export interface RecordOmissions {
  /** The handler's records were not a list (the producer would refuse them anyway). */
  notAList: number;
  /** One file's records over RECORD_LIMITS.fileBytes. */
  fileLimit: number;
  /** Past the one prefix kept while comparing (RECORD_LIMITS.reportBytes). */
  compareBudget: number;
  /** Past the prefix that fits the stored report with its views. */
  storedBudget: number;
  /** Kept by that prefix, then left out with every other because the text was still too large. */
  stillTooLarge: number;
}

export const noRecordOmissions = (): RecordOmissions => ({ notAList: 0, fileLimit: 0, compareBudget: 0, storedBudget: 0, stillTooLarge: 0 });

/** The operator log line for `o`, or null when no file's records were left out. */
export function recordOmissionsLine(o: RecordOmissions): string | null {
  const parts = [
    o.notAList && `${o.notAList} not a list`,
    o.fileLimit && `${o.fileLimit} over the per-file limit`,
    o.compareBudget && `${o.compareBudget} past the records budget while comparing`,
    o.storedBudget && `${o.storedBudget} past the room left in the stored report`,
    o.stillTooLarge && `${o.stillTooLarge} because the report was still too large`,
  ].filter(Boolean);
  return parts.length ? `worker: change records left out for ${parts.join(", ")} file(s)` : null;
}

/** The section with its views from `keep` on counted as `report_budget`. */
function trimmed(section: Record<string, unknown>, keep: number): Record<string, unknown> {
  const views = section.views as unknown[];
  if (keep >= views.length) return section;
  const omitted = (Array.isArray(section.omitted) ? section.omitted : []).filter(o => isObj(o) && o.reason !== "report_budget");
  const already = (Array.isArray(section.omitted) ? section.omitted : []).find(o => isObj(o) && o.reason === "report_budget") as { count?: number } | undefined;
  const count = (typeof already?.count === "number" ? already.count : 0) + views.length - keep;
  // report_budget sits before invalid_view and withheld, which a worker never sets.
  return { ...section, views: views.slice(0, keep), omitted: [...omitted, { reason: "report_budget", count }] };
}

const sectionOf = (output: HandlerOutput | undefined) =>
  output && isObj(output.graphViews) && Array.isArray(output.graphViews.views) ? output.graphViews : null;

/**
 * The handlers with their candidate views bounded as they come. `enabled` false (a runner's
 * `graphViews: false`): every candidate is dropped (the worker also uses handlers that build none).
 * The bound is one prefix of the whole report (F115): core calls handlers one file at a time in
 * report order, and once a view doesn't fit, it and every later view, in this file or a later
 * one, are left out (`report_budget`), even a smaller one that would still fit. Files whose
 * records are left out are counted in `omitted`.
 */
export function boundedViewHandlers(
  handlers: FileHandler[], enabled: boolean, viewBudget: number = GRAPH_VIEW_LIMITS.viewBudget, recordsBudget: number = RECORD_LIMITS.reportBytes,
  omitted: RecordOmissions = noRecordOmissions(),
): FileHandler[] {
  let held = 0;
  let stopped = false;
  let recordsHeld = 0;
  let recordsStopped = false;
  /** The output with its records kept whole, or without them (see the file comment). */
  const boundRecords = (output: HandlerOutput): HandlerOutput => {
    if (output.records === undefined) return output;
    const list = Array.isArray(output.records);
    const size = !recordsStopped && list ? bytesOf(output.records) : Infinity;
    if (size <= RECORD_LIMITS.fileBytes && recordsHeld + size <= recordsBudget) {
      recordsHeld += size;
      return output;
    }
    if (!list) omitted.notAList++;
    else if (recordsStopped) omitted.compareBudget++;
    else if (size > RECORD_LIMITS.fileBytes) omitted.fileLimit++;
    else {
      recordsStopped = true;
      omitted.compareBudget++;
    }
    const { records: _dropped, ...rest } = output;
    return rest;
  };
  return handlers.map(h => ({
    id: h.id,
    accepts: path => h.accepts(path),
    async diff(before, after, path) {
      const output = boundRecords(await h.diff(before, after, path));
      if (output.graphViews === undefined) return output;
      const section = sectionOf(output);
      if (!enabled || !section) {
        const { graphViews: _dropped, ...rest } = output;
        return rest;
      }
      const views = section.views as unknown[];
      let keep = 0;
      for (const v of views) {
        if (stopped) break;
        const size = bytesOf(v) + 1;
        if (held + size > viewBudget) { stopped = true; break; }
        held += size;
        keep++;
      }
      return { ...output, graphViews: trimmed(section, keep) };
    },
  }));
}

/**
 * The report's text within `maxStoredBytes`: views trimmed to the worker's budget, or left out
 * when the text would still be too large. null when the report is too large even without views.
 * Files whose records are left out here are counted in `omitted`.
 */
export function workerReportText(report: CommitReport, maxStoredBytes: number, omitted: RecordOmissions = noRecordOmissions()): string | null {
  const outputs = report.files.map(f => f.processing.output);
  const records = outputs.map(o => (o && o.records !== undefined ? o.records : null));
  for (const o of outputs) if (o && o.records !== undefined) delete o.records;
  const base = viewsText(report, outputs, maxStoredBytes);
  if (base === null || records.every(r => r === null)) return base;

  let left = Math.max(0, Math.min(RECORD_LIMITS.reportBytes, maxStoredBytes - Buffer.byteLength(base, "utf8") - GRAPH_VIEW_LIMITS.reserve));
  let fits = true, kept = 0;
  for (let i = 0; i < records.length; i++) {
    if (records[i] === null) continue;
    const cost = fits ? RECORDS_MEMBER_BYTES + bytesOf(records[i]) : Infinity;
    if (cost > left) {
      fits = false; // one prefix: every later file's records are left out too
      omitted.storedBudget++;
      continue;
    }
    left -= cost;
    outputs[i]!.records = records[i];
    kept++;
  }
  const text = JSON.stringify(report);
  if (Buffer.byteLength(text, "utf8") <= maxStoredBytes) return text;
  for (const o of outputs) if (o && o.records !== undefined) delete o.records;
  omitted.stillTooLarge += kept;
  return base;
}

/** The report's text without records, with its views bounded as described above; null when too large without views. */
function viewsText(report: CommitReport, outputs: (HandlerOutput | undefined)[], maxStoredBytes: number): string | null {
  const sections = outputs.map(sectionOf);
  for (const o of outputs) if (o && o.graphViews !== undefined) delete o.graphViews;
  const semantic = JSON.stringify(report);
  const semanticBytes = Buffer.byteLength(semantic, "utf8");
  if (semanticBytes > maxStoredBytes) return null;
  if (sections.every(s => s === null)) return semantic;

  let left = Math.max(0, Math.min(GRAPH_VIEW_LIMITS.viewBudget, maxStoredBytes - semanticBytes - GRAPH_VIEW_LIMITS.reserve));
  let stopped = false;
  sections.forEach((s, i) => {
    if (!s) return;
    const views = s.views as unknown[];
    let keep = 0;
    if (!stopped) {
      let used = MEMBER_BYTES + bytesOf({ ...s, views: [] });
      for (const v of views) {
        const size = bytesOf(v) + 1;
        if (used + size > left) break;
        used += size;
        keep++;
      }
      if (keep < views.length) stopped = true;
      left = Math.max(0, left - used);
    }
    outputs[i]!.graphViews = trimmed(s, keep);
  });
  const text = JSON.stringify(report);
  if (Buffer.byteLength(text, "utf8") <= maxStoredBytes) return text;
  for (const o of outputs) if (o && o.graphViews !== undefined) delete o.graphViews;
  return semantic;
}
