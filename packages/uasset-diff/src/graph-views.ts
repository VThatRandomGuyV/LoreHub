/**
 * Blueprint graph views (docs/design/blueprint-graph-visualization.md, sections 5.4, 5.6–5.8).
 *
 * A pure projection of two snapshots and the diff's own events into bounded, renderer-independent
 * views of the graphs a change touches. It never changes the events, counts or status: views are
 * display data, like positions. No UI, Lore, renderer or report-store import.
 *
 * Eligibility (5.6) uses exactly the differ's matching: graphs and nodes pair by unique id; in a
 * collection either side marks incomplete, unmatched items are unknown, never added or removed; a
 * duplicated id is never paired and never one-sided.
 *
 * Every view is built field by field from an allow-list (5.8). Strings are cut to fixed bounds
 * with "…" and a `cut` flag on the object that holds them; a cut pin name never identifies a pin.
 */
import { duplicateIds, type Graph, type GraphNode, type GraphPin, type PinFlags, type Snapshot } from "./snapshot.ts";
import { isPinSources, type ChangeEvent } from "./events.ts";
import type { PinType, Value } from "./uasset/props.ts";

/** Starting caps (owner decision D3). report-store validates against the same numbers. */
export const GRAPH_VIEW_CAPS = {
  /** The most view bytes one file carries, and the ceiling of a report's view budget. */
  viewBudget: 8 * 1024 * 1024,
  nodesPerSide: 1000,
  bytesPerSide: 1.25 * 1024 * 1024,
  viewsPerFile: 64,
} as const;
export type GraphViewCaps = { viewBudget: number; nodesPerSide: number; bytesPerSide: number; viewsPerFile: number };

/** String bounds in UTF-16 code units, "…" included (5.8). */
export const VIEW_TEXT = { name: 256, comment: 4096, defaultValue: 1024, path: 512 } as const;
/** Positions and sizes are clamped to ±this (5.8). */
export const MAX_COORDINATE = 10_000_000;
/** What a side's wrapper and coverage record may take besides its nodes. */
const SIDE_OVERHEAD = 512;

export const GRAPH_KINDS = ["event_graph", "function", "macro", "delegate", "state_machine", "state", "transition", "conduit", "subgraph"] as const;
export const OMIT_REASONS = ["ambiguous_identity", "no_identity", "max_views", "file_budget", "report_budget", "invalid_view", "withheld"] as const;
export type OmitReason = typeof OMIT_REASONS[number];

export const GUID_FORM = /^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$/;

export interface GraphViewSection {
  version: 1;
  /** The caps this section was built under; `bytes` is the view budget it was charged to. */
  budget: { bytes: number; nodesPerSide: number; bytesPerSide: number; viewsPerFile: number };
  /** Eligible graphs with a usable identity, stored or omitted. */
  eligible: { semantic: number; layout: number };
  views: GraphView[];
  /** Graphs without a stored view, by reason, in OMIT_REASONS order; counts above 0 only. */
  omitted: { reason: OmitReason; count: number }[];
}

export interface GraphView {
  id: string;
  name: string;
  label?: string;
  kind: typeof GRAPH_KINDS[number];
  parent?: { graph: string; node: string };
  /** False when either side's node list of this graph was not fully decoded. */
  complete: boolean;
  eligibility: "semantic" | "layout";
  /**
   * GUIDs, sorted, of comparable nodes (5.6) stored in this view whose position (moved) or size
   * (resized) changed with no event. Totals, stored or not, are in each side's coverage.
   */
  layout: { moved: string[]; resized: string[] };
  before: GraphSideView | null;
  after: GraphSideView | null;
  cut?: true;
}

export interface Coverage {
  mode: "full" | "focused";
  nodes: { total: number; stored: number };
  changed: { total: number; stored: number };
  layout: { total: number; stored: number };
  links: { total: number; stored: number; outside: number };
}

export interface GraphSideView { coverage: Coverage; nodes: ViewNode[] }

export interface MemberReference { MemberParent?: string; MemberName?: string; MemberGuid?: string; bSelfContext?: boolean }
export interface NodeDisplay {
  EventReference?: MemberReference; FunctionReference?: MemberReference; VariableReference?: MemberReference; DelegateReference?: MemberReference;
  CustomFunctionName?: string; DelegatePropertyName?: string; ComponentPropertyName?: string; OperationName?: string;
  StructType?: string; TargetType?: string; InputAction?: string;
  bIsPureFunc?: boolean; bDefaultsToPureFunc?: boolean; bOverrideFunction?: boolean;
  MacroGraphReference?: { MacroGraph?: string; GraphBlueprint?: string; GraphGuid?: string };
  CommentColor?: { R: number; G: number; B: number; A: number };
  FontSize?: number;
}

export interface ViewNode {
  /** The node GUID; absent when the node has none (it can't be a target or a link end then). */
  id?: string;
  /** The GUID is duplicated on a side, so it is never paired, targeted or compared. */
  ambiguousId?: true;
  /** The object's name: the last segment of its path, never the full path. */
  object: string;
  class: string;
  classPath?: string;
  title: string;
  pos: [number, number];
  size?: [number, number];
  comment: string;
  enabled: boolean;
  advancedPinDisplay?: "NoPins" | "Shown" | "Hidden";
  commentBubbleVisible?: boolean;
  /** Position in the graph's priority order (5.7), shared by both sides. */
  rank: number;
  display?: NodeDisplay;
  pins: ViewPin[];
  cut?: true;
}

export interface ViewPin {
  /** PinId, meaningful on this side only. Absent when the pin has none, or shares it with another pin of its node. */
  id?: string;
  name: string;
  /** `name` was cut (VIEW_TEXT.name): it may not be the pin's full name, so it never identifies the pin. */
  nameCut?: true;
  friendlyName?: string;
  direction: "in" | "out";
  pinType?: PinType;
  defaultValue: string;
  flags?: PinFlags;
  /** Stored same-side links: the linked node's GUID and the linked pin's PinId. */
  links: { node: string; pin: string }[];
  /** Links of this pin that are not stored (their other end is not in this view). */
  outside?: number;
  cut?: true;
}

// ── text and values ─────────────────────────────────────────────────────────

/** Cuts `text` to `max` code units with "…", never splitting a surrogate pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}

/** Collects whether any string of one object was cut. */
class Cutter {
  cut = false;
  text(value: string, max: number): string {
    const out = cutText(value, max);
    if (out !== value) this.cut = true;
    return out;
  }
  coord(v: number): number {
    const c = Math.max(-MAX_COORDINATE, Math.min(MAX_COORDINATE, Math.trunc(v)));
    if (c !== v) this.cut = true;
    return c;
  }
}

const isObj = (v: unknown): v is Record<string, Value> => !!v && typeof v === "object" && !Array.isArray(v);
const failed = (v: unknown) => isObj(v) && "$error" in v;
const objectName = (path: string | undefined) => (path ?? "").split(/[.:]/).pop() ?? "";
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");

function memberReference(v: Value | undefined, c: Cutter): MemberReference | undefined {
  if (!isObj(v)) return undefined;
  const out: MemberReference = {};
  if (typeof v.MemberParent === "string") out.MemberParent = c.text(v.MemberParent, VIEW_TEXT.path);
  if (typeof v.MemberName === "string") out.MemberName = c.text(v.MemberName, VIEW_TEXT.name);
  if (typeof v.MemberGuid === "string" && GUID_FORM.test(v.MemberGuid)) out.MemberGuid = v.MemberGuid;
  if (typeof v.bSelfContext === "boolean") out.bSelfContext = v.bSelfContext;
  return Object.keys(out).length ? out : undefined;
}

/** The node settings a view may show (5.8, exhaustive). Everything else in `props` is left out. */
function nodeDisplay(n: GraphNode, c: Cutter): NodeDisplay | undefined {
  const p = n.props ?? {};
  const out: NodeDisplay = {};
  for (const k of ["EventReference", "FunctionReference", "VariableReference", "DelegateReference"] as const) {
    const ref = memberReference(p[k], c);
    if (ref) out[k] = ref;
  }
  for (const k of ["CustomFunctionName", "DelegatePropertyName", "ComponentPropertyName", "OperationName"] as const) {
    if (typeof p[k] === "string") out[k] = c.text(p[k] as string, VIEW_TEXT.name);
  }
  for (const k of ["StructType", "TargetType", "InputAction"] as const) {
    if (typeof p[k] === "string") out[k] = c.text(p[k] as string, VIEW_TEXT.path);
  }
  for (const k of ["bIsPureFunc", "bDefaultsToPureFunc", "bOverrideFunction"] as const) {
    if (typeof p[k] === "boolean") out[k] = p[k] as boolean;
  }
  const macro = p.MacroGraphReference;
  if (isObj(macro)) {
    const m: NonNullable<NodeDisplay["MacroGraphReference"]> = {};
    if (typeof macro.MacroGraph === "string") m.MacroGraph = c.text(macro.MacroGraph, VIEW_TEXT.path);
    if (typeof macro.GraphBlueprint === "string") m.GraphBlueprint = c.text(macro.GraphBlueprint, VIEW_TEXT.path);
    if (typeof macro.GraphGuid === "string" && GUID_FORM.test(macro.GraphGuid)) m.GraphGuid = macro.GraphGuid;
    if (Object.keys(m).length) out.MacroGraphReference = m;
  }
  const color = p.CommentColor;
  if (isObj(color) && ["R", "G", "B", "A"].every(k => typeof color[k] === "number" && Number.isFinite(color[k]))) {
    out.CommentColor = { R: color.R as number, G: color.G as number, B: color.B as number, A: color.A as number };
  }
  if (typeof p.FontSize === "number" && Number.isSafeInteger(p.FontSize) && Math.abs(p.FontSize) <= 10_000) out.FontSize = p.FontSize;
  return Object.keys(out).length ? out : undefined;
}

function pinTypeOf(t: PinType | undefined, c: Cutter): PinType | undefined {
  if (!t) return undefined;
  const base = (x: { category: string; subCategory: string; subCategoryObject: string }) => ({
    category: c.text(x.category, VIEW_TEXT.name), subCategory: c.text(x.subCategory, VIEW_TEXT.name),
    subCategoryObject: c.text(x.subCategoryObject, VIEW_TEXT.path),
  });
  return {
    ...base(t), container: t.container, isReference: t.isReference, isConst: t.isConst,
    ...(t.value && { value: base(t.value) }),
  };
}

// ── identity and eligibility ───────────────────────────────────────────────

const inc = (s: Snapshot, scope: string) => !!s.incomplete?.includes(scope);

type PinIdOf = (n: GraphNode, p: GraphPin) => string | undefined;
/** For one view build: a pin's PinId when it identifies the pin (GUID form, and no other pin of its node has it). */
function pinIdResolver(): PinIdOf {
  const duplicates = new Map<GraphNode, Set<string>>();
  return (n, p) => {
    if (p.id === undefined || !GUID_FORM.test(p.id)) return undefined;
    let dup = duplicates.get(n);
    if (!dup) duplicates.set(n, dup = duplicateIds(n.pins.flatMap(x => (x.id !== undefined ? [x.id] : []))));
    return dup.has(p.id) ? undefined : p.id;
  };
}

/** The graph a stored event belongs to: its `graph`, or, for graph-level events, the graph itself (S2). */
export function eventGraphId(e: ChangeEvent): string | undefined {
  if (e.graph) return e.graph.id;
  if (e.kind === "graph" && e.id !== undefined) return e.id;
  if (e.kind === "property" && e.owner?.kind === "graph") return e.owner.id;
  return undefined;
}

/** Node ids an event names, in the order the priority rule (5.7) reads them. */
function eventNodes(e: ChangeEvent): string[] {
  const out: string[] = [];
  if (e.kind === "node" && e.id !== undefined) out.push(e.id);
  if ((e.kind === "pin" || e.kind === "property") && e.owner?.kind === "node" && e.owner.id !== undefined) out.push(e.owner.id);
  if (e.kind === "pin") for (const v of [e.after, e.before]) if (isPinSources(v)) out.push(...v.from.map(f => f.node));
  if (e.kind === "link") {
    out.push(e.from.node, e.to.node);
    if (e.before) out.push(e.before.node);
  }
  return out;
}

const sameSize = (x?: [number, number], y?: [number, number]) => (x?.[0] ?? null) === (y?.[0] ?? null) && (x?.[1] ?? null) === (y?.[1] ?? null);

interface Candidate { id: string; before?: Graph; after?: Graph; firstEvent: number; eligibility: "semantic" | "layout" }

/** Layout-only nodes of a matched pair: comparable (5.6) with a position or size change, minus `targets`. */
function layoutNodes(ga: Graph, gb: Graph, a: Snapshot, b: Snapshot, targets: Set<string>): { moved: Set<string>; resized: Set<string> } {
  const moved = new Set<string>(), resized = new Set<string>();
  if (inc(a, `nodes:${ga.id}`) || inc(b, `nodes:${gb.id}`)) return { moved, resized };
  const dup = new Set([...duplicateIds(ga.nodes.map(n => n.id)), ...duplicateIds(gb.nodes.map(n => n.id))]);
  const after = new Map(gb.nodes.filter(n => !dup.has(n.id)).map(n => [n.id, n]));
  for (const x of ga.nodes) {
    const y = after.get(x.id);
    if (!y || dup.has(x.id) || !GUID_FORM.test(x.id) || targets.has(x.id) || failed(x.props) || failed(y.props)) continue;
    if (x.pos[0] !== y.pos[0] || x.pos[1] !== y.pos[1]) moved.add(x.id);
    if (!sameSize(x.size, y.size)) resized.add(x.id);
  }
  return { moved, resized };
}

// ── one view ───────────────────────────────────────────────────────────────

type Side = "before" | "after";
/** One entry of the priority order: a GUID shared by both sides, or a node of one side without a usable GUID. */
type Ranked = { guid: string } | { side: Side; node: GraphNode };

interface BuiltView { view: GraphView; bytes: number }

function buildView(c: Candidate, a: Snapshot, b: Snapshot, events: readonly ChangeEvent[], caps: GraphViewCaps): BuiltView {
  const graphs: Record<Side, Graph | undefined> = { before: c.before, after: c.after };
  const g = (c.after ?? c.before)!;
  const sides = (["before", "after"] as const).filter(s => graphs[s]);
  const nodeDup = new Set(sides.flatMap(s => [...duplicateIds(graphs[s]!.nodes.map(n => n.id))]));
  const usable = (id: string) => GUID_FORM.test(id) && !nodeDup.has(id);
  const uniquePinId = pinIdResolver();
  const byGuid: Record<Side, Map<string, GraphNode>> = { before: new Map(), after: new Map() };
  for (const s of sides) for (const n of graphs[s]!.nodes) if (usable(n.id)) byGuid[s].set(n.id, n);
  const exists = (id: string) => byGuid.before.has(id) || byGuid.after.has(id);

  // 1. Semantic targets, in the order the entry's events first name them.
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const e of events) {
    if (eventGraphId(e) !== c.id) continue;
    for (const id of eventNodes(e)) if (usable(id) && exists(id) && !seen.has(id)) { seen.add(id); targets.push(id); }
  }
  // 2. Layout-only nodes (matched pairs only), by GUID.
  const layout = c.before && c.after ? layoutNodes(c.before, c.after, a, b, seen) : { moved: new Set<string>(), resized: new Set<string>() };
  const layoutOnly = [...new Set([...layout.moved, ...layout.resized])].sort(byText);
  const order: string[] = [...targets];
  for (const id of layoutOnly) { seen.add(id); order.push(id); }
  // 3. One-hop neighbours of ranks 1–2 on either side, per ranked node, by GUID. A link is saved on
  // both of its ends; both directions are read, so a link saved on one end only still counts.
  const neighbours = new Map<string, Set<string>>();
  const touch = (x: string, y: string) => { let set = neighbours.get(x); if (!set) neighbours.set(x, set = new Set()); set.add(y); };
  for (const s of sides) for (const n of graphs[s]!.nodes) for (const p of n.pins) for (const l of p.linkedPins ?? []) { touch(n.id, l.node); touch(l.node, n.id); }
  for (const id of order.slice()) {
    const next = [...(neighbours.get(id) ?? [])].filter(x => usable(x) && exists(x) && !seen.has(x)).sort(byText);
    for (const x of next) { seen.add(x); order.push(x); }
  }
  // 4. Every other node with a usable GUID.
  for (const id of [...new Set([...byGuid.before.keys(), ...byGuid.after.keys()])].sort(byText)) if (!seen.has(id)) { seen.add(id); order.push(id); }
  // 5. Nodes without a usable GUID, last, by object name.
  const rest: { side: Side; node: GraphNode; i: number }[] = [];
  for (const s of sides) graphs[s]!.nodes.forEach((node, i) => { if (!usable(node.id)) rest.push({ side: s, node, i }); });
  rest.sort((x, y) => byText(objectName(x.node.path), objectName(y.node.path)) || byText(x.side, y.side) || x.i - y.i);
  const ranked: Ranked[] = [...order.map(guid => ({ guid })), ...rest.map(({ side, node }) => ({ side, node }))];

  // Which snapshot nodes are stored: the longest rank prefix that fits both sides' caps.
  const refOf = (r: Ranked, s: Side): GraphNode | undefined => ("guid" in r ? byGuid[s].get(r.guid) : r.side === s ? r.node : undefined);
  // An upper bound: every saved link counted as stored. A link left out saves more bytes than the
  // `outside` count it adds (at most 16 bytes for 10,000 links), so the real side is never larger.
  const estimate = (n: GraphNode, rank: number) => jsonBytes(viewNode(n, rank, usable, uniquePinId, () => true, nodeDup)) + 1;
  const used: Record<Side, { nodes: number; bytes: number }> = { before: { nodes: 0, bytes: SIDE_OVERHEAD }, after: { nodes: 0, bytes: SIDE_OVERHEAD } };
  const stored: Record<Side, Set<GraphNode>> = { before: new Set(), after: new Set() };
  let full = true;
  for (let rank = 0; rank < ranked.length; rank++) {
    const r = ranked[rank]!;
    const cost = sides.flatMap(s => { const n = refOf(r, s); return n ? [{ s, n, bytes: estimate(n, rank) }] : []; });
    if (!cost.every(({ s, bytes }) => used[s].nodes + 1 <= caps.nodesPerSide && used[s].bytes + bytes <= caps.bytesPerSide)) { full = false; break; }
    for (const { s, n, bytes } of cost) { used[s].nodes++; used[s].bytes += bytes; stored[s].add(n); }
  }
  const rankOf = new Map<GraphNode, number>();
  ranked.forEach((r, i) => { for (const s of sides) { const n = refOf(r, s); if (n) rankOf.set(n, i); } });

  const cutter = new Cutter();
  const side = (s: Side): GraphSideView | null => {
    const graph = graphs[s];
    if (!graph) return null;
    const keep = stored[s];
    // Stored nodes a link can name: usable GUID, stored on this side.
    const linkable = new Map<string, GraphNode>();
    for (const n of keep) if (usable(n.id)) linkable.set(n.id, n);
    // Both ends must be identified on this side: a stored node with a usable GUID, and a PinId no other
    // pin of that node shares (F114). Anything else is counted as outside, never guessed.
    const pinIds = new Map([...linkable].map(([id, n]) => [id, new Set(n.pins.flatMap(p => { const pid = uniquePinId(n, p); return pid ? [pid] : []; }))]));
    const storable = (from: GraphNode, fromPin: GraphPin, l: { node: string; pinId: string }) =>
      linkable.get(from.id) === from && uniquePinId(from, fromPin) !== undefined && !!pinIds.get(l.node)?.has(l.pinId);
    const nodes = [...keep].sort((x, y) => rankOf.get(x)! - rankOf.get(y)!).map(n => viewNode(n, rankOf.get(n)!, usable, uniquePinId, (p, l) => storable(n, p, l), nodeDup));
    // Wires counted once, from their output pins.
    const storedIds = new Set([...keep].map(n => n.id));
    let total = 0, wired = 0, outside = 0;
    for (const n of graph.nodes) for (const p of n.pins) {
      if (p.direction !== "out") continue;
      for (const l of p.linkedPins ?? []) {
        total++;
        if (keep.has(n) && storable(n, p, l)) wired++;
        else if (keep.has(n) || storedIds.has(l.node)) outside++;
      }
    }
    const changedHere = targets.filter(id => byGuid[s].has(id));
    const layoutHere = layoutOnly.filter(id => byGuid[s].has(id));
    const has = (id: string) => { const n = byGuid[s].get(id); return !!n && keep.has(n); };
    return {
      coverage: {
        mode: full ? "full" : "focused",
        nodes: { total: graph.nodes.length, stored: keep.size },
        changed: { total: changedHere.length, stored: changedHere.filter(has).length },
        layout: { total: layoutHere.length, stored: layoutHere.filter(has).length },
        links: { total, stored: wired, outside },
      },
      nodes,
    };
  };
  const before = side("before"), after = side("after");
  const has = (id: string) => sides.some(s => { const n = byGuid[s].get(id); return !!n && stored[s].has(n); });
  const parentNode = g.parent && GUID_FORM.test(g.parent.node) && GUID_FORM.test(g.parent.graph) ? g.parent : undefined;
  const view: GraphView = {
    id: c.id,
    name: cutter.text(g.name, VIEW_TEXT.name),
    ...(g.label !== undefined && { label: cutter.text(g.label, VIEW_TEXT.name) }),
    kind: (GRAPH_KINDS as readonly string[]).includes(g.kind) ? g.kind as GraphView["kind"] : "subgraph",
    ...(parentNode && { parent: { graph: parentNode.graph, node: parentNode.node } }),
    complete: !sides.some(s => inc(s === "before" ? a : b, `nodes:${c.id}`)),
    eligibility: c.eligibility,
    layout: {
      moved: [...layout.moved].filter(id => has(id)).sort(byText),
      resized: [...layout.resized].filter(id => has(id)).sort(byText),
    },
    before,
    after,
  };
  if (cutter.cut) view.cut = true;
  for (const s of [before, after]) {
    if (s && jsonBytes(s) > caps.bytesPerSide) throw new Error("a graph view side exceeds its byte cap"); // the estimate is wrong
  }
  return { view, bytes: jsonBytes(view) };
}

type Storable = (pin: GraphPin, l: { node: string; pinId: string }) => boolean;

/** One node as a view shows it. `storable` says which of its pins' saved links are stored. */
function viewNode(n: GraphNode, rank: number, usable: (id: string) => boolean, uniquePinId: PinIdOf, storable: Storable, dup: Set<string>): ViewNode {
  const c = new Cutter();
  const pins: ViewPin[] = n.pins.map(p => viewPin(p, uniquePinId(n, p), l => storable(p, l)));
  const display = nodeDisplay(n, c);
  const out: ViewNode = {
    ...(usable(n.id) && { id: n.id }),
    ...(GUID_FORM.test(n.id) && dup.has(n.id) && { ambiguousId: true as const }),
    object: c.text(objectName(n.path), VIEW_TEXT.name),
    class: c.text(n.class, VIEW_TEXT.name),
    ...(n.classPath !== undefined && { classPath: c.text(n.classPath, VIEW_TEXT.path) }),
    title: c.text(n.title, VIEW_TEXT.name),
    pos: [c.coord(n.pos[0]), c.coord(n.pos[1])],
    ...(n.size && { size: [c.coord(n.size[0]), c.coord(n.size[1])] as [number, number] }),
    comment: c.text(n.comment, VIEW_TEXT.comment),
    enabled: n.enabled,
    ...(n.advancedPinDisplay !== undefined && { advancedPinDisplay: n.advancedPinDisplay }),
    ...(n.commentBubbleVisible !== undefined && { commentBubbleVisible: n.commentBubbleVisible }),
    rank,
    ...(display && { display }),
    pins,
  };
  if (c.cut) out.cut = true;
  return out;
}

function viewPin(p: GraphPin, id: string | undefined, storable: (l: { node: string; pinId: string }) => boolean): ViewPin {
  const c = new Cutter();
  const saved = p.linkedPins ?? [];
  const links = saved.filter(storable).map(l => ({ node: l.node, pin: l.pinId }));
  const pinType = pinTypeOf(p.pinType, c);
  const name = c.text(p.name, VIEW_TEXT.name);
  const out: ViewPin = {
    ...(id !== undefined && { id }),
    name,
    ...(name !== p.name && { nameCut: true as const }),
    ...(p.friendlyName && { friendlyName: c.text(p.friendlyName, VIEW_TEXT.name) }),
    direction: p.direction,
    ...(pinType && { pinType }),
    defaultValue: c.text(p.defaultValue, VIEW_TEXT.defaultValue),
    ...(p.flags && { flags: { ...p.flags } }),
    links,
    ...(saved.length > links.length && { outside: saved.length - links.length }),
  };
  if (c.cut) out.cut = true;
  return out;
}

// ── a file's section ───────────────────────────────────────────────────────

/** Omission counts in OMIT_REASONS order, without zeros. */
export function omissions(counts: Partial<Record<OmitReason, number>>): GraphViewSection["omitted"] {
  return OMIT_REASONS.filter(r => (counts[r] ?? 0) > 0).map(reason => ({ reason, count: counts[reason]! }));
}

/**
 * The candidate graph views of one Blueprint comparison, or null when the snapshots have no
 * Blueprint graphs to show (other asset classes, a class change). The caller passes only a
 * comparison of two decoded snapshots (status ok or partial) and the events the diff stored for it.
 * Views follow the stored order (5.4): semantic graphs by their first event, then semantic graphs
 * without events (S3) and layout-only graphs, each by GUID; past `viewsPerFile` or `viewBudget`
 * bytes, the rest are counted as omitted.
 */
export function buildGraphViews(a: Snapshot, b: Snapshot, events: readonly ChangeEvent[], caps: GraphViewCaps = GRAPH_VIEW_CAPS): GraphViewSection | null {
  const ba = a.blueprint, bb = b.blueprint;
  if (!ba || !bb || a.asset.class !== b.asset.class || a.generic || b.generic) return null;
  const dup = new Set([...duplicateIds(ba.graphs.map(g => g.id)), ...duplicateIds(bb.graphs.map(g => g.id))]);
  const graphsIncomplete = inc(a, "graphs") || inc(b, "graphs");
  const firstEvent = new Map<string, number>();
  events.forEach((e, i) => { const id = eventGraphId(e); if (id !== undefined && !firstEvent.has(id)) firstEvent.set(id, i); });

  const counts: Partial<Record<OmitReason, number>> = {};
  const omit = (r: OmitReason, n = 1) => { counts[r] = (counts[r] ?? 0) + n; };
  omit("ambiguous_identity", dup.size);
  const beforeById = new Map(ba.graphs.filter(g => !dup.has(g.id)).map(g => [g.id, g]));
  const afterById = new Map(bb.graphs.filter(g => !dup.has(g.id)).map(g => [g.id, g]));
  const candidates: Candidate[] = [];
  for (const id of new Set([...beforeById.keys(), ...afterById.keys()])) {
    const before = beforeById.get(id), after = afterById.get(id);
    const first = firstEvent.get(id);
    let eligibility: Candidate["eligibility"] | null = null;
    if (first !== undefined) eligibility = "semantic"; // S1, S2
    else if (!(before && after)) eligibility = graphsIncomplete ? null : "semantic"; // S3; unknown under an incomplete collection
    else {
      const l = layoutNodes(before, after, a, b, new Set());
      if (l.moved.size || l.resized.size) eligibility = "layout"; // L
    }
    if (eligibility === null) continue;
    if (!GUID_FORM.test(id)) { omit("no_identity"); continue; }
    candidates.push({ id, ...(before && { before }), ...(after && { after }), firstEvent: first ?? Number.MAX_SAFE_INTEGER, eligibility });
  }
  // Semantic first (by first event, then GUID), then layout-only by GUID.
  candidates.sort((x, y) => (x.eligibility === y.eligibility ? 0 : x.eligibility === "semantic" ? -1 : 1) || x.firstEvent - y.firstEvent || byText(x.id, y.id));

  const views: GraphView[] = [];
  let bytes = 0;
  for (let i = 0; i < candidates.length; i++) {
    if (views.length >= caps.viewsPerFile) { omit("max_views", candidates.length - i); break; }
    const built = buildView(candidates[i]!, a, b, events, caps);
    if (bytes + built.bytes + (views.length ? 1 : 0) > caps.viewBudget) { omit("file_budget", candidates.length - i); break; }
    bytes += built.bytes + (views.length ? 1 : 0);
    views.push(built.view);
  }
  return {
    version: 1,
    budget: { bytes: caps.viewBudget, nodesPerSide: caps.nodesPerSide, bytesPerSide: caps.bytesPerSide, viewsPerFile: caps.viewsPerFile },
    eligible: {
      semantic: candidates.filter(c => c.eligibility === "semantic").length,
      layout: candidates.filter(c => c.eligibility === "layout").length,
    },
    views,
    omitted: omissions(counts),
  };
}
