// Unity objects and prefab overrides as people read them (#81): new and removed objects as a tree that
// only typed ids build, counts that name what they count, and an override's value or reference in
// words. Pure functions over made-up reports in the API's shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProjectedRecord, RecordSegment, RecordValue, ReportFile, SemanticDiff } from "@lorehub/api-types";
import {
  accountsForEveryRow, buildFileView, distinctLabels, FOLD_MIN, NEST_LEVELS, planIndexes, planOf, previewOf, unityThings, wording, type NestMember, type PlanLine,
} from "../src/lib/changeview.ts";
import { changeCounts, semanticHeadline } from "../src/lib/headline.ts";
import { unityPath } from "../src/lib/labels.ts";
import { listOf } from "../src/lib/report.ts";
import { nestText, readableItems, recordFacts, valueLines } from "../src/lib/unified.ts";
import { diffed } from "./report-data.ts";

type Row = [string, ProjectedRecord];
const seg = (id: string, label: string, cut = false): RecordSegment => ({ id, label, ...(cut && { cut: true }) });
const exact = (type: RecordValue["type"], text: string): RecordValue => ({ type, text, exact: true });

function file(rows: Row[], s: Partial<SemanticDiff> = {}, handler = "unity-diff"): ReportFile {
  const items = rows.map(([, r]) => r);
  return {
    ...diffed("Assets/Main.unity", {
      assetClass: "Scene", events: [], graphIds: [], summary: rows.map(([t]) => t), eventCount: rows.length, eventsShown: rows.length,
      records: { state: "stored", shown: items.length, items }, limitations: [], ...s,
    }),
    handler,
  };
}

/** A GameObject's own row and one per component, in the differ's words; `parent` as its record has it. */
const gameObject = (op: "added" | "removed", id: string, path: string, parent: string | undefined, ...components: string[]): Row[] => [
  [`${path}: ${op} (GameObject)`, { op, kind: "object", section: [seg(id, path)], ...(parent !== undefined && { parent }) }],
  ...components.map((c, i): Row => [`${path}/${c}: ${op} (${c})`, { op, kind: "object", section: [seg(id, path), seg(`${id}${i + 1}`, c)] }]),
];

/** The grouped plan, with every row placed and drawn exactly once. */
function plan(f: ReportFile): PlanLine[] {
  const v = buildFileView(f, { groups: true });
  assert.ok(accountsForEveryRow(v), "every row sent is placed exactly once");
  const lines = planOf(v, f.semantic!);
  assert.deepEqual(planIndexes(lines).sort((a, b) => a - b), v.rows.map(r => r.index), "every row sent is drawn exactly once");
  assert.equal(previewOf(lines, 1).total, f.semantic!.eventCount, "folding and nesting change no count");
  return lines;
}
const nests = (lines: PlanLine[]) => lines.filter((l): l is Extract<PlanLine, { t: "nest" }> => l.t === "nest");
const headings = (lines: PlanLine[]) => lines.flatMap(l => (l.t === "heading" && l.strong ? [`${l.text} · ${l.count}`] : []));
/** A nest as people see it: each member's drawn text, indented by its depth. */
const tree = (members: NestMember[]) => members.map(m => `${"  ".repeat(m.depth)}${m.row.text.slice(...m.shown)}`);

test("new GameObjects are one tree: objects under the object that holds them, components first, each by the part its place does not say", () => {
  const f = file([
    // In the differ's order (by fileID), not the scene's: a child before its parent.
    ...gameObject("added", "40", "Volume/Canvas/Text", "30", "RectTransform", "Text"),
    ...gameObject("added", "20", "Volume", undefined, "Transform"),
    ...gameObject("added", "30", "Volume/Canvas", "20", "Canvas"),
    ...gameObject("added", "50", "Lamp", undefined),
  ]);
  const lines = plan(f);
  assert.deepEqual(headings(lines), ["Objects and components added or removed · 8"]);
  const [volume, ...more] = nests(lines);
  assert.deepEqual([volume!.row.text, more.length], ["Volume: added (GameObject)", 0], "one nest, on the highest object");
  assert.deepEqual(tree(volume!.members), [
    "  Transform",
    "  Canvas: added (GameObject)",
    "    Canvas",
    "    Text: added (GameObject)",
    "      RectTransform",
    "      Text",
  ]);
  assert.equal(nestText("added", volume!.members), "2 GameObjects and 4 components added inside it");
  // Nothing of a row is lost: the undrawn part is its place in the tree, and the whole text stays its title.
  for (const m of volume!.members) assert.ok(m.row.text.startsWith("Volume/") && m.shown[0] > 0, m.row.text);
  // Lamp has no parts: a row of its own.
  assert.ok(lines.some(l => l.t === "row" && l.row.text === "Lamp: added (GameObject)"));
});

test("removed objects are one tree too, and an object never nests in one of the other operation", () => {
  const f = file([
    ...gameObject("removed", "20", "Old", undefined, "Transform"),
    ...gameObject("removed", "30", "Old/Part", "20", "Transform"),
    // Added below an object that is only being removed, and below one that is only changed: apart.
    ...gameObject("added", "40", "Old/New", "20", "Transform"),
    ...gameObject("added", "60", "Player/Hat", "1", "Transform"),
    ["Player: m_Layer 0 → 3", { op: "changed", kind: "property", section: [seg("1", "Player")], field: ["m_Layer"], before: exact("int", "0"), after: exact("int", "3") }],
  ]);
  const found = nests(plan(f));
  assert.deepEqual(found.map(n => [n.row.text, nestText(n.row.record!.op, n.members)]), [
    ["Old: removed (GameObject)", "1 GameObject and 2 components removed inside it"],
    ["Old/New: added (GameObject)", "1 component added with it"],
    ["Player/Hat: added (GameObject)", "1 component added with it"],
  ]);
  assert.deepEqual(tree(found[0]!.members), ["  Transform", "  Part: removed (GameObject)", "    Transform"]);
});

test("only a parent its record proves nests a row: loops, missing, competing and older rows stay apart, all of them drawn", () => {
  const alone = (rows: Row[], why: string) => assert.deepEqual(nests(plan(file(rows))), [], why);
  const one = (id: string, path: string, parent?: string, extra: Partial<ProjectedRecord> = {}, op: "added" | "removed" = "added"): Row => [`${path}: ${op} (GameObject)`, { op, kind: "object", section: [seg(id, path)], ...(parent !== undefined && { parent }), ...extra }];
  alone([one("1", "A", "2"), one("2", "B", "1")], "two objects that name each other");
  alone([one("1", "A", "1")], "an object that names itself");
  alone([one("1", "A", "2"), one("2", "B", "3"), one("3", "C", "2")], "an object below a loop");
  alone([one("1", "A/B", "9")], "a parent without a row of its own");
  alone([one("1", "A"), one("2", "A/B")], "a label that looks like a path proves nothing (reports before version 13)");
  alone([one("1", "A"), one("1", "A"), one("2", "A/B", "1")], "two rows on the parent's id");
  alone([one("1", "A"), one("1", "A", undefined, { rowCut: true }, "removed"), one("2", "A/B", "1")], "a cut row on the parent's id (PR #66 F2)");
  alone([one("1", "A"), one("2", "A/B", "1"), one("2", "A/C", "1")], "two rows on the child's id");
  // Not only the pair that is in doubt: what is certain still nests beside it.
  const mixed = nests(plan(file([one("1", "A"), one("2", "A/B", "1"), one("3", "X", "4"), one("4", "Y", "3")])));
  assert.deepEqual(mixed.map(n => [n.row.text, n.members.length]), [["A: added (GameObject)", 1]]);
});

test("a report from before version 13 keeps its flat list: each object with its own components", () => {
  const rows = [...gameObject("added", "20", "Volume", undefined, "Transform"), ...gameObject("added", "30", "Volume/Canvas", undefined, "RectTransform", "Canvas")];
  const lines = plan(file(rows));
  assert.deepEqual(nests(lines).map(n => [n.row.text, nestText("added", n.members), tree(n.members)]), [
    ["Volume: added (GameObject)", "1 component added with it", ["  Transform"]],
    ["Volume/Canvas: added (GameObject)", "2 components added with it", ["  RectTransform", "  Canvas"]],
  ]);
});

test("a member's text is shortened only by exactly what its place says", () => {
  const texts = (rows: Row[]) => nests(plan(file(rows)))[0]!.members.map(m => m.row.text.slice(...m.shown));
  // A slash in a name: the parent's whole label is taken off, never the text up to a slash.
  assert.deepEqual(texts([...gameObject("added", "1", "HUD/Main", undefined), ...gameObject("added", "2", "HUD/Main/HP/MP", "1")]), ["HP/MP: added (GameObject)"]);
  // The label does not go on from the parent's (it fell back to its id): the whole text.
  assert.deepEqual(texts([...gameObject("added", "1", "HUD", undefined), ...gameObject("added", "2", "&2", "1")]), ["&2: added (GameObject)"]);
  assert.deepEqual(texts([...gameObject("added", "1", "HUD", undefined), ...gameObject("added", "2", "HUDBar", "1")]), ["HUDBar: added (GameObject)"]);
  // A shortened label is no certain prefix.
  const long: Row = ["HUD/Bar: added (GameObject)", { op: "added", kind: "object", section: [seg("2", "HUD/Bar", true)], parent: "1" }];
  assert.deepEqual(texts([...gameObject("added", "1", "HUD", undefined), long]), ["HUD/Bar: added (GameObject)"]);
  // Another wording than the differ's `<object>/<component>: `: the whole text.
  const other: Row = ["Transform of HUD added", { op: "added", kind: "object", section: [seg("1", "HUD"), seg("11", "Transform")] }];
  assert.deepEqual(texts([...gameObject("added", "1", "HUD", undefined), other]), ["Transform of HUD added"]);
});

test("a tree deeper than the drawn steps keeps the whole path of every row beyond them", () => {
  const rows: Row[] = [];
  for (let i = 0; i <= NEST_LEVELS + 2; i++) rows.push(...gameObject("added", String(i + 1), Array.from({ length: i + 1 }, (_, j) => `N${j}`).join("/"), i ? String(i) : undefined));
  const members = nests(plan(file(rows)))[0]!.members;
  assert.deepEqual(members.map(m => m.depth), Array.from({ length: NEST_LEVELS + 2 }, (_, i) => i + 1));
  assert.deepEqual(members.map(m => m.row.text.slice(...m.shown)).slice(NEST_LEVELS - 1), [`N${NEST_LEVELS}: added (GameObject)`, rows[NEST_LEVELS + 1]![0], rows[NEST_LEVELS + 2]![0]]);
  // A very deep chain is walked without recursion.
  const deep: Row[] = Array.from({ length: 1000 }, (_, i) => gameObject("added", String(i + 1), `N${i}`, i ? String(i) : undefined)[0]!);
  assert.equal(nests(plan(file(deep)))[0]!.members.length, 999);
});

test("nested objects that read the same keep their ids, by their own whole path (PR #66 F1)", () => {
  const f = file([
    ...gameObject("added", "1", "Menu", undefined),
    ...gameObject("added", "2", "Menu/Row", "1"), ...gameObject("added", "3", "Menu/Row", "1"),
    ...gameObject("added", "4", "Menu/Row/Text", "2"), ...gameObject("added", "5", "Menu/Row/Text", "3"), ...gameObject("added", "6", "Menu/Title", "1"),
  ]);
  const items = readableItems(plan(f)).flatMap(i => (i.t === "line" && i.line.t === "nest" ? [i.memberIds] : []));
  assert.deepEqual(items, [["2", "4", "3", "5", null]], "both rows and both texts, not the title");
});

test("what a row is comes from its typed record: prefab instances and lone components are not called GameObjects", () => {
  const rows: Row[] = [
    ...gameObject("added", "1", "Room", undefined, "Transform", "Light"),
    ["Room/Crate: added (prefab instance)", { op: "added", kind: "object", section: [seg("5", "Room/Crate")], parent: "1" }],
    ["placeholder for 8 in Room/Crate: added", { op: "added", kind: "placeholder", section: [seg("6", "placeholder for 8 in Room/Crate")], parent: "5" }],
    ["Player/AudioSource: added (AudioSource)", { op: "added", kind: "object", section: [seg("9", "Player"), seg("91", "AudioSource")] }],
    // An object whose name says GameObject proves nothing: no component was added with it.
    ["GameObject: added (GameObject)", { op: "added", kind: "object", section: [seg("7", "GameObject")] }],
  ];
  const thing = unityThings(rows.map(([, r]) => r));
  assert.deepEqual(rows.map(([, r]) => thing(r)), ["gameObject", "component", "component", "object", "placeholder", "component", "object"]);
  const lines = plan(file(rows));
  assert.equal(nestText("added", nests(lines)[0]!.members), "1 object, 2 components and 1 placeholder added inside it");
  assert.equal(semanticHeadline(file(rows)), "1 GameObject (2 components), 2 objects and 1 component added; 1 other change");
  // Headings name what is below them.
  const only = (r: Row) => headings(plan(file([r])));
  assert.deepEqual([only(rows[5]!), only(rows[3]!)], [["Components added or removed · 1"], ["Objects added or removed · 1"]]);
});

test("the header names GameObjects and their components, with the same numbers in all; other engines are unchanged", () => {
  const rows: Row[] = [
    ...gameObject("added", "1", "Volume", undefined, "Transform", "Volume"), ...gameObject("added", "2", "Volume/Canvas", "1", "RectTransform", "Canvas", "CanvasScaler"),
    ...gameObject("removed", "3", "Old", undefined, "Transform"),
    ["Player: m_Layer 0 → 3", { op: "changed", kind: "property", section: [seg("9", "Player")], field: ["m_Layer"], before: exact("int", "0"), after: exact("int", "3") }],
    ["Player: m_Component added", { op: "membership", kind: "list", section: [seg("9", "Player")], field: ["m_Component"] }],
  ];
  assert.equal(semanticHeadline(file(rows)), "2 GameObjects (5 components) added, 1 GameObject (1 component) removed, 1 property changed, 1 other change");
  // The parts still add up to every row: an object and its components are counted once each.
  const counts = changeCounts(file(rows))!;
  assert.equal(counts.parts.reduce((n, p) => n + p.n, counts.other), rows.length);
  // The same from a stored report without parents: this is presentation only.
  assert.equal(semanticHeadline(file(rows.map(([t, { parent: _, ...r }]) => [t, r]))), semanticHeadline(file(rows)));
  // Incomplete or cut evidence: as before, the total or an other change.
  assert.equal(semanticHeadline(file(rows, { status: "partial", limitations: [{ code: "class_changed", count: 1 }] })), "11 changes");
  assert.equal(semanticHeadline(file([...gameObject("added", "1", "A", undefined, "Transform"), ["B…", { op: "added", kind: "object", section: [seg("2", "B…", true)] }]])), "1 GameObject (1 component) added, 1 other change");
  const node = (id: string): Row => [id, { op: "added", kind: "node", section: [seg(`node:${id}`, id)] }];
  assert.equal(semanticHeadline(file([node("A"), node("A/B")], {}, "godot-diff")), "2 nodes added");
  // Semicolons only when a part is a list with commas itself: the comma in a number is not one.
  const gone: Row = ["B", { op: "removed", kind: "node", section: [seg("node:B", "B")] }];
  assert.equal(semanticHeadline(file([...Array.from({ length: 1001 }, (_, i) => node(`N${i}`)), gone], {}, "godot-diff")), "1,001 nodes added, 1 node removed");
});

test("lists in words", () => {
  assert.deepEqual([[], ["a"], ["a", "b"], ["a", "b", "c"]].map(listOf), ["", "a", "a and b", "a, b and c"]);
});

// ---------------------------------------------------------------- prefab overrides

const TARGET = "{fileID: 7, guid: 0123456789abcdef0123456789abcdef, type: 3}";
/** One override of the instance `id`, as the differ records it. */
const override = (op: string, path: string, sides: Partial<ProjectedRecord>, { id = "5", target = TARGET, of }: { id?: string; target?: string; of?: "value" | "objectReference" } = {}): ProjectedRecord =>
  ({ op, kind: "override", section: [seg(id, "Shop")], field: ["m_Modification", "m_Modifications", target, path, ...(of ? [of] : [])], ...sides });
const ref = (text: string): RecordValue => ({ type: "ref", text });

test("an added or removed override is worded by what it sets; the property's full path and target stay in the title", () => {
  const said = (r: ProjectedRecord) => {
    const w = wording("unity-diff", r)!;
    return valueLines(w).map(l => `${l.side} ${l.label}: ${l.value.text} (${w.note})${l.display ? " as sent" : ""}`);
  };
  assert.deepEqual(said(override("added", "screenObjects.Array.data[0]", { after: ref("Canvas/HealthBar") })), ["after Screen Objects[0]: Canvas/HealthBar (prefab override) as sent"]);
  assert.deepEqual(said(override("removed", "screenObjects.Array.size", { before: exact("int", "4") })), ["before Screen Objects › Size: 4 (prefab override)"]);
  assert.deepEqual(said(override("added", "m_Materials.Array.data[0]", { after: exact("ref", "{fileID: 2100000, guid: 00112233445566778899aabbccddeeff, type: 2}") })),
    ["after Materials[0]: {fileID: 2100000, guid: 00112233445566778899aabbccddeeff, type: 2} (prefab override)"]);
  // Unity stores an empty text and a reference set to None alike: the page says both, not an empty line.
  assert.deepEqual(said(override("added", "transitionAnimator", { after: { type: "string", text: '""' } })), ["after Transition Animator: none or empty (prefab override) as sent"]);
  // A changed value or reference.
  assert.deepEqual(said(override("changed", "m_LocalPosition.x", { before: exact("float", "1"), after: exact("float", "2") }, { of: "value" })), ["before Local Position.x: 1 (prefab override)", "after Local Position.x: 2 (prefab override)"]);
  assert.deepEqual(said(override("changed", "target", { before: ref("Canvas/A"), after: ref("Canvas/B") }, { of: "objectReference" })), ["before Target: Canvas/A (prefab override) as sent", "after Target: Canvas/B (prefab override) as sent"]);
  // A shortened value is a line marked as such, like a changed one.
  const long = valueLines(wording("unity-diff", override("added", "m_Text", { after: { type: "string", text: "long…", cut: true } }))!)[0]!;
  assert.deepEqual([long.value.text, long.value.cut, long.display], ["long…", true, true]);
  const w = wording("unity-diff", override("changed", "target", { before: ref("A"), after: ref("B") }, { of: "objectReference" }))!;
  assert.equal(w.title, `target reference (override on ${TARGET})`);
});

test("an override that can't be worded for certain keeps its original text", () => {
  const same = (r: ProjectedRecord, why: string) => assert.equal(wording("unity-diff", r), null, why);
  same(override("added", "x", { after: { type: "other", text: `"" (objectReference Canvas/HealthBar)` } }), "a value and a reference in one text (also every version-11 report's reference)");
  same(override("added", "x", {}), "no value");
  same(override("added", "x", { before: exact("int", "1"), after: exact("int", "2") }), "an addition with two sides");
  same(override("added", "x", { after: exact("int", "1"), rowCut: true }), "a row that was cut");
  same(override("added", "x", { after: exact("int", "1") }, { of: "value" }), "another field shape");
  same(override("changed", "x", { before: exact("int", "1"), after: exact("int", "2") }), "a change without its field");
  // An override of another engine's handler has no such rule.
  assert.equal(wording("godot-diff", override("added", "x", { after: exact("int", "1") })), null);
});

test("a prefab override's property path reads like a property's", () => {
  assert.deepEqual([
    "m_Name", "m_LocalPosition.x", "saleItems.Array.data[0]", "saleItems.Array.size", "saleItems.Array.data[12].m_Price", "m_Materials.Array.data[0]", "stats.maxHealth", "grid.Array.data[1].cells.Array.data[2]",
  ].map(unityPath), [
    "Name", "Local Position.x", "Sale Items[0]", "Sale Items › Size", "Sale Items[12] › Price", "Materials[0]", "Stats › Max Health", "Grid[1] › Cells[2]",
  ]);
  // Anything that is not a plain identifier stays as stored.
  for (const path of ["", "a b", "my-field", "a..b", "x[abc]", "données", "managedReferences[123].x y"]) assert.equal(unityPath(path), null, path);
});

test("equal override names clash only within one prefab instance, where the exact path is then shown", () => {
  const row = (id: string, target: string, path = "m_Name"): Row => [`${id} ${target} ${path}`, override("added", path, { after: exact("string", "Door") }, { id, target })];
  const labels = (rows: Row[]) => distinctLabels(plan(file(rows))).flatMap(l => (l.t === "row" && l.words ? [l.words.label] : []));
  assert.deepEqual(labels([row("5", "{fileID: 1}"), row("6", "{fileID: 2}")]), ["Name", "Name"], "two instances: each has its own heading");
  assert.deepEqual(labels([row("5", "{fileID: 1}"), row("5", "{fileID: 2}"), row("6", "{fileID: 1}")]),
    ["m_Name (override on {fileID: 1})", "m_Name (override on {fileID: 2})", "Name"], "two objects of one instance");
  // An override and a property of the same name are drawn under different objects.
  const prop: Row = ["Player: m_Name", { op: "changed", kind: "property", section: [seg("1", "Player")], field: ["m_Name"], before: exact("string", "A"), after: exact("string", "B") }];
  assert.deepEqual(labels([row("5", "{fileID: 1}"), prop]).sort(), ["Name", "Name"]);
});

test("a folded override and another one of the same name on an instance it holds are told apart by their exact paths", () => {
  const set = (op: "added" | "changed", id: string, child: number, to: string): Row => [`${id} ${child}`, override(op, "m_IsActive",
    { ...(op === "changed" && { before: exact("int", to === "0" ? "1" : "0") }), after: exact("int", to) }, { id, target: `{fileID: ${child}}`, ...(op === "changed" && { of: "value" as const }) })];
  const labels = (rows: Row[]) => plan(file(rows)).flatMap(l => ((l.t === "row" || l.t === "fold") && l.words ? [`${l.t} ${l.words.label}`] : []));
  for (const op of ["changed", "added"] as const) {
    const houses = Array.from({ length: FOLD_MIN }, (_, i) => set(op, String(i + 1), 7, "0"));
    assert.deepEqual(labels(houses), ["fold Is Active"], op);
    // House 1 also sets child 8 to the opposite. House 9 is not in the fold, so its label stays readable.
    assert.deepEqual(labels([...houses, set(op, "1", 8, "1"), set(op, "9", 8, "1")]),
      ["row m_IsActive (override on {fileID: 8})", "row Is Active", "fold m_IsActive (override on {fileID: 7})"], op);
  }
});

test("the same override on several instances still folds only when exact, and names each instance", () => {
  const rows = (after: RecordValue): Row[] => Array.from({ length: FOLD_MIN }, (_, i): Row => [`row ${i}`, override("added", "m_Material", { after }, { id: String(5 + i) })]);
  const folds = (after: RecordValue) => plan(file(rows(after))).filter(l => l.t === "fold").length;
  assert.equal(folds(exact("ref", "{fileID: 2100000, guid: 00112233445566778899aabbccddeeff, type: 2}")), 1, "one asset set on every instance");
  assert.equal(folds(ref("Canvas/HealthBar")), 0, "a name is not an identity: never folded");
});

test("Raw shows the id a record names as its parent, and nothing when it has none", () => {
  const r = gameObject("added", "30", "Volume/Canvas", "20")[0]![1];
  assert.deepEqual(recordFacts(r), ["op: added", "kind: object", "parent: id 20"]);
  assert.deepEqual(recordFacts({ op: r.op, kind: r.kind, section: r.section }), ["op: added", "kind: object"]);
});
