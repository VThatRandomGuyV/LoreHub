/**
 * The graph-specific highlight projection (docs/design/blueprint-graph-visualization.md, section
 * 5.5): which stored nodes and wires of one graph view a file's stored events mark, and how far
 * each event of that graph is located in the view.
 *
 * A pure function of the stored events and one validated stored view. It never runs the differ
 * or parses anything. Event fields beyond those report validation checks (`id`, `owner`, `from`,
 * `to`, `before`, `end`) are read defensively: a field of the wrong type gives no target, never a
 * guessed one.
 *
 * Identity: nodes by GUID; wire ends by node GUID and pin name among that node's pins of the
 * end's direction on that side. A name that is not unique there (or may belong to a pin whose
 * stored name was cut) is `ambiguous`: the node is marked, the wire is not. PinIds are used only
 * inside one side, to find the stored wire.
 */
import { VIEW_TEXT, type StoredGraphView, type StoredSideView } from "./graph-views.ts";

export type NodeMark = "added" | "removed" | "modified" | "rewired" | "moved" | "resized";
/** A rewired link is the new wire `added` on the after side and the old one `removed` on the before side. */
export type WireMark = "added" | "removed";
/**
 * located: every target is in the stored view; partial: some are; not_stored: none is (focus caps
 * or budget, or an end this view cannot name); graph_level: an event about the graph itself, with
 * no node target; ambiguous: a wire end whose pin name does not identify one pin (the node is
 * still marked, the wire is not).
 */
export type Located = "located" | "partial" | "not_stored" | "graph_level" | "ambiguous";

export interface SideMarks {
  /** [node GUID, mark], one per node, in node order. */
  nodes: [string, NodeMark][];
  /** [from node index, from pin index, to node index, to pin index, mark], indexes into this side's stored `nodes` and their `pins`. */
  wires: [number, number, number, number, WireMark][];
}
/**
 * The stored node a change-list row of this event centres on, per side: one of its own targets,
 * present in that side's view, by the same identity rules as the marks. Null where the event has
 * none there. A rewired link's before side names its old end, its after side its new end.
 */
export interface EventTarget { before: string | null; after: string | null }
export interface GraphHighlights {
  /** The events of this graph, in stored order: their index in the entry's `changes`, how far they are located, and where a row of it goes. */
  events: { index: number; located: Located; target: EventTarget }[];
  marks: { before: SideMarks; after: SideMarks };
}

type Side = "before" | "after";
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const endpoint = (v: unknown): { node: string; pin: string } | undefined =>
  isObj(v) && typeof v.node === "string" && typeof v.pin === "string" ? { node: v.node, pin: v.pin } : undefined;

/** The graph an event belongs to: its `graph`, or, for an event about a graph itself, that graph (S2). */
export function eventGraphOf(e: unknown): string | undefined {
  if (!isObj(e)) return undefined;
  if (isObj(e.graph)) return text(e.graph.id);
  if (e.kind === "graph") return text(e.id);
  if (e.kind === "property" && isObj(e.owner) && e.owner.kind === "graph") return text(e.owner.id);
  return undefined;
}

const isGraphLevel = (e: Record<string, unknown>) => !isObj(e.graph) && (e.kind === "graph" || e.kind === "property");

/** Events per graph id, for the ids asked about. */
export function graphEventCounts(changes: readonly unknown[], ids: ReadonlySet<string>): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of changes) {
    const id = eventGraphOf(e);
    if (id !== undefined && ids.has(id)) out.set(id, (out.get(id) ?? 0) + 1);
  }
  return out;
}

class SideIndex {
  readonly nodes = new Map<string, number>();
  readonly side: StoredSideView;
  constructor(side: StoredSideView) {
    this.side = side;
    side.nodes.forEach((n, i) => { if (n.id !== undefined) this.nodes.set(n.id, i); });
  }
  /**
   * The pin of `node` with this name and direction: its index, "ambiguous", or undefined when none.
   * Only the name's own cut counts (F113): a pin whose default or type text was cut still has its
   * full name. A pin whose name was cut may be the one named, so any such pin that could match
   * makes the answer ambiguous, as do two pins with the name.
   */
  pin(node: number, direction: "in" | "out", name: string): number | "ambiguous" | undefined {
    const pins = this.side.nodes[node]!.pins;
    let found: number | undefined;
    let count = 0, maybeCut = false;
    pins.forEach((p, i) => {
      if (p.direction !== direction) return;
      if (p.nameCut) { if (name.length >= VIEW_TEXT.name && name.startsWith(p.name.slice(0, -1))) maybeCut = true; return; }
      if (p.name === name) { found = i; count++; }
    });
    if (count > 1 || maybeCut) return "ambiguous";
    return found;
  }
  /** Whether the wire from (fi, fp) to (ti, tp) is stored. */
  wired(fi: number, fp: number, ti: number, tp: number): boolean {
    const to = this.side.nodes[ti]!, toPin = to.pins[tp]!;
    if (to.id === undefined || toPin.id === undefined) return false;
    return this.side.nodes[fi]!.pins[fp]!.links.some(l => l.node === to.id && l.pin === toPin.id);
  }
}

const NODE_RANK: Record<NodeMark, number> = { added: 5, removed: 5, modified: 4, rewired: 3, moved: 2, resized: 1 };

/** The highlight projection of one view from its file's stored events (`changes`, in stored order). */
export function graphHighlights(changes: readonly unknown[], view: StoredGraphView): GraphHighlights {
  const index: Record<Side, SideIndex | null> = {
    before: view.before ? new SideIndex(view.before) : null,
    after: view.after ? new SideIndex(view.after) : null,
  };
  const nodeMarks: Record<Side, Map<number, NodeMark>> = { before: new Map(), after: new Map() };
  const wireMarks: Record<Side, Map<string, [number, number, number, number, WireMark]>> = { before: new Map(), after: new Map() };
  const markNode = (s: Side, i: number, m: NodeMark) => {
    const old = nodeMarks[s].get(i);
    if (old === undefined || NODE_RANK[m] > NODE_RANK[old]) nodeMarks[s].set(i, m);
  };
  /** A node target on one side: whether it is in the view (and marked). */
  const node = (s: Side, guid: string | undefined, m: NodeMark): boolean => {
    const i = guid === undefined ? undefined : index[s]?.nodes.get(guid);
    if (i === undefined) return false;
    markNode(s, i, m);
    return true;
  };
  /** A wire target on one side; its end nodes are marked `rewired` when present, whatever becomes of the wire. */
  const wire = (s: Side, from: { node: string; pin: string } | undefined, to: { node: string; pin: string } | undefined, m: WireMark): "found" | "ambiguous" | "partial" | "missing" => {
    const ix = index[s];
    if (!ix || !from || !to) return "missing";
    const fi = ix.nodes.get(from.node), ti = ix.nodes.get(to.node);
    if (fi !== undefined) markNode(s, fi, "rewired");
    if (ti !== undefined) markNode(s, ti, "rewired");
    if (fi === undefined || ti === undefined) return fi === undefined && ti === undefined ? "missing" : "partial";
    const fp = ix.pin(fi, "out", from.pin), tp = ix.pin(ti, "in", to.pin);
    if (fp === "ambiguous" || tp === "ambiguous") return "ambiguous";
    if (fp === undefined || tp === undefined || !ix.wired(fi, fp, ti, tp)) return "partial";
    wireMarks[s].set(`${fi},${fp},${ti},${tp}`, [fi, fp, ti, tp, m]); // a side's wires all carry its one mark
    return "found";
  };
  /** The wires stored into an input pin, all marked: its connection came or went as a whole. */
  const wiresInto = (s: Side, guid: string | undefined, name: string | undefined, m: WireMark): "found" | "ambiguous" | "partial" => {
    const ix = index[s];
    const ti = guid === undefined ? undefined : ix?.nodes.get(guid);
    if (!ix || ti === undefined || name === undefined) return "partial";
    const tp = ix.pin(ti, "in", name);
    if (tp === "ambiguous") return "ambiguous";
    const pin = tp === undefined ? undefined : ix.side.nodes[ti]!.pins[tp];
    let found = 0;
    for (const l of pin?.links ?? []) {
      const fi = ix.nodes.get(l.node);
      const fp = fi === undefined ? -1 : ix.side.nodes[fi]!.pins.findIndex(p => p.direction === "out" && p.id === l.pin);
      if (fi === undefined || fp < 0) continue;
      markNode(s, fi, "rewired");
      wireMarks[s].set(`${fi},${fp},${ti},${tp}`, [fi, fp, ti, tp as number, m]);
      found++;
    }
    return pin && found > 0 && found === pin.links.length && !pin.outside ? "found" : "partial";
  };
  const sides = (["before", "after"] as const).filter(s => index[s]);

  /** The first of these node GUIDs stored on side `s`, or null. */
  const stored = (s: Side, ...guids: (string | undefined)[]): string | null =>
    guids.find(g => g !== undefined && index[s]?.nodes.has(g)) ?? null;

  const events: GraphHighlights["events"] = [];
  changes.forEach((e, i) => {
    if (!isObj(e) || eventGraphOf(e) !== view.id) return;
    if (isGraphLevel(e)) { events.push({ index: i, located: "graph_level", target: { before: null, after: null } }); return; }
    const results: boolean[] = [];
    const target: EventTarget = { before: null, after: null };
    let ambiguous = false, partialWire = false;
    const record = (r: ReturnType<typeof wire>) => {
      if (r === "ambiguous") ambiguous = true;
      if (r === "partial") partialWire = true;
      results.push(r === "found");
    };
    const kind = e.kind, op = e.op;
    if (kind === "node") {
      const id = text(e.id);
      if (op === "added") { results.push(node("after", id, "added")); target.after = stored("after", id); }
      else if (op === "removed") { results.push(node("before", id, "removed")); target.before = stored("before", id); }
      else for (const s of sides) { results.push(node(s, id, "modified")); target[s] = stored(s, id); }
    } else if ((kind === "pin" || kind === "property") && isObj(e.owner) && e.owner.kind === "node") {
      const owner = text(e.owner.id);
      for (const s of sides) {
        results.push(node(s, owner, "modified"));
        target[s] = stored(s, owner);
        // An input that gained or lost its connection (processor version 14): the side that has links.
        if (kind === "pin" && e.field === "value" && isObj(e[s])) record(wiresInto(s, owner, text(e.name), s === "after" ? "added" : "removed"));
      }
    } else if (kind === "link") {
      const from = endpoint(e.from), to = endpoint(e.to);
      if (op === "added") { record(wire("after", from, to, "added")); target.after = stored("after", from?.node, to?.node); }
      else if (op === "removed") { record(wire("before", from, to, "removed")); target.before = stored("before", from?.node, to?.node); }
      else if (op === "rewired") {
        const before = endpoint(e.before);
        record(wire("after", from, to, "added"));
        const old = e.end === "from" ? [before, to] : e.end === "to" ? [from, before] : [undefined, undefined];
        record(wire("before", old[0], old[1], "removed"));
        // The end that moved first: its new node after, its old node before; the other end otherwise.
        const [moved, kept] = e.end === "from" ? [from, to] : e.end === "to" ? [to, from] : [undefined, undefined];
        target.after = stored("after", moved?.node, kept?.node);
        target.before = stored("before", before?.node, kept?.node);
      }
    }
    const found = results.filter(Boolean).length;
    const located: Located = ambiguous ? "ambiguous"
      : found > 0 && found === results.length ? "located"
      : found > 0 || partialWire ? "partial" : "not_stored";
    events.push({ index: i, located, target });
  });

  // Layout only: comparable nodes the worker found moved or resized with no event.
  for (const s of sides) {
    for (const id of view.layout.resized) node(s, id, "resized");
    for (const id of view.layout.moved) node(s, id, "moved");
  }
  const marks = (s: Side): SideMarks => ({
    nodes: [...nodeMarks[s]].sort((x, y) => x[0] - y[0]).map(([i, m]) => [index[s]!.side.nodes[i]!.id!, m]),
    wires: [...wireMarks[s].values()].sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || x[3] - y[3]),
  });
  return { events, marks: { before: marks("before"), after: marks("after") } };
}
