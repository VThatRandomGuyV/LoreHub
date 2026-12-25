// The G1.5 change view (docs/design/replay-findings-bulk-plan.md, section 7.3): grouping by full id
// chains, folding, plain wording with the original text, flat fallbacks and row accounting.
// Pure functions over made-up reports in the API's shape: no DOM, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProjectedRecord, RecordSegment, RecordValue, ReportFile, SemanticDiff, SemanticEvent } from "@lorehub/api-types";
import {
  accountsForEveryRow, buildFileView, chainOf, editorOnlyLines, ENTITY_FOLD_MIN, entityFoldable, FOLD_MIN, placedIndexes, planIndexes, planOf, previewOf, withoutRecordNotice, wording,
  type FileView, type Group, type PlanLine,
} from "../src/lib/changeview.ts";
import { readableItems, undecodedDetail, undecodedSizes, undecodedText, valueLines } from "../src/lib/unified.ts";
import { colourOf, showValue } from "../src/lib/valueformat.ts";
import { showSpaces, visibleName } from "../src/lib/text.ts";
import { diffed, event } from "./report-data.ts";

const seg = (id: string | undefined, label: string, cut = false): RecordSegment => ({ label, ...(id !== undefined && { id }), ...(cut && { cut: true }) });
const exact = (type: RecordValue["type"], text: string): RecordValue => ({ type, text, exact: true });
const rec = (op: string, kind: string, section: RecordSegment[], extra: Partial<ProjectedRecord> = {}): ProjectedRecord => ({ op, kind, section, ...extra });

/** A unity-diff or godot-diff file whose rows are summary lines with the given records (all stored). */
function engineFile(handler: "unity-diff" | "godot-diff" | "unreal-config-diff", rows: Array<[string, ProjectedRecord | null]>, s: Partial<SemanticDiff> = {}): ReportFile {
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
  // What is drawn: every row exactly once, in the table or the editor-only block (F175).
  const drawn = [...planIndexes(planOf(v, f.semantic!)), ...planIndexes(editorOnlyLines(v))].sort((a, b) => a - b);
  assert.deepEqual(drawn, v.rows.map(r => r.index), "every row sent is drawn exactly once");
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

test("Godot project.godot (processor version 8): sections of settings, an input action within its section", () => {
  const display = seg("section:display", "[display]"), input = seg("section:input", "[input]"), top = seg("section:", "(no section)");
  const jump = [input, seg("setting:input/jump", "jump")];
  const f = engineFile("godot-diff", [
    ["[display] window/size/viewport_width: set to 1920", rec("added", "setting", [display], { field: ["window/size/viewport_width"], after: exact("int", "1920") })],
    ["[input] jump: deadzone 0.5 → 0.2", rec("changed", "setting", jump, { field: ["deadzone"], before: exact("float", "0.5"), after: exact("float", "0.2") })],
    ["[input] jump: event added: Space (physical)", rec("added", "input_event", jump, { field: ["events"], after: { type: "other", text: "Object(InputEventKey, …", cut: true } })],
    ["[input] save: action added (Ctrl+S (physical))", rec("added", "input_action", [input], { field: ["save"], after: { type: "map", text: "{…", cut: true } })],
    ["config_version: 4 → 5", rec("changed", "setting", [top], { field: ["config_version"], before: exact("int", "4"), after: exact("int", "5") })],
    ["[display] window/size/viewport_height: unset (was 720)", rec("removed", "setting", [display], { field: ["window/size/viewport_height"], before: exact("int", "720") })],
  ]);
  const v = view(f);
  assert.deepEqual(v.categories.map(c => [c.title, c.total]), [["Settings", 6]]);
  assert.deepEqual(labels(v.categories[0]!.groups), [
    ["[display]", [0, 5], []],
    ["[input]", [3], [["jump", [1, 2], []]]],
    ["(no section)", [4], []],
  ]);
  assert.deepEqual(v.other, []);
  // Settings are worded "set" / "unset", as the original says; events and whole actions keep their text.
  assert.equal(wording("godot-diff", f.semantic!.records!.items[0]!)!.title, "window/size/viewport_width set");
  assert.equal(wording("godot-diff", f.semantic!.records!.items[5]!)!.title, "window/size/viewport_height unset");
  assert.equal(wording("godot-diff", f.semantic!.records!.items[1]!)!.title, "deadzone");
  assert.equal(wording("godot-diff", f.semantic!.records!.items[2]!), null);
  assert.equal(wording("godot-diff", f.semantic!.records!.items[3]!), null);
  assert.equal(wording("godot-diff", rec("changed", "autoload", [seg("section:autoload", "[autoload]")], { field: ["Game"], before: exact("string", "\"res://a.gd\""), after: exact("string", "\"res://b.gd\"") })), null, "autoload rows keep their own wording");
});

test("Unreal config files (processor version 9): sections of settings; array commands keep their original text", () => {
  const maps = seg("section:/script/enginesettings.gamemapssettings", "[/Script/EngineSettings.GameMapsSettings]");
  const engine = seg("section:/script/engine.engine", "[/Script/Engine.Engine]");
  const f = engineFile("unreal-config-diff", [
    ["[/Script/EngineSettings.GameMapsSettings] GameDefaultMap: /Game/A.A → /Game/B.B", rec("changed", "setting", [maps], { field: ["GameDefaultMap"], before: exact("string", "/Game/A.A"), after: exact("string", "/Game/B.B") })],
    ["[/Script/Engine.Engine] added +ActiveGameNameRedirects=(OldGameName=\"A\") (entry 2 of 2)", rec("added", "entry", [engine], { field: ["ActiveGameNameRedirects"], after: { type: "other", text: "+(OldGameName=\"A\")" } })],
    ["[/Script/EngineSettings.GameMapsSettings] EditorStartupMap: no longer set in this file (was /Game/A.A)", rec("removed", "setting", [maps], { field: ["EditorStartupMap"], before: exact("string", "/Game/A.A") })],
    ["[/Script/EngineSettings.GameMapsSettings] TransitionMap: set to \"\"", rec("added", "setting", [maps], { field: ["TransitionMap"], after: exact("string", "") })],
  ]);
  const v = view(f);
  assert.deepEqual(v.categories.map(c => [c.title, c.total]), [["Settings", 4]]);
  assert.deepEqual(labels(v.categories[0]!.groups), [
    ["[/Script/EngineSettings.GameMapsSettings]", [0, 2, 3], []],
    ["[/Script/Engine.Engine]", [1], []],
  ]);
  const items = f.semantic!.records!.items;
  assert.equal(wording("unreal-config-diff", items[0]!)!.title, "GameDefaultMap");
  assert.equal(wording("unreal-config-diff", items[1]!), null, "an array command keeps its text");
  // One layer of the hierarchy: a removed line does not say what value applies now.
  assert.equal(wording("unreal-config-diff", items[2]!)!.title, "EditorStartupMap no longer set in this file");
  assert.equal(wording("unreal-config-diff", items[3]!), null, "an empty value keeps the quoted original");
});

test("values that differ only in white space read apart (review P2)", () => {
  // What a browser shows of a text node in a cell: runs of ASCII white space as one space, none at
  // the edges. A no-break space is not collapsed.
  const html = (s: string) => s.replace(/[\t\n\f\r ]+/g, " ").trim();
  const cell = (v: { text: string } | undefined) => html(showSpaces(visibleName(v!.text)));
  const maps = seg("section:s", "[S]");
  const setting = (before: string, after: string) => rec("changed", "setting", [maps], { field: ["K"], before: exact("string", before), after: exact("string", after) });
  for (const [before, after] of [["a b", "a  b"], ["a b", `a${String.fromCharCode(0xa0)}b`], ["a b", "a\tb"], ["a  b", "a   b"]]) {
    const w = wording("unreal-config-diff", setting(before!, after!))!;
    assert.notEqual(cell(w.before), cell(w.after), JSON.stringify([before, after]));
  }
  // White space at an edge: the original text, which quotes the value ("K: a → \" a\"").
  assert.equal(wording("unreal-config-diff", setting("a", " a")), null);
  assert.equal(wording("unreal-config-diff", setting("a ", "a")), null);
  // The original text keeps its runs too; other handlers' wording is unchanged.
  assert.notEqual(html(showSpaces("[S] K: a b → a  b")), html(showSpaces("[S] K: a b → a b")));
  assert.ok(wording("godot-diff", rec("changed", "setting", [maps], { field: ["k"], before: exact("string", "\"a\""), after: exact("string", "\" a\"") })));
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
  assert.deepEqual(wording("unity-diff", changed), { title: "m_Speed", label: "Speed", field: "m_Speed", before: showValue(changed.before!), after: showValue(changed.after!) });
  assert.equal(wording("unity-diff", { ...changed, field: ["m_Materials", "[0]", "m_Color"] })!.title, "m_Materials[0].m_Color");
  assert.equal(wording("godot-diff", rec("added", "node", [seg("node:A", "A")], { field: ["position"], after: exact("vector", "Vector2(1, 2)") }))!.title, "position added");
  assert.equal(wording("godot-diff", rec("renamed", "node", [seg("node:A", "A")], { field: ["@name"], before: exact("string", "A"), after: exact("string", "B") }))!.title, "Renamed");
  assert.equal(wording("godot-diff", rec("added", "group", [seg("node:A", "A")], { field: ["@groups"], after: exact("string", "\"enemies\"") }))!.title, "Added to group");
  const refused: Array<[string, ProjectedRecord | null]> = [
    ["no record", null],
    ["no field", rec("added", "object", [go("1", "P")])],
    ["a cut field", { ...changed, fieldCut: true }],
    ["display-only text", { ...changed, after: { type: "other", text: "(3 elements)" } }],
    ["the handler cut the row", { ...changed, textCut: true }],
    ["the response cut the row", { ...changed, rowCut: true }],
    ["an op without a template", { ...changed, op: "reordered" }],
    ["an override", { ...changed, kind: "override" }],
  ];
  for (const [what, r] of refused) assert.equal(wording("unity-diff", r), null, what);
  // A shortened value is a display line marked cut, as sent, never a sentence.
  const short = wording("unity-diff", { ...changed, after: { type: "list", text: "[1, 2, 3…", cut: true } })!;
  assert.deepEqual([short.after!.text, short.after!.cut, short.before!.text, short.display], ["[1, 2, 3…", true, "2", true]);
  // A side the file does not save (owner walkthrough, December 20): a pair, that side marked.
  assert.deepEqual(wording("unity-diff", { ...changed, before: undefined }), { title: "m_Speed", label: "Speed", field: "m_Speed", after: showValue(changed.after!), unsaved: "before" });
  assert.equal(wording("unity-diff", { ...changed, op: "added", after: { type: "ref", text: "x" } }), null, "an addition needs an exact value");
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
  // References as sent (F174): a shortened name could make two different objects read the same.
  assert.equal(showValue(exact("ref", "none")).text, "none");
  assert.equal(showValue(exact("ref", "/Game/Blue/BP_Door.BP_Door_C")).text, "/Game/Blue/BP_Door.BP_Door_C");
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
  assert.deepEqual([v.withoutRecord, v.withoutRecordOther], [2, 2]);
  assert.deepEqual(v.other.map(r => r.text), ["b", "c"]);
  assert.equal(withoutRecordNotice(v), "2 changes were sent without their records and are listed under Other changes as recorded.");
  assert.deepEqual(placedIndexes(v).sort(), [0, 1, 2]);
  // All rows sent, plus the handler's trailing line: the line is not a change row.
  const g = engineFile("unity-diff", [["a", r0]], { status: "partial", summary: ["a", "Partial comparison: something (see warnings)"], eventCount: 1, eventsShown: 1 });
  const w = view(g);
  assert.deepEqual([w.rows.length, w.extraLines], [1, ["Partial comparison: something (see warnings)"]]);
  // Editor-only rows are collapsed apart, and still placed and counted.
  const e = view(engineFile("godot-diff", [["meta", rec("changed", "node", [seg("node:A", "A")], { ...prop("_edit_lock_", "0", "1"), editorOnly: true })]]));
  assert.deepEqual([e.editorOnly.length, e.mode, e.reason], [1, "flat", null], "nothing is listed flat, so no reason is given");
});

// ---------------------------------------------------------------- review round 1 (F174, F175)

const rowLines = (lines: PlanLine[]) => lines.filter((l): l is Extract<PlanLine, { t: "row" }> => l.t === "row");

test("F174: a row that can't be placed keeps its original text, however complete its record (ambiguous Unity parent)", () => {
  const values = { field: ["m_Speed"], before: exact("float", "2"), after: exact("float", "4") };
  const f = engineFile("unity-diff", [
    ["Door/Light: m_Speed 2 → 4", rec("changed", "property", [go("10", "Door"), seg("11", "Light")], values)],
    // F170: the handler left the GameObject id out because the parent is ambiguous.
    ["Door/Light: m_Speed 2 → 4 (other door)", rec("changed", "property", [seg(undefined, "Door"), seg("31", "Light")], values)],
  ]);
  const v = view(f);
  const rows = rowLines(planOf(v, f.semantic!));
  assert.deepEqual(rows.map(l => [l.row.index, l.words?.title ?? null]), [[0, "m_Speed"], [1, null]],
    "only the placed row is worded; the other keeps the text that names its object");
  assert.deepEqual(v.other.map(r => r.index), [1]);
  // Editor-only rows are drawn outside their sections too: original text.
  const e = view(engineFile("unity-diff", [["P: m_X 1 → 2", rec("changed", "property", [go("1", "P")], { ...prop("m_X", "1", "2"), editorOnly: true })]]));
  assert.deepEqual(editorOnlyLines(e).map(l => l.t === "row" && l.words), [null]);
});

test("F174: templates take handler-specific kinds only; display-only values are shown as sent; undecoded data is a note", () => {
  const node = (extra: Partial<ProjectedRecord>) => rec("changed", "node", [seg("node:Player", "Player")], { field: ["texture"], ...extra });
  // godot-diff marks a value holding a resource reference as not exact: shown as sent, marked display-only.
  const ref = wording("godot-diff", node({ before: { type: "ref", text: "ExtResource(\"1_a\")" }, after: { type: "ref", text: "ExtResource(\"2_b\")" } }))!;
  assert.deepEqual([ref.before!.text, ref.after!.text, ref.display], ["ExtResource(\"1_a\")", "ExtResource(\"2_b\")", true]);
  for (const type of ["string", "list", "map", "ref"] as const) {
    assert.equal(wording("godot-diff", node({ before: { type, text: "a" }, after: { type, text: "b" } }))!.display, true, `non-exact ${type}`);
  }
  // A non-exact vector is never tidied: its text is what the reader displayed.
  assert.equal(wording("godot-diff", node({ before: { type: "vector", text: "Vector2(1, 2)" }, after: { type: "vector", text: "Vector2(1, 3)" } }))!.before!.text, "Vector2(1, 2)");
  assert.equal(wording("godot-diff", node({ before: { type: "ref", text: "a" }, after: { type: "ref", text: "a" } })), null, "display texts that read the same");
  assert.equal(wording("godot-diff", node({ before: { type: "other", text: "7 cells" }, after: { type: "other", text: "9 cells" } })), null, "untyped text keeps its sentence");
  assert.deepEqual(wording("godot-diff", node({ before: exact("bytes", "{}"), after: exact("bytes", "{ }") }))!.undecoded, { before: null, after: null }, "byte summaries are a note");
  assert.equal(wording("godot-diff", node({ before: exact("string", "a"), after: exact("string", "b") }))!.title, "texture", "exact values are worded");
  const refused: Array<[string, Parameters<typeof wording>[0], ProjectedRecord]> = [
    ["Unity whole object field", "unity-diff", rec("changed", "object", [go("1", "P")], prop("m_X", "1", "2"))],
    ["Unity set membership", "unity-diff", rec("changed", "set", [go("1", "P")], prop("m_X", "1", "2"))],
    ["Unity override of another shape", "unity-diff", rec("changed", "override", [go("1", "P")], prop("m_X", "1", "2"))],
    ["Godot connection", "godot-diff", rec("changed", "connection", [seg("conn:x", "x")], { field: ["binds"], before: exact("list", "[1]"), after: exact("list", "[2]") })],
    ["Godot external resource field that is no attribute", "godot-diff", rec("changed", "ext_resource", [seg("ext:uid:1", "x")], { field: ["path"], before: exact("string", "a"), after: exact("string", "b") })],
    ["Godot file header", "godot-diff", rec("changed", "file", [seg("file", "file")], { field: ["(kind)"], before: exact("string", "a"), after: exact("string", "b") })],
    ["Godot node attribute that is not worded", "godot-diff", rec("changed", "node", [seg("node:A", "A")], { field: ["@parent"], before: exact("string", "."), after: exact("string", "B") })],
    ["Godot node attribute added", "godot-diff", rec("added", "node", [seg("node:A", "A")], { field: ["@type"], after: exact("string", "Node2D") })],
    ["Godot group field of another kind", "godot-diff", rec("added", "node", [seg("node:A", "A")], { field: ["@groups"], after: exact("string", "x") })],
    ["Unreal pin field of another shape", "uasset-diff", rec("changed", "pin", [seg("graph:g", "G"), seg("node:n", "N")], prop("Speed", "1", "2"))],
    ["Unreal package data with values", "uasset-diff", rec("changed", "package", [seg("package", "Package data")], prop("trailer", "1", "2"))],
    ["Unreal object class change", "uasset-diff", rec("changed", "object", [seg("object:L", "L")], { field: ["class"], before: exact("ref", "/Script/A"), after: exact("ref", "/Script/B") })],
    ["values that read the same", "unity-diff", rec("changed", "property", [go("1", "P")], { field: ["m_X"], before: exact("int", "12345"), after: exact("int", "12,345") })],
  ];
  for (const [what, handler, r] of refused) assert.equal(wording(handler, r), null, what);
});

test("owner walkthrough: overrides, animation keys, Godot header attributes, Blueprint pins and defaults, undecoded data", () => {
  const override = wording("unity-diff", rec("changed", "override", [go("1", "Enemy")], {
    field: ["m_Modification", "m_Modifications", "{fileID: 7, guid: abc, type: 3}", "m_LocalPosition.y", "value"], before: exact("float", "-1.5"), after: exact("float", "1.8"),
  }))!;
  assert.deepEqual([override.label, override.note, override.title], ["Local Position.y", "prefab override", "m_LocalPosition.y (override on {fileID: 7, guid: abc, type: 3})"]);
  const key = (path: string) => rec("changed", "key", [seg("74", "AnimationClip run")], {
    field: ["m_PPtrCurves", path, "m_Sprite", "212", "none", "curve", "0", "value"], before: exact("ref", "{fileID: 1}"), after: exact("ref", "{fileID: 2}"),
  });
  assert.deepEqual([wording("unity-diff", key(""))!.label, wording("unity-diff", key("Body"))!.label, wording("unity-diff", key(""))!.note], ["Sprite key at 0 s", "Body › Sprite key at 0 s", "animation key"]);
  // Key times are seconds as Unity saved them, never rounded.
  const later = key(""); later.field = [...later.field!.slice(0, 6), "0.083333336", "value"];
  assert.equal(wording("unity-diff", later)!.label, "Sprite key at 0.083333336 s");
  assert.equal(wording("unity-diff", { ...key(""), field: ["m_PPtrCurves", "", "m_Sprite", "", "none", "curve", "0", "value"] }), null, "only the object path may be empty");
  const attr = (kind: string, field: string, section = seg("node:A", "A")) => rec("changed", kind, [section], { field: [field], before: exact("string", "a"), after: exact("string", "b") });
  assert.deepEqual([attr("node", "@type"), attr("ext_resource", "@path", seg("ext:uid:1", "external resource uid://1")), attr("file", "@uid", seg("file", "file"))].map(r => wording("godot-diff", r)!.label), ["Type", "Path", "UID"]);
  const pin = (what: string) => rec("changed", "pin", [seg("graph:g", "EventGraph"), seg("node:n", "Delay")], { field: ["Duration", what], before: exact("string", "4.0"), after: exact("string", "5.0") });
  assert.deepEqual([wording("uasset-diff", pin("default"))!.note, wording("uasset-diff", pin("type"))!.note, wording("uasset-diff", pin("default"))!.label], ["pin default", "pin type", "Duration"]);
  assert.equal(wording("uasset-diff", pin("unused default"))!.note, "pin default, not in use");
  // An input that was linked (issue #76): its default, and in place of the one left behind, where its value comes from.
  const connected = wording("uasset-diff", { ...pin("value"), before: exact("string", "10.000000"), after: { type: "ref", text: "from Get CameraPitchLimit" } })!;
  assert.deepEqual([connected.label, connected.note, valueLines(connected).map(l => `${l.side}: ${l.value.text}`)], ["Duration", "pin value", ["before: 10.000000", "after: from Get CameraPitchLimit"]]);
  assert.equal(wording("uasset-diff", pin("something else")), null);
  assert.equal(wording("uasset-diff", rec("changed", "default", [seg("defaults", "Class defaults")], prop("MaxHealth", "6", "1")))!.label, "MaxHealth");
  // Unreal native data: a note, with each side's size only on request; package payloads likewise.
  const bytes = (n: number) => exact("bytes", JSON.stringify({ bytes: n, hash: "f00" }));
  const native = wording("uasset-diff", rec("changed", "property", [seg("object:L", "L")], { field: ["$native"], before: bytes(214), after: bytes(258) }))!;
  assert.deepEqual([undecodedText([native]), undecodedDetail(native)], ["Engine data: changed (not supported)", "LoreHub can't read this data (214 bytes before, 258 bytes after)."]);
  assert.deepEqual(valueLines(native), [], "no value lines");
  const trailer = wording("uasset-diff", rec("changed", "package", [seg("package", "Package data")], { field: ["trailer"], before: bytes(1), after: bytes(2) }))!;
  assert.deepEqual([undecodedText([trailer]), undecodedDetail(trailer)], ["Package payloads: changed (not supported)", "LoreHub can't read this data (1 byte before, 2 bytes after)."]);
  // Drawn under Other changes (no object section), the package note is still a note: it names no object.
  const pf = uassetFile([[ev(0, "changed", "package"), rec("changed", "package", [seg("package", "Package data")], { field: ["trailer"], before: bytes(1), after: bytes(2) })]], { assetClass: "SoundWave" });
  const pl = planOf(view(pf), pf.semantic!).find((l): l is Extract<PlanLine, { t: "row" }> => l.t === "row")!;
  assert.equal(pl.words?.label, "Package payloads");
  const undecoded = wording("uasset-diff", rec("changed", "property", [seg("blueprint", "Blueprint")], { field: ["SectionRange"], before: { type: "other", text: "(undecoded)" }, after: { type: "other", text: "(undecoded)" } }))!;
  assert.deepEqual([undecodedText([undecoded]), undecodedDetail(undecoded)], ["Section Range: changed (not supported)", "LoreHub can't read this data."]);
  // Several together name three, each label once, and count the rest.
  const named = (...labels: string[]) => undecodedText(labels.map(label => ({ ...undecoded, label })));
  assert.equal(named("A", "B"), "A and B: changed (not supported)");
  assert.equal(named("A", "B", "B", "C"), "A, B and C: changed (not supported)");
  assert.equal(named("A", "B", "C", "D", "E"), "A, B, C and 2 more: changed (not supported)");
  assert.equal(wording("uasset-diff", rec("changed", "property", [seg("object:L", "L")], { field: ["$native"], before: { type: "bytes", text: "{\"bytes\":1}", cut: true }, after: bytes(2) })), null, "a cut value keeps its sentence");
});

test("Blueprint events are worded under the node, component or defaults their record names; others end that context", () => {
  const graph = { id: "g1", name: "EventGraph" };
  const f = uassetFile([
    [ev(0, "changed", "pin", { graph }), rec("changed", "pin", [seg("graph:g1", "EventGraph"), seg("node:n1", "Delay")], { field: ["Duration", "default"], before: exact("string", "4.0"), after: exact("string", "5.0") })],
    [ev(1, "changed", "pin", { graph }), rec("changed", "pin", [seg("graph:g1", "EventGraph"), seg("node:n1", "Delay")], { field: ["Loops", "default"], before: exact("string", "1"), after: exact("string", "2") })],
    [ev(2, "added", "link", { graph }), rec("added", "link", [seg("graph:g1", "EventGraph")])],
    [ev(3, "changed", "property"), rec("changed", "property", [seg("component:c1", "Capsule")], { field: ["bVisible"], before: exact("bool", "true"), after: exact("bool", "false") })],
    [ev(4, "changed", "pin", { graph }), rec("changed", "pin", [seg("graph:g1", "EventGraph"), { label: "Long…", cut: true, id: "node:n2" }], { field: ["X", "default"], before: exact("string", "1"), after: exact("string", "2") })],
  ], { assetClass: "Blueprint" });
  const lines = planOf(view(f), f.semantic!).filter((l): l is Extract<PlanLine, { t: "event" }> => l.t === "event");
  assert.deepEqual(lines.map(l => [l.row.index, l.path, l.words?.label ?? null]).sort((a, b) => (a[0] as number) - (b[0] as number)), [
    [0, ["Delay"], "Duration"], [1, ["Delay"], "Loops"], [2, [], null], [3, ["Component Capsule"], "Visible"], [4, [], null],
  ], "a cut node name leaves its event in its sentence");
  const items = readableItems(planOf(view(f), f.semantic!));
  const shape = items.map(i => (i.t === "context" ? `@ ${i.path.map(p => p.label).join(" › ")}` : i.t === "gap" ? "gap" : i.t === "category" ? `# ${i.text}` : i.line.t === "event" ? i.line.row.index : "?"));
  assert.ok(shape.join(" ").includes("@ Delay 0 1 gap 2"), `one context line for both pins, then a gap before the link: ${shape.join(" ")}`);
  assert.ok(shape.join(" ").includes("@ Component Capsule 3"), shape.join(" "));
});

test("Widget Blueprints (issue #75): widgets, animations and the compiled copy are groups of their own", () => {
  const widget = (name: string) => seg(`widget:${name}`, name), copy = seg("compiled", "Compiled copy");
  const f = uassetFile([
    [ev(0, "added", "widget"), rec("added", "widget", [widget("Frame")])],
    [ev(1, "changed", "widget"), rec("changed", "widget", [widget("Bar")], { field: ["parent"], before: exact("ref", "Canvas"), after: exact("ref", "Frame") })],
    [ev(2, "changed", "property"), rec("changed", "property", [widget("Bar")], { field: ["Percent"], before: exact("float", "0.5"), after: exact("float", "0.4") })],
    [ev(3, "changed", "widget"), rec("changed", "widget", [widget("Canvas")], { field: ["order of children"], before: { type: "list", text: "Bar, Title" }, after: { type: "list", text: "Title, Bar" } })],
    [ev(4, "changed", "widget"), rec("changed", "widget", [widget("Title")], { field: ["class"], before: exact("ref", "/Script/UMG.TextBlock"), after: exact("ref", "/Script/UMG.RichTextBlock") })],
    [ev(5, "renamed", "animation"), rec("renamed", "animation", [seg("animation:FadeIn", "FadeIn")], { field: ["(name)"], before: exact("string", "Fade"), after: exact("string", "FadeIn") })],
    [ev(6, "changed", "property"), rec("changed", "property", [seg("animation:FadeIn", "FadeIn")], { field: ["Length"], before: exact("int", "1"), after: exact("int", "2") })],
    [ev(7, "changed", "property"), rec("changed", "property", [seg("blueprint", "Blueprint")], prop("Zoom", "1", "2"))],
    [ev(8, "changed", "compiled"), rec("changed", "compiled", [copy])],
    [ev(9, "changed", "property"), rec("changed", "property", [copy, widget("Bar")], { field: ["Percent"], before: exact("float", "0.3"), after: exact("float", "0.4") })],
    [ev(10, "added", "node", { graph: { id: "g1", name: "EventGraph" } }), rec("added", "node", [seg("graph:g1", "EventGraph"), seg("node:n1", "Print")])],
  ], { assetClass: "WidgetBlueprint" });
  const shape = readableItems(planOf(view(f), f.semantic!)).map(i => {
    if (i.t === "category") return `# ${i.text} ${i.count}`;
    if (i.t === "context") return `@ ${i.path.map(p => p.label).join(" › ")}${i.id === undefined ? "" : " id"}`;
    if (i.t === "gap" || i.line.t !== "event") return i.t;
    return i.line.words ? valueLines(i.line.words).map(l => `${l.label}: ${l.value.text}`).join(" → ") : i.line.row.text;
  });
  assert.deepEqual(shape, [
    "# Class and defaults 1", "@ Blueprint", "Zoom: 1 → Zoom: 2",
    "# Widgets 5", "widget added 0",
    "@ Widget Bar", "Parent: Canvas → Parent: Frame", "Percent: 0.5 → Percent: 0.4",
    "@ Widget Canvas", "Order of children: Bar, Title → Order of children: Title, Bar",
    "@ Widget Title", "widget changed 4",
    "# Animations 2", "@ Animation FadeIn", "Name: Fade → Name: FadeIn", "Length: 1 → Length: 2",
    "# Graph EventGraph 1", "node added 10",
    // Last, and never mistaken for the widget itself.
    "# Compiled copy 2", "compiled changed 8", "@ Compiled copy › Widget Bar", "Percent: 0.3 → Percent: 0.4",
  ]);
});

/** A uasset-diff file: [event, record or null] rows, records stored up to the first null. */
function uassetFile(rows: Array<[SemanticEvent, ProjectedRecord | null]>, s: Partial<SemanticDiff> = {}): ReportFile {
  const items = rows.map(([, r]) => r);
  const cut = items.findIndex(r => r === null);
  const prefix = (cut < 0 ? items : items.slice(0, cut)) as ProjectedRecord[];
  return diffed("Content/Map.umap", { assetClass: "World", events: rows.map(([e]) => e), records: { state: "stored", shown: prefix.length, items: prefix }, limitations: [], ...s });
}
const ev = (n: number, op: string, kind: string, extra: Partial<SemanticEvent> = {}) => event(n, { op, kind, text: `${kind} ${op} ${n}`, ...extra });

test("F175: generic Unreal rows that can't be placed are Other changes; genuine Blueprint rows keep their groups", () => {
  const deep = [seg("object:L", "L"), seg("object:L.A", "A"), seg(undefined, "B.C.D", true)];
  const f = uassetFile([
    [ev(0, "changed", "property"), rec("changed", "property", [seg("object:L", "L"), seg("object:L.A", "A")], prop("bX", "1", "2"))],
    // Deeper than the section allows: the last segment has no id (uasset-diff objectSection).
    [ev(1, "changed", "property"), rec("changed", "property", deep, prop("bY", "1", "2"))],
    [ev(2, "changed", "package"), rec("changed", "package", [seg("package", "Package data")], { field: ["trailer"], before: exact("bytes", "{}"), after: exact("bytes", "{ }") })],
    [ev(3, "added", "variable"), rec("added", "variable", [seg("variable:V", "V")])],
    [ev(4, "changed", "property"), rec("changed", "property", [seg("blueprint", "Blueprint")], prop("bZ", "1", "2"))],
    [ev(5, "added", "node", { graph: { id: "g1", name: "EventGraph" } }), rec("added", "node", [seg("graph:g1", "EventGraph"), seg("node:n1", "Print")])],
  ]);
  const v = view(f);
  assert.deepEqual([v.mode, v.other.map(r => r.index), v.blueprint.map(r => r.index)], ["sectioned", [1, 2], [3, 4, 5]]);
  const lines = planOf(v, f.semantic!);
  assert.deepEqual(lines.filter(l => l.t === "heading").map(l => l.t === "heading" && l.text), ["Objects", "L", "Class and defaults", "Variables", "Graph EventGraph", "Other changes"]);
  const other = rowLines(lines).filter(l => [1, 2].includes(l.row.index));
  assert.equal(other.find(l => l.row.index === 1)!.words, null, "an object row under Other changes keeps its original text");
  // Package data names no object: its note (owner walkthrough, December 20) loses nothing.
  assert.equal(other.find(l => l.row.index === 2)!.words?.label, "Package payloads");
});

test("an input whose source was replaced by a node of the same name has its row beside the two nodes, in their graph", () => {
  const graph = { id: "g1", name: "EventGraph" }, section = seg("graph:g1", "EventGraph");
  const text = "Link rewired: Apply.Damage ← Damage.Value (was another Damage.Value) (EventGraph)";
  const f = uassetFile([
    [ev(0, "removed", "node", { graph }), rec("removed", "node", [section, seg("node:n2", "Damage")])],
    [ev(1, "added", "node", { graph }), rec("added", "node", [section, seg("node:n3", "Damage")])],
    [ev(2, "rewired", "link", { graph, text }), rec("rewired", "link", [section])],
  ]);
  const lines = planOf(view(f), f.semantic!);
  assert.deepEqual(lines.filter(l => l.t === "heading").map(l => l.t === "heading" && l.text), ["Graph EventGraph"]);
  assert.deepEqual(lines.flatMap(l => (l.t === "event" ? [[l.row.index, l.words]] : [])), [[0, null], [1, null], [2, null]], "each in its own words");
  assert.equal(lines.flatMap(l => (l.t === "event" && l.row.index === 2 ? [l.row.text] : []))[0], text);
});

test("F175: without usable records a generic Unreal file is flat with its reason; a Blueprint keeps its groups", () => {
  for (const state of ["legacy", "invalid", "unavailable"] as const) {
    const generic = uassetFile([[ev(0, "changed", "property"), null], [ev(1, "added", "object"), null], [ev(2, "changed", "package"), null]], { records: { state, shown: 0, items: [] } });
    const g = view(generic);
    assert.deepEqual([g.mode, g.reason, g.other.map(r => r.index), g.blueprint.length], ["flat", state, [0, 1, 2], 0], state);
    assert.ok(planOf(g, generic.semantic!).every(l => l.t !== "heading"), "a flat file has no section headings");
    // A Blueprint (a kind only its comparison emits): every event in the existing groups, property ones included.
    const bp = uassetFile([[ev(0, "added", "variable"), null], [ev(1, "changed", "property"), null]], { assetClass: "Blueprint", records: { state, shown: 0, items: [] } });
    const b = view(bp);
    assert.deepEqual([b.mode, b.reason, b.blueprint.map(r => r.index), b.other.length], ["blueprint", state, [0, 1], 0], state);
  }
  const absent = uassetFile([[ev(0, "added", "object"), null]]);
  delete absent.semantic!.records;
  assert.deepEqual([view(absent).mode, view(absent).reason], ["flat", "absent"]);
});

test("F175: rows sent without their record are drawn where the notice says", () => {
  const placedRec = rec("changed", "property", [seg("object:L", "L")], prop("bX", "1", "2"));
  const f = uassetFile([[ev(0, "changed", "property"), placedRec], [ev(1, "added", "variable"), null], [ev(2, "added", "object"), null]]);
  const v = view(f);
  assert.deepEqual([v.withoutRecord, v.withoutRecordOther, v.blueprint.map(r => r.index), v.other.map(r => r.index)], [2, 1, [1], [2]]);
  assert.equal(withoutRecordNotice(v), "2 changes were sent without their records: 1 is listed under Other changes and 1 in its Blueprint group, as recorded.");
  const bpOnly = view(uassetFile([[ev(0, "changed", "property"), placedRec], [ev(1, "added", "variable"), null]]));
  assert.equal(withoutRecordNotice(bpOnly), "1 change was sent without its record and is listed in its Blueprint group as recorded.");
});

test("F175: cut rows never fold, and every drawn line carries its cut flag", () => {
  const alike = (n: number, extra: Partial<ProjectedRecord> = {}) => rec("changed", "property", [go(String(100 + n), `G${n}`)], { ...prop("m_Enabled", "1", "0"), ...extra });
  const cut = view(engineFile("unity-diff", [0, 1, 2].map(n => [`row ${n}…`, alike(n, n === 1 ? { rowCut: true } : n === 2 ? { textCut: true } : {})])));
  assert.equal(cut.folds.length, 0);
  const f = engineFile("unity-diff", [0, 1, 2].map(n => [`row ${n}…`, alike(n, n > 0 ? { rowCut: true } : {})]));
  assert.deepEqual(rowLines(planOf(view(f), f.semantic!)).map(l => [l.row.index, l.cut, l.words === null]), [[0, false, false], [1, true, true], [2, true, true]],
    "a cut row keeps its (marked) original text");
  // Blueprint events: the flag comes from their record.
  const bp = uassetFile([[ev(0, "added", "variable"), rec("added", "variable", [seg("variable:V", "V")], { rowCut: true })], [ev(1, "added", "variable"), rec("added", "variable", [seg("variable:W", "W")])]]);
  assert.deepEqual(planOf(view(bp), bp.semantic!).filter(l => l.t === "event").map(l => l.t === "event" && l.cut), [true, false]);
  // Fold members: each with its own flag (all false, since cut rows don't fold).
  const folded = engineFile("unity-diff", [0, 1, 2].map(n => [`row ${n}`, alike(n)]));
  const fold = planOf(view(folded), folded.semantic!).find(l => l.t === "fold");
  assert.ok(fold && fold.t === "fold" && fold.members.length === 3 && fold.members.every(m => m.cut === false));
});

test("F175: editor-only rows are collapsed apart, also in a Blueprint, and only when flagged", () => {
  const f = uassetFile([
    [ev(0, "added", "variable"), rec("added", "variable", [seg("variable:V", "V")], { editorOnly: true })],
    [ev(1, "added", "variable"), rec("added", "variable", [seg("variable:W", "W")])],
    // A property named like editor state is not editor-only unless the record says so.
    [ev(2, "changed", "property"), rec("changed", "property", [seg("object:L", "L")], prop("bIsEditorOnlyActor", "0", "1"))],
  ]);
  const v = view(f);
  assert.deepEqual([v.editorOnly.map(r => r.index), v.blueprint.map(r => r.index), placedIndexes(v).length], [[0], [1], 3]);
  assert.ok(!planIndexes(planOf(v, f.semantic!)).includes(0), "not in the table");
});

test("F175: Show all counts the changes under the lines, folded ones included", () => {
  // 40 alike rows on distinct objects (one fold line) and 30 single rows.
  const rows: Array<[string, ProjectedRecord]> = [];
  for (let n = 0; n < 40; n++) rows.push([`f${n}`, rec("changed", "property", [go(String(1000 + n), `F${n}`), seg(String(5000 + n), "T")], prop("m_S", "1", "2"))]);
  for (let n = 0; n < 30; n++) rows.push([`s${n}`, rec("changed", "property", [go(String(2000 + n), `S${n}`)], prop(`m_${n}`, "1", "2"))]);
  const f = engineFile("unity-diff", rows);
  const lines = planOf(view(f), f.semantic!);
  const p = previewOf(lines, 25);
  assert.equal(p.total, 70, "every change row, not display lines");
  // Drawn: the fold (40 rows) and 24 single rows; hidden: the other 6.
  assert.deepEqual([p.lines.filter(l => l.t !== "heading").length, p.hidden], [25, 6]);
  assert.deepEqual(previewOf(lines, 1000), { lines, total: 70, hidden: 0 });
});

test("F175: entity folds take whole additions and removals only, never cut rows or reordered nodes", () => {
  const many = Array.from({ length: ENTITY_FOLD_MIN }, (_, n) => n);
  // Ten new GameObjects under one parent fold; with one of them cut (row, text or field), they don't.
  const added = (n: number, extra: Partial<ProjectedRecord> = {}) => rec("added", "object", [go("1", "Root"), go(String(100 + n), `G${n}`)], extra);
  const ok = view(engineFile("unity-diff", many.map(n => [`G${n}: added`, added(n)])));
  assert.deepEqual(ok.categories[0]!.groups[0]!.folds.map(f => [f.rows[0]!.record!.op, f.rows.length]), [["added", 10]], "valid sibling additions still fold");
  for (const cut of [{ rowCut: true }, { textCut: true }, { fieldCut: true }] as const) {
    const v = view(engineFile("unity-diff", many.map(n => [`G${n}: added`, added(n, n === 4 ? cut : {})])));
    const root = v.categories[0]!.groups[0]!;
    assert.deepEqual([root.folds.length, root.children.length], [0, 10], JSON.stringify(cut));
  }
  // Removed siblings fold as removals.
  const removed = view(engineFile("godot-diff", many.map(n => [`node Main/E${n} removed`, rec("removed", "node", [seg("node:Main", "Main"), seg(`node:Main/E${n}`, `E${n}`)])])));
  assert.deepEqual(removed.categories[0]!.groups[0]!.folds.map(f => [f.rows[0]!.record!.op, f.rows.length]), [["removed", 10]]);
  // godot-diff records a reordered node with no field or values (diff.ts): each is its own change.
  const reordered = view(engineFile("godot-diff", many.map(n => [`node Main/N${n}: moved from ${n} to ${n + 1}`, rec("reordered", "node", [seg("node:Main", "Main"), seg(`node:Main/N${n}`, `N${n}`)])])));
  const main = reordered.categories[0]!.groups[0]!;
  assert.deepEqual([main.folds.length, main.children.length], [0, 10], "reordered nodes stay listed");
  assert.equal(entityFoldable(rec("changed", "object", [go("1", "A")])), false, "only added and removed");
});

test("PR #65 F1: a Godot field named like an inherited property is an ordinary property, never a header attribute", () => {
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
    const w = wording("godot-diff", rec("changed", "node", [seg("node:Player", "Player")], { field: [name], before: exact("int", "1"), after: exact("int", "2") }))!;
    assert.equal(typeof w.label, "string", name);
    assert.doesNotThrow(() => visibleName(w.label), name);
    assert.deepEqual([w.field, w.before!.text, w.after!.text], [name, "1", "2"], name);
    // Not an attribute of an external resource or the file header either: those keep their sentence.
    for (const kind of ["ext_resource", "file"]) {
      assert.equal(wording("godot-diff", rec("changed", kind, [seg("ext:uid:1", "x")], { field: [name], before: exact("string", "a"), after: exact("string", "b") })), null, `${kind} ${name}`);
    }
  }
  // Ordinary properties and the real attributes still render.
  assert.equal(wording("godot-diff", rec("changed", "node", [seg("node:Player", "Player")], { field: ["linear_velocity"], before: exact("float", "1"), after: exact("float", "2") }))!.label, "Linear Velocity");
  assert.equal(wording("godot-diff", rec("changed", "node", [seg("node:Player", "Player")], { field: ["@type"], before: exact("string", "Node2D"), after: exact("string", "Sprite2D") }))!.label, "Type");
});

test("PR #65 F2: two Blueprint nodes of one name in one graph are told apart by id, also when one comes back and at the preview's edge", () => {
  const graph = { id: "g1", name: "EventGraph" };
  const pin = (n: number, node: string, field: string) => [
    ev(n, "changed", "pin", { graph }),
    rec("changed", "pin", [seg("graph:g1", "EventGraph"), seg(`node:${node}`, "Delay")], { field: [field, "default"], before: exact("string", "1.0"), after: exact("string", "2.0") }),
  ] as [SemanticEvent, ProjectedRecord];
  const f = uassetFile([pin(0, "n1", "Duration"), pin(1, "n2", "Duration"), pin(2, "n1", "Loops")], { assetClass: "Blueprint" });
  const lines = planOf(view(f), f.semantic!);
  const contexts = (items: ReturnType<typeof readableItems>) => items.filter(i => i.t === "context").map(i => (i.t === "context" ? [i.path.map(p => p.label).join(" › "), i.id ?? null] : null));
  const items = readableItems(lines);
  assert.deepEqual(contexts(items), [["Delay", "node:n1"], ["Delay", "node:n2"], ["Delay", "node:n1"]], "n1, n2, n1: each context line names its node by id");
  assert.equal(new Set(items.map(i => i.key)).size, items.length, "every item has its own React key");
  const ctxKeys = items.filter(i => i.t === "context").map(i => i.key);
  assert.equal(ctxKeys[0], ctxKeys[2]!.replace(/#2$/, ""), "the repeat keeps its identity; only the key's occurrence differs");
  // The preview shows the first node only: the id still comes from the whole plan.
  const first = previewOf(lines, 1);
  assert.equal(first.hidden, 2);
  assert.deepEqual(contexts(readableItems(first.lines, lines)), [["Delay", "node:n1"]]);
  // One Delay node alone needs no id.
  const one = uassetFile([pin(0, "n1", "Duration"), pin(1, "n1", "Loops")], { assetClass: "Blueprint" });
  assert.deepEqual(contexts(readableItems(planOf(view(one), one.semantic!))), [["Delay", null]]);
});

// ---------------------------------------------------------------- Readable change groups (roadmap, December 20)

/** Readable's grouped view, with the accounting the plain view has, the same total and distinct item keys. */
function grouped(f: ReportFile): { v: FileView; lines: PlanLine[] } {
  const v = buildFileView(f, { groups: true });
  assert.ok(accountsForEveryRow(v), "every row sent is placed exactly once");
  const lines = planOf(v, f.semantic!);
  const drawn = [...planIndexes(lines), ...planIndexes(editorOnlyLines(v))].sort((a, b) => a - b);
  assert.deepEqual(drawn, v.rows.map(r => r.index), "every row sent is drawn exactly once");
  assert.equal(previewOf(lines, 1).total, previewOf(planOf(view(f), f.semantic!), 1).total, "the same total as the plain view");
  const keys = readableItems(lines).map(i => i.key);
  assert.equal(new Set(keys).size, keys.length, "every item has its own React key");
  return { v, lines };
}
/** A plan as `# heading · count` and the first row index of each change line, with nested or collapsed rows. */
const outline = (lines: PlanLine[]) => lines.filter(l => l.t === "heading" ? l.strong : true).map(l => {
  switch (l.t) {
    case "heading": return `# ${l.text} · ${l.count}`;
    case "nest": return `${l.row.index} [${l.members.map(m => m.row.index).join(",")}]`;
    case "undecoded": return `engine data [${l.members.map(m => m.row.index).join(",")}]`;
    case "fold": return `fold [${l.fold.rows.map(r => r.index).join(",")}]`;
    default: return String(l.row.index);
  }
});

test("Readable groups an Unreal level: decoded edits first, a removed actor with its parts nested, engine data collapsed with sizes", () => {
  const L = [seg("object:L", "L"), seg("object:L.PL", "PersistentLevel")];
  const at = (...names: string[]) => [...L, ...names.map((n, i) => seg(`object:L.PL.${names.slice(0, i + 1).join(".")}`, n))];
  const bytes = (n: number) => exact("bytes", JSON.stringify({ bytes: n, hash: "f00" }));
  const native = (path: RecordSegment[], b: number, a: number) => rec("changed", "property", path, { field: ["$native"], before: bytes(b), after: bytes(a) });
  const f = uassetFile([
    [ev(0, "removed", "object"), rec("removed", "object", at("Decal_0", "Arrow"))],
    [ev(1, "removed", "object"), rec("removed", "object", at("Decal_0", "Sprite"))],
    [ev(2, "removed", "object"), rec("removed", "object", at("Decal_0"))],
    [ev(3, "removed", "object"), rec("removed", "object", at("Decal_0", "DecalComponent"))],
    [ev(4, "removed", "object"), rec("removed", "object", at("Script_C_0"))],
    [ev(5, "added", "object"), rec("added", "object", at("Script_C_2"))],
    [ev(6, "changed", "property"), native(at("Model_16"), 608, 608)],
    [ev(7, "changed", "property"), rec("changed", "property", at("Fuse_1"), { field: ["Image"], before: exact("string", "/Game/A"), after: exact("string", "/Game/B") })],
    [ev(8, "changed", "property"), rec("changed", "property", L, { field: ["LevelScriptActor"], before: exact("string", "L.PL.Script_C_0"), after: exact("string", "L.PL.Script_C_2") })],
    [ev(9, "changed", "property"), native(at("Model_16", "BodySetup_0"), 24, 24)],
    [ev(10, "changed", "property"), native([seg("object:L_C", "L_C")], 159, 160)],
  ]);
  const { v, lines } = grouped(f);
  assert.deepEqual(outline(lines), [
    "# Objects · 2", "8", "7",
    "# Objects added or removed · 6", "2 [0,1,3]", "4", "5",
    "# Engine data · 3", "engine data [6,9,10]",
  ]);
  const nest = lines.find((l): l is Extract<PlanLine, { t: "nest" }> => l.t === "nest")!;
  assert.deepEqual(nest.members.map(m => m.where), [["Arrow"], ["Sprite"], ["DecalComponent"]], "each part by its path below the actor");
  const data = lines.find((l): l is Extract<PlanLine, { t: "undecoded" }> => l.t === "undecoded")!;
  assert.deepEqual(data.members.map(m => [m.where.at(-1), undecodedSizes(m.words)]), [
    ["Model_16", " (608 bytes before, 608 bytes after)"], ["BodySetup_0", " (24 bytes before, 24 bytes after)"], ["L_C", " (159 bytes before, 160 bytes after)"],
  ]);
  // The preview counts a nest and the engine data as every row they hold.
  const p = previewOf(lines, 3);
  assert.deepEqual([p.total, p.hidden], [11, 5], "rows 8 and 7, then the actor and its three parts");
  // Raw and the summary keep the plain view: no nests, nothing collapsed, the sections' order.
  const plain = planOf(view(f), f.semantic!);
  assert.ok(plain.every(l => l.t !== "nest" && l.t !== "undecoded") && v.grouped && !view(f).grouped);
  // Only a level's engine data is collapsed: another asset keeps each note in its section.
  const mesh = uassetFile([[ev(0, "changed", "property"), native(at("Model_16"), 1, 2)], [ev(1, "changed", "property"), native(at("Model_17"), 1, 2)]], { assetClass: "StaticMesh" });
  assert.deepEqual([grouped(mesh).v.undecoded, outline(grouped(mesh).lines)], [null, ["# Objects · 2", "0", "1"]]);
  // A level whose every change is engine data still shows its summary line.
  const only = uassetFile([[ev(0, "changed", "property"), native(at("Model_16"), 1, 2)]]);
  assert.deepEqual(outline(grouped(only).lines), ["# Engine data · 1", "engine data [0]"]);
});

test("Readable puts an object's changes that can't be read in one note, after those that can", () => {
  const M = [seg("object:M", "M")], other = { type: "other" as const, text: "(undecoded)" };
  const unread = (field: string, path = M) => rec("changed", "property", path, { field: [field], before: other, after: other });
  const f = uassetFile([
    [ev(0, "changed", "property"), unread("BaseColor")],
    [ev(1, "changed", "property"), rec("changed", "property", M, { field: ["TwoSided"], before: exact("bool", "false"), after: exact("bool", "true") })],
    [ev(2, "changed", "property"), unread("CustomizedUVs")],
    [ev(3, "changed", "property"), unread("Roughness", [...M, seg("object:M.E", "Editor")])],
  ], { assetClass: "Material" });
  const { lines } = grouped(f);
  assert.deepEqual(outline(lines), ["# Objects · 4", "1", "engine data [0,2]", "3"], "two of one object together; the only one of another stays a row");
  const note = lines.find((l): l is Extract<PlanLine, { t: "undecoded" }> => l.t === "undecoded")!;
  assert.equal(undecodedText(note.members.map(m => m.words)), "Base Color and Customized UVs: changed (not supported)");
  assert.ok(note.depth > 0, "it belongs to the object above it");
  // Each counts in the preview, and each keeps its exact name where the plain one could mean two fields.
  assert.deepEqual([previewOf(lines, 2).total, previewOf(lines, 2).hidden], [4, 1]);
  const twice = uassetFile([[ev(0, "changed", "property"), unread("BaseColor")], [ev(1, "changed", "property"), unread("Base Color")]], { assetClass: "Material" });
  const clash = grouped(twice).lines.find((l): l is Extract<PlanLine, { t: "undecoded" }> => l.t === "undecoded")!;
  assert.deepEqual(clash.members.map(m => m.words.label), ["BaseColor", "Base Color"]);
  // Raw keeps every row on its own.
  assert.ok(planOf(view(f), f.semantic!).every(l => l.t !== "undecoded"));
});

test("Readable nests only what complete ids prove: same op, highest ancestor, never a chain two rows share", () => {
  const f = engineFile("unity-diff", [
    ["Heart: added (GameObject)", rec("added", "object", [go("10", "Heart")])],
    ["Heart/RectTransform: added", rec("added", "object", [go("10", "Heart"), seg("11", "RectTransform")])],
    ["Heart/Image: added", rec("added", "object", [go("10", "Heart"), seg("12", "Image")])],
    // A removed object with an added component: different ops, nothing nested.
    ["Old: removed", rec("removed", "object", [go("20", "Old")])],
    ["Old/Light: added", rec("added", "object", [go("20", "Old"), seg("21", "Light")])],
    // Two rows on one id chain prove nothing: both stay apart, and their parent nests neither.
    ["Box/Collider: added", rec("added", "object", [go("30", "Box"), seg("31", "Collider")])],
    ["Box/Collider: added again", rec("added", "object", [go("30", "Box"), seg("31", "Collider")])],
    ["Box: added", rec("added", "object", [go("30", "Box")])],
    // A component added to an object that is not: no ancestor row, a row of its own.
    ["Door/Light: added", rec("added", "object", [go("40", "Door"), seg("41", "Light")])],
    ["Door/Transform: m_LocalPosition.x 0 → 1", rec("changed", "property", [go("40", "Door"), seg("42", "Transform")], { field: ["m_LocalPosition", "x"], before: exact("float", "0"), after: exact("float", "1") })],
  ]);
  const { v, lines } = grouped(f);
  assert.deepEqual([...v.nested].map(([i, n]) => [i, n.rows.map(r => r.index)]), [[0, [1, 2]]]);
  assert.deepEqual(outline(lines), ["9", "# Objects and components added or removed · 9", "0 [1,2]", "3", "4", "7", "5", "6", "8"]);
  // The nest is one line in the preview and counts its three rows.
  assert.deepEqual([previewOf(lines, 2).total, previewOf(lines, 2).hidden], [10, 6], "row 9, then the nest of three");
});

test("Readable keeps Godot's flat ids unnested, puts property edits first and keeps alike siblings in one fold", () => {
  const conn = (n: number) => [`connection ${n} added`, rec("added", "connection", [seg(`conn:["A","pressed","B","on_${n}"]`, `A.pressed → B.on_${n}`)])] as [string, ProjectedRecord];
  const f = engineFile("godot-diff", [
    ["node A: added", rec("added", "node", [seg("node:A", "A")])],
    ["node A/B: added", rec("added", "node", [seg("node:A/B", "A/B")])],
    ...Array.from({ length: ENTITY_FOLD_MIN }, (_, i) => conn(i)),
    ["node C: position", rec("changed", "node", [seg("node:C", "C")], { field: ["position"], before: exact("vector", "(0, 0)"), after: exact("vector", "(1, 0)") })],
  ]);
  const { v, lines } = grouped(f);
  assert.equal(v.nested.size, 0, "a node path is a label, not an id chain: no nesting");
  const last = 2 + ENTITY_FOLD_MIN;
  assert.deepEqual(outline(lines), [
    "# Nodes · 1", String(last),
    "# Nodes added or removed · 2", "0", "1",
    `# Connections added or removed · ${ENTITY_FOLD_MIN}`, `fold [${Array.from({ length: ENTITY_FOLD_MIN }, (_, i) => i + 2).join(",")}]`,
  ]);
});

test("Readable nests an object's parts even when there are many of them, without also folding them", () => {
  const parts = Array.from({ length: ENTITY_FOLD_MIN + 2 }, (_, i) => [`Root/Part${i}: added`, rec("added", "object", [go("10", "Root"), seg(String(100 + i), `Part${i}`)])] as [string, ProjectedRecord]);
  const f = engineFile("unity-diff", [["Root: added", rec("added", "object", [go("10", "Root")])], ...parts]);
  const { lines } = grouped(f);
  assert.deepEqual(outline(lines), ["# Objects and components added or removed · 13", `0 [${parts.map((_, i) => i + 1).join(",")}]`]);
  assert.ok(lines.every(l => l.t !== "fold"), "a nested part is never in a fold too");
});

test("Readable keeps same-named nested objects and their parts apart by id, in the preview too, and adds nothing for unique names (PR #66 F1)", () => {
  const f = engineFile("unity-diff", [
    ["Cube: added (GameObject)", rec("added", "object", [go("30", "Cube")])],
    ["Cube/Transform: added", rec("added", "object", [go("30", "Cube"), seg("31", "Transform")])],
    ["Box: added (GameObject)", rec("added", "object", [go("10", "Box")])],
    ["Box/Transform: added", rec("added", "object", [go("10", "Box"), seg("11", "Transform")])],
    ["Box: added (GameObject)", rec("added", "object", [go("20", "Box")])],
    ["Box/Transform: added", rec("added", "object", [go("20", "Box"), seg("21", "Transform")])],
    // Two parts of one object that read the same: told apart when expanded.
    ["Lamp: added (GameObject)", rec("added", "object", [go("40", "Lamp")])],
    ["Lamp/Bulb: added", rec("added", "object", [go("40", "Lamp"), go("41", "Bulb")])],
    ["Lamp/Bulb: added", rec("added", "object", [go("40", "Lamp"), go("42", "Bulb")])],
  ]);
  const { lines } = grouped(f);
  assert.deepEqual(outline(lines), ["# Objects and components added or removed · 9", "0 [1]", "2 [3]", "4 [5]", "6 [7,8]"]);
  const contexts = (items: ReturnType<typeof readableItems>) => items.filter(i => i.t === "context").map(i => (i.t === "context" ? [i.path.map(p => p.label).join(" › "), i.id ?? null] : null));
  const memberIds = (items: ReturnType<typeof readableItems>) => items.flatMap(i => (i.t === "line" && i.line.t === "nest" ? [i.memberIds ?? null] : []));
  const items = readableItems(lines);
  // The plain view names both boxes and both transforms by id: so does Readable.
  assert.deepEqual(contexts(readableItems(planOf(view(f), f.semantic!))).filter(c => c?.[1] !== null), [["Box", "10"], ["Box › Transform", "11"], ["Box", "20"], ["Box › Transform", "21"], ["Lamp › Bulb", "41"], ["Lamp › Bulb", "42"]]);
  // Cube is unique and first: no context line. Lamp is unique but follows a box's context line: one without an id ends it.
  assert.deepEqual(contexts(items), [["Box", "10"], ["Box", "20"], ["Lamp", null]]);
  assert.deepEqual(memberIds(items), [null, ["11"], ["21"], ["41", "42"]]);
  // The preview's first part keeps the ids the whole plan needs.
  const first = previewOf(lines, 2);
  assert.deepEqual(outline(first.lines), ["# Objects and components added or removed · 9", "0 [1]", "2 [3]"]);
  const firstItems = readableItems(first.lines, lines);
  assert.deepEqual([contexts(firstItems), memberIds(firstItems)], [[["Box", "10"]], [null, ["11"]]]);
});

test("Readable never nests below, or nests, a chain a cut whole-object row also has (PR #66 F2)", () => {
  const f = engineFile("unity-diff", [
    // An addition and a cut removal on one id: the child's parent is not proven.
    ["Box: added (GameObject)", rec("added", "object", [go("10", "Box")])],
    ["Box: removed…", rec("removed", "object", [go("10", "Box")], { rowCut: true })],
    ["Box/Collider: added", rec("added", "object", [go("10", "Box"), seg("11", "Collider")])],
    // A child whose chain a cut row shares: it is not nested either.
    ["Door: added (GameObject)", rec("added", "object", [go("20", "Door")])],
    ["Door/Light: added", rec("added", "object", [go("20", "Door"), seg("21", "Light")])],
    ["Door/Light: removed…", rec("removed", "object", [go("20", "Door"), seg("21", "Light")], { textCut: true })],
  ]);
  const { v } = grouped(f);
  assert.equal(v.nested.size, 0, "ambiguous parents and children stay apart");
});
