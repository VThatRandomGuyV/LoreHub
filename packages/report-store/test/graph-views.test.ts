// Stored graph views (design 5.5, 5.8): strict validation, the sanitizer's rebuild, and the
// highlight projection the API serves. Views are written by hand here; the differ's own output
// is checked against this validator in apps/cli/test/graph-section.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GRAPH_VIEW_LIMITS, graphHighlights, mayCarryGraphViews, rebuildGraphView, rebuildSectionMeta, validateGraphView, validateGraphViewSection,
  type StoredGraphView, type StoredGraphViewSection, type StoredSideView, type StoredViewNode, type StoredViewPin,
} from "../src/index.ts";

const hex = (n: number) => n.toString(16).toUpperCase().padStart(8, "0");
const G = (n: number, tag = "A") => `${tag.repeat(8)}-00000000-00000000-${hex(n)}`;
const GRAPH = G(100, "C");
const P = (node: number, pin: "execute" | "then" | "other") => G(node * 10 + (pin === "execute" ? 1 : pin === "then" ? 2 : 3), "B");

const pin = (node: number, name: "execute" | "then" | "other", direction: "in" | "out", links: [number, "execute" | "then"][] = []): StoredViewPin =>
  ({ id: P(node, name), name, direction, defaultValue: "", links: links.map(([n, p]) => ({ node: G(n), pin: P(n, p) })) });
const node = (n: number, rank: number, pins: StoredViewPin[], extra: Partial<StoredViewNode> = {}): StoredViewNode =>
  ({ id: G(n), object: `N_${n}`, class: "K2Node_CallFunction", title: `N${n}`, pos: [n * 100, 0], comment: "", enabled: true, rank, pins, ...extra });
/** A full side: counts follow the nodes. */
function side(nodes: StoredViewNode[], changed = 0): StoredSideView {
  const links = nodes.reduce((sum, n) => sum + n.pins.filter(p => p.direction === "out").reduce((s, p) => s + p.links.length, 0), 0);
  return {
    coverage: {
      mode: "full", nodes: { total: nodes.length, stored: nodes.length }, changed: { total: changed, stored: changed },
      layout: { total: 0, stored: 0 }, links: { total: links, stored: links, outside: 0 },
    },
    nodes,
  };
}

/**
 * Before: 1 → 2. After: 1 → 3 (node 3 added; the link from 1's "then" now goes to 3), and 2 moved.
 * Ranks: 3, 1, 2 (targets by event order), shared by both sides.
 */
function view(): StoredGraphView {
  return {
    id: GRAPH, name: "DoThing", kind: "function", complete: true, eligibility: "semantic",
    layout: { moved: [], resized: [] },
    before: side([
      node(1, 1, [pin(1, "execute", "in"), pin(1, "then", "out", [[2, "execute"]])]),
      node(2, 2, [pin(2, "execute", "in", [[1, "then"]]), pin(2, "then", "out")]),
    ], 1),
    after: side([
      node(3, 0, [pin(3, "execute", "in", [[1, "then"]]), pin(3, "then", "out")]),
      node(1, 1, [pin(1, "execute", "in"), pin(1, "then", "out", [[3, "execute"]])]),
      node(2, 2, [pin(2, "execute", "in"), pin(2, "then", "out")]),
    ], 2),
  };
}
const section = (views: StoredGraphView[] = [view()]): StoredGraphViewSection => ({
  version: 1,
  budget: { bytes: GRAPH_VIEW_LIMITS.viewBudget, nodesPerSide: 1000, bytesPerSide: GRAPH_VIEW_LIMITS.bytesPerSide, viewsPerFile: 64 },
  eligible: { semantic: views.length, layout: 0 },
  views,
  omitted: [],
});
const graphRef = { id: GRAPH, name: "DoThing" };
const end = (n: number, pin: string) => ({ node: G(n), nodeName: `N${n}`, pin });
const ADDED = { op: "added", kind: "node", id: G(3), name: "N3", graph: graphRef, text: "Node added: N3" };
const REWIRED = { op: "rewired", kind: "link", name: "then", graph: graphRef, from: end(1, "then"), to: end(3, "execute"), end: "to", before: end(2, "execute"), text: "Link rewired" };

const fails = (v: unknown, pattern: RegExp) => {
  const r = validateGraphViewSection(v);
  assert.equal(r.ok, false);
  assert.match((r as { detail: string }).detail, pattern);
};
const mutate = (f: (s: StoredGraphViewSection) => void) => { const s = structuredClone(section()); f(s); return s; };

// ── validation (5.8) ───────────────────────────────────────────────────────

test("a well-formed section and view validate", () => {
  assert.deepEqual(validateGraphViewSection(section()), { ok: true });
  assert.deepEqual(validateGraphView(view()), { ok: true });
  assert.deepEqual(validateGraphViewSection(section([])), { ok: true });
});

test("exact keys: an unknown field anywhere fails", () => {
  fails({ ...section(), extra: 1 }, /unknown key "extra"/);
  fails(mutate(s => { (s.views[0]!.after!.nodes[0] as unknown as Record<string, unknown>).path = "/Game/BP.Node"; }), /unknown key "path"/);
  fails(mutate(s => { (s.views[0]!.after!.nodes[0]!.pins[0] as unknown as Record<string, unknown>).linkedTo = []; }), /unknown key/);
});

test("links to a node or pin not stored on that side are refused", () => {
  fails(mutate(s => { s.views[0]!.before!.nodes[0]!.pins[1]!.links = [{ node: G(3), pin: P(3, "execute") }]; }), /not stored on this side/);
  fails(mutate(s => { s.views[0]!.before!.nodes[0]!.pins[1]!.links = [{ node: G(2), pin: P(2, "other") }]; }), /not stored on this side/);
});

test("coverage and order must agree with the stored nodes", () => {
  fails(mutate(s => { s.views[0]!.after!.coverage.links = { total: 3, stored: 2, outside: 0 }; s.views[0]!.after!.nodes[1]!.pins[1]!.links = []; }), /stored links do not match/);
  fails(mutate(s => { s.views[0]!.after!.coverage.nodes.total = 4; }), /a full view must store every node/);
  fails(mutate(s => { s.views[0]!.after!.nodes.reverse(); }), /rank order/);
  fails(mutate(s => { s.views[0]!.after!.nodes[0]!.ambiguousId = true; }), /ambiguous node has no id/);
  fails(mutate(s => { s.views[0]!.layout.moved = [G(9)]; }), /layout node that is not stored/);
  fails(mutate(s => { s.views[0]!.layout.moved = [G(2), G(1)]; }), /sorted and unique/);
  fails(mutate(s => { s.views.push(structuredClone(s.views[0]!)); s.eligible.semantic = 2; }), /duplicate graph id/);
  fails(mutate(s => { s.eligible.semantic = 0; }), /more views than eligible/);
  fails(mutate(s => { s.views[0]!.before = null; s.views[0]!.after = null; }), /needs a side/);
});

test("types, ranges and caps are enforced", () => {
  fails(mutate(s => { s.views[0]!.id = "not-a-guid"; }), /not a GUID/);
  fails(mutate(s => { s.views[0]!.after!.nodes[0]!.pos = [1e8, 0]; }), /out of range/);
  fails(mutate(s => { s.views[0]!.after!.nodes[0]!.title = "x".repeat(257); }), /at most 256/);
  fails(mutate(s => { s.budget.nodesPerSide = 1001; }), /cap above the limits/);
  fails(mutate(s => { s.omitted = [{ reason: "max_views", count: 1 }, { reason: "ambiguous_identity", count: 1 }]; }), /reason order/);
  fails(mutate(s => { s.omitted = [{ reason: "max_views", count: 0 }]; }), /reason order/);
  fails(mutate(s => { s.version = 2 as 1; }), /out of range/);
  fails(mutate(s => { s.budget.bytesPerSide = 500; }), /larger than the section's byte cap/);
  assert.equal(validateGraphView(view(), 2).ok, false); // the section's own node cap
});

test("the sanitizer's rebuild keeps only schema fields, so the result validates", () => {
  const dirty = { ...view(), secret: "x", after: { ...view().after!, extra: 1, nodes: view().after!.nodes.map(n => ({ ...n, path: "/Game/X", pins: n.pins.map(p => ({ ...p, raw: 1 })) })) } };
  assert.equal(validateGraphView(dirty).ok, false);
  const clean = rebuildGraphView(dirty);
  assert.deepEqual(validateGraphView(clean), { ok: true });
  assert.ok(!JSON.stringify(clean).includes("/Game/X"));
  assert.deepEqual(clean, view());
});

test("section metadata is rebuilt from known reasons only, and refused past the limits", () => {
  const meta = rebuildSectionMeta({ ...section(), omitted: [{ reason: "max_views", count: 2 }, { reason: "made_up", count: 9 }, { reason: "withheld", count: -1 }] });
  assert.deepEqual(meta, { budget: { nodesPerSide: 1000, bytesPerSide: GRAPH_VIEW_LIMITS.bytesPerSide, viewsPerFile: 64 }, eligible: { semantic: 1, layout: 0 }, omitted: { max_views: 2 } });
  assert.equal(rebuildSectionMeta({ ...section(), version: 2 }), null);
  assert.equal(rebuildSectionMeta({ ...section(), budget: { ...section().budget, viewsPerFile: 65 } }), null);
});

test("only diffed uasset-diff output that compared may carry views", () => {
  assert.equal(mayCarryGraphViews({ status: "diffed", handler: "uasset-diff", output: { status: "partial" } }), true);
  assert.equal(mayCarryGraphViews({ status: "diffed", handler: "uasset-diff", output: { status: "error" } }), false);
  assert.equal(mayCarryGraphViews({ status: "error", handler: "uasset-diff", output: { status: "ok" } }), false);
  assert.equal(mayCarryGraphViews({ status: "diffed", handler: "other", output: { status: "ok" } }), false);
});

// ── highlights (5.5) ───────────────────────────────────────────────────────

test("an added node and a rewired link: the new wire added after, the old wire removed before", () => {
  const h = graphHighlights([ADDED, REWIRED], view());
  assert.deepEqual(h.events, [
    { index: 0, located: "located", target: { before: null, after: G(3) } },
    // Rewired at its "to" end: the new end (N3) after, the old end (N2) before.
    { index: 1, located: "located", target: { before: G(2), after: G(3) } },
  ]);
  assert.deepEqual(h.marks.after, {
    nodes: [[G(3), "added"], [G(1), "rewired"]],
    wires: [[1, 1, 0, 0, "added"]],
  });
  assert.deepEqual(h.marks.before, {
    nodes: [[G(1), "rewired"], [G(2), "rewired"]],
    wires: [[0, 1, 1, 0, "removed"]],
  });
});

test("events of other graphs are ignored; graph-level events list as graph_level", () => {
  const other = { ...ADDED, graph: { id: G(101, "C"), name: "Other" } };
  const graphLevel = { op: "modified", kind: "property", name: "Category", owner: { kind: "graph", id: GRAPH, name: "DoThing" }, text: "x" };
  const renamed = { op: "renamed", kind: "graph", id: GRAPH, name: "DoThing", before: "Old", after: "DoThing", text: "x" };
  const h = graphHighlights([other, graphLevel, renamed], view());
  assert.deepEqual(h.events, [{ index: 1, located: "graph_level", target: { before: null, after: null } }, { index: 2, located: "graph_level", target: { before: null, after: null } }]);
  assert.deepEqual(h.marks.after.nodes, []);
});

test("an input that gained or lost its connection marks the wires into it, on the side that has them", () => {
  // Before: 1 → 2. After: 1 → 3. As an input's own event (issue #76), 3 gained and 2 lost its connection.
  const value = (n: number, before: unknown, after: unknown) =>
    ({ op: "changed", kind: "pin", name: "execute", field: "value", owner: { kind: "node", id: G(n), name: `N${n}` }, graph: graphRef, before, after, text: "x" });
  const sources = { links: 1, from: [{ node: G(1), nodeName: "N1", pin: "then", only: true }], default: "0" };
  const lost = graphHighlights([value(2, sources, "10")], view());
  assert.deepEqual(lost.events, [{ index: 0, located: "located", target: { before: G(2), after: G(2) } }]);
  assert.deepEqual(lost.marks.before, { nodes: [[G(1), "rewired"], [G(2), "modified"]], wires: [[0, 1, 1, 0, "removed"]] });
  assert.deepEqual(lost.marks.after, { nodes: [[G(2), "modified"]], wires: [] });
  const gained = graphHighlights([ADDED, value(3, "10", sources)], view());
  assert.deepEqual(gained.marks.after, { nodes: [[G(3), "added"], [G(1), "rewired"]], wires: [[1, 1, 0, 0, "added"]] });
  // A wire the view does not store is said to be missing, and a name two pins share marks none.
  const w = view();
  w.before!.nodes[1]!.pins[0]!.links = [];
  w.before!.nodes[1]!.pins[0]!.outside = 1;
  assert.equal(graphHighlights([value(2, sources, "10")], w).events[0]!.located, "partial");
  const twice = view();
  twice.before!.nodes[1]!.pins.push(pin(2, "execute", "in"));
  assert.deepEqual([graphHighlights([value(2, sources, "10")], twice).events[0]!.located, graphHighlights([value(2, sources, "10")], twice).marks.before.wires], ["ambiguous", []]);
});

test("a duplicate pin name is ambiguous: the node is marked, the wire is not", () => {
  const v = view();
  v.after!.nodes[1]!.pins.push({ ...pin(1, "other", "out"), name: "then" });
  const h = graphHighlights([REWIRED], v);
  assert.deepEqual(h.events, [{ index: 0, located: "ambiguous", target: { before: G(2), after: G(3) } }]);
  assert.deepEqual(h.marks.after, { nodes: [[G(3), "rewired"], [G(1), "rewired"]], wires: [] });
});

test("a target outside the stored view is not_stored, never guessed", () => {
  const missing = { ...ADDED, id: G(7) };
  const half = { op: "added", kind: "link", name: "then", graph: graphRef, from: end(1, "then"), to: end(7, "execute"), text: "x" };
  const h = graphHighlights([missing, half], view());
  assert.deepEqual(h.events, [{ index: 0, located: "not_stored", target: { before: null, after: null } }, { index: 1, located: "partial", target: { before: null, after: G(1) } }]);
  assert.deepEqual(h.marks.after, { nodes: [[G(1), "rewired"]], wires: [] });
});

test("a node change marks both sides; layout lists mark moved and resized below semantic marks", () => {
  const v = view();
  v.layout = { moved: [G(2)], resized: [G(1)] };
  v.before!.coverage.layout = { total: 2, stored: 2 };
  v.after!.coverage.layout = { total: 2, stored: 2 };
  assert.deepEqual(validateGraphView(v), { ok: true });
  const modified = { op: "modified", kind: "pin", name: "then", owner: { kind: "node", id: G(1), name: "N1" }, graph: graphRef, text: "x" };
  const h = graphHighlights([modified], v);
  assert.deepEqual(h.events, [{ index: 0, located: "located", target: { before: G(1), after: G(1) } }]);
  assert.deepEqual(h.marks.before.nodes, [[G(1), "modified"], [G(2), "moved"]]);
  assert.deepEqual(h.marks.after.nodes, [[G(1), "modified"], [G(2), "moved"]]);
});

test("malformed event fields locate nothing and throw nothing", () => {
  const bad = [null, 3, { kind: "link", op: "added", graph: graphRef, from: "x", to: 1 }, { kind: "node", op: "added", graph: graphRef, id: 5 }];
  const h = graphHighlights(bad, view());
  assert.deepEqual(h.events, [{ index: 2, located: "not_stored", target: { before: null, after: null } }, { index: 3, located: "not_stored", target: { before: null, after: null } }]);
});

// ── review F113, F114 ───────────────────────────────────────────────────────

test("F113: a pin whose default (not name) was cut still counts: two pins with the name stay ambiguous", () => {
  // The review's case: two same-direction pins named "then", one with a cut default. Before, the cut
  // pin was skipped and the wire resolved to the other one.
  const v = view();
  v.before!.nodes[0]!.pins.push({ ...pin(1, "other", "out"), name: "then", defaultValue: "x…", cut: true });
  const h = graphHighlights([REWIRED], v);
  assert.equal(h.events[0]!.located, "ambiguous");
  assert.deepEqual(h.marks.before.wires, [], "the old wire is not guessed");
  assert.deepEqual(h.marks.after.wires, [[1, 1, 0, 0, "added"]], "the after side is unaffected");
});

test("F113: a cut default alone doesn't make a single pin ambiguous; a cut name that could match does", () => {
  const v = view();
  v.before!.nodes[0]!.pins[1] = { ...v.before!.nodes[0]!.pins[1]!, defaultValue: "x…", cut: true };
  assert.equal(graphHighlights([REWIRED], v).events[0]!.located, "located");

  const long = "L".repeat(300);
  const cutName = `${"L".repeat(255)}…`;
  const w = view();
  w.after!.nodes[0]!.pins.push({ ...pin(3, "other", "in"), name: cutName, nameCut: true, cut: true });
  assert.deepEqual(validateGraphView(w), { ok: true });
  const toLong = { ...REWIRED, to: end(3, long) };
  assert.equal(graphHighlights([toLong], w).events[0]!.located, "ambiguous", "a long name may be the cut pin's");
  assert.equal(graphHighlights([REWIRED], w).events[0]!.located, "located", "a cut name that can't match doesn't block another pin");
  // nameCut is only valid on a cut name.
  const bad = view();
  bad.after!.nodes[0]!.pins[0] = { ...bad.after!.nodes[0]!.pins[0]!, nameCut: true };
  assert.match((validateGraphView(bad) as { detail: string }).detail, /cut name must be marked cut/);
});

test("F114: PinIds are unique within a node, and a stored link starts at a pin with an id", () => {
  fails(mutate(s => { s.views[0]!.after!.nodes[2]!.pins[1]!.id = s.views[0]!.after!.nodes[2]!.pins[0]!.id; }), /duplicate pin id in a node/);
  fails(mutate(s => { delete s.views[0]!.after!.nodes[1]!.pins[1]!.id; s.views[0]!.after!.nodes[0]!.pins[0]!.links = []; }), /a link from a pin without an id/);
});
