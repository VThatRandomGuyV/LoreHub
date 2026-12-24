// The unified semantic diff (PR #62): previous and new lines from typed records only, the changed
// part of a value, one context line per object, readable labels that never merge two fields, and
// the Raw view's record facts. Pure functions over made-up reports in the API's shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProjectedRecord, RecordSegment, RecordValue, ReportFile, SemanticDiff } from "@lorehub/api-types";
import { buildFileView, pairRemark, planIndexes, planOf, textRemark, wording, type PlanLine } from "../src/lib/changeview.ts";
import { godotName, readableField, unityName, unrealName } from "../src/lib/labels.ts";
import { foldText, rawValueLines, readableItems, recordFacts, sectionFacts, toneOf, UNSAVED_TEXT, valueLines, valuePieces, type ReadableItem } from "../src/lib/unified.ts";
import { fileHighlights, summaryLines, type SummaryLine } from "../src/lib/summary.ts";
import { diffed } from "./report-data.ts";

const seg = (id: string | undefined, label: string): RecordSegment => ({ label, ...(id !== undefined && { id }) });
const exact = (type: RecordValue["type"], text: string): RecordValue => ({ type, text, exact: true });
const rec = (op: string, kind: string, section: RecordSegment[], extra: Partial<ProjectedRecord> = {}): ProjectedRecord => ({ op, kind, section, ...extra });

function engineFile(handler: "unity-diff" | "godot-diff" | "unreal-config-diff", rows: Array<[string, ProjectedRecord]>, s: Partial<SemanticDiff> = {}): ReportFile {
  const items = rows.map(([, r]) => r);
  return {
    ...diffed("Assets/a.prefab", {
      assetClass: null, events: [], graphIds: [], summary: rows.map(([t]) => t), eventCount: rows.length, eventsShown: rows.length,
      records: { state: "stored", shown: items.length, items }, limitations: [], ...s,
    }),
    handler,
  };
}

const plan = (f: ReportFile) => planOf(buildFileView(f), f.semantic!);
const marked = (pieces: Array<{ text: string; changed: boolean }>) => pieces.filter(p => p.changed).map(p => p.text);
const joined = (pieces: Array<{ text: string; changed: boolean }>) => pieces.map(p => p.text).join("");

test("the changed part of a value: a whole number, one vector component, one token of a reference", () => {
  // 1. A single numeric property: the whole value differs.
  assert.deepEqual(valuePieces("0", "10").map(marked), [["0"], ["10"]]);
  // 2. A vector: only the component that changed; numbers are never split.
  const [b, a] = valuePieces("(0, 1.25, 0)", "(0, 1.75, 0)");
  assert.deepEqual([marked(b), marked(a)], [["1.25"], ["1.75"]]);
  assert.deepEqual([joined(b), joined(a)], ["(0, 1.25, 0)", "(0, 1.75, 0)"], "the runs give back each value exactly");
  // A colour with two components changed: the span from the first to the last change.
  assert.deepEqual(valuePieces("(1, 0.5, 0, 1)", "(1, 0.25, 0.5, 1)").map(marked), [["0.5, 0"], ["0.25, 0.5"]]);
  // 3. A long reference: only the GUID that differs, whole; the rest stays plain.
  const ref = (guid: string) => `{fileID: 2100000, guid: ${guid}, type: 2}`;
  const [rb, ra] = valuePieces(ref("6a5e1f4c0d9b2a7e8f3c1d0b9a8e7f6d"), ref("6a5e1f4c0d9b2a7e8f3c1d0b9a8e7f6e"));
  assert.deepEqual([marked(rb), marked(ra)], [["6a5e1f4c0d9b2a7e8f3c1d0b9a8e7f6d"], ["6a5e1f4c0d9b2a7e8f3c1d0b9a8e7f6e"]]);
  // Equal texts mark nothing; an insertion marks only the new side.
  assert.deepEqual(valuePieces("a", "a").map(marked), [[], []]);
  assert.deepEqual(valuePieces("res://a.tscn", "res://a.tscn x").map(marked), [[], [" x"]]);
});

test("a modified property is its previous line above its new line; one side gives one line", () => {
  const f = engineFile("unity-diff", [
    ["ManaRegenUpgrade/Circle/Sprite Renderer: m_SortingOrder 0 → 10", rec("changed", "property", [seg("1", "ManaRegenUpgrade/Circle"), seg("2", "Sprite Renderer")], { field: ["m_SortingOrder"], before: exact("int", "0"), after: exact("int", "10") })],
  ]);
  const row = plan(f).find(l => l.t === "row")! as Extract<PlanLine, { t: "row" }>;
  const lines = valueLines(row.words!);
  assert.deepEqual(lines.map(l => [l.side, l.label, l.field, l.value.text, marked(l.pieces)]), [
    ["before", "Sorting Order", "m_SortingOrder", "0", ["0"]],
    ["after", "Sorting Order", "m_SortingOrder", "10", ["10"]],
  ]);

  // A project setting unset and a config line no longer set keep their meaning as a note.
  const unset = wording("godot-diff", rec("removed", "setting", [seg("section:display", "[display]")], { field: ["window/size/viewport_height"], before: exact("int", "720") }))!;
  assert.deepEqual(valueLines(unset).map(l => [l.side, l.label, l.note]), [["before", "window/size/viewport_height", "unset"]], "settings keep their stored key");
  const layer = wording("unreal-config-diff", rec("removed", "setting", [seg("section:/Script/EngineSettings.GameMapsSettings", "[/Script/EngineSettings.GameMapsSettings]")], { field: ["EditorStartupMap"], before: exact("string", "/Game/Maps/Start") }))!;
  assert.deepEqual(valueLines(layer).map(l => [l.side, l.label, l.note]), [["before", "EditorStartupMap", "no longer set in this file"]]);
  const added = wording("unity-diff", rec("added", "property", [seg("1", "P")], { field: ["m_Tag"], after: exact("string", "Enemy") }))!;
  assert.deepEqual(valueLines(added).map(l => [l.side, l.label, l.note ?? null]), [["after", "Tag", null]]);

  // A changed row with one side absent: the file does not save that side (docs/report-api.md), so it
  // is a placeholder line in its place, previous first; never an arrow.
  const unsaved = wording("unity-diff", rec("changed", "property", [seg("1", "P")], { field: ["m_Speed"], before: exact("float", "2") }))!;
  assert.deepEqual(valueLines(unsaved).map(l => [l.side, l.placeholder ?? false, l.value.text]), [["before", false, "2"], ["after", true, UNSAVED_TEXT]]);
  const fresh = wording("godot-diff", rec("changed", "node", [seg("node:Player", "Player")], { field: ["z_index"], after: exact("int", "1") }))!;
  assert.deepEqual(valueLines(fresh).map(l => [l.side, l.placeholder ?? false, l.value.text]), [["before", true, UNSAVED_TEXT], ["after", false, "1"]]);
  // A display-only pair keeps its text and is marked so.
  const shown = wording("godot-diff", rec("changed", "node", [seg("node:Player", "Player")], { field: ["texture"], before: { type: "ref", text: "ExtResource(\"1\")" }, after: { type: "ref", text: "ExtResource(\"2\")" } }))!;
  assert.deepEqual(valueLines(shown).map(l => [l.value.text, l.display ?? false]), [["ExtResource(\"1\")", true], ["ExtResource(\"2\")", true]]);
  // Rows that keep their original text are coloured by op only.
  assert.deepEqual(["added", "removed", "changed", "renamed", "reordered"].map(toneOf), ["add", "del", "neutral", "neutral", "neutral"]);
});

test("#73: a shortened pair says that it may differ elsewhere too, and a pair that reads the same says why", () => {
  const cut = (text: string, type: RecordValue["type"] = "list"): RecordValue => ({ type, text, cut: true });
  const pair = (before: RecordValue, after: RecordValue, extra: Partial<ProjectedRecord> = {}) => rec("changed", "property", [seg("1", "Font")], { field: ["m_Table"], before, after, ...extra });
  const window = pair(cut("…{w: 1, h: 44}, {w: 2…"), cut("…{w: 1, h: 47}, {w: 2…"));
  const cases: Array<[string, ProjectedRecord | null, string | null]> = [
    ["no record", null, null],
    ["one side", rec("changed", "property", [], { field: ["a"], before: cut("x…") }), null],
    ["two whole values", pair(exact("int", "1"), exact("int", "2")), null],
    ["both shortened", window, "there may be more differences"],
    ["one shortened", pair(exact("list", "[]"), cut("[1, 2…")), "there may be more differences"],
    ["shortened before the difference", pair(cut("[1, 2…"), cut("[1, 2…")), "they differ in a part that is not shown"],
    ["two objects of one name", pair({ type: "ref", text: "Material Skin" }, { type: "ref", text: "Material Skin" }), "a different object with the same name"],
    ["two resources of one path", pair({ type: "ref", text: 'ExtResource("res://art/brick.png")' }, { type: "ref", text: 'ExtResource("res://art/brick.png")' }), "the same path with another id"],
    ["a list naming them", pair({ type: "list", text: "[Material Skin]" }, { type: "list", text: "[Material Skin]" }), "the values differ, but read the same here"],
  ];
  for (const [what, r, want] of cases) assert.equal(pairRemark(r), want, what);

  // Readable and Raw: a previous and a new line, the difference marked, the words once, on the second.
  for (const lines of [valueLines(wording("unity-diff", window)!), rawValueLines(window)]) {
    assert.deepEqual(lines.map(l => [l.side, l.value.cut, marked(l.pieces), l.remark ?? null]), [["before", true, ["44"], null], ["after", true, ["47"], "there may be more differences"]]);
  }
  // A text that was cut because of such values (the page sends 2,000 characters of it) may end before
  // the difference: the record's lines show it. Cut for another reason, the text stays.
  assert.equal(wording("unity-diff", { ...window, rowCut: true })!.after!.text, "…{w: 1, h: 47}, {w: 2…");
  assert.equal(wording("unreal-config-diff", { ...window, kind: "setting", textCut: true })!.remark, "there may be more differences");
  assert.equal(wording("unity-diff", { ...pair(exact("int", "1"), exact("int", "2")), rowCut: true }), null);
  assert.equal(wording("unity-diff", { ...window, after: undefined, rowCut: true }), null, "one long value: its text shows more of it");
  // Values that read the same are never two lines in Readable: the row's text, with the words. Raw draws both.
  const same = pair(cut("[1, 2…"), cut("[1, 2…"));
  assert.equal(wording("unity-diff", same), null);
  assert.deepEqual(rawValueLines(same).map(l => [l.value.text, l.remark ?? null]), [["[1, 2…", null], ["[1, 2…", "they differ in a part that is not shown"]]);

  // A row in its original text has the values as its record has them; an Unreal event's has them whole.
  const row = (record: ProjectedRecord, event: unknown = null) => ({ index: 0, text: "t", record, event }) as Parameters<typeof textRemark>[0];
  assert.equal(textRemark(row(same)), "values shortened; they differ in a part that is not shown");
  assert.equal(textRemark(row(cases[6]![1]!)), "a different object with the same name");
  assert.equal(textRemark(row(pair(exact("int", "1"), exact("int", "2")))), null);
  assert.equal(textRemark(row(window, {})), null);
});

test("one context line per object, with its whole path; no row repeats it; every change line once", () => {
  const f = engineFile("unity-diff", [
    ["Player/Transform: m_LocalPosition.y 1.25 → 1.75", rec("changed", "property", [seg("10", "Player"), seg("11", "Transform")], { field: ["m_LocalPosition", "y"], before: exact("float", "1.25"), after: exact("float", "1.75") })],
    ["Player/Transform: m_LocalPosition.x 0 → 2", rec("changed", "property", [seg("10", "Player"), seg("11", "Transform")], { field: ["m_LocalPosition", "x"], before: exact("float", "0"), after: exact("float", "2") })],
    ["Player: m_Name A → B", rec("changed", "property", [seg("10", "Player")], { field: ["m_Name"], before: exact("string", "A"), after: exact("string", "B") })],
    ["Enemy/Rigidbody: m_Mass 1 → 2", rec("changed", "property", [seg("20", "Enemy"), seg("21", "Rigidbody")], { field: ["m_Mass"], before: exact("float", "1"), after: exact("float", "2") })],
  ]);
  const lines = plan(f);
  const items = readableItems(lines);
  const shape = (i: ReadableItem) => (i.t === "context" ? `@ ${i.path.map(p => p.label).join(" › ")}` : i.t === "category" ? `# ${i.text}` : i.t === "gap" ? "gap" : `${i.line.t === "row" ? i.line.words?.label : "?"}`);
  assert.deepEqual(items.map(shape), [
    "@ Player", "Name",
    "@ Player › Transform", "Local Position.y", "Local Position.x",
    "@ Enemy › Rigidbody", "Mass",
  ]);
  const drawn = items.flatMap(i => (i.t === "line" ? planIndexes([i.line]) : []));
  assert.deepEqual(drawn.sort(), planIndexes(lines).sort(), "every change line of the plan is drawn exactly once");
});

test("two objects with one name get their ids on their context lines", () => {
  const f = engineFile("unity-diff", [
    ["Root/Cube: m_IsActive 1 → 0", rec("changed", "property", [seg("1", "Root"), seg("2", "Cube")], { field: ["m_IsActive"], before: exact("int", "1"), after: exact("int", "0") })],
    ["Root/Cube: m_IsActive 0 → 1", rec("changed", "property", [seg("1", "Root"), seg("3", "Cube")], { field: ["m_IsActive"], before: exact("int", "0"), after: exact("int", "1") })],
    ["Root/Sphere: m_IsActive 0 → 1", rec("changed", "property", [seg("1", "Root"), seg("4", "Sphere")], { field: ["m_IsActive"], before: exact("int", "0"), after: exact("int", "1") })],
  ]);
  const contexts = readableItems(plan(f)).filter(i => i.t === "context") as Array<Extract<ReadableItem, { t: "context" }>>;
  assert.deepEqual(contexts.map(c => [c.path.map(p => p.label).join(" › "), c.id ?? null]), [["Root › Cube", "2"], ["Root › Cube", "3"], ["Root › Sphere", null]]);
});

test("readable labels: each engine's own display rule, plain identifiers only, never two fields as one", () => {
  assert.equal(unityName("m_LocalPosition"), "Local Position");
  assert.equal(unityName("m_UVSet"), "UV Set");
  assert.equal(unityName("_Color"), "Color");
  assert.equal(unityName("kMaxCount"), "Max Count");
  assert.equal(unityName("m_Some.Thing"), null, "not an identifier: as stored");
  assert.equal(godotName("linear_velocity"), "Linear Velocity");
  assert.equal(godotName("theme_override_colors/font_color"), "Theme Override Colors / Font Color");
  assert.equal(godotName("Speed"), null);
  assert.equal(unrealName("bHiddenInGame", true), "Hidden In Game");
  assert.equal(unrealName("bHiddenInGame", false), "b Hidden In Game", "the b prefix is dropped only for a bool");
  assert.equal(unrealName("RelativeLocation.X", false), "Relative Location.X");
  assert.equal(unrealName("RelativeScale3D.X", false), "Relative Scale3D.X", "a digit never splits a word");
  assert.equal(unrealName("Points[2].Time", false), "Points[2].Time");
  assert.equal(readableField("unity-diff", "property", ["m_Materials", "[0]", "m_Color"]), "Materials[0] › Color");
  assert.equal(readableField("godot-diff", "sub_resource", ["tile_data", "(3, 4)"]), "Tile Data (3, 4)");
  assert.equal(readableField("godot-diff", "setting", ["application/config/name"]), null, "project settings keep their key");
  assert.equal(readableField("unreal-config-diff", "setting", ["GameDefaultMap"]), null, "config keys keep their key");
  assert.equal(readableField("unity-diff", "override", ["m_Name"]), null, "only the kinds a handler words");

  // m_Color and _Color both read "Color": both keep their exact fields.
  const f = engineFile("unity-diff", [
    ["Mat: m_Color", rec("changed", "property", [seg("1", "Mat")], { field: ["m_Color"], before: exact("int", "1"), after: exact("int", "2") })],
    ["Mat: _Color", rec("changed", "property", [seg("1", "Mat")], { field: ["_Color"], before: exact("int", "3"), after: exact("int", "4") })],
    ["Mat: m_Shader", rec("changed", "property", [seg("1", "Mat")], { field: ["m_Shader"], before: exact("int", "5"), after: exact("int", "6") })],
  ]);
  const words = plan(f).flatMap(l => (l.t === "row" && l.words ? [l.words.label] : []));
  assert.deepEqual(words, ["m_Color", "_Color", "Shader"]);
});

test("summary highlights carry the same unified lines", () => {
  const f = engineFile("godot-diff", [
    ["node Player: position Vector2(0, 1) → Vector2(0, 3)", rec("changed", "node", [seg("node:Player", "Player")], { field: ["position"], before: exact("vector", "Vector2(0, 1)"), after: exact("vector", "Vector2(0, 3)") })],
    ["connection removed: pressed", rec("removed", "connection", [seg("conn:a", "pressed")])],
  ]);
  const { highlights } = fileHighlights(f);
  assert.deepEqual(highlights.map(h => [h.where, h.values.map(v => [v.side, v.label, v.value.text, marked(v.pieces)]), h.original]), [
    [["Player"], [["before", "Position", "(0, 1)", ["1"]], ["after", "Position", "(0, 3)", ["3"]]], false],
    [[], [], true],
  ]);
});

test("the Raw view's facts: section ids, exact field, values with type and flags", () => {
  const r = rec("changed", "property", [seg("10", "Player"), { label: "Very long…", cut: true }], {
    field: ["m_LocalPosition", "y"], before: exact("float", "1.25"), after: { type: "string", text: "abc…", cut: true }, rowCut: true,
  });
  assert.equal(sectionFacts(r), "Player (id 10) › Very long… (shortened) (no id)");
  assert.deepEqual(recordFacts(r), [
    "op: changed", "kind: property", "field: [\"m_LocalPosition\",\"y\"]",
    "before: float \"1.25\"", "after: string \"abc…\" (not exact) (cut)", "text cut in this response",
  ]);
  // An absent value says only that the record supplies none: a whole object added has no value
  // facts at all, and a one-sided change says "not provided", never "not saved".
  assert.deepEqual(recordFacts(rec("added", "node", [seg("node:Boss", "Boss")])), ["op: added", "kind: node"]);
  assert.deepEqual(recordFacts(rec("removed", "node", [seg("node:Boss", "Boss")])), ["op: removed", "kind: node"]);
  assert.deepEqual(recordFacts(rec("changed", "property", [seg("1", "P")], { field: ["m_Speed"], before: exact("float", "2") })), [
    "op: changed", "kind: property", "field: [\"m_Speed\"]", "before: float \"2\"", "after: not provided",
  ]);
  assert.ok(!recordFacts(rec("changed", "property", [], { after: exact("int", "1") })).some(f => /saved/.test(f)));
  // A repeated change without a pair names its field, or its kind for a whole object.
  assert.equal(foldText(rec("changed", "property", [], { field: ["LightGuid"] })), "LightGuid changed");
  assert.equal(foldText(rec("removed", "connection", [])), "connection removed");
});

test("a one-row section in its original wording gets no context line, unless one is open above it", () => {
  const f = engineFile("godot-diff", [
    ["node Boss: added (instance of res://enemy.tscn)", rec("added", "node", [seg("node:Boss", "Boss")])],
    ["node Hud: added (CanvasLayer)", rec("added", "node", [seg("node:Hud", "Hud")])],
    ["node Player: position", rec("changed", "node", [seg("node:Player", "Player")], { field: ["position"], before: exact("vector", "Vector2(0, 1)"), after: exact("vector", "Vector2(0, 2)") })],
    ["node Zed: added (Node2D)", rec("added", "node", [seg("node:Zed", "Zed")])],
  ]);
  const shape = readableItems(plan(f)).map(i => (i.t === "context" ? `@ ${i.path.map(p => p.label).join(" › ")}` : i.t === "category" ? `# ${i.text}` : i.t === "gap" ? "gap" : i.line.t === "row" ? i.line.row.index : "?"));
  // Boss and Hud name themselves; Zed follows Player's context, so it gets its own to end Player's.
  assert.deepEqual(shape, ["# Nodes", 0, 1, "@ Player", 2, "@ Zed", 3]);
});

test("Raw draws stored values as red and green lines; only a row without a field keeps its sentence", () => {
  const f = engineFile("unity-diff", [
    ["Player/Mover: boxSize (not stored) → {x: 0.74, y: 0.14}", rec("changed", "property", [seg("1", "Player"), seg("2", "Mover")], { field: ["boxSize"], after: exact("vector", "{x: 0.74, y: 0.14}") })],
    ["Enemy: added (GameObject)", rec("added", "game_object", [seg("3", "Enemy")])],
  ]);
  const rows = plan(f).filter(l => l.t === "row") as Array<Extract<PlanLine, { t: "row" }>>;
  assert.deepEqual(rows.map(r => [r.words?.unsaved ?? null, r.row.text]), [
    ["before", "Player/Mover: boxSize (not stored) → {x: 0.74, y: 0.14}"],
    [null, "Enemy: added (GameObject)"],
  ]);
  // The one-sided row: a placeholder above the stored value, exact field and stored text.
  assert.deepEqual(rawValueLines(rows[0]!.row.record!).map(l => [l.side, l.field, l.value.text, l.placeholder ?? false]), [
    ["before", "[\"boxSize\"]", "not saved in the file", true],
    ["after", "[\"boxSize\"]", "{x: 0.74, y: 0.14}", false],
  ]);
  assert.deepEqual(rawValueLines(rows[1]!.row.record!), [], "no field: the sentence stays");
  assert.deepEqual(recordFacts(rows[0]!.row.record!).slice(-2), ["before: not provided", "after: vector \"{x: 0.74, y: 0.14}\""]);
  assert.deepEqual(recordFacts(rows[1]!.row.record!), ["op: added", "kind: game_object"]);
  // Values Readable would never word (display-only text) are still lines in Raw, as stored.
  const list = rawValueLines(rec("changed", "property", [seg("1", "P")], { field: ["m_List"], before: { type: "other", text: "(3 elements)" }, after: { type: "other", text: "(4 elements)" } }));
  assert.deepEqual(list.map(l => [l.side, l.value.text]), [["before", "(3 elements)"], ["after", "(4 elements)"]]);
  const removed = rawValueLines(rec("removed", "setting", [seg("section:a", "[a]")], { field: ["k"], before: exact("string", "v") }));
  assert.deepEqual(removed.map(l => [l.side, l.value.text]), [["before", "v"]]);
});

test("summary highlights keep objects apart by identity, not by name, and share a heading on one object", () => {
  const isActive = (b: string, a: string) => ({ field: ["m_IsActive"], before: exact("int", b), after: exact("int", a) });
  // Two different Cubes under Root (ids 2 and 3), and two changes on Cube 2.
  const f = engineFile("unity-diff", [
    ["Root/Cube: m_IsActive 1 → 0", rec("changed", "property", [seg("1", "Root"), seg("2", "Cube")], isActive("1", "0"))],
    ["Root/Cube: m_Layer 0 → 6", rec("changed", "property", [seg("1", "Root"), seg("2", "Cube")], { field: ["m_Layer"], before: exact("int", "0"), after: exact("int", "6") })],
    ["Root/Cube: m_IsActive 0 → 1", rec("changed", "property", [seg("1", "Root"), seg("3", "Cube")], isActive("0", "1"))],
  ]);
  const { highlights, more } = fileHighlights(f);
  assert.equal(more, 0);
  const shape = (l: SummaryLine) => (l.t === "context" ? `@ ${l.path.map(p => p.label).join(" › ")}${l.id !== undefined ? ` #${l.id}` : ""}` : l.t === "gap" ? "⋯" : `${l.h.values[0]!.label}: ${l.h.values.map(v => v.value.text).join(" → ")}`);
  assert.deepEqual(summaryLines(highlights).map(shape), [
    "@ Root › Cube #2", "Is Active: 1 → 0", "Layer: 0 → 6",
    "@ Root › Cube #3", "Is Active: 0 → 1",
  ]);
  // The change view says the same: the same ids on the same objects.
  const contexts = readableItems(plan(f)).filter(i => i.t === "context") as Array<Extract<ReadableItem, { t: "context" }>>;
  assert.deepEqual(contexts.map(c => c.id ?? null), ["2", "3"]);
  // Only the first object on screen ("Show all" not used yet): its id still shows, since the file has two.
  const lines = plan(f);
  const firstPart = lines.slice(0, lines.findIndex(l => l.t === "row" && l.row.index === 2));
  const partial = readableItems(firstPart, lines).filter(i => i.t === "context") as Array<Extract<ReadableItem, { t: "context" }>>;
  assert.deepEqual(partial.map(c => c.id ?? null), ["2"]);

  // One object with several changes and no namesake: one heading, no id.
  const g = engineFile("unity-diff", [
    ["Player/Transform: x", rec("changed", "property", [seg("10", "Player"), seg("11", "Transform")], { field: ["m_LocalPosition", "x"], before: exact("float", "0"), after: exact("float", "1") })],
    ["Player/Transform: y", rec("changed", "property", [seg("10", "Player"), seg("11", "Transform")], { field: ["m_LocalPosition", "y"], before: exact("float", "0"), after: exact("float", "2") })],
  ]);
  assert.deepEqual(summaryLines(fileHighlights(g).highlights).map(shape), ["@ Player › Transform", "Local Position.x: 0 → 1", "Local Position.y: 0 → 2"]);
});
