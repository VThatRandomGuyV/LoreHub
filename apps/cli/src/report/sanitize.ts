/**
 * Diagnostic rules for stored reports (docs/design/semantic-diff-integration.md, section 5.5).
 *
 * Repository-authored content (paths, asset/graph/node/pin/variable/key names, event text,
 * handler summaries and warnings derived from asset data, lore-client's templated report
 * warnings) may be stored. Operational diagnostics (Lore and filesystem error messages,
 * exception text, server URLs, local paths, process details) never are: the worker prints
 * them to the operator's console, and the stored report keeps only fixed messages chosen by
 * outcome code.
 *
 * The stored report is built from an allow-list of fields, so new free-text fields in the
 * worker's report are dropped rather than stored. The forbidden-string search is a last line
 * of defence: a hit means nothing is published (fail closed), never a substitution.
 */
import type { CommitReport, FileReport, HandlerOutput } from "@lorehub/core";
import {
  handlerErrorSummary, isSemanticHandler, mayCarryGraphViews, mayCarryRecords, PROCESSING_MESSAGES, rebuildGraphView, rebuildRecords, rebuildSectionMeta,
  validateLimitations,
} from "@lorehub/report-store";

const pick = <T extends Record<string, unknown>>(value: T, fields: string[]) =>
  Object.fromEntries(fields.filter(f => value[f] !== undefined).map(f => [f, value[f]]));

function storedOutput(processing: FileReport["processing"]): HandlerOutput | undefined {
  const output = processing.output;
  if (!output) return undefined;
  const result = output.result && typeof output.result === "object" && !Array.isArray(output.result)
    ? Object.fromEntries(Object.entries(output.result as Record<string, unknown>).filter(([k]) => k !== "error"))
    : output.result;
  if (processing.code === "handler_error") {
    // Free text from decoding bytes is not needed to show the outcome; a fixed summary replaces it.
    return { status: output.status, summary: [handlerErrorSummary(processing.handler)], warnings: [], result };
  }
  // Typed limitations (processor 7, docs/design/replay-findings-bulk-plan.md section 6): a
  // semantic file's validated list, rebuilt as code and count; a list that fails is dropped whole.
  const limitations = isSemanticHandler(processing.handler) && output.limitations !== undefined
    ? validateLimitations(output.limitations, output.status) : null;
  return { status: output.status, summary: output.summary, warnings: output.warnings, result, ...(limitations?.length && { limitations }) };
}

/**
 * The report as stored: `source` without the server, `repository` without the URL, every
 * `reason` replaced by the fixed message for its code, handler error text dropped.
 */
export function storedCommitReport(report: CommitReport): CommitReport {
  return {
    schema: report.schema,
    source: pick(report.source, ["system", "client", "access"]) as CommitReport["source"],
    repository: pick(report.repository, ["id", "name", "defaultBranch"]),
    revision: pick(report.revision, ["id", "number", "parents", "base"]) as CommitReport["revision"],
    status: report.status,
    files: report.files.map(f => {
      const p = f.processing;
      const output = storedOutput(p);
      return {
        path: f.path,
        ...(f.previousPath !== undefined && { previousPath: f.previousPath }),
        kind: f.kind,
        contentChanged: f.contentChanged,
        ...(f.before && { before: pick(f.before, ["path", "contentId"]) as FileReport["before"] }),
        ...(f.after && { after: pick(f.after, ["path", "contentId"]) as FileReport["after"] }),
        processing: {
          status: p.status,
          ...(p.code !== undefined && { code: p.code, reason: PROCESSING_MESSAGES[p.code] }),
          ...(p.handler !== undefined && { handler: p.handler }),
          ...(output && { output }),
        },
      };
    }),
    warnings: report.warnings,
  };
}

/**
 * A worker file entry's candidate graph views as the generator may store them
 * (docs/design/blueprint-graph-visualization.md, section 5.4 step 3): each view rebuilt field by
 * field from the allow-list, and the section's caps, eligible counts and the worker's omissions.
 * Nothing is validated here (the caller validates each view next); null when the entry may not
 * carry views or has no usable candidate section. `storedCommitReport` never carries views.
 */
export function storedGraphViews(file: FileReport): { meta: NonNullable<ReturnType<typeof rebuildSectionMeta>>; views: unknown[] } | null {
  if (!mayCarryGraphViews(file.processing)) return null;
  const section = file.processing.output?.graphViews as Record<string, unknown> | undefined;
  const meta = rebuildSectionMeta(section);
  if (!meta || !Array.isArray(section!.views)) return null;
  return { meta, views: (section!.views as unknown[]).map(rebuildGraphView) };
}

/**
 * A worker file entry's candidate change records as the generator may store them
 * (docs/design/replay-findings-bulk-plan.md, section 7.1): rebuilt field by field from the
 * allow-list, not yet validated. null when the entry may not carry records or offers none.
 * `storedCommitReport` never carries records.
 */
export function storedRecords(file: FileReport): unknown {
  if (!mayCarryRecords(file.processing)) return null;
  const records = file.processing.output?.records;
  return records === undefined ? null : rebuildRecords(records);
}

// The forbidden-string check moved to @lorehub/report-store (shared with the API, stage 4).
export { forbiddenStrings, findForbidden, machineDirectories } from "@lorehub/report-store";
