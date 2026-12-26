// Stage 3 graph viewer, pure parts: the T3D adapter (repository text stays text), the viewer's
// layout, focus and coverage logic, and the API client's graph-view parsing. No DOM, no renderer;
// the drawn page is checked in a browser by scripts/graph-viewer (docs/web-app.md, "Graph views").
import { test } from "node:test";
import assert from "node:assert/strict";
import type { GraphCoverage, GraphNodeView, GraphPinView, GraphSideView, GraphViewAnswer } from "@lorehub/api-types";
import { FORMATTED_TEXT, friendlyName, GENERIC_CLASS, nodeClass, quote, sideToT3D, storedGuid, t3dGuid } from "../src/lib/t3d.ts";
import {
  breadcrumb, coverageNote, coverageText, defaultDrawn, eventsNotice, expectedDrawing, firstChange, focusWindow, layoutOf, navigate, omittedText, RENDER_CAP, rowTargets,
  sideHighlights, wireKey,
} from "../src/lib/graph.ts";
import { createApi } from "../src/lib/api.ts";
import { RepositoryIdentities } from "../src/lib/identity.ts";

const G = (n: number) => `${n.toString(16).toUpperCase().padStart(8, "0")}-00000000-00000000-0000000A`;
const P = (n: number) => `${n.toString(16).toUpperCase().padStart(8, "0")}-00000000-00000000-0000000B`;
const full = (n: number): GraphCoverage => ({ mode: "full", nodes: { total: n, stored: n }, changed: { total: 0, stored: 0 }, layout: { total: 0, stored: 0 }, links: { total: 0, stored: 0, outside: 0 } });
const pin = (over: Partial<GraphPinView> = {}): GraphPinView => ({ name: "then", direction: "out", defaultValue: "", links: [], ...over });
const node = (i: number, over: Partial<GraphNodeView> = {}): GraphNodeView =>
  ({ id: G(i), object: `K2Node_CallFunction_${i}`, class: "K2Node_CallFunction", classPath: "/Script/BlueprintGraph.K2Node_CallFunction", title: `Node ${i}`, pos: [i * 100, 0], comment: "", enabled: true, rank: i, pins: [], ...over });
const side = (nodes: GraphNodeView[]): GraphSideView => ({ coverage: full(nodes.length), nodes });

/** The renderer's unescapeString, for checking round trips. */
const unquote = (s: string) => s.slice(1, -1).replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));

test("T3D: hostile names, titles, comments, defaults and paths stay inside quoted strings", () => {
  const hostile = [`<script>alert(1)</script>`, `"' ) , End Object\nBegin Object Class=/Script/X Name="Injected"`, `\\" LinkedTo=(Injected 0,) \\`, "tab\there\r\nline"];
  const n = node(0, {
    object: hostile[1]!, title: hostile[0]!, comment: hostile[1]!, classPath: `/Script/X Name="Injected"\nEnd Object`, class: "K2Node_<b>",
    display: { FunctionReference: { MemberParent: hostile[2], MemberName: hostile[1] }, CustomFunctionName: hostile[3] },
    pins: [pin({ id: P(0), name: hostile[1]!, friendlyName: hostile[0], defaultValue: hostile[2]!, direction: "in" })],
  });
  const t3d = sideToT3D(side([n, node(1)]), [0, 1]);
  const lines = t3d.split("\n");
  // Structure only from the adapter: two objects, each opened and closed once at a line start.
  assert.equal(lines.filter(l => l.startsWith("Begin Object")).length, 2);
  assert.equal(lines.filter(l => l === "End Object").length, 2);
  assert.ok(!t3d.includes("Injected\""), "no unescaped quote closes a string early");
  assert.ok(lines[0]!.startsWith(`Begin Object Class=${GENERIC_CLASS} Name="LoreHubNode_0"`), "unsafe class path and name replaced");
  assert.ok(!t3d.includes(hostile[1]!.split("\n")[0]! + "\n"), "newlines are escaped");
  for (const s of hostile) assert.equal(unquote(quote(s)), s.replace(/\r\n/g, "\n"));
  // Every quoted value reads back as the original text.
  assert.ok(t3d.includes(`NodeComment=${quote(hostile[1]!)}`));
  assert.ok(t3d.includes(`DefaultValue=${quote(hostile[2]!)}`));
});

test("T3D: class paths, synthetic names, links to drawn nodes only, ambiguous GUIDs, size and pin flags", () => {
  assert.equal(nodeClass(node(0)), "/Script/BlueprintGraph.K2Node_CallFunction");
  assert.equal(nodeClass(node(0, { classPath: undefined, class: "K2Node_IfThenElse" })), "/Script/BlueprintGraph.K2Node_IfThenElse");
  assert.equal(nodeClass(node(0, { classPath: "bad path", class: "bad class" })), GENERIC_CLASS);
  assert.equal(storedGuid(t3dGuid(G(5))), G(5));
  assert.equal(storedGuid("not a guid"), null);

  const a = node(0, { pins: [pin({ id: P(0), links: [{ node: G(1), pin: P(1) }, { node: G(2), pin: P(2) }] })] });
  const b = node(1, { pins: [pin({ id: P(1), direction: "in", name: "execute", links: [{ node: G(0), pin: P(0) }] })], size: [300, 0] });
  const c = node(2, { ambiguousId: true, size: [400, 200], advancedPinDisplay: "Hidden" });
  const s = side([a, b, c]);
  const t3d = sideToT3D(s, [0, 1]);
  assert.ok(t3d.includes(`LinkedTo=(LoreHubNode_1 ${t3dGuid(P(1))},)`), "a link to a drawn node");
  assert.ok(!t3d.includes(t3dGuid(P(2))), "no link to a node not drawn");
  assert.ok(!t3d.includes("NodeWidth"), "a size with a zero side is not written");
  const withC = sideToT3D(s, [0, 1, 2]);
  assert.ok(!withC.includes(t3dGuid(G(2))), "an ambiguous GUID is neither NodeGuid nor a link target");
  assert.ok(withC.includes("NodeWidth=400") && withC.includes("NodeHeight=200") && withC.includes("AdvancedPinDisplay=Hidden"));

  const flagged = node(3, { pins: [
    pin({ name: "self", friendlyName: "Target", flags: { hidden: true, notConnectable: false, advanced: true, orphaned: false } }),
    pin({ name: "ActionValue_X", friendlyName: `{PinDisplayName} {ProtoPinDisplayName} [PinDisplayName="Action Value", ProtoPinDisplayName="X"]` }),
  ] });
  const f = sideToT3D(side([flagged]), [0]);
  assert.ok(f.includes(`PinFriendlyName="Target"`) && f.includes("bHidden=True") && f.includes("bAdvancedView=True"));
  assert.ok(f.includes(`PinFriendlyName="Action Value X"`), "a friendly name saved as an FText format is written as Unreal shows it");
  assert.ok(FORMATTED_TEXT.test("{0} items [0=3]") && !FORMATTED_TEXT.test("Option [0]") && !FORMATTED_TEXT.test("Is Valid"));
});

test("T3D: a pin's name saved as a format is filled in; what needs more than that is left to the renderer", () => {
  const split = (parent: string, field: string) => `{PinDisplayName} {ProtoPinDisplayName} [PinDisplayName=${JSON.stringify(parent)}, ProtoPinDisplayName=${JSON.stringify(field)}]`;
  assert.equal(friendlyName(split("Quest", "Reward")), "Quest Reward");
  assert.equal(friendlyName(split(split("Quest", "Place"), "X")), "Quest Place X", "a split pin of a split pin");
  assert.equal(friendlyName(split('Say "hi" [a=1], {b}', "C:\\x")), 'Say "hi" [a=1], {b} C:\\x', "an argument's own text is not read as a format");
  assert.equal(friendlyName("{0} of {1} [0=3, 1=-2.5]"), "3 of -2.5", "numbered arguments");
  assert.equal(friendlyName("Option [0]"), "Option [0]", "an ordinary name");
  for (const kept of ["{0} item{0}|plural(one=,other=s) [0=3]", `{A} {B} [A="x"]`, "`{A`} {A} [A=\"x\"]", `{A} [A="x", junk=]`]) assert.equal(friendlyName(kept), null, kept);
  const fields = sideToT3D(side([node(0, { pins: [
    pin({ id: P(0), name: "Quest_Reward_4_0123456789ABCDEF0123456789ABCDEF", friendlyName: split("Quest", "Reward") }),
    pin({ id: P(1), name: "Count", friendlyName: "{0} item{0}|plural(one=,other=s) [0=3]" }),
  ] })]), [0]);
  assert.ok(fields.includes(`PinFriendlyName="Quest Reward"`), "a Blueprint struct's field, without the GUID in its pin name");
  assert.equal((fields.match(/PinFriendlyName/g) ?? []).length, 1, "a format that can't be filled in is not written");
});

test("T3D: a macro's path ends in `:`, as Unreal writes it, so the renderer can name the node", () => {
  const written = (MacroGraph: string) => /MacroGraph=\/Script\/Engine\.EdGraph'("[^"]*")'/
    .exec(sideToT3D(side([node(0, { class: "K2Node_MacroInstance", display: { MacroGraphReference: { MacroGraph } } })]), [0]))?.[1];
  const std = "/Engine/EditorBlueprintResources/StandardMacros.StandardMacros";
  assert.equal(written(`${std}.IsValid`), `"${std}:IsValid"`);
  assert.equal(written(`${std}.Do N`), `"${std}:Do N"`, "a name with a space");
  assert.equal(written("BP_Door.OpenOnce"), `"BP_Door:OpenOnce"`, "a macro of the same Blueprint");
  assert.equal(written(`${std}:IsValid`), `"${std}:IsValid"`, "already written that way");
});

test("compact nodes (vendored patch 5): Unreal's titles; a name from the asset never finds a built-in", async () => {
  const file = new URL("../vendor/ueblueprint/js/decoding/compactNodes.js", import.meta.url).href;
  const { compactTitle, isCompact } = await import(file) as { compactTitle(e: unknown): unknown; isCompact(e: unknown): boolean };
  const entity = (cls: string, parent?: string, name?: string) => ({
    getClass: () => cls, ...(parent !== undefined && { FunctionReference: { MemberParent: { path: parent }, MemberName: name } }),
  });
  const call = (library: string, name: string) => entity("/Script/BlueprintGraph.K2Node_CallFunction", `/Script/Engine.${library}`, name);
  assert.equal(compactTitle(entity("/Script/BlueprintGraph.K2Node_EnumEquality")), "==");
  assert.equal(compactTitle(call("KismetArrayLibrary", "Array_Remove")), "REMOVE INDEX");
  assert.ok(isCompact(call("KismetMathLibrary", "Less_IntInt")) && compactTitle(call("KismetMathLibrary", "Less_IntInt")) === undefined, "the renderer's own title");
  for (const other of [call("KismetSystemLibrary", "PrintString"), call("KismetArrayLibrary", "Array_Set"), entity("/Script/BlueprintGraph.K2Node_Event")]) assert.equal(isCompact(other), false);
  for (const name of ["constructor", "toString", "__proto__"]) for (const e of [entity(name), entity("x", name, name), call("KismetArrayLibrary", name)]) assert.equal(compactTitle(e), undefined, name);
});

test("layout: side by side within R, else one side (after first; before for a removed graph); the first R drawn", () => {
  const sized = (n: number) => side(Array.from({ length: n }, (_, i) => node(i)));
  assert.deepEqual(layoutOf({ before: sized(10), after: sized(10) }, 20), { mode: "both" });
  assert.deepEqual(layoutOf({ before: sized(10), after: sized(11) }, 20), { mode: "single", first: "after", toggle: true });
  assert.deepEqual(layoutOf({ before: sized(5), after: null }, 20), { mode: "single", first: "before", toggle: false });
  assert.deepEqual(layoutOf({ before: null, after: sized(5) }, 20), { mode: "single", first: "after", toggle: false });
  assert.deepEqual(defaultDrawn(sized(5), 3), [0, 1, 2]);
  assert.equal(defaultDrawn(sized(RENDER_CAP + 5)).length, RENDER_CAP);
  assert.equal(RENDER_CAP, 400, "R as measured (docs/web-app.md)");
});

test("focus window: the node, then its one-hop neighbours by GUID ascending, at most R", () => {
  const link = (to: number) => ({ node: G(to), pin: P(to) });
  const nodes = [
    node(0), node(9, { pins: [pin({ links: [link(5)] })] }), node(5, { pins: [pin({ links: [link(9), link(3)] })] }),
    node(3), node(7, { pins: [pin({ links: [link(5)] })] }), node(8, { ambiguousId: true, pins: [pin({ links: [link(5)] })] }),
  ];
  const s = side(nodes);
  // Node 5 links to 9 and 3; 7 links to it; the ambiguous node identifies nothing.
  assert.deepEqual(focusWindow(s, G(5), 10), [2, 3, 4, 1]);
  assert.deepEqual(focusWindow(s, G(5), 2), [2, 3]);
  assert.equal(focusWindow(s, G(42), 10), null);
  assert.equal(focusWindow(s, G(8), 10), null);
});

const view = (over: Partial<GraphViewAnswer> = {}): GraphViewAnswer => ({
  repositoryId: "0".repeat(32), revision: "b".repeat(64), generation: "1".repeat(32), processorVersion: "3", entry: 0, path: "Content/BP.uasset",
  graph: { id: G(100), name: "EventGraph", label: null, kind: "event_graph", parent: null, complete: true, eligibility: "semantic", layout: { moved: [], resized: [] } },
  before: side([node(0, { pins: [pin({ id: P(0), links: [{ node: G(1), pin: P(1) }] })] }), node(1, { pins: [pin({ id: P(1), direction: "in" })] })]),
  after: side([node(0), node(2)]),
  marks: { before: { nodes: [[G(1), "moved"], [G(0), "rewired"]], wires: [[0, 0, 1, 0, "removed"]] }, after: { nodes: [[G(2), "added"]], wires: [] } },
  events: [
    { index: 0, op: "changed", kind: "graph", name: "EventGraph", text: "Graph changed", located: "graph_level", target: { before: null, after: null } },
    { index: 1, op: "rewired", kind: "link", name: "then", text: "Link rewired", located: "located", target: { before: G(1), after: G(2) } },
  ],
  eventsInGraph: 2, eventsShown: 2, eventsNotStored: 0, limited: false,
  ...over,
});

test("highlights, first change and row targets come from the route only", () => {
  const v = view();
  const h = sideHighlights(v.before, v.marks.before);
  assert.equal(h.nodes.get(G(0)), "rewired");
  assert.equal(h.wires.get(wireKey(G(0), P(0), G(1), P(1))), "removed");
  assert.equal(firstChange(v, "before"), G(1), "the first row with a target on that side");
  assert.equal(firstChange(view({ events: [] }), "before"), G(0), "else the first semantic mark, not a layout one");
  assert.deepEqual(rowTargets(v.events[0]!), {});
  assert.deepEqual(rowTargets(v.events[1]!), { before: G(1), after: G(2) });
});

test("coverage, omissions and event notices in words; breadcrumbs link stored ancestors", () => {
  assert.equal(coverageText(full(1)), "All 1 node stored");
  assert.equal(coverageText({ mode: "focused", nodes: { total: 1200, stored: 1000 }, changed: { total: 5, stored: 4 }, layout: { total: 3, stored: 1 }, links: { total: 9, stored: 7, outside: 2 } }),
    "Showing 1,000 of 1,200 nodes, the changes first; 4 of 5 changed nodes; 1 of 3 nodes with only a layout change; 2 connections lead outside this view");
  assert.equal(omittedText([]), null);
  assert.match(omittedText([{ reason: "max_views", count: 2 }, { reason: "withheld", count: 1 }])!, /^3 more graphs have .*2 the file has more graphs.*1 withheld/);
  assert.equal(eventsNotice(view()), null);
  assert.equal(eventsNotice({ eventsInGraph: 9, eventsShown: 4, eventsNotStored: 2, limited: true }), "4 of 9 changes in this graph are listed; 2 more changes of this file are not listed anywhere.");
  // On the page: nothing for a whole graph, else what is missing in a few words.
  assert.equal(coverageNote(full(3)), null);
  const part = { mode: "focused" as const, nodes: { total: 1200, stored: 1000 }, changed: { total: 5, stored: 5 }, layout: { total: 0, stored: 0 }, links: { total: 9, stored: 9, outside: 0 } };
  assert.equal(coverageNote(part), "showing 1,000 of 1,200 nodes, the changed ones first");
  assert.equal(coverageNote({ ...part, changed: { total: 5, stored: 3 } }), "2 changed nodes are not shown", "a change that is missing comes first");
  assert.equal(coverageNote({ ...full(3), links: { total: 1, stored: 1, outside: 1 } }), "some of this graph is not shown");

  const machine = { id: G(1), name: "Locomotion", label: "AnimGraph > Locomotion", kind: "state_machine" as const, parent: { graph: G(0), node: G(9) }, complete: true, eligibility: "semantic" as const };
  const state = { ...machine, id: G(2), name: "Idle", label: "AnimGraph > Locomotion > Idle", kind: "state" as const, parent: { graph: G(1), node: G(8) } };
  assert.deepEqual(breadcrumb([machine, state], state), [{ name: "AnimGraph", id: null }, { name: "Locomotion", id: G(1) }, { name: "Idle", id: G(2) }]);
  assert.deepEqual(breadcrumb([state], { ...state, label: null }), [{ name: "Idle", id: G(2) }]);
});

test("the API client checks a graph view: identity, graph id, targets and wire marks", async () => {
  const REV = "b".repeat(64), GEN = "1".repeat(32), ID = "0".repeat(32);
  let body: unknown = view();
  const fetchImpl = async (url: string) => {
    if (url.endsWith("/repositories")) return Response.json([{ server: "local", name: "game", id: ID }]);
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  };
  const api = createApi(fetchImpl, new RepositoryIdentities());
  const get = (path = "Content/BP.uasset") => api.graphView("local", "game", REV, GEN, 0, path, G(100));
  const ok = await get();
  assert.deepEqual(ok.events[1]!.target, { before: G(1), after: G(2) });

  const bad: [string, (v: GraphViewAnswer) => unknown][] = [
    ["a target that is not a GUID", v => ({ ...v, events: [{ ...v.events[0], target: { before: "<b>", after: null } }, v.events[1]] })],
    ["a wire mark naming no stored pin", v => ({ ...v, marks: { ...v.marks, before: { ...v.marks.before, wires: [[0, 5, 1, 0, "removed"]] } } })],
    ["another graph", v => ({ ...v, graph: { ...v.graph, id: G(101) } })],
    ["another generation", v => ({ ...v, generation: "2".repeat(32) })],
    ["stored count unlike the nodes", v => ({ ...v, after: { ...v.after, coverage: full(5) } })],
    ["more events than shown", v => ({ ...v, eventsShown: 1 })],
  ];
  for (const [what, make] of bad) {
    body = make(view());
    await assert.rejects(get(), `${what} is refused`);
  }
  // F120: an answer about another file of the report is refused, the index's as the view's.
  body = view();
  await assert.rejects(get("Content/Other.uasset"), /different file/);
  body = { ...view(), eligible: { semantic: 1, layout: 0 }, views: [], omitted: [] };
  await assert.rejects(api.graphIndex("local", "game", REV, GEN, 0, "Content/Other.uasset"), /different file/);
  await api.graphIndex("local", "game", REV, GEN, 0, "Content/BP.uasset");
});

test("F117: a change's ends on both sides are kept while one side is drawn, with focused windows beyond R", () => {
  // 12 nodes a side, R = 4: two rewired links whose ends are stored at ranks 8–11, outside the first 4.
  const link = (to: number) => ({ node: G(to), pin: P(to) });
  const chain = (n: number, links: Record<number, number>) =>
    side(Array.from({ length: n }, (_, i) => node(i, { pins: [pin({ id: P(i), links: links[i] !== undefined ? [link(links[i]!)] : [] })] })));
  const v = { before: chain(12, { 7: 8, 9: 10 }), after: chain(12, { 7: 9, 9: 11 }) };
  const cap = 4;
  const first = { before: G(8), after: G(9) }, second = { before: G(10), after: G(11) };

  // After shown; the second rewire: both ends kept, each side with its own focused window.
  let n = navigate(v, {}, second, "after", true, cap);
  assert.deepEqual(n.focus, second);
  assert.equal(n.shown, "after");
  assert.deepEqual(n.windows.after, { guid: G(11), nodes: focusWindow(v.after, G(11), cap) });
  assert.deepEqual(n.windows.before, { guid: G(10), nodes: focusWindow(v.before, G(10), cap) });
  assert.ok(n.windows.before!.nodes.includes(10), "the before end is in the before side's window");
  // Toggling to Before shows that window and that end: nothing else to compute.
  // The first rewire replaces both sides' windows and targets.
  n = navigate(v, n.windows, first, "before", true, cap);
  assert.deepEqual(n.focus, first);
  assert.equal(n.windows.before!.guid, G(8), "the before end was not drawn: a new window");
  assert.ok(n.windows.after!.nodes.includes(9), "the after end is already in the after window (its neighbour 11's): kept");
  // A node added on the after side: the before side drops its focus and window; the shown side switches.
  n = navigate(v, n.windows, { after: G(2) }, "before", true, cap);
  assert.deepEqual(n.focus, { after: G(2) });
  assert.equal(n.windows.before, undefined);
  assert.equal(n.windows.after, undefined, "a node in the first R needs no window");
  assert.equal(n.shown, "after");
  // Both sides drawn: no switch. A target that is not stored is reported, not skipped.
  n = navigate(v, {}, { before: G(99), after: G(1) }, "after", false, cap);
  assert.deepEqual(n.missing, ["before"]);
  assert.deepEqual(n.focus, { after: G(1) });
});

test("F119: what a mount must draw: drawn GUIDs, marked wires between drawn nodes, hidden and collapsed pins apart", () => {
  const out = (id: number, links: number[], flags?: GraphPinView["flags"]) =>
    pin({ id: P(id), links: links.map(t => ({ node: G(t), pin: P(t) })), ...(flags && { flags }) });
  const nodes = [
    node(0, { pins: [out(0, [1]), out(10, [2], { hidden: true, notConnectable: false, advanced: false, orphaned: false })] }),
    node(1, { pins: [pin({ id: P(1), direction: "in" })] }),
    node(2, { advancedPinDisplay: "Hidden", pins: [pin({ id: P(2), direction: "in", flags: { hidden: false, notConnectable: false, advanced: true, orphaned: false } })] }),
    node(3, { pins: [out(3, [4])] }), node(4), node(5, { ambiguousId: true }),
  ];
  const s = side(nodes);
  const wires = new Map([[wireKey(G(0), P(0), G(1), P(1)), "added" as const], [wireKey(G(0), P(10), G(2), P(2)), "added" as const], [wireKey(G(3), P(3), G(4), P(4)), "removed" as const]]);
  const e = expectedDrawing(s, [0, 1, 2, 3, 5], { nodes: new Map(), wires });
  assert.deepEqual(e.nodes, [G(0), G(1), G(2), G(3)], "an ambiguous node is drawn but identifies nothing");
  assert.deepEqual([...e.wires], [wireKey(G(0), P(0), G(1), P(1))]);
  assert.equal(e.hiddenWires, 1, "the wire on a hidden pin (and collapsed advanced pin) is not expected");
  // Node 4 is not drawn: its marked wire is a render-window choice, not counted.
});
