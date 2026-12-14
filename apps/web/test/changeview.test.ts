// The G1.5 change view (docs/design/replay-findings-bulk-plan.md, section 7.3): grouping by full id
// chains, folding, plain wording with the original text, flat fallbacks and row accounting.
// Pure functions over made-up reports in the API's shape: no DOM, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProjectedRecord, RecordSegment, RecordValue, ReportFile, SemanticDiff } from "@lorehub/api-types";
import { accountsForEveryRow, buildFileView, chainOf, ENTITY_FOLD_MIN, FOLD_MIN, placedIndexes, wording, type FileView, type Group } from "../src/lib/changeview.ts";
import { colourOf, showValue } from "../src/lib/valueformat.ts";
import { diffed, event } from "./report-data.ts";

const seg = (id: string | undefined, label: string, cut = false): RecordSegment => ({ label, ...(id !== undefined && { id }), ...(cut && { cut: true }) });
const exact = (type: RecordValue["type"], text: string): RecordValue => ({ type, text, exact: true });
const rec = (op: string, kind: string, section: RecordSegment[], extra: Partial<ProjectedRecord> = {}): ProjectedRecord => ({ op, kind, section, ...extra });

/** A unity-diff or godot-diff file whose rows are summary lines with the given records (all stored). */
function engineFile(handler: "unity-diff" | "godot-diff", rows: Array<[string, ProjectedRecord | null]>, s: Partial<SemanticDiff> = {}): ReportFile {
  const items = rows.map(([, r]) => r);
  const shown = items.findIndex(r => r === null);
  const prefix = (shown < 0 ? items : items.slice(0, shown)) as ProjectedRecord[];
  return {
    ...diffed("Assets/a.prefab", {
      assetClass: null, events: [], graphIds: [], summary: rows.map(([t]) => t), eventCount: rows.length, eventsShown: rows.length,
      records: { state: "stored", shown: prefix.length, items: prefix }, limitations: [], ...s,
    }),
    handler,
  };
}

const labels = (groups: Group[]): unknown => groups.map(g => [g.label, g.rows.map(r => r.index), labels(g.children)]);
const view = (f: ReportFile): FileView => {
  const v = buildFileView(f);
  assert.ok(accountsForEveryRow(v), "every row sent is placed exactly once");
  return v;
};

const go = (id: string, name: string) => seg(id, name);
const prop = (field: string, b: string, a: string) => ({ field: [field], before: exact("int", b), after: exact("int", a) });

test("Unity: GameObject → component → property, by full fileID chains, in first-appearance order", () => {
  const f = engineFile("unity-diff", [
    ["Player/Transform: m_LocalPosition.x 0 → 1", rec("changed", "property", [go("10", "Player"), seg("11", "Transform")], { field: ["m_LocalPosition", "x"], before: exact("float", "0"), after: exact("float", "1") })],
    ["Player: m_Name A → B", rec("changed", "property", [go("10", "Player")], { field: ["m_Name"], before: exact("string", "A"), after: exact("string", "B") })],
    ["Enemy/Transform: m_LocalScale.x 1 → 2", rec("changed", "property", [go("20", "Enemy"), seg("21", "Transform")], { field: ["m_LocalScale", "x"], before: exact("float", "1"), after: exact("float", "2") })],
    ["Player/Transform: m_LocalPosition.y 0 → 3", rec("changed", "property", [go("10", "Player"), seg("11", "Transform")], { field: ["m_LocalPosition", "y"], before: exact("float", "0"), after: exact("float", "3") })],
  ]);
  const v = view(f);
  assert.equal(v.mode, "sectioned");
  assert.equal(v.categories.length, 1);
  assert.deepEqual(labels(v.categories[0]!.groups), [
    ["Player", [1], [["Transform", [0, 3], []]]],
    ["Enemy", [], [["Transform", [2], []]]],
  ]);
  assert.equal(v.categories[0]!.groups[0]!.total, 3, "a section counts the rows inside it");
  assert.deepEqual(v.other, []);
});

test("grouping never uses labels: a missing, invalid or ambiguous id sends the row to Other changes, in order", () => {
  const f = engineFile("unity-diff", [
    // Same labels, different ids: two sections, never merged by name.
    ["a", rec("changed", "property", [go("10", "Door")], prop("m_X", "1", "2"))],
    ["b", rec("changed", "property", [go("30", "Door")], prop("m_X", "1", "5"))],
    // The handler left the GameObject id out (ambiguous parent, F170): not grouped.
    ["c", rec("changed", "property", [seg(undefined, "Door", true), seg("31", "Light")], prop("m_Y", "1", "2"))],
    // Not a fileID: fails the id grammar.
    ["d", rec("changed", "property", [go("not-an-id", "Door")], prop("m_Z", "1", "2"))],
    ["e", rec("changed", "property", [go("10", "Door")], prop("m_W", "1", "2"))],
  ]);
  const v = view(f);
  assert.deepEqual(labels(v.categories[0]!.groups), [["Door", [0, 4], []], ["Door", [1], []]]);
  assert.deepEqual(v.other.map(r => r.text), ["c", "d"]);
  assert.equal(chainOf("unity-diff", rec("added", "object", [])), null, "an empty section groups nothing");
});

test("Godot: nodes, resources and connections are their own sections; the file header first", () => {
  const f = engineFile("godot-diff", [
    ["conn added", rec("added", "connection", [seg('conn:["A","pressed",".","_on"]', "A.pressed → .._on")])],
    ["node speed", rec("changed", "node", [seg("node:Player", "Player")], { field: ["speed"], before: exact("int", "2"), after: exact("int", "4") })],
    ["sub", rec("changed", "sub_resource", [seg("sub:Shape_1", "RectangleShape2D Shape_1")], { field: ["size"], before: exact("vector", "Vector2(1, 2)"), after: exact("vector", "Vector2(3, 4)") })],
    ["file", rec("changed", "file", [seg("file", "file")], { field: ["(kind)"], before: exact("string", "scene"), after: exact("string", "resource") })],
    // A removed node has no id (godot-diff records.ts): it stands alone.
    ["node removed", rec("removed", "node", [seg(undefined, "Old")])],
  ]);
  const v = view(f);
  assert.deepEqual(v.categories.map(c => [c.title, c.total]), [["File", 1], ["Nodes", 1], ["Resources", 1], ["Connections", 1]]);
  assert.deepEqual(v.other.map(r => r.text), ["node removed"]);
});

test("Unreal: Level → actor → component from object paths; Blueprint rows keep their grouping", () => {
  const events = [
    event(0, { op: "changed", kind: "property", name: "bHidden", text: "Level.Lamp: bHidden false → true" }),
    event(1, { op: "added", kind: "variable", name: "Speed", text: "Variable added: Speed" }),
    event(2, { op: "changed", kind: "property", name: "Intensity", text: "Level.Lamp.Light: Intensity 1 → 2" }),
  ];
  const items = [
    rec("changed", "property", [seg("object:Level", "Level"), seg("object:Level.Lamp", "Lamp")], { field: ["bHidden"], before: exact("bool", "false"), after: exact("bool", "true") }),
    rec("added", "variable", [seg("variable:ABCD", "Speed")]),
    rec("changed", "property", [seg("object:Level", "Level"), seg("object:Level.Lamp", "Lamp"), seg("object:Level.Lamp.Light", "Light")], { field: ["Intensity"], before: exact("float", "1"), after: exact("float", "2") }),
  ];
  const f = diffed("Content/Map.umap", { assetClass: "World", events, records: { state: "stored", shown: 3, items }, limitations: [] });
  const v = view(f);
  assert.equal(v.mode, "sectioned");
  assert.deepEqual(labels(v.categories[0]!.groups), [["Level", [], [["Lamp", [0], [["Light", [2], []]]]]]]);
  assert.deepEqual(v.blueprint.map(r => r.index), [1], "variables, graphs and nodes stay with the existing Blueprint groups");
});

test("folding: equal op, kind, field and exact typed values across distinct ids fold, and keep every original row", () => {
  const rows: Array<[string, ProjectedRecord]> = [0, 1, 2, 3].map(n =>
    [`Actor${n}: bLocked false → true`, rec("changed", "property", [seg("object:L", "L"), seg(`object:L.A${n}`, `A${n}`)], { field: ["bLocked"], before: exact("bool", "false"), after: exact("bool", "true") })]);
  const events = rows.map(([text, r], i) => event(i, { op: r.op, kind: r.kind, text }));
  const f = diffed("Content/Map.umap", { events, records: { state: "stored", shown: 4, items: rows.map(([, r]) => r) }, limitations: [] });
  const v = view(f);
  assert.equal(v.folds.length, 1);
  assert.deepEqual(v.folds[0]!.rows.map(r => r.text), rows.map(([t]) => t), "the fold lists every original row, in order");
  assert.deepEqual(v.folds[0]!.where[2], ["L", "A2"]);
  assert.equal(v.categories.length, 0, "folded rows are not repeated in their sections");
});

test("folding is refused for anything short of exact, equal, uncut data on distinct identities", () => {
  const base = (n: number, extra: Partial<ProjectedRecord> = {}): ProjectedRecord =>
    rec("changed", "property", [go(String(100 + n), `G${n}`)], { field: ["m_Enabled"], before: exact("int", "1"), after: exact("int", "0"), ...extra });
  const cases: Array<[string, (n: number) => ProjectedRecord]> = [
    ["one value differs", n => base(n, n === 2 ? { after: exact("int", "2") } : {})],
    ["same text, different type", n => base(n, n === 2 ? { after: exact("float", "0") } : {})],
    ["a value is not exact", n => base(n, n === 2 ? { after: { type: "int", text: "0" } } : {})],
    ["a value is cut", n => base(n, n === 2 ? { after: { type: "int", text: "0", cut: true } } : {})],
    ["a field is cut", n => base(n, n === 2 ? { fieldCut: true } : {})],
    ["a different field", n => base(n, n === 2 ? { field: ["m_IsActive"] } : {})],
    ["the same identity twice", n => base(n === 2 ? 1 : n)],
  ];
  for (const [what, make] of cases) {
    const f = engineFile("unity-diff", [0, 1, 2].map(n => [`row ${n}`, make(n)]));
    const v = view(f);
    assert.equal(v.folds.length, 0, what);
  }
  // Fewer than FOLD_MIN alike rows stay in their sections.
  const two = view(engineFile("unity-diff", [0, 1].map(n => [`row ${n}`, base(n)])));
  assert.equal(two.folds.length, 0);
  assert.equal(FOLD_MIN, 3);
});

test("additions and removals never fold together; F171 reference-valued overrides never fold or get reworded", () => {
  const added = (n: number) => rec("added", "connection", [seg(`conn:["@Area2D@${n}","body_entered",".","_hit"]`, `@Area2D@${n}`)]);
  const removed = (n: number) => rec("removed", "connection", [seg(`conn:["@Area2D@${n + 10}","body_entered",".","_hit"]`, `@Area2D@${n + 10}`)]);
  const many = Array.from({ length: ENTITY_FOLD_MIN }, (_, n) => n);
  const v = view(engineFile("godot-diff", many.flatMap(n => [[`+${n}`, added(n)], [`-${n}`, removed(n)]] as Array<[string, ProjectedRecord]>)));
  const connections = v.categories.find(c => c.key === "connections")!;
  assert.deepEqual(connections.folds.map(f => [f.scope, f.rows[0]!.record!.op, f.rows.length]), [["section", "added", 10], ["section", "removed", 10]],
    "two folds, one per op: no claim that they are equivalent");
  assert.deepEqual([v.folds.length, connections.groups.length, connections.total], [0, 0, 20]);

  // unity-diff records an added or removed override with an objectReference as display-only text (F171).
  const override = (n: number) => rec("added", "override", [go(String(500 + n), `Prefab${n}`)], {
    field: ["m_Modification", "m_Modifications", "{fileID: 7}", "m_Target"], after: { type: "other", text: "0 (objectReference Player (Transform))" },
  });
  const rows: Array<[string, ProjectedRecord]> = [0, 1, 2].map(n => [`Prefab${n}: override added: m_Target on {fileID: 7} = 0 (objectReference Player (Transform))`, override(n)]);
  const u = view(engineFile("unity-diff", rows));
  assert.equal(u.folds.length, 0);
  assert.equal(wording("unity-diff", override(0)), null, "the original text is shown");
});

test("whole objects fold only among sibling leaves: a new GameObject keeps its components listed", () => {
  // One new GameObject with 12 components, and 12 new GameObjects each with one component.
  const rows: Array<[string, ProjectedRecord]> = [["Big: added", rec("added", "object", [go("1", "Big")])]];
  for (let n = 0; n < 12; n++) rows.push([`Big/C${n}: added`, rec("added", "object", [go("1", "Big"), seg(String(100 + n), `C${n}`)])]);
  for (let n = 0; n < 12; n++) {
    rows.push([`G${n}: added`, rec("added", "object", [go(String(200 + n), `G${n}`)])]);
    rows.push([`G${n}/Transform: added`, rec("added", "object", [go(String(200 + n), `G${n}`), seg(String(300 + n), "Transform")])]);
  }
  const v = view(engineFile("unity-diff", rows));
  const big = v.categories[0]!.groups[0]!;
  assert.deepEqual([big.label, big.rows.length, big.folds.length], ["Big", 1, 1], "Big's 12 components fold inside Big");
  assert.equal(big.folds[0]!.rows.length, 12);
  // The G sections are not leaves (each has a component), and each Transform is alone under its parent.
  assert.deepEqual([v.categories[0]!.folds.length, v.folds.length, v.categories[0]!.groups.length], [0, 0, 13]);
  // Fewer than ENTITY_FOLD_MIN siblings stay listed.
  const few = view(engineFile("unity-diff", [0, 1, 2].map(n => [`x${n}`, rec("added", "object", [go(String(n + 1), `X${n}`)])])));
  assert.deepEqual([few.categories[0]!.folds.length, few.categories[0]!.groups.length], [0, 3]);
});

test("plain wording comes from complete records only; otherwise the original text", () => {
  const changed = rec("changed", "property", [go("1", "P")], { field: ["m_Speed"], before: exact("float", "2"), after: exact("float", "4") });
  assert.deepEqual(wording("unity-diff", changed), { title: "m_Speed", before: showValue(changed.before!), after: showValue(changed.after!) });
  assert.equal(wording("unity-diff", { ...changed, field: ["m_Materials", "[0]", "m_Color"] })!.title, "m_Materials[0].m_Color");
  assert.equal(wording("godot-diff", rec("added", "node", [seg("node:A", "A")], { field: ["position"], after: exact("vector", "Vector2(1, 2)") }))!.title, "position added");
  assert.equal(wording("godot-diff", rec("renamed", "node", [seg("node:A", "A")], { field: ["@name"], before: exact("string", "A"), after: exact("string", "B") }))!.title, "Renamed");
  assert.equal(wording("godot-diff", rec("added", "group", [seg("node:A", "A")], { field: ["@groups"], after: exact("string", "\"enemies\"") }))!.title, "Added to group");
  const refused: Array<[string, ProjectedRecord | null]> = [
    ["no record", null],
    ["no field", rec("added", "object", [go("1", "P")])],
    ["a cut field", { ...changed, fieldCut: true }],
    ["a cut value", { ...changed, after: { type: "float", text: "4…", cut: true } }],
    ["a missing side", { ...changed, before: undefined }],
    ["display-only text", { ...changed, after: { type: "other", text: "(3 elements)" } }],
    ["the handler cut the row", { ...changed, textCut: true }],
    ["the response cut the row", { ...changed, rowCut: true }],
    ["an op without a template", { ...changed, op: "reordered" }],
    ["an override", { ...changed, kind: "override" }],
  ];
  for (const [what, r] of refused) assert.equal(wording("unity-diff", r), null, what);
});

test("values: vectors, colours with a swatch, numbers and references; cut values as sent", () => {
  assert.equal(showValue(exact("vector", "{x: 1, y: 2.5, z: -3}")).text, "(1, 2.5, -3)");
  assert.equal(showValue(exact("vector", "{x: 0, y: 0, z: 0, w: 1}")).text, "(0, 0, 0, 1)");
  assert.equal(showValue(exact("vector", "Vector3(1, 2, 3)")).text, "(1, 2, 3)");
  const c = showValue(exact("color", "{r: 1, g: 0.5, b: 0, a: 1}"));
  assert.deepEqual([c.text, c.rgba], ["(1, 0.5, 0, 1)", [1, 0.5, 0, 1]]);
  assert.deepEqual(colourOf("Color(0.2, 0.4, 0.6)")!.rgba, [0.2, 0.4, 0.6, 1]);
  assert.equal(colourOf("Color(a, b, c)"), null);
  assert.equal(showValue(exact("int", "1234567")).text, "1,234,567");
  assert.equal(showValue(exact("float", "0.30000001")).text, "0.30000001", "floats as written");
  assert.equal(showValue(exact("ref", "none")).text, "None");
  assert.equal(showValue(exact("ref", "/Game/Blue/BP_Door.BP_Door_C")).text, "BP_Door_C");
  const cut = showValue({ type: "color", text: "{r: 1, g: 0.5…", cut: true });
  assert.deepEqual([cut.text, cut.rgba, cut.cut], ["{r: 1, g: 0.5…", null, true]);
  assert.equal(showValue(exact("string", "{x: 1, y: 2}")).text, "{x: 1, y: 2}", "only typed vectors are rewritten");
});

test("legacy, invalid, unavailable and absent records keep every original row flat, with the reason", () => {
  const rows: Array<[string, ProjectedRecord]> = [["a", rec("changed", "property", [go("1", "P")], prop("m_X", "1", "2"))], ["b", rec("removed", "object", [go("2", "Q")])]];
  for (const state of ["legacy", "invalid", "unavailable"] as const) {
    const f = engineFile("unity-diff", rows, { records: { state, shown: 0, items: [] } });
    const v = view(f);
    assert.deepEqual([v.mode, v.reason, v.other.map(r => r.text)], ["flat", state, ["a", "b"]], state);
  }
  const old = engineFile("unity-diff", rows);
  delete old.semantic!.records;
  assert.deepEqual([view(old).mode, view(old).reason], ["flat", "absent"]);
  // A uasset file without usable records keeps the existing grouping, and says why it is not sectioned.
  const u = diffed("Content/Map.umap", { events: [event(1)], records: { state: "legacy", shown: 0, items: [] } });
  assert.deepEqual([view(u).mode, view(u).reason], ["blueprint", "legacy"]);
  // Records that don't fit their rows are not trusted at all.
  const mismatch = diffed("Content/Map.umap", { events: [event(1)], records: { state: "stored", shown: 1, items: [rec("removed", "variable", [seg("variable:1", "V1")])] } });
  assert.equal(view(mismatch).records, "invalid", "a uasset record whose op is not its event's");
});

test("accounting: rows sent without their record follow under Other changes; summary lines after the changes stay apart", () => {
  const r0 = rec("changed", "property", [go("1", "P")], prop("m_X", "1", "2"));
  const f = engineFile("unity-diff", [["a", r0], ["b", null], ["c", null]], { status: "partial", eventCount: 5, summary: ["a", "b", "c"], eventsShown: 3 });
  const v = view(f);
  assert.equal(v.withoutRecord, 2);
  assert.deepEqual(v.other.map(r => r.text), ["b", "c"]);
  assert.deepEqual(placedIndexes(v).sort(), [0, 1, 2]);
  // All rows sent, plus the handler's trailing line: the line is not a change row.
  const g = engineFile("unity-diff", [["a", r0]], { status: "partial", summary: ["a", "Partial comparison: something (see warnings)"], eventCount: 1, eventsShown: 1 });
  const w = view(g);
  assert.deepEqual([w.rows.length, w.extraLines], [1, ["Partial comparison: something (see warnings)"]]);
  // Editor-only rows are collapsed apart, and still placed and counted.
  const e = view(engineFile("godot-diff", [["meta", rec("changed", "node", [seg("node:A", "A")], { ...prop("_edit_lock_", "0", "1"), editorOnly: true })]]));
  assert.deepEqual([e.editorOnly.length, e.mode, e.reason], [1, "flat", "no_identity"]);
});
