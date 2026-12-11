/**
 * Stored Blueprint graph views: `files[i].graphViews` (docs/design/blueprint-graph-visualization.md,
 * sections 5.4 and 5.8).
 *
 * The section is optional display data on an entry whose handler is uasset-diff and whose status is
 * `diffed`. It has its own schema version and its own validation, separate from the semantic
 * report's: a section that fails validation makes only that entry's views unavailable, never the
 * report or the entry's semantic result.
 *
 * One schema (below) serves both directions:
 * - `rebuildGraphView` / `rebuildSectionMeta` copy a candidate from a worker's report field by
 *   field, in schema order, dropping every field the schema does not list (the generator's
 *   sanitizer, before validation);
 * - `validateGraphView` / `validateGraphViewSection` check exact keys at every level, types,
 *   bounds, counts and that every stored link resolves, at publication and on every read.
 *
 * No parser, Lore or renderer import: the values below match @lorehub/uasset-diff's builder, and a
 * test keeps them equal.
 */

/** Hard limits (owner decision D3 starting values). A section recording larger caps is invalid. */
export const GRAPH_VIEW_LIMITS = {
  /** The most view bytes in one report, and per file. */
  viewBudget: 8 * 1024 * 1024,
  /** Bytes of the stored-report limit kept free of views. */
  reserve: 64 * 1024,
  nodesPerSide: 1000,
  bytesPerSide: 1.25 * 1024 * 1024,
  viewsPerFile: 64,
  /** Pins on one node and links on one pin, as the parser bounds them. */
  pinsPerNode: 10_000,
  linksPerPin: 10_000,
} as const;

export const GRAPH_SECTION_VERSION = 1;
export const GRAPH_KINDS = ["event_graph", "function", "macro", "delegate", "state_machine", "state", "transition", "conduit", "subgraph"] as const;
export const OMIT_REASONS = ["ambiguous_identity", "no_identity", "max_views", "file_budget", "report_budget", "invalid_view", "withheld"] as const;
export type GraphOmitReason = typeof OMIT_REASONS[number];
export const VIEW_TEXT = { name: 256, comment: 4096, defaultValue: 1024, path: 512 } as const;
export const MAX_COORDINATE = 10_000_000;
/** The snapshot's GUID text form (uasset Cursor.guid). Graph ids, node ids and PinIds in views have it. */
export const GUID_FORM = /^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$/;

// ── types (what validation guarantees) ─────────────────────────────────────

export interface StoredPinType {
  category: string; subCategory: string; subCategoryObject: string; container: number; isReference: boolean; isConst: boolean;
  value?: { category: string; subCategory: string; subCategoryObject: string };
}
export interface StoredMemberReference { MemberParent?: string; MemberName?: string; MemberGuid?: string; bSelfContext?: boolean }
export interface StoredNodeDisplay {
  EventReference?: StoredMemberReference; FunctionReference?: StoredMemberReference; VariableReference?: StoredMemberReference; DelegateReference?: StoredMemberReference;
  CustomFunctionName?: string; DelegatePropertyName?: string; ComponentPropertyName?: string; OperationName?: string;
  StructType?: string; TargetType?: string; InputAction?: string;
  bIsPureFunc?: boolean; bDefaultsToPureFunc?: boolean; bOverrideFunction?: boolean;
  MacroGraphReference?: { MacroGraph?: string; GraphBlueprint?: string; GraphGuid?: string };
  CommentColor?: { R: number; G: number; B: number; A: number };
  FontSize?: number;
}
export interface StoredViewPin {
  /** Unique among its node's pins (F114). */
  id?: string; name: string; nameCut?: true; friendlyName?: string; direction: "in" | "out"; pinType?: StoredPinType; defaultValue: string;
  flags?: { hidden: boolean; notConnectable: boolean; advanced: boolean; orphaned: boolean };
  links: { node: string; pin: string }[]; outside?: number; cut?: true;
}
export interface StoredViewNode {
  id?: string; ambiguousId?: true; object: string; class: string; classPath?: string; title: string;
  pos: [number, number]; size?: [number, number]; comment: string; enabled: boolean;
  advancedPinDisplay?: "NoPins" | "Shown" | "Hidden"; commentBubbleVisible?: boolean; rank: number;
  display?: StoredNodeDisplay; pins: StoredViewPin[]; cut?: true;
}
export interface StoredCoverage {
  mode: "full" | "focused";
  nodes: { total: number; stored: number }; changed: { total: number; stored: number }; layout: { total: number; stored: number };
  links: { total: number; stored: number; outside: number };
}
export interface StoredSideView { coverage: StoredCoverage; nodes: StoredViewNode[] }
export interface StoredGraphView {
  id: string; name: string; label?: string; kind: typeof GRAPH_KINDS[number]; parent?: { graph: string; node: string };
  complete: boolean; eligibility: "semantic" | "layout";
  /** GUIDs of comparable nodes whose position (moved) or size (resized) changed with no event, sorted. */
  layout: { moved: string[]; resized: string[] };
  before: StoredSideView | null; after: StoredSideView | null; cut?: true;
}
export interface StoredGraphViewSection {
  version: 1;
  budget: { bytes: number; nodesPerSide: number; bytesPerSide: number; viewsPerFile: number };
  eligible: { semantic: number; layout: number };
  views: StoredGraphView[];
  omitted: { reason: GraphOmitReason; count: number }[];
}

// ── schema ─────────────────────────────────────────────────────────────────

type Spec =
  | { t: "string"; max: number } | { t: "guid" } | { t: "bool" } | { t: "true" } | { t: "count" } | { t: "number" }
  | { t: "int"; min: number; max: number } | { t: "enum"; values: readonly string[] }
  | { t: "object"; fields: Record<string, Field> } | { t: "array"; of: Spec; max: number } | { t: "nullable"; of: Spec };
type Field = { spec: Spec; optional?: boolean };

const req = (spec: Spec): Field => ({ spec });
const opt = (spec: Spec): Field => ({ spec, optional: true });
const str = (max: number): Spec => ({ t: "string", max });
const obj = (fields: Record<string, Field>): Spec => ({ t: "object", fields });
const GUID: Spec = { t: "guid" };
const BOOL: Spec = { t: "bool" };
const TRUE: Spec = { t: "true" };
const COUNT: Spec = { t: "count" };
const COORD: Spec = { t: "int", min: -MAX_COORDINATE, max: MAX_COORDINATE };
const PAIR: Spec = { t: "array", of: COORD, max: 2 };
const totals = obj({ total: req(COUNT), stored: req(COUNT) });

const memberRef = obj({ MemberParent: opt(str(VIEW_TEXT.path)), MemberName: opt(str(VIEW_TEXT.name)), MemberGuid: opt(GUID), bSelfContext: opt(BOOL) });
const typeBase = { category: req(str(VIEW_TEXT.name)), subCategory: req(str(VIEW_TEXT.name)), subCategoryObject: req(str(VIEW_TEXT.path)) };
const DISPLAY = obj({
  EventReference: opt(memberRef), FunctionReference: opt(memberRef), VariableReference: opt(memberRef), DelegateReference: opt(memberRef),
  CustomFunctionName: opt(str(VIEW_TEXT.name)), DelegatePropertyName: opt(str(VIEW_TEXT.name)), ComponentPropertyName: opt(str(VIEW_TEXT.name)),
  OperationName: opt(str(VIEW_TEXT.name)), StructType: opt(str(VIEW_TEXT.path)), TargetType: opt(str(VIEW_TEXT.path)), InputAction: opt(str(VIEW_TEXT.path)),
  bIsPureFunc: opt(BOOL), bDefaultsToPureFunc: opt(BOOL), bOverrideFunction: opt(BOOL),
  MacroGraphReference: opt(obj({ MacroGraph: opt(str(VIEW_TEXT.path)), GraphBlueprint: opt(str(VIEW_TEXT.path)), GraphGuid: opt(GUID) })),
  CommentColor: opt(obj({ R: req({ t: "number" }), G: req({ t: "number" }), B: req({ t: "number" }), A: req({ t: "number" }) })),
  FontSize: opt({ t: "int", min: -10_000, max: 10_000 }),
});
const PIN = obj({
  id: opt(GUID), name: req(str(VIEW_TEXT.name)), nameCut: opt(TRUE), friendlyName: opt(str(VIEW_TEXT.name)), direction: req({ t: "enum", values: ["in", "out"] }),
  pinType: opt(obj({ ...typeBase, container: req({ t: "int", min: 0, max: 3 }), isReference: req(BOOL), isConst: req(BOOL), value: opt(obj(typeBase)) })),
  defaultValue: req(str(VIEW_TEXT.defaultValue)),
  flags: opt(obj({ hidden: req(BOOL), notConnectable: req(BOOL), advanced: req(BOOL), orphaned: req(BOOL) })),
  links: req({ t: "array", of: obj({ node: req(GUID), pin: req(GUID) }), max: GRAPH_VIEW_LIMITS.linksPerPin }),
  outside: opt(COUNT), cut: opt(TRUE),
});
const NODE = obj({
  id: opt(GUID), ambiguousId: opt(TRUE), object: req(str(VIEW_TEXT.name)), class: req(str(VIEW_TEXT.name)), classPath: opt(str(VIEW_TEXT.path)),
  title: req(str(VIEW_TEXT.name)), pos: req(PAIR), size: opt(PAIR), comment: req(str(VIEW_TEXT.comment)), enabled: req(BOOL),
  advancedPinDisplay: opt({ t: "enum", values: ["NoPins", "Shown", "Hidden"] }), commentBubbleVisible: opt(BOOL), rank: req(COUNT),
  display: opt(DISPLAY), pins: req({ t: "array", of: PIN, max: GRAPH_VIEW_LIMITS.pinsPerNode }), cut: opt(TRUE),
});
const SIDE = obj({
  coverage: req(obj({
    mode: req({ t: "enum", values: ["full", "focused"] }), nodes: req(totals), changed: req(totals), layout: req(totals),
    links: req(obj({ total: req(COUNT), stored: req(COUNT), outside: req(COUNT) })),
  })),
  nodes: req({ t: "array", of: NODE, max: GRAPH_VIEW_LIMITS.nodesPerSide }),
});
/** Layout GUID lists name stored nodes only, so at most both sides' caps. */
const GUIDS: Spec = { t: "array", of: GUID, max: 2 * GRAPH_VIEW_LIMITS.nodesPerSide };
const VIEW = obj({
  id: req(GUID), name: req(str(VIEW_TEXT.name)), label: opt(str(VIEW_TEXT.name)), kind: req({ t: "enum", values: GRAPH_KINDS }),
  parent: opt(obj({ graph: req(GUID), node: req(GUID) })), complete: req(BOOL), eligibility: req({ t: "enum", values: ["semantic", "layout"] }),
  layout: req(obj({ moved: req(GUIDS), resized: req(GUIDS) })),
  before: req({ t: "nullable", of: SIDE }), after: req({ t: "nullable", of: SIDE }), cut: opt(TRUE),
});
const META = {
  version: req({ t: "int", min: GRAPH_SECTION_VERSION, max: GRAPH_SECTION_VERSION }),
  budget: req(obj({ bytes: req(COUNT), nodesPerSide: req(COUNT), bytesPerSide: req(COUNT), viewsPerFile: req(COUNT) })),
  eligible: req(obj({ semantic: req(COUNT), layout: req(COUNT) })),
};
const OMITTED: Spec = { t: "array", of: obj({ reason: req({ t: "enum", values: OMIT_REASONS }), count: req(COUNT) }), max: OMIT_REASONS.length };
const SECTION = obj({ ...META, views: req({ t: "array", of: VIEW, max: GRAPH_VIEW_LIMITS.viewsPerFile }), omitted: req(OMITTED) });

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A copy with only the schema's fields, in schema order. Values of other types are copied as they are, for validation to refuse. */
function rebuild(value: unknown, spec: Spec): unknown {
  if (spec.t === "nullable") return value === null ? null : rebuild(value, spec.of);
  if (spec.t === "array") return Array.isArray(value) ? value.map(v => rebuild(v, spec.of)) : value;
  if (spec.t !== "object" || !isObj(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, f] of Object.entries(spec.fields)) if (Object.hasOwn(value, k) && value[k] !== undefined) out[k] = rebuild(value[k], f.spec);
  return out;
}

class Bad extends Error {}
const bad = (where: string, why: string): never => { throw new Bad(`${where}: ${why}`); };

function check(value: unknown, spec: Spec, where: string): void {
  switch (spec.t) {
    case "string": if (typeof value !== "string" || value.length > spec.max) bad(where, `not a string of at most ${spec.max}`); return;
    case "guid": if (typeof value !== "string" || !GUID_FORM.test(value)) bad(where, "not a GUID"); return;
    case "bool": if (typeof value !== "boolean") bad(where, "not a boolean"); return;
    case "true": if (value !== true) bad(where, "not true"); return;
    case "count": if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) bad(where, "not a count"); return;
    case "number": if (typeof value !== "number" || !Number.isFinite(value)) bad(where, "not a number"); return;
    case "int": if (typeof value !== "number" || !Number.isSafeInteger(value) || value < spec.min || value > spec.max) bad(where, "integer out of range"); return;
    case "enum": if (typeof value !== "string" || !spec.values.includes(value)) bad(where, "unknown value"); return;
    case "nullable": if (value !== null) check(value, spec.of, where); return;
    case "array": {
      if (!Array.isArray(value) || value.length > spec.max) bad(where, `not an array of at most ${spec.max}`);
      if (spec.of === COORD && (value as unknown[]).length !== 2) bad(where, "not a pair");
      (value as unknown[]).forEach((v, i) => check(v, spec.of, `${where}[${i}]`));
      return;
    }
    case "object": {
      if (!isObj(value)) bad(where, "not an object");
      const o = value as Record<string, unknown>;
      for (const k of Object.keys(o)) if (!Object.hasOwn(spec.fields, k)) bad(where, `unknown key ${JSON.stringify(k).slice(0, 40)}`);
      for (const [k, f] of Object.entries(spec.fields)) {
        if (!Object.hasOwn(o, k)) { if (!f.optional) bad(where, `missing ${k}`); continue; }
        check(o[k], f.spec, `${where}.${k}`);
      }
    }
  }
}

// ── consistency beyond types ───────────────────────────────────────────────

function checkSide(side: StoredSideView, where: string, maxNodes: number, view: StoredGraphView): void {
  const c = side.coverage;
  if (side.nodes.length > maxNodes) bad(where, "more nodes than the section's cap");
  if (c.nodes.stored !== side.nodes.length || c.nodes.stored > c.nodes.total) bad(where, "node counts do not match");
  if (c.mode === "full" && c.nodes.stored !== c.nodes.total) bad(where, "a full view must store every node");
  for (const t of [c.changed, c.layout]) if (t.stored > t.total) bad(where, "stored exceeds total");
  if (c.links.stored + c.links.outside > c.links.total) bad(where, "link counts exceed the total");
  const pinIds = new Map<string, Set<string>>();
  let lastRank = -1;
  side.nodes.forEach((n, i) => {
    if (n.rank <= lastRank) bad(`${where}.nodes[${i}]`, "nodes are not in rank order");
    lastRank = n.rank;
    if (n.id !== undefined && n.ambiguousId) bad(`${where}.nodes[${i}]`, "an ambiguous node has no id");
    // A PinId names exactly one pin of its node, so both ends of a stored link are unambiguous (F114).
    const ids = new Set<string>();
    n.pins.forEach((p, j) => {
      if (p.nameCut && !(p.cut && p.name.endsWith("…"))) bad(`${where}.nodes[${i}].pins[${j}]`, "a cut name must be marked cut and end with …");
      if (p.id === undefined) return;
      if (ids.has(p.id)) bad(`${where}.nodes[${i}].pins[${j}]`, "duplicate pin id in a node");
      ids.add(p.id);
    });
    if (n.id !== undefined) {
      if (pinIds.has(n.id)) bad(`${where}.nodes[${i}]`, "duplicate node id");
      pinIds.set(n.id, ids);
    }
  });
  let wires = 0;
  side.nodes.forEach((n, i) => n.pins.forEach((p, j) => {
    if (p.links.length && n.id === undefined) bad(`${where}.nodes[${i}].pins[${j}]`, "a link from a node without an id");
    if (p.links.length && p.id === undefined) bad(`${where}.nodes[${i}].pins[${j}]`, "a link from a pin without an id");
    for (const l of p.links) if (!pinIds.get(l.node)?.has(l.pin)) bad(`${where}.nodes[${i}].pins[${j}]`, "a link to a node or pin not stored on this side");
    if (p.direction === "out") wires += p.links.length;
  }));
  if (wires !== c.links.stored) bad(where, "stored links do not match the coverage");
  const stored = new Set(side.nodes.flatMap(n => (n.id !== undefined ? [n.id] : [])));
  const layoutStored = new Set([...view.layout.moved, ...view.layout.resized].filter(id => stored.has(id)));
  if (layoutStored.size !== c.layout.stored) bad(where, "stored layout nodes do not match the coverage");
}

function checkView(view: StoredGraphView, where: string, maxNodes: number, maxSideBytes: number): void {
  if (!view.before && !view.after) bad(where, "a view needs a side");
  // The API's answer bound relies on this cap, so it is checked on read, not trusted.
  for (const side of [view.before, view.after]) if (side && Buffer.byteLength(JSON.stringify(side), "utf8") > maxSideBytes) bad(where, "a side larger than the section's byte cap");
  for (const list of [view.layout.moved, view.layout.resized]) {
    for (let i = 1; i < list.length; i++) if (!(list[i - 1]! < list[i]!)) bad(where, "layout lists must be sorted and unique");
  }
  if (view.eligibility === "layout" && !(view.before && view.after)) bad(where, "a layout-only view needs both sides");
  const stored = new Set([view.before, view.after].flatMap(side => side?.nodes.flatMap(n => (n.id !== undefined ? [n.id] : [])) ?? []));
  for (const id of [...view.layout.moved, ...view.layout.resized]) if (!stored.has(id)) bad(where, "a layout node that is not stored");
  if (view.before) checkSide(view.before, `${where}.before`, maxNodes, view);
  if (view.after) checkSide(view.after, `${where}.after`, maxNodes, view);
}

export type GraphValidation = { ok: true } | { ok: false; detail: string };

const run = (f: () => void): GraphValidation => {
  try {
    f();
    return { ok: true };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, detail: e.message };
    throw e;
  }
};

/** One view, as the generator checks each before it may be stored (the section's caps). */
export function validateGraphView(value: unknown, maxNodes: number = GRAPH_VIEW_LIMITS.nodesPerSide, maxSideBytes: number = GRAPH_VIEW_LIMITS.bytesPerSide): GraphValidation {
  return run(() => {
    check(value, VIEW, "view");
    checkView(value as StoredGraphView, "view", maxNodes, maxSideBytes);
  });
}

/** A whole stored section (publication and every read). */
export function validateGraphViewSection(value: unknown): GraphValidation {
  return run(() => {
    check(value, SECTION, "graphViews");
    const s = value as StoredGraphViewSection;
    const b = s.budget, L = GRAPH_VIEW_LIMITS;
    if (b.bytes > L.viewBudget || b.nodesPerSide > L.nodesPerSide || b.bytesPerSide > L.bytesPerSide || b.viewsPerFile > L.viewsPerFile) bad("graphViews.budget", "a cap above the limits");
    if (s.views.length > b.viewsPerFile) bad("graphViews", "more views than its cap");
    const ids = new Set<string>();
    s.views.forEach((v, i) => {
      if (ids.has(v.id)) bad(`graphViews.views[${i}]`, "duplicate graph id");
      ids.add(v.id);
      checkView(v, `graphViews.views[${i}]`, b.nodesPerSide, b.bytesPerSide);
    });
    const kinds = (e: "semantic" | "layout") => s.views.filter(v => v.eligibility === e).length;
    if (kinds("semantic") > s.eligible.semantic || kinds("layout") > s.eligible.layout) bad("graphViews", "more views than eligible graphs");
    let last = -1;
    for (const o of s.omitted) {
      const at = OMIT_REASONS.indexOf(o.reason);
      if (at <= last || o.count === 0) bad("graphViews.omitted", "omissions must be in reason order, once each, with counts above 0");
      last = at;
    }
  });
}

/** The generator's sanitizer step for one view: a copy with only allow-listed fields (validate it next). */
export const rebuildGraphView = (value: unknown): unknown => rebuild(value, VIEW);

/**
 * The parts of a worker's section the generator keeps besides its views: eligible counts and the
 * worker's omissions (only known reasons with counts; anything else is dropped).
 */
export function rebuildSectionMeta(value: unknown): {
  budget: { nodesPerSide: number; bytesPerSide: number; viewsPerFile: number };
  eligible: { semantic: number; layout: number };
  omitted: Partial<Record<GraphOmitReason, number>>;
} | null {
  if (!isObj(value) || value.version !== GRAPH_SECTION_VERSION) return null;
  const count = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
  const e = value.eligible, b = value.budget;
  if (!isObj(e) || count(e.semantic) === null || count(e.layout) === null) return null;
  if (!isObj(b)) return null;
  const L = GRAPH_VIEW_LIMITS;
  const nodesPerSide = count(b.nodesPerSide), bytesPerSide = count(b.bytesPerSide), viewsPerFile = count(b.viewsPerFile);
  if (nodesPerSide === null || nodesPerSide > L.nodesPerSide || bytesPerSide === null || bytesPerSide > L.bytesPerSide
    || viewsPerFile === null || viewsPerFile > L.viewsPerFile) return null;
  const omitted: Partial<Record<GraphOmitReason, number>> = {};
  if (Array.isArray(value.omitted)) {
    for (const o of value.omitted) {
      if (!isObj(o) || typeof o.reason !== "string" || !(OMIT_REASONS as readonly string[]).includes(o.reason)) continue;
      const n = count(o.count);
      if (n !== null && n > 0) omitted[o.reason as GraphOmitReason] = (omitted[o.reason as GraphOmitReason] ?? 0) + n;
    }
  }
  return { budget: { nodesPerSide, bytesPerSide, viewsPerFile }, eligible: { semantic: count(e.semantic)!, layout: count(e.layout)! }, omitted };
}

/** Omission records in reason order, without zeros. */
export function omissionRecords(counts: Partial<Record<GraphOmitReason, number>>): StoredGraphViewSection["omitted"] {
  return OMIT_REASONS.filter(r => (counts[r] ?? 0) > 0).map(reason => ({ reason, count: counts[reason]! }));
}

/** Whether a stored file entry may carry a section: uasset-diff output of a diffed file. */
export const mayCarryGraphViews = (processing: { status?: unknown; handler?: unknown; output?: unknown }): boolean =>
  processing.status === "diffed" && processing.handler === "uasset-diff" && isObj(processing.output)
  && (processing.output.status === "ok" || processing.output.status === "partial");
