/**
 * What the graph page draws and says, from one graph answer (docs/design/blueprint-graph-visualization.md,
 * sections 5.5 and 5.7). Pure: no DOM and no renderer, so it is tested with node --test.
 *
 * - Which sides are drawn, and which of their stored nodes: both sides when together they fit the
 *   render cap R, else one side; on one side, the first R stored nodes (the stored order is the
 *   server's priority order), or a focused window around one change.
 * - The server's highlight marks as lookups by node GUID and by wire end (node GUID and PinId).
 * - Coverage, omission and location wording. Nothing here computes a change: marks, targets and
 *   locations all come from the route (design 5.5).
 */
import type {
  GraphCoverage, GraphEvent, GraphEventLocated, GraphHeader, GraphIndex, GraphKind, GraphNodeMark, GraphNodeView, GraphPinView, GraphOmitReason, GraphSideMarks, GraphSideView,
  GraphViewAnswer, GraphWireMark,
} from "@lorehub/api-types";
import { plural } from "./report.ts";

export type Side = "before" | "after";
export const SIDES: readonly Side[] = ["before", "after"];

/**
 * R: the most nodes drawn at once (D10): the largest measured synthetic size that one side draws
 * within 2 s in headless Chrome, median of 3 (400 nodes: 1.2–1.5 s quiet, 1.8–2.0 s under load; 600: 2.7–4.2 s). docs/web-app.md,
 * "Graph views", has the numbers and how to measure again (scripts/graph-viewer).
 */
export const RENDER_CAP = 400;

const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const nodes = (side: GraphSideView | null) => side?.nodes.length ?? 0;

/** Both sides side by side when both exist and together fit R; otherwise one side, after first (before for a removed graph). */
export type Layout = { mode: "both" } | { mode: "single"; first: Side; toggle: boolean };
export function layoutOf(view: Pick<GraphViewAnswer, "before" | "after">, cap = RENDER_CAP): Layout {
  if (view.before && view.after && nodes(view.before) + nodes(view.after) <= cap) return { mode: "both" };
  return { mode: "single", first: view.after ? "after" : "before", toggle: view.before !== null && view.after !== null };
}

/**
 * Graph kinds shown as a list of their nodes, not drawn (design 5.10, criterion 6): ueblueprint has no
 * state-machine shapes, and drawn as Blueprint nodes a machine's states and transitions overlap.
 * Lists are cheap, so they have no render cap.
 */
export const LISTED_KINDS: ReadonlySet<GraphKind> = new Set<GraphKind>(["state_machine"]);

/** The stored nodes a side draws by default: the first R, in stored order. */
export const defaultDrawn = (side: GraphSideView, cap = RENDER_CAP): number[] => range(Math.min(side.nodes.length, cap));

/** Stored nodes of a side by GUID; a GUID duplicated on the side identifies none (design 5.6). */
export function nodeIndex(side: GraphSideView): Map<string, number> {
  const index = new Map<string, number>();
  side.nodes.forEach((n, i) => { if (n.id !== undefined && !n.ambiguousId) index.set(n.id, i); });
  return index;
}

/**
 * The window drawn to show a stored change outside the drawn nodes (design 5.7): the node, then
 * its one-hop neighbours on this side by GUID ascending, at most R in all. Null when the node is not
 * stored on this side.
 */
export function focusWindow(side: GraphSideView, guid: string, cap = RENDER_CAP): number[] | null {
  const index = nodeIndex(side);
  const at = index.get(guid);
  if (at === undefined) return null;
  const neighbours = new Set<string>();
  for (const p of side.nodes[at]!.pins) for (const l of p.links) neighbours.add(l.node);
  side.nodes.forEach(n => {
    if (n.id !== undefined && n.pins.some(p => p.links.some(l => l.node === guid))) neighbours.add(n.id);
  });
  neighbours.delete(guid);
  const ordered = [...neighbours].filter(g => index.has(g)).sort();
  return [at, ...ordered.map(g => index.get(g)!)].slice(0, Math.max(1, cap));
}

/** A focused window: the nodes drawn on a side to show `guid`, which the first R don't include. */
export interface FocusWindow { guid: string; nodes: number[] }
export interface Navigation {
  /** The node each side centres on: the change's own end there, or none. */
  focus: Partial<Record<Side, string>>;
  windows: Partial<Record<Side, FocusWindow>>;
  /** The side shown when one side is drawn at a time. */
  shown: Side;
  /** Sides the change names a node on that is not among their stored nodes. */
  missing: Side[];
}

/**
 * Where showing a change goes (F117): each side's target is kept whether that side is drawn now
 * or not, so toggling sides shows the same change's other end; a side the change has no node on
 * drops its focus and window. A target in a side's first R nodes shows them; one in the open
 * focused window keeps it; any other gets a focused window of its own. With
 * one side drawn and no target on it, the other side is shown.
 */
export function navigate(
  view: Pick<GraphViewAnswer, "before" | "after">, windows: Partial<Record<Side, FocusWindow>>, targets: Partial<Record<Side, string>>,
  shown: Side, single: boolean, cap = RENDER_CAP,
): Navigation {
  const out: Navigation = { focus: {}, windows: { ...windows }, shown, missing: [] };
  for (const s of SIDES) {
    const guid = targets[s], side = view[s];
    if (guid === undefined || !side) { delete out.windows[s]; continue; }
    const i = nodeIndex(side).get(guid);
    if (i === undefined) { out.missing.push(s); delete out.windows[s]; continue; }
    // In the first R: back to them. In the open window: keep it. Otherwise: a window for it.
    if (defaultDrawn(side, cap).includes(i)) delete out.windows[s];
    else if (!out.windows[s]?.nodes.includes(i)) {
      const w = focusWindow(side, guid, cap);
      if (w) out.windows[s] = { guid, nodes: w };
    }
    out.focus[s] = guid;
  }
  if (single && out.focus[shown] === undefined) out.shown = SIDES.find(s => out.focus[s] !== undefined) ?? shown;
  return out;
}

/** A wire by its ends: node GUID and PinId, from the output pin to the input pin. */
export const wireKey = (fromNode: string, fromPin: string, toNode: string, toPin: string) => `${fromNode}/${fromPin}>${toNode}/${toPin}`;

export interface SideHighlights { nodes: Map<string, GraphNodeMark>; wires: Map<string, GraphWireMark> }

/** A side's marks from the route as lookups: nodes by GUID, wires by their ends' GUIDs and PinIds. */
export function sideHighlights(side: GraphSideView | null, marks: GraphSideMarks): SideHighlights {
  const wires = new Map<string, GraphWireMark>();
  if (side) {
    for (const [fi, fp, ti, tp, mark] of marks.wires) {
      const from = side.nodes[fi], to = side.nodes[ti];
      const fromPin = from?.pins[fp]?.id, toPin = to?.pins[tp]?.id;
      if (from?.id !== undefined && to?.id !== undefined && fromPin !== undefined && toPin !== undefined) wires.set(wireKey(from.id, fromPin, to.id, toPin), mark);
    }
  }
  return { nodes: new Map(marks.nodes), wires };
}

const SEMANTIC: ReadonlySet<GraphNodeMark> = new Set(["added", "removed", "modified", "rewired"]);

/** The node a side opens on: the first listed change with a target there, else its first semantic mark, else none. */
export function firstChange(view: GraphViewAnswer, side: Side): string | null {
  for (const e of view.events) if (e.target[side] !== null) return e.target[side];
  return view.marks[side].nodes.find(([, m]) => SEMANTIC.has(m))?.[0] ?? null;
}

/** Where a change-list row can go: the sides with a stored target. */
export const rowTargets = (e: GraphEvent): Partial<Record<Side, string>> => ({
  ...(e.target.before !== null && { before: e.target.before }),
  ...(e.target.after !== null && { after: e.target.after }),
});

const n = (x: number) => x.toLocaleString("en-US");

/** One side's stored coverage in full, as the route gives it (design 5.7), shown on request. */
export function coverageText(c: GraphCoverage): string {
  const parts = [c.mode === "focused" ? `Showing ${n(c.nodes.stored)} of ${n(c.nodes.total)} nodes, the changes first` : `All ${n(c.nodes.total)} ${c.nodes.total === 1 ? "node" : "nodes"} stored`];
  if (c.changed.total > 0) parts.push(`${n(c.changed.stored)} of ${n(c.changed.total)} changed ${c.changed.total === 1 ? "node" : "nodes"}`);
  if (c.layout.stored < c.layout.total) parts.push(`${n(c.layout.stored)} of ${n(c.layout.total)} nodes with only a layout change`);
  if (c.links.outside > 0) parts.push(`${plural(c.links.outside, "connection leads", "connections lead")} outside this view`);
  return parts.join("; ");
}

/** Whether a side's stored view leaves anything out. */
export const coveragePartial = (c: GraphCoverage) =>
  c.mode === "focused" || c.changed.stored < c.changed.total || c.layout.stored < c.layout.total || c.links.outside > 0;

/** What a side leaves out, in a few words, or null when it shows the whole graph. `coverageText` has the numbers. */
export function coverageNote(c: GraphCoverage): string | null {
  if (!coveragePartial(c)) return null;
  const missing = c.changed.total - c.changed.stored;
  if (missing > 0) return `${plural(missing, "changed node is", "changed nodes are")} not shown`;
  return c.mode === "focused" ? `showing ${n(c.nodes.stored)} of ${n(c.nodes.total)} nodes, the changed ones first` : "some of this graph is not shown";
}

const OMIT_WORDS: Record<GraphOmitReason, string> = {
  ambiguous_identity: "their GUID is not unique in the asset",
  no_identity: "they have no usable GUID",
  max_views: "the file has more graphs than the views stored per file",
  file_budget: "over the file's size budget for views",
  report_budget: "over the report's size budget for views",
  invalid_view: "they failed validation",
  withheld: "withheld: they contain text the server does not publish",
};

/** The index's omissions in full, shown on request, or null when nothing was left out. */
export function omittedText(omitted: GraphIndex["omitted"]): string | null {
  const total = omitted.reduce((s, o) => s + o.count, 0);
  if (total === 0) return null;
  const reasons = omitted.filter(o => o.count > 0).map(o => `${n(o.count)} ${OMIT_WORDS[o.reason]}`);
  return `${plural(total, "more graph has", "more graphs have")} changes or layout changes with no stored view (${reasons.join("; ")}). Their changes are in the file's change list.`;
}

/** What a row says about where its change is, when it is not simply in the view; `why` is its tooltip. */
export const LOCATED_TEXT: Record<GraphEventLocated, { text: string; why: string } | null> = {
  located: null,
  partial: { text: "partly shown on the graph", why: "Only part of this change is in the stored graph view." },
  not_stored: { text: "not shown on the graph", why: "This change is not in the stored graph view." },
  graph_level: { text: "about the graph itself", why: "This change is about the graph itself, not one of its nodes." },
  ambiguous: { text: "its nodes are marked, not the wire", why: "The wire can't be identified, because a pin name is not unique." },
};

/** The view's event counts when some are not listed, or null. */
export function eventsNotice(view: Pick<GraphViewAnswer, "eventsInGraph" | "eventsShown" | "eventsNotStored" | "limited">): string | null {
  const parts: string[] = [];
  if (view.eventsShown < view.eventsInGraph) parts.push(`${n(view.eventsShown)} of ${plural(view.eventsInGraph, "change")} in this graph are listed`);
  else if (view.limited) parts.push("some text is shortened");
  if (view.eventsNotStored > 0) parts.push(`${plural(view.eventsNotStored, "more change")} of this file ${view.eventsNotStored === 1 ? "is" : "are"} not listed anywhere`);
  return parts.length ? `${parts.join("; ")}.` : null;
}

export interface Crumb { name: string; id: string | null }

/**
 * The graph's label as a breadcrumb (`EventGraph > Locomotion > Idle`): a segment links to an
 * ancestor graph when the parent chain names a stored view with exactly that name at that depth;
 * otherwise it is text. The last segment is the graph itself.
 */
export function breadcrumb(views: readonly GraphHeader[], graph: GraphHeader): Crumb[] {
  const segments = (graph.label ?? graph.name).split(" > ");
  const byId = new Map(views.map(v => [v.id, v]));
  const crumbs: Crumb[] = segments.map(name => ({ name, id: null }));
  crumbs[crumbs.length - 1]!.id = graph.id;
  let parent = graph.parent, depth = crumbs.length - 2;
  const seen = new Set<string>([graph.id]);
  while (parent && depth >= 0 && !seen.has(parent.graph)) {
    seen.add(parent.graph);
    const g = byId.get(parent.graph);
    if (!g || g.name !== crumbs[depth]!.name) break;
    crumbs[depth]!.id = g.id;
    parent = g.parent;
    depth--;
  }
  return crumbs;
}

/** Node mark words, for the legend and screen readers. */
export const MARK_WORDS: Record<GraphNodeMark, string> = {
  added: "added", removed: "removed", modified: "changed", rewired: "connection changed", moved: "moved (layout only)", resized: "resized (layout only)",
};

/**
 * What drawing `drawn` of a side must show (F119; graph/renderer.ts checks the mount against it):
 * the GUIDs of the drawn nodes that identify one, and the route's marked wires between two drawn
 * nodes. A marked wire on a hidden pin, or on an advanced pin its node keeps collapsed, is not
 * expected to be drawn and is counted in `hiddenWires`; a wire to a node outside `drawn` is a
 * render-window choice and not counted.
 */
export function expectedDrawing(side: GraphSideView, drawn: readonly number[], highlights: SideHighlights) {
  const nodes = new Map<string, GraphNodeView>();
  for (const i of drawn) {
    const n = side.nodes[i];
    if (n?.id !== undefined && !n.ambiguousId) nodes.set(n.id, n);
  }
  const unseen = (n: GraphNodeView, p: GraphPinView | undefined) =>
    p?.flags?.hidden === true || (p?.flags?.advanced === true && n.advancedPinDisplay === "Hidden");
  const wires = new Set<string>();
  let hiddenWires = 0;
  for (const [guid, n] of nodes) {
    for (const p of n.pins) {
      if (p.direction !== "out" || p.id === undefined) continue;
      for (const l of p.links) {
        const t = nodes.get(l.node);
        if (!t) continue; // the other end is not drawn: a render-window choice
        const key = wireKey(guid, p.id, l.node, l.pin);
        if (!highlights.wires.has(key)) continue;
        if (unseen(n, p) || unseen(t, t.pins.find(x => x.id === l.pin))) hiddenWires++;
        else wires.add(key);
      }
    }
  }
  return { nodes: [...nodes.keys()], wires, hiddenWires };
}
