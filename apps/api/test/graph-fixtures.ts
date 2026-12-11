// Synthetic stored graph views for the graph route tests: hand-written sections that pass
// report-store's validation. The API never loads the differ, so its tests don't either.
import type { FileReport } from "@lorehub/core";
import { GRAPH_VIEW_LIMITS, type StoredGraphView, type StoredGraphViewSection, type StoredSideView, type StoredViewNode } from "@lorehub/report-store";
import { diffed } from "./report-fixtures.ts";

const hex = (n: number) => n.toString(16).toUpperCase().padStart(8, "0");
export const G = (n: number, tag = "A") => `${tag.repeat(8)}-00000000-00000000-${hex(n)}`;
export const GRAPH = G(1, "C");
export const OTHER_GRAPH = G(2, "C");
const pinId = (n: number, i: number) => G(n * 4 + i, "B");

/** Node `n` of a chain: an exec input linked from n − 1 and an output linked to n + 1, while those are stored. */
function chainNode(n: number, count: number, comment: string): StoredViewNode {
  return {
    id: G(n), object: `K2Node_${n}`, class: "K2Node_CallFunction", title: `Call ${n}`, pos: [n * 300, 0], comment, enabled: true, rank: n - 1,
    pins: [
      { id: pinId(n, 1), name: "execute", direction: "in", defaultValue: "", links: n > 1 ? [{ node: G(n - 1), pin: pinId(n - 1, 2) }] : [] },
      { id: pinId(n, 2), name: "then", direction: "out", defaultValue: "", links: n < count ? [{ node: G(n + 1), pin: pinId(n + 1, 1) }] : [] },
    ],
  };
}

/** A full side of `count` chained nodes; `changed` of them are counted as changed. */
export function chainSide(count: number, changed: number, comment = ""): StoredSideView {
  const nodes = Array.from({ length: count }, (_, i) => chainNode(i + 1, count, comment));
  return {
    coverage: {
      mode: "full", nodes: { total: count, stored: count }, changed: { total: changed, stored: changed },
      layout: { total: 0, stored: 0 }, links: { total: count - 1, stored: count - 1, outside: 0 },
    },
    nodes,
  };
}

export const chainView = (id: string, count: number, changed = 1, comment = ""): StoredGraphView => ({
  id, name: `Graph ${id.slice(-2)}`, kind: "function", complete: true, eligibility: "semantic",
  layout: { moved: [], resized: [] }, before: chainSide(count, changed, comment), after: chainSide(count, changed, comment),
});

export const section = (views: StoredGraphView[], omitted: StoredGraphViewSection["omitted"] = []): StoredGraphViewSection => ({
  version: 1,
  budget: { bytes: GRAPH_VIEW_LIMITS.viewBudget, nodesPerSide: GRAPH_VIEW_LIMITS.nodesPerSide, bytesPerSide: GRAPH_VIEW_LIMITS.bytesPerSide, viewsPerFile: GRAPH_VIEW_LIMITS.viewsPerFile },
  eligible: { semantic: views.length + omitted.reduce((n, o) => n + o.count, 0), layout: 0 },
  views,
  omitted,
});

/** A pin event on node `n` of `graph`. */
export const pinEvent = (n: number, graph = GRAPH) => ({
  op: "changed", kind: "pin", name: "execute", text: `Pin changed on Call ${n}`, field: "default",
  owner: { kind: "node", id: G(n), name: `Call ${n}` }, graph: { id: graph, name: "Graph" },
});

/** A uasset-diff entry with these events and this section. */
export function viewFile(path: string, changes: unknown[], graphViews: StoredGraphViewSection): FileReport {
  return { ...diffed(path, changes), graphViews } as FileReport;
}
