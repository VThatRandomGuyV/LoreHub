/**
 * The uasset differ as a LoreHub file handler. Type-only dependency on
 * @lorehub/core: the differ itself does not need core (or any VCS) to run.
 */
import type { FileHandler, HandlerOutput } from "@lorehub/core";
import { diffBytes, diffBytesDetailed, formatText } from "./files.ts";
import { buildGraphViews } from "./graph-views.ts";
import { eventRecord } from "./records.ts";
import type { DiffResult } from "./files.ts";

/**
 * Besides its DiffResult, the handler offers candidate Blueprint graph views (graph-views.ts) as
 * `graphViews`, for a comparison of two decoded Blueprint snapshots (status ok or partial). They
 * are display data: a failure to build them leaves them out and changes nothing else. The
 * report generator bounds, sanitizes and validates them before anything is stored.
 *
 * Processor version 7 (docs/design/replay-findings-bulk-plan.md, sections 6 and 7.1): the typed
 * limitations of a partial result and one candidate change record per change (records.ts) are
 * passed beside the result as `limitations` and `records`; the report generator validates and
 * bounds them. `limitations` is taken out of the stored result.
 *
 * `graphViews: false` (a runner's setting, F116): no view is built at all, so none of its time or
 * memory is spent; the DiffResult is the same either way.
 */
export function createUassetHandler(options: { graphViews?: boolean } = {}): FileHandler {
  const views = options.graphViews !== false;
  return {
    id: "uasset-diff",
    accepts: path => /\.(uasset|umap)$/i.test(path),
    diff: views ? diffWithViews : (before, after) => baseOutput(diffBytes(before, after)),
  };
}

function diffWithViews(before: Uint8Array, after: Uint8Array): HandlerOutput {
  const { result, snapshots } = diffBytesDetailed(before, after);
  const output = baseOutput(result);
  if (snapshots && (result.status === "ok" || result.status === "partial") && result.comparison === undefined) {
    try {
      const views = buildGraphViews(snapshots[0], snapshots[1], result.changes);
      if (views) output.graphViews = views;
    } catch {
      // Optional display data: no views rather than a failed comparison.
    }
  }
  return output;
}

/** The output without graph views: summary, warnings, the result, its limitations and records. */
function baseOutput(full: DiffResult): HandlerOutput {
  const { limitations, ...result } = full;
  const output: HandlerOutput = { status: result.status, summary: formatText(full), warnings: result.warnings, result };
  if (limitations?.length) output.limitations = limitations;
  if (result.status === "ok" || result.status === "partial") output.records = result.changes.map(eventRecord);
  return output;
}

/** The handler with graph views. */
export const uassetHandler: FileHandler = createUassetHandler();
