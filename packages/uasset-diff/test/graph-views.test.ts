// Graph views (design 5.4, 5.6, 5.7): which graphs get a view, which nodes a view stores, and
// that building views never changes the semantic result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { diffEvents } from "../src/diff.ts";
import { diffFiles } from "../src/files.ts";
import { createUassetHandler, uassetHandler } from "../src/handler.ts";
import { buildGraphViews, cutText, GRAPH_VIEW_CAPS, VIEW_TEXT, type GraphView, type GraphViewCaps, type GraphViewSection } from "../src/graph-views.ts";
import type { HandlerOutput } from "@lorehub/core";
import type { Graph, GraphNode, GraphPin, Snapshot } from "../src/snapshot.ts";

// ── synthetic Blueprints ────────────────────────────────────────────────────

const hex = (n: number) => n.toString(16).toUpperCase().padStart(8, "0");
/** A GUID in Unreal's text form; `tag` keeps node, graph and pin GUIDs apart. */
const G = (n: number, tag = "A") => `${tag.repeat(8)}-00000000-00000000-${hex(n)}`;
const pinIds = new Map<string, string>();
const pid = (node: string, pin: string) => {
  const key = `${node}/${pin}`;
  if (!pinIds.has(key)) pinIds.set(key, G(pinIds.size + 1, "B"));
  return pinIds.get(key)!;
};

const pin = (node: string, name: string, direction: "in" | "out"): GraphPin =>
  ({ id: pid(node, name), name, direction, type: "exec", defaultValue: "", links: [], linkedPins: [] });
/** A node with an exec input and output. */
const node = (id: string, title: string, pos: [number, number] = [0, 0], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, path: `BP_Test.EventGraph.${title.replace(/\W/g, "")}_${id.slice(-4)}`, class: "K2Node_CallFunction", title, pos,
  comment: "", enabled: true, pins: [pin(id, "execute", "in"), pin(id, "then", "out")], props: {}, ...extra,
});
/** Wires `from`'s "then" to `to`'s "execute", saved on both ends as Unreal does. */
function wire(from: GraphNode, to: GraphNode): void {
  const out = from.pins.find(p => p.name === "then")!, inp = to.pins.find(p => p.name === "execute")!;
  out.links.push(`${to.id}/execute`); out.linkedPins!.push({ node: to.id, pinId: inp.id! });
  inp.links.push(`${from.id}/then`); inp.linkedPins!.push({ node: from.id, pinId: out.id! });
}
const graph = (id: string, name: string, nodes: GraphNode[], kind = "function"): Graph => ({ id, name, kind, nodes });
const bp = (graphs: Graph[], over: Partial<Snapshot> = {}): Snapshot => ({
  asset: { path: "/Game/BP_Test", class: "Blueprint", engine: "5.8.4" },
  blueprint: { parentClass: "Actor", interfaces: [], variables: [], components: [], graphs, defaults: {} },
  errors: [], warnings: [], ...over,
});
const clone = <T>(v: T): T => structuredClone(v);
/** The section for a → b, built from the events the diff stores. */
const views = (a: Snapshot, b: Snapshot, caps: GraphViewCaps = GRAPH_VIEW_CAPS) => buildGraphViews(a, b, diffEvents(a, b), caps);
const ids = (s: NonNullable<GraphView["before"]>) => s.nodes.map(n => n.id);

/** A three-node chain in one function graph: Begin → Middle → End. */
function chain(): Snapshot {
  const nodes = [node(G(1), "Begin", [0, 0]), node(G(2), "Middle", [300, 0]), node(G(3), "End", [600, 0])];
  wire(nodes[0]!, nodes[1]!); wire(nodes[1]!, nodes[2]!);
  return bp([graph(G(100, "C"), "DoThing", nodes)]);
}

// ── eligibility (5.6) ───────────────────────────────────────────────────────

test("an unchanged Blueprint has a section with no views", () => {
  const s = views(chain(), chain())!;
  assert.deepEqual(s.views, []);
  assert.deepEqual(s.eligible, { semantic: 0, layout: 0 });
  assert.deepEqual(s.omitted, []);
});

test("S1: a graph with a node event gets a semantic view of both sides, the changed node first", () => {
  const a = chain(), b = chain();
  b.blueprint!.graphs[0]!.nodes.push(node(G(4), "Extra", [900, 0]));
  const s = views(a, b)!;
  assert.equal(s.views.length, 1);
  const v = s.views[0]!;
  assert.equal(v.eligibility, "semantic");
  assert.equal(v.complete, true);
  assert.equal(v.kind, "function");
  assert.deepEqual(ids(v.after!), [G(4), G(1), G(2), G(3)]); // the target, then the rest by GUID
  assert.deepEqual(ids(v.before!), [G(1), G(2), G(3)]);
  assert.deepEqual(v.after!.coverage, {
    mode: "full", nodes: { total: 4, stored: 4 }, changed: { total: 1, stored: 1 }, layout: { total: 0, stored: 0 },
    links: { total: 2, stored: 2, outside: 0 },
  });
  assert.equal(v.before!.coverage.changed.total, 0);
  // Ranks are shared by both sides.
  assert.equal(v.before!.nodes.find(n => n.id === G(2))!.rank, v.after!.nodes.find(n => n.id === G(2))!.rank);
  // Stored links name a stored node's GUID and its pin's PinId.
  assert.deepEqual(v.after!.nodes.find(n => n.id === G(1))!.pins.find(p => p.name === "then")!.links, [{ node: G(2), pin: pid(G(2), "execute") }]);
});

test("S2: an added graph gets a one-sided view; a removed one shows only its before side", () => {
  const a = chain(), b = chain();
  b.blueprint!.graphs.push(graph(G(101, "C"), "NewFunction", [node(G(9), "Entry")]));
  const added = views(a, b)!.views;
  assert.equal(added.length, 1);
  assert.equal(added[0]!.id, G(101, "C"));
  assert.equal(added[0]!.before, null);
  assert.deepEqual(ids(added[0]!.after!), [G(9)]);
  const removed = views(b, a)!.views;
  assert.equal(removed[0]!.after, null);
  assert.deepEqual(ids(removed[0]!.before!), [G(9)]);
});

test("a graph missing from an incomplete graph list is not shown as removed", () => {
  const a = chain(), b = chain();
  a.blueprint!.graphs.push(graph(G(101, "C"), "Lost", [node(G(9), "Entry")]));
  b.incomplete = ["graphs"];
  const s = views(a, b)!;
  assert.deepEqual(s.views, []);
  assert.deepEqual(s.eligible, { semantic: 0, layout: 0 });
});

test("L: a moved node with no event gives a layout view that names it", () => {
  const a = chain(), b = chain();
  b.blueprint!.graphs[0]!.nodes[2]!.pos = [640, 40];
  b.blueprint!.graphs[0]!.nodes[0]!.size = [200, 100];
  assert.deepEqual(diffEvents(a, b), []); // layout-only changes stay out of the semantic events
  const s = views(a, b)!;
  assert.deepEqual(s.eligible, { semantic: 0, layout: 1 });
  const v = s.views[0]!;
  assert.equal(v.eligibility, "layout");
  assert.deepEqual(v.layout, { moved: [G(3)], resized: [G(1)] });
  assert.deepEqual(ids(v.after!), [G(1), G(3), G(2)]); // layout nodes by GUID, then the neighbour
  assert.deepEqual(v.after!.coverage.layout, { total: 2, stored: 2 });
});

test("no layout view when a side's node list is incomplete, or for a node that failed to decode", () => {
  const a = chain(), b = chain();
  b.blueprint!.graphs[0]!.nodes[2]!.pos = [640, 40];
  assert.deepEqual(views(a, { ...b, incomplete: [`nodes:${G(100, "C")}`] })!.views, []);
  const failed = clone(b);
  failed.blueprint!.graphs[0]!.nodes[2]!.props = { $error: "unreadable" } as never;
  assert.deepEqual(views(a, failed)!.views, []);
});

test("an incomplete graph with an event is shown, marked not complete, and invents no additions", () => {
  const a = chain(), b = chain();
  b.blueprint!.graphs[0]!.nodes[0]!.comment = "changed";
  b.blueprint!.graphs[0]!.nodes.splice(2, 1); // End failed to decode
  b.incomplete = [`nodes:${G(100, "C")}`];
  const events = diffEvents(a, b);
  assert.ok(!events.some(e => e.kind === "node" && (e.op === "added" || e.op === "removed")));
  const v = buildGraphViews(a, b, events)!.views[0]!;
  assert.equal(v.complete, false);
  assert.deepEqual(v.layout, { moved: [], resized: [] });
});

// ── identity ───────────────────────────────────────────────────────────────

test("a duplicated graph GUID is omitted as ambiguous, not guessed", () => {
  const a = chain(), b = chain();
  b.blueprint!.graphs[0]!.nodes[0]!.comment = "changed";
  b.blueprint!.graphs.push(graph(G(100, "C"), "Twin", [node(G(7), "Other")]));
  const s = views(a, b)!;
  assert.deepEqual(s.views, []);
  assert.deepEqual(s.omitted, [{ reason: "ambiguous_identity", count: 1 }]);
});

test("a graph whose id is not a GUID is omitted as having no identity", () => {
  const a = chain(), b = chain();
  for (const s of [a, b]) s.blueprint!.graphs[0]!.id = "DoThing";
  b.blueprint!.graphs[0]!.nodes[0]!.comment = "changed";
  const s = views(a, b)!;
  assert.deepEqual(s.views, []);
  assert.deepEqual(s.omitted, [{ reason: "no_identity", count: 1 }]);
});

test("duplicated node GUIDs have no id in the view and no stored links: never targeted or connected", () => {
  const a = chain(), b = chain();
  const twin = node(G(2), "Twin", [300, 300]);
  wire(b.blueprint!.graphs[0]!.nodes[0]!, twin);
  b.blueprint!.graphs[0]!.nodes.push(twin, node(G(5), "New"));
  const v = views(a, b)!.views[0]!;
  const dup = v.after!.nodes.filter(n => n.ambiguousId);
  assert.equal(dup.length, 2);
  for (const n of dup) assert.equal(n.id, undefined);
  // The duplicate is ambiguous on both sides, though it is single on the before side.
  assert.equal(v.before!.nodes.find(n => n.title === "Middle")!.ambiguousId, true);
  for (const s of [v.before!, v.after!]) for (const n of s.nodes) for (const p of n.pins) {
    for (const l of p.links) assert.notEqual(l.node, G(2));
  }
  // Begin's "then" links to both Middle and Twin on the after side: both stay outside.
  const then = v.after!.nodes.find(n => n.id === G(1))!.pins.find(p => p.name === "then")!;
  assert.deepEqual(then.links, []);
  assert.equal(then.outside, 2);
});

test("a class change has no graph views", () => {
  const a = chain(), b = chain();
  b.asset.class = "WidgetBlueprint";
  assert.equal(views(a, b), null);
  assert.equal(views(chain(), { ...chain(), blueprint: undefined, generic: { exports: {} } as never }), null);
});

// ── focused views (5.7) ────────────────────────────────────────────────────

/** A 2000-node chain with node 1500 changed. */
function long(changed: boolean): Snapshot {
  const nodes = Array.from({ length: 2000 }, (_, i) => node(G(i + 1), `N${i + 1}`, [i * 10, 0]));
  for (let i = 0; i + 1 < nodes.length; i++) wire(nodes[i]!, nodes[i + 1]!);
  if (changed) nodes[1499]!.comment = "changed";
  return bp([graph(G(100, "C"), "Big", nodes)]);
}

test("a 2000-node graph is focused: 1000 nodes per side, the target and its neighbours first, links counted exactly", () => {
  const v = views(long(false), long(true))!.views[0]!;
  for (const s of [v.before!, v.after!]) {
    assert.equal(s.coverage.mode, "focused");
    assert.deepEqual(s.coverage.nodes, { total: 2000, stored: 1000 });
    assert.deepEqual(s.coverage.changed, { total: 1, stored: 1 });
    assert.deepEqual(ids(s).slice(0, 3), [G(1500), G(1499), G(1501)]);
    // The rest by GUID: N1 … N997 (N1499 and N1501 already placed).
    assert.equal(s.nodes.at(-1)!.id, G(997));
    // 1999 wires; stored ones join two stored nodes; outside ones have one stored end.
    let stored = 0, outside = 0;
    for (const n of s.nodes) for (const p of n.pins) if (p.direction === "out") { stored += p.links.length; outside += p.outside ?? 0; }
    assert.equal(s.coverage.links.total, 1999);
    assert.equal(s.coverage.links.stored, stored);
    assert.equal(stored, 996 + 2); // N1…N997 chain, and N1499→N1500→N1501
    assert.equal(s.coverage.links.outside, 3); // N997→N998, N1498→N1499, N1501→N1502
  }
});

test("the per-side byte cap focuses a view too, and the prefix stays in rank order", () => {
  const a = chain(), b = chain();
  b.blueprint!.graphs[0]!.nodes[1]!.comment = "changed";
  const caps = { ...GRAPH_VIEW_CAPS, bytesPerSide: 512 + 1200 };
  const v = views(a, b, caps)!.views[0]!;
  assert.equal(v.after!.coverage.mode, "focused");
  assert.ok(v.after!.nodes.length >= 1 && v.after!.nodes.length < 3);
  assert.equal(v.after!.nodes[0]!.id, G(2));
  assert.ok(Buffer.byteLength(JSON.stringify(v.after)) <= caps.bytesPerSide);
});

test("views are deterministic: node order in the asset doesn't change them", () => {
  const a = chain(), b = chain();
  b.blueprint!.graphs[0]!.nodes[1]!.comment = "changed";
  const b2 = clone(b);
  b2.blueprint!.graphs[0]!.nodes.reverse();
  assert.deepEqual(views(a, b), views(a, b2));
  assert.equal(JSON.stringify(views(a, b)), JSON.stringify(views(clone(a), clone(b))));
});

// ── caps on a file ─────────────────────────────────────────────────────────

/** `n` function graphs, each with one changed node. */
function many(n: number): [Snapshot, Snapshot] {
  const make = (changed: boolean) => bp(Array.from({ length: n }, (_, i) => {
    const x = node(G(i + 1), `Call${i}`);
    if (changed) x.comment = "changed";
    return graph(G(200 + i, "C"), `F${i}`, [x]);
  }));
  return [make(false), make(true)];
}

test("views past viewsPerFile or the file's byte budget are counted as omitted", () => {
  const [a, b] = many(3);
  const capped = views(a, b, { ...GRAPH_VIEW_CAPS, viewsPerFile: 2 })!;
  assert.deepEqual(capped.views.map(v => v.id), [G(200, "C"), G(201, "C")]);
  assert.deepEqual(capped.omitted, [{ reason: "max_views", count: 1 }]);
  assert.deepEqual(capped.eligible, { semantic: 3, layout: 0 });
  const one = Buffer.byteLength(JSON.stringify(views(a, b)!.views[0]));
  const budget = views(a, b, { ...GRAPH_VIEW_CAPS, viewBudget: one * 2 })!;
  assert.equal(budget.views.length, 1); // two views need a comma more
  assert.deepEqual(budget.omitted, [{ reason: "file_budget", count: 2 }]);
  assert.equal(budget.budget.bytes, one * 2);
});

// ── text ───────────────────────────────────────────────────────────────────

test("long text is cut with a marker, never splitting a surrogate pair", () => {
  assert.equal(cutText("abc", 3), "abc");
  assert.equal(cutText("abcd", 3), "ab…");
  assert.equal(cutText("a😀b", 3), "a…"); // the pair is not split
  const a = chain(), b = chain();
  b.blueprint!.graphs[0]!.nodes[0]!.comment = "x".repeat(5000);
  const v = views(a, b)!.views[0]!;
  const n = v.after!.nodes.find(x => x.id === G(1))!;
  assert.equal(n.comment.length, VIEW_TEXT.comment);
  assert.ok(n.comment.endsWith("…"));
  assert.equal(n.cut, true);
  assert.equal(v.before!.nodes.find(x => x.id === G(1))!.cut, undefined);
});

test("a view never carries a node's full object path, only its name", () => {
  const a = chain(), b = chain();
  b.blueprint!.graphs[0]!.nodes[0]!.comment = "changed";
  const text = JSON.stringify(views(a, b));
  assert.ok(!text.includes("BP_Test.EventGraph"));
  assert.equal(views(a, b)!.views[0]!.after!.nodes[0]!.object, "Begin_0001");
});

// ── samples (local only) ────────────────────────────────────────────────────

const sample = (name: string) => fileURLToPath(new URL(`../../../samples/${name}.uasset`, import.meta.url));
const pair = (name: string) => [sample(`${name}-Before`), sample(`${name}-After`)] as const;
const sampleTest = (name: string, sampleName: string, fn: (before: string, after: string) => void) => {
  const [before, after] = pair(sampleName);
  test(name, { skip: !(existsSync(before) && existsSync(after)) && "local samples missing" }, () => fn(before, after));
};
const handle = (before: string, after: string) => uassetHandler.diff(readFileSync(before), readFileSync(after), before) as HandlerOutput;

for (const name of ["BP_Exp-ChangeCall", "BP_Exp-MoveNode", "BP_Exp-Multi", "ABP_Unarmed-UE56"]) {
  sampleTest(`${name}: views leave the semantic result unchanged`, name, (before, after) => {
    const out = handle(before, after);
    // The handler's result is the standalone differ's result, byte for byte.
    assert.equal(JSON.stringify(out.result), JSON.stringify(diffFiles(before, after)));
    assert.ok(!("graphViews" in (out.result as object)));
    const s = out.graphViews as GraphViewSection;
    assert.ok(s && s.views.length > 0);
    for (const v of s.views) for (const side of [v.before, v.after]) if (side) {
      assert.ok(Buffer.byteLength(JSON.stringify(side)) <= GRAPH_VIEW_CAPS.bytesPerSide);
    }
  });
}

sampleTest("BP_Exp-MoveNode: a moved node is a layout view with no events", "BP_Exp-MoveNode", (before, after) => {
  const out = handle(before, after);
  assert.equal(out.status, "ok");
  assert.deepEqual((out.result as { changes: unknown[] }).changes, []);
  const s = out.graphViews as GraphViewSection;
  assert.deepEqual(s.eligible, { semantic: 0, layout: 1 });
  assert.equal(s.views[0]!.layout.moved.length, 1);
});

test("S3: a nested graph whose owner node was added gets a one-sided view", () => {
  const a = chain(), b = chain();
  const owner = node(G(50), "Composite");
  b.blueprint!.graphs[0]!.nodes.push(owner);
  b.blueprint!.graphs.push({ ...graph(G(102, "C"), "Inner", [node(G(51), "Tunnel")], "subgraph"), parent: { graph: G(100, "C"), node: G(50) } });
  const events = diffEvents(a, b);
  assert.ok(!events.some(e => e.kind === "graph"), "the nested graph is not an event of its own");
  const s = buildGraphViews(a, b, events)!;
  const inner = s.views.find(v => v.id === G(102, "C"))!;
  assert.equal(inner.before, null);
  assert.deepEqual(ids(inner.after!), [G(51)]);
  assert.deepEqual(inner.parent, { graph: G(100, "C"), node: G(50) });
  assert.deepEqual(s.eligible, { semantic: 2, layout: 0 });
});

test("1,500 changed nodes of 2,000: the first 1,000 targets in event order are stored, the rest counted", () => {
  const make = (changed: boolean) => {
    const s = long(false);
    if (changed) for (const n of s.blueprint!.graphs[0]!.nodes.slice(0, 1500)) n.comment = "changed";
    return s;
  };
  const a = make(false), b = make(true);
  const events = diffEvents(a, b);
  assert.equal(events.length, 1500);
  const v = buildGraphViews(a, b, events)!.views[0]!;
  const order = events.map(e => (e as { owner?: { id: string }; id?: string }).owner?.id ?? (e as { id: string }).id);
  for (const s of [v.before!, v.after!]) {
    assert.deepEqual(s.coverage.changed, { total: 1500, stored: 1000 });
    assert.deepEqual(ids(s), order.slice(0, 1000));
    assert.deepEqual(s.nodes.map(n => n.rank), Array.from({ length: 1000 }, (_, i) => i));
  }
});

// ── review F113, F114, F116 ─────────────────────────────────────────────────

test("F114: a PinId shared by two pins of a node identifies neither; links through them are outside, never guessed", () => {
  const a = chain(), b = chain();
  b.blueprint!.graphs[0]!.nodes[0]!.comment = "changed";
  for (const s of [a, b]) {
    const middle = s.blueprint!.graphs[0]!.nodes[1]!;
    middle.pins.push({ ...pin(middle.id, "extra", "in"), id: middle.pins[0]!.id }); // the same PinId as "execute"
  }
  const v = views(a, b)!.views[0]!;
  for (const side of [v.before!, v.after!]) {
    const middle = side.nodes.find(n => n.id === G(2))!;
    assert.deepEqual(middle.pins.filter(p => p.name === "execute" || p.name === "extra").map(p => p.id), [undefined, undefined]);
    assert.deepEqual(middle.pins.find(p => p.name === "execute")!.links, [], "no link from a pin without an identity");
    const then = side.nodes.find(n => n.id === G(1))!.pins.find(p => p.name === "then")!;
    assert.deepEqual([then.links, then.outside], [[], 1], "no link to it either");
    assert.deepEqual(side.coverage.links, { total: 2, stored: 1, outside: 1 });
  }
});

test("F113: a cut pin name is marked nameCut; other cut text marks only cut", () => {
  const a = chain(), b = chain();
  const begin = b.blueprint!.graphs[0]!.nodes[0]!;
  begin.comment = "changed";
  begin.pins.push({ ...pin(begin.id, "long", "in"), name: "N".repeat(300) }, { ...pin(begin.id, "dflt", "in"), defaultValue: "d".repeat(2000) });
  const n = views(a, b)!.views[0]!.after!.nodes.find(x => x.id === G(1))!;
  const long = n.pins.find(p => p.name.startsWith("NNN"))!, dflt = n.pins.find(p => p.name === "dflt")!;
  assert.deepEqual([long.nameCut, long.cut, long.name.length], [true, true, VIEW_TEXT.name]);
  assert.deepEqual([dflt.nameCut, dflt.cut], [undefined, true]);
});

sampleTest("F116: with graph views off the handler builds none, and its result is the same", "BP_Exp-ChangeCall", (before, after) => {
  const off = createUassetHandler({ graphViews: false }).diff(readFileSync(before), readFileSync(after), before) as HandlerOutput;
  const on = handle(before, after);
  assert.equal("graphViews" in off, false);
  assert.ok(on.graphViews);
  assert.equal(JSON.stringify(off.result), JSON.stringify(on.result));
  assert.deepEqual([off.status, off.summary, off.warnings], [on.status, on.summary, on.warnings]);
});
