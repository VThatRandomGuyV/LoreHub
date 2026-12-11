/**
 * Optional graph views in the stored envelope (docs/design/blueprint-graph-visualization.md,
 * section 5.4, steps 3 and 4). Runs only after the semantic envelope E0 has passed every check
 * exactly as before; it never changes E0 and never fails a run. It returns the envelope with views
 * (E1) and its bytes when E1 passes the same checks and fits, or why E0 stands.
 *
 * - Each candidate view is rebuilt field by field (sanitize.ts), validated by report-store and
 *   checked against the same forbidden strings as the envelope. A view that fails is left out,
 *   counted `invalid_view` or `withheld`; it is never substituted.
 * - Budget: B = max(0, min(viewBudget, M − S − reserve)), where M is the effective maxStoredBytes and
 *   S the size of E0 with its two run-dependent numbers (generatedAt, durationMs) at their widest,
 *   so B depends only on the input and configuration. Views are added in report order and, within an
 *   entry, in the worker's order (semantic, then layout-only), stopping at the first that doesn't fit:
 *   that view and every later one are counted `report_budget`. Every section's metadata is charged too;
 *   when even an entry's metadata doesn't fit, that entry and every later one get no section.
 * - E1 then goes through validateStoredReport, the whole-envelope forbidden check and the actual
 *   serialized size check against M. If any fails, E0 is published.
 */
import type { CommitReport } from "@lorehub/core";
import {
  GRAPH_SECTION_VERSION, GRAPH_VIEW_LIMITS, findForbidden, omissionRecords, validateGraphView, validateGraphViewSection, validateStoredReport,
  type GraphOmitReason, type StoredGraphView, type StoredGraphViewSection, type StoredReport,
} from "@lorehub/report-store";
import { storedGraphViews } from "./sanitize.ts";

export type GraphViewsOutcome =
  | { kind: "views"; envelope: StoredReport; bytes: Buffer; sections: number; views: number }
  /** E0 stands. `reason` is a fixed code for the operator's log. */
  | { kind: "semantic_only"; reason: "no_views" | "invalid_envelope" | "forbidden_content" | "too_large" | "failed" };

const bytesOf = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");
/** `,"graphViews":` added to an entry that gets a section. */
const MEMBER_BYTES = Buffer.byteLength(',"graphViews":', "utf8");

/** The view budget for an envelope E0 under the effective limit M. */
export function viewBudget(e0: StoredReport, maxStoredBytes: number): number {
  const widest = bytesOf({ ...e0, generatedAt: Number.MAX_SAFE_INTEGER, durationMs: Number.MAX_SAFE_INTEGER });
  return Math.max(0, Math.min(GRAPH_VIEW_LIMITS.viewBudget, maxStoredBytes - widest - GRAPH_VIEW_LIMITS.reserve));
}

interface Entry {
  meta: { budget: { nodesPerSide: number; bytesPerSide: number; viewsPerFile: number }; eligible: { semantic: number; layout: number } };
  counts: Partial<Record<GraphOmitReason, number>>;
  views: { view: StoredGraphView; bytes: number }[];
}

function section(e: Entry, budgetBytes: number, views: StoredGraphView[], counts: Partial<Record<GraphOmitReason, number>>): StoredGraphViewSection {
  return {
    version: GRAPH_SECTION_VERSION,
    budget: { bytes: budgetBytes, ...e.meta.budget },
    eligible: e.meta.eligible,
    views,
    omitted: omissionRecords(counts),
  };
}

/** What a section with the first `k` views of `e` costs, `report_budget` counting the rest. */
function cost(e: Entry, budgetBytes: number, k: number): number {
  const counts = { ...e.counts, ...(e.views.length > k && { report_budget: (e.counts.report_budget ?? 0) + e.views.length - k }) };
  const views = e.views.slice(0, k);
  return MEMBER_BYTES + bytesOf(section(e, budgetBytes, [], counts)) + views.reduce((sum, v) => sum + v.bytes, 0) + Math.max(0, k - 1);
}

/**
 * Steps 3 and 4. `e0` has passed every check; `worker` is the worker's report it was built from.
 * `testBudget` replaces B (tests only: it lets views pass every per-view check yet overflow M, to
 * exercise the final size check, which the budget otherwise makes unreachable).
 */
export function attachGraphViews(e0: StoredReport, worker: CommitReport, maxStoredBytes: number, forbidden: string[], testBudget?: number): GraphViewsOutcome {
  try {
    const budgetBytes = testBudget ?? viewBudget(e0, maxStoredBytes);
    const entries: (Entry | null)[] = e0.report.files.map((stored, i) => {
      const w = worker.files[i];
      // storedCommitReport keeps the worker's entries one for one; anything else is not this report.
      if (!w || w.path !== stored.path || w.kind !== stored.kind) return null;
      const candidates = storedGraphViews(w);
      if (!candidates) return null;
      const counts = { ...candidates.meta.omitted };
      const omit = (r: GraphOmitReason) => { counts[r] = (counts[r] ?? 0) + 1; };
      const ids = new Set<string>();
      const views: Entry["views"] = [];
      for (const v of candidates.views) {
        if (!validateGraphView(v, candidates.meta.budget.nodesPerSide, candidates.meta.budget.bytesPerSide).ok || ids.has((v as StoredGraphView).id)) { omit("invalid_view"); continue; }
        if (findForbidden(v, forbidden) !== null) { omit("withheld"); continue; }
        ids.add((v as StoredGraphView).id);
        views.push({ view: v as StoredGraphView, bytes: bytesOf(v) });
      }
      return { meta: candidates.meta, counts, views };
    });

    let left = budgetBytes;
    let stopped = false, dropped = false;
    const sections: (StoredGraphViewSection | null)[] = entries.map(e => {
      if (!e || dropped) return null;
      let k = 0;
      if (!stopped) {
        while (k < e.views.length && cost(e, budgetBytes, k + 1) <= left) k++;
        if (k < e.views.length) stopped = true;
      }
      // More omitted views can mean a wider count: give back views until the section fits.
      while (k > 0 && cost(e, budgetBytes, k) > left) k--;
      if (cost(e, budgetBytes, k) > left) {
        dropped = stopped = true;
        return null;
      }
      left -= cost(e, budgetBytes, k);
      const counts = { ...e.counts, ...(e.views.length > k && { report_budget: (e.counts.report_budget ?? 0) + e.views.length - k }) };
      const s = section(e, budgetBytes, e.views.slice(0, k).map(v => v.view), counts);
      return validateGraphViewSection(s).ok ? s : null;
    });
    if (sections.every(s => s === null)) return { kind: "semantic_only", reason: "no_views" };

    const e1: StoredReport = {
      ...e0,
      report: { ...e0.report, files: e0.report.files.map((f, i) => (sections[i] ? { ...f, graphViews: sections[i] } : f)) },
    };
    const checked = validateStoredReport(e1, e0.key);
    if (!checked.ok || checked.malformed.length) return { kind: "semantic_only", reason: "invalid_envelope" };
    if (findForbidden(e1, forbidden) !== null) return { kind: "semantic_only", reason: "forbidden_content" };
    const bytes = Buffer.from(JSON.stringify(e1), "utf8");
    if (bytes.length > maxStoredBytes) return { kind: "semantic_only", reason: "too_large" };
    return {
      kind: "views", envelope: e1, bytes,
      sections: sections.filter(s => s !== null).length,
      views: sections.reduce((n, s) => n + (s?.views.length ?? 0), 0),
    };
  } catch {
    return { kind: "semantic_only", reason: "failed" };
  }
}
