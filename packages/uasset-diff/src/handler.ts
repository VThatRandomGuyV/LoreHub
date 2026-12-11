/**
 * The uasset differ as a LoreHub file handler. Type-only dependency on
 * @lorehub/core: the differ itself does not need core (or any VCS) to run.
 */
import type { FileHandler, HandlerOutput } from "@lorehub/core";
import { diffBytes, diffBytesDetailed, formatText } from "./files.ts";
import { buildGraphViews } from "./graph-views.ts";

/**
 * Besides its DiffResult, the handler offers candidate Blueprint graph views (graph-views.ts) as
 * `graphViews`, for a comparison of two decoded Blueprint snapshots (status ok or partial). They
 * are display data: a failure to build them leaves them out and changes nothing else. The
 * report generator bounds, sanitizes and validates them before anything is stored.
 *
 * `graphViews: false` (a runner's setting, F116): no view is built at all, so none of its time or
 * memory is spent; the DiffResult is the same either way.
 */
export function createUassetHandler(options: { graphViews?: boolean } = {}): FileHandler {
  const views = options.graphViews !== false;
  return {
    id: "uasset-diff",
    accepts: path => /\.(uasset|umap)$/i.test(path),
    diff: views ? diffWithViews : (before, after) => {
      const result = diffBytes(before, after);
      return { status: result.status, summary: formatText(result), warnings: result.warnings, result };
    },
  };
}

function diffWithViews(before: Uint8Array, after: Uint8Array): HandlerOutput {
  const { result, snapshots } = diffBytesDetailed(before, after);
  const output: HandlerOutput = { status: result.status, summary: formatText(result), warnings: result.warnings, result };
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

/** The handler with graph views. */
export const uassetHandler: FileHandler = createUassetHandler();
