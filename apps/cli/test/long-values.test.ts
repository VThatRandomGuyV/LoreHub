// Values too long to show whole (#73): every differ cuts both sides around their first difference,
// so two values that differ never read the same, and lists the issue names are compared by item.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChangeRecord, HandlerOutput } from "@lorehub/core";
import { godotHandler } from "@lorehub/godot-diff";
import { unityHandler } from "@lorehub/unity-diff";
import { configHandler } from "@lorehub/unreal-config-diff";
import { validateRecords } from "@lorehub/report-store";
import { cutPair } from "../../../packages/godot-diff/src/values.ts";
import { cutPair as unityPair } from "../../../packages/unity-diff/src/values.ts";
import { cutPair as configPair } from "../../../packages/unreal-config-diff/src/diff.ts";
import { cutPair as uassetPair, eventRecord } from "../../../packages/uasset-diff/src/records.ts";

const LIMIT = 200;
const x = (n: number, c = "x") => c.repeat(n);
const enc = (s: string) => new TextEncoder().encode(s);
type Output = HandlerOutput & { records: ChangeRecord[] };

/** A differ's own rows and records for two texts; its records must be ones a report can store. */
function run(handler: typeof godotHandler, path: string, a: string, b: string): Output {
  const o = handler.diff(enc(a), enc(b), path) as Output;
  assert.equal(o.status, "ok", JSON.stringify(o.warnings));
  assert.ok(validateRecords(o.records, { status: "diffed", handler: handler.id, output: o }), "the records are valid");
  return o;
}

/** What a reader must be able to tell from a pair: both cut, within the limit, and different. */
function assertPair(before: string, after: string, what: string): void {
  assert.notEqual(before, after, what);
  for (const t of [before, after]) {
    assert.ok(t.length <= LIMIT && t.startsWith("…"), `${what}: ${t.length} characters: ${t.slice(0, 40)}`);
    assert.doesNotMatch(t, /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/, `${what}: no half of a surrogate pair`);
  }
}

test("cutPair: around the first difference, at the same place on both sides, with a mark at each cut end", () => {
  const cases: [string, string, string, [string, string] | undefined][] = [
    ["both short", "a", "b", undefined],
    ["both exactly at the limit", x(199) + "a", x(199) + "b", undefined],
    ["the same text", x(500), x(500), undefined],
    ["near the start: cutting from the start shows it", `${x(100)}a${x(500)}`, `${x(100)}b${x(500)}`, undefined],
    // 60 characters lead up to the difference; 137 of the same end follow it on both sides.
    ["one changed character", `${x(300)}0${x(300, "y")}`, `${x(300)}1${x(300, "y")}`, [`…${x(60)}0${x(137, "y")}…`, `…${x(60)}1${x(137, "y")}…`]],
    // Another length: both end at the same place, so what follows the change lines up.
    ["a longer number", `${x(300)}9${x(300, "y")}`, `${x(300)}1234${x(300, "y")}`, [`…${x(60)}9${x(134, "y")}…`, `…${x(60)}1234${x(134, "y")}…`]],
    ["text added at the end", x(300), `${x(300)}!`, [`…${x(60)}`, `…${x(60)}!`]],
    ["one side fits", x(150), `${x(150)}${x(300, "y")}`, [`…${x(60)}`, `…${x(60)}${x(138, "y")}…`]],
    // Differences too far apart to fit: from the first one on, as far as there is room.
    ["two far apart", `${x(300)}a${x(300)}a${x(300)}`, `${x(300)}b${x(300)}b${x(300)}`, [`…${x(60)}a${x(137)}…`, `…${x(60)}b${x(137)}…`]],
  ];
  for (const [what, a, b, want] of cases) assert.deepEqual(cutPair(a, b, LIMIT), want, what);
  // Characters of two code units at each place a cut can fall.
  for (let shift = 0; shift < 3; shift++) {
    const wide = x(shift) + x(200, "😀"), changed = `${wide}😀${wide}`, other = `${wide}😁${wide}`;
    const [b, a] = cutPair(changed, other, LIMIT)!;
    assertPair(b, a, `shift ${shift}`);
    assert.ok(b.includes("😀") && a.includes("😁"));
  }
});

test("every differ has the same function", () => {
  // A small generator with a fixed seed: long texts of a few characters, changed in 1 to 3 places.
  let seed = 7;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const letters = ["a", "b", ",", " ", "é", "😀", "😁", "\ud83d", "…"];
  const text = (n: number) => Array.from({ length: n }, () => letters[next(letters.length)]!);
  for (let i = 0; i < 400; i++) {
    const a = text(next(700)), b = [...a];
    for (let k = next(3); k >= 0; k--) b.splice(next(b.length + 1), next(4), ...text(next(6)));
    const [p, q] = [a.join(""), b.join("")], got = cutPair(p, q, LIMIT);
    for (const other of [unityPair, configPair, uassetPair]) assert.deepEqual(other(p, q, LIMIT), got);
    if (!got) continue;
    assert.ok(got.every(t => t.length <= LIMIT && t.startsWith("…")));
    assert.ok(p !== q);
  }
});

// ---------------------------------------------------------------- Unity

const asset = (cls: number, type: string, body: string) => `%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!${cls} &1\n${type}:\n${body}`;
const level = (name: string, vsync: number) =>
  `  - serializedVersion: 4\n    name: ${name}\n${Array.from({ length: 12 }, (_, i) => `    setting${i}: ${i}\n`).join("")}    vSyncCount: ${vsync}\n    lodBias: 1\n`;
const quality = (...levels: string[]) => asset(47, "QualitySettings", `  m_ObjectHideFlags: 0\n  m_CurrentQuality: 0\n  m_QualitySettings:\n${levels.join("")}`);

test("Unity quality settings: a row per level and setting, by the level's name", () => {
  const settings = "ProjectSettings/QualitySettings.asset";
  const o = run(unityHandler, settings, quality(level("Mobile", 0), level("PC", 1)), quality(level("Mobile", 1), level("PC", 1)));
  assert.deepEqual(o.summary, ["QualitySettings: m_QualitySettings[0] (Mobile) vSyncCount 0 → 1"]);
  assert.deepEqual(o.records[0], {
    op: "changed", kind: "entry", section: [{ label: "QualitySettings", id: "1" }], field: ["m_QualitySettings", "[0]", "vSyncCount"],
    before: { type: "int", text: "0", exact: true }, after: { type: "int", text: "1", exact: true },
  });
  // A level added at the end is added; one inserted before another names no level for the shifted ones.
  assert.match(run(unityHandler, settings, quality(level("PC", 1)), quality(level("PC", 1), level("Ultra", 2))).summary.join(), /^QualitySettings: m_QualitySettings added \[1\] \(Ultra\) \{serializedVersion: 4, name: Ultra,/);
  const shifted = run(unityHandler, settings, quality(level("PC", 1)), quality(level("Low", 1), level("PC", 1)));
  assert.deepEqual(shifted.summary.map(l => l.slice(0, 60)), ["QualitySettings: m_QualitySettings[0] {serializedVersion: 4,", "QualitySettings: m_QualitySettings added [1] {serializedVers"]);
});

test("Unity: a long list and a long prefab override are shown where they differ", () => {
  const body = (w: string) => `  m_Name: Font\n  m_GlyphTable:\n${Array.from({ length: 40 }, (_, i) => `  - m_Index: ${i}\n    m_Width: ${i === 25 ? w : "10"}\n`).join("")}`;
  const o = run(unityHandler, "Assets/Font.asset", asset(114, "MonoBehaviour", body("44.5")), asset(114, "MonoBehaviour", body("47")));
  const [r] = o.records;
  assertPair(r!.before!.text, r!.after!.text, "the glyph table");
  assert.ok(r!.before!.text.includes("{m_Index: 25, m_Width: 44.5}") && r!.after!.text.includes("{m_Index: 25, m_Width: 47}"), r!.before!.text);
  assert.deepEqual([r!.before!.type, r!.before!.cut, r!.before!.exact], ["list", true, undefined]);
  assert.ok(o.summary[0]!.includes(`${r!.before!.text} → ${r!.after!.text}`), "the row's own text says the same");

  const instance = (value: string) => asset(1001, "PrefabInstance", `  m_ObjectHideFlags: 0
  serializedVersion: 2
  m_Modification:
    m_TransformParent: {fileID: 0}
    m_Modifications:
    - target: {fileID: 7, guid: ${"a".repeat(32)}, type: 3}
      propertyPath: m_text
      value: ${value}
      objectReference: {fileID: 0}
    m_RemovedComponents: []
  m_SourcePrefab: {fileID: 100100000, guid: ${"b".repeat(32)}, type: 3}
`);
  const line = `Once upon a time ${"there was a long line of dialogue ".repeat(12)}`;
  const v = run(unityHandler, "Assets/Talk.prefab", instance(`${line}and then she left`), instance(`${line}and then she stayed`)).records[0]!;
  assertPair(v.before!.text, v.after!.text, "the override");
  assert.ok(v.before!.text.endsWith("and then she left") && v.after!.text.endsWith("and then she stayed"));
});

test("Unity: long values that read the same by name are shown with the ids; one text is compared to its end", () => {
  const skins = [2, 3].map(id => `--- !u!21 &${id}\nMaterial:\n  m_Name: Skin\n  m_SavedProperties:\n    m_Floats: []\n`).join("");
  const file = (body: string) => `${asset(114, "MonoBehaviour", `  m_Name: A\n${body}`)}${skins}`;
  // A list of references to objects of one name: early and late in the list.
  const list = (at: number) => (id: number) => file(`  materials:\n${Array.from({ length: 30 }, (_, i) => `  - {fileID: ${i === at ? id : 2}}\n`).join("")}`);
  for (const at of [0, 20]) {
    const o = run(unityHandler, "Assets/A.asset", list(at)(2), list(at)(3)), r = o.records[0]!;
    assert.match(r.after!.text, /\{fileID: 3\}/);
    assert.doesNotMatch(r.before!.text, /fileID: 3|Skin/);
    assert.deepEqual([r.before!.type, r.before!.cut, r.before!.exact], ["list", true, undefined]);
    assert.ok(r.before!.text.length <= LIMIT && o.summary[0]!.endsWith(`${r.before!.text} → ${r.after!.text}`));
  }
  // A single reference is short: it keeps the name on both sides (the page says it is another object).
  const one = (id: number) => file(`  target: {fileID: ${id}}\n`);
  const same = run(unityHandler, "Assets/A.asset", one(2), one(3)).records[0]!;
  assert.deepEqual([same.before, same.after], [{ type: "ref", text: "Material Skin" }, { type: "ref", text: "Material Skin" }]);
  // Texture data of more than 1 MiB, changed at its end.
  const blob = (end: string) => file(`  data: ${x(1024 * 1024 + 10, "a")}${end}\n`);
  const far = run(unityHandler, "Assets/B.asset", blob("1"), blob("2")).records[0]!;
  assert.deepEqual([far.before, far.after], ["1", "2"].map(c => ({ type: "string", text: `…${x(60, "a")}${c}`, cut: true })));
  // A list is compared up to 1 MiB of its text: past it, both sides are cut from the start and not exact.
  const long = (end: number) => file(`  data:\n${Array.from({ length: 1100 }, (_, i) => `  - ${x(1000, "a")}${i === 1099 ? end : 0}\n`).join("")}`);
  const past = run(unityHandler, "Assets/C.asset", long(1), long(2)).records[0]!;
  assert.deepEqual([past.before!.text === past.after!.text, past.before!.cut, past.after!.cut, past.before!.exact], [true, true, true, undefined]);
});

// ---------------------------------------------------------------- Godot

const script = (name: string, base = "Node2D", path = `res://src/${name}.gd`) => `{\n"base": "${base}",\n"class": "${name}",\n"language": "GDScript",\n"path": "${path}"\n}`;
const project = (...classes: string[]) => `config_version=4\n\n_global_script_classes=[ ${classes.join(", ")} ]\n`;

test("Godot 3 script classes: a row per class added, removed or changed", () => {
  const o = run(godotHandler, "project.godot",
    project(script("Battler"), script("Combat"), script("Menu"), script("Zone")),
    project(script("Arena"), script("Combat"), script("Menu", "Control"), script("Zone")));
  const shown = (name: string, base = "Node2D") => `{"base": "${base}", "class": "${name}", "language": "GDScript", "path": "res://src/${name}.gd"}`;
  assert.deepEqual(o.summary, [
    `_global_script_classes Arena: set to ${shown("Arena")}`,
    `_global_script_classes Menu: ${shown("Menu")} → ${shown("Menu", "Control")}`,
    `_global_script_classes Battler: unset (was ${shown("Battler")})`,
  ]);
  assert.deepEqual(o.records.map(r => [r.op, r.kind, r.field, r.section]), [["added", "Arena"], ["changed", "Menu"], ["removed", "Battler"]].map(([op, name]) =>
    [op, "setting", ["_global_script_classes", name], [{ id: "section:", label: "(no section)" }]]));
  // Not a list of named classes, or another order: one value, so nothing is left unsaid.
  for (const [a, b] of [
    [project(script("A"), script("B")), project(script("B"), script("A"))],
    [project(script("A"), script("A")), project(script("A"))],
    [project(script("A"), "3"), project(script("A"))],
  ]) assert.deepEqual(run(godotHandler, "project.godot", a!, b!).records.map(r => [r.op, r.field]), [["changed", ["_global_script_classes"]]]);
});

test("Godot: a long value is shown where it differs, in a scene and in the project settings", () => {
  const scene = (line: string) => `[gd_scene format=3]\n\n[node name="Talk" type="Node"]\nlines = PackedStringArray(${Array.from({ length: 30 }, (_, i) => `"line ${i}${i === 20 ? line : ""}"`).join(", ")})\n`;
  const s = run(godotHandler, "talk.tscn", scene(""), scene(" 😀 changed"));
  const r = s.records[0]!;
  assertPair(r.before!.text, r.after!.text, "the lines");
  assert.ok(r.after!.text.includes("\"line 20 😀 changed\", \"line 21\""), r.after!.text);
  const settings = (n: number) => `config_version=5\n\n[game]\n\ntable=[${Array.from({ length: 80 }, (_, i) => (i === 70 ? n : i)).join(", ")}]\n`;
  const p = run(godotHandler, "project.godot", settings(70), settings(700)).records[0]!;
  assertPair(p.before!.text, p.after!.text, "the table");
  assert.ok(p.before!.text.includes("69, 70, 71") && p.after!.text.includes("69, 700, 71"));
});

test("Godot: one long path named many times takes up a file's compared text; past it, values are cut from the start", () => {
  // 260 KiB of source; written out, each side of each value passes 1 Mi characters.
  const refs = Array(55).fill('ExtResource("1")').join(", ");
  const scene = (n: number) => `[gd_scene format=3]\n\n[ext_resource type="Script" path="res://${x(20000, "p")}.gd" id="1"]\n\n[node name="A" type="Node"]\nfirst = [${x(250, "1")}, ${n}, ${refs}]\n${Array.from({ length: 200 }, (_, i) => `p${i} = [${refs}, ${n}]\n`).join("")}last = [${x(250, "1")}, ${n}, ${refs}]\nshort = ${n}\n`;
  const { records } = run(godotHandler, "a.tscn", scene(1), scene(2));
  assert.equal(records.length, 203);
  const row = (name: string) => records.find(r => r.field![0] === name)!;
  assertPair(row("first").before!.text, row("first").after!.text, "the budget is not used up yet");
  const last = row("last");
  assert.deepEqual([last.before!.text === last.after!.text, last.before!.cut, last.after!.cut, last.before!.text.length], [true, true, true, LIMIT], "the page says that they differ in a part not shown");
  assert.deepEqual([row("short").before!.text, row("short").after!.text], ["1", "2"]);
});

// ---------------------------------------------------------------- Unreal

test("a quote that only one side needs hides no difference", () => {
  const line = "a long line of dialogue ".repeat(12), body = (v: string) => asset(114, "MonoBehaviour", `  m_Name: A\n  m_Text: ${v}\n`);
  const u = run(unityHandler, "Assets/A.asset", body(`${line}End`), body(`"${line}Fin "`)).records[0]!;
  const c = run(configHandler, "Config/DefaultGame.ini", `[A]\nK=${line}End\n`, `[A]\nK="${line}Fin "\n`).records[0]!;
  for (const r of [u, c]) {
    assertPair(r.before!.text, r.after!.text, "End and Fin");
    assert.ok(r.before!.text.endsWith('dialogue End"') && r.after!.text.endsWith('dialogue Fin "'), r.before!.text);
  }
});

test("Unreal config: an edited entry of a list keeps its two rows, both cut where they differ", () => {
  const entry = (name: string, v: string) => `+Profiles=(Name="${name}",${Array.from({ length: 30 }, (_, i) => `Channel${i}=${i === 20 ? v : "Block"}`).join(",")})\n`;
  const ini = (...entries: string[]) => `[/Script/Engine.CollisionProfile]\n${entries.join("")}`;
  const path = "Config/DefaultEngine.ini", a = entry("A", "Block"), b = entry("B", "Block"), other = entry("B", "Ignore");
  const o = run(configHandler, path, ini(a, b, a), ini(a, other, a)), [gone, come] = o.records;
  assert.deepEqual(o.records.map(r => [r.op, r.kind]), [["removed", "entry"], ["added", "entry"]]);
  assert.ok(gone!.before!.text.startsWith("+…") && gone!.before!.text.includes("Channel20=Block") && come!.after!.text.includes("Channel20=Ignore"), gone!.before!.text);
  assertPair(gone!.before!.text.slice(1), come!.after!.text.slice(1), "the entry");
  assert.ok(o.summary[0]!.includes("Channel20=Block") && o.summary[1]!.includes("Channel20=Ignore") && o.records.every(r => r.textCut));
  // Which entry became which isn't clear with more than one at a place: each is cut from its start.
  for (const [p, q] of [[ini(a, b), ini(other)], [ini(b), ini(other, entry("B", "Overlap"))]]) {
    for (const r of run(configHandler, path, p!, q!).records) assert.match((r.before ?? r.after)!.text, /^\+\(Name="/);
  }
});

test("Unreal: a long config value and a long asset property are shown where they differ", () => {
  const ini = (v: string) => `[/Script/Game.Settings]\nTable=(${Array.from({ length: 40 }, (_, i) => `Key${i}=${i === 30 ? v : i}`).join(",")})\n`;
  const c = run(configHandler, "Config/DefaultGame.ini", ini("30"), ini("31"));
  assertPair(c.records[0]!.before!.text, c.records[0]!.after!.text, "the setting");
  assert.ok(c.summary[0]!.includes("Key29=29,Key30=30,Key31=31") && c.summary[0]!.includes("Key29=29,Key30=31,Key31=31"), c.summary[0]);

  // A value that fits, whose quoted text in the row does not: the row is cut, the record holds the value.
  const spaced = (n: number) => `${x(197)}${n} `;
  const q = run(configHandler, "Config/DefaultGame.ini", `[A]\nK="${spaced(1)}"\n`, `[A]\nK="${spaced(2)}"\n`);
  assert.deepEqual([q.records[0]!.before, q.records[0]!.after], [1, 2].map(n => ({ type: "string", text: spaced(n), exact: true })));
  assert.equal(q.summary[0], `[A] K: …${x(60)}1 " → …${x(60)}2 "`);

  const code = (n: string) => `float3 c = 0;\n${"c += sample(uv);\n".repeat(30)}return c * ${n};\n${"// end\n".repeat(30)}`;
  const e = { op: "changed", kind: "property", name: "Code", owner: { kind: "object", id: "M_Bg.Custom", name: "M_Bg.Custom" }, before: code("0.5"), after: code("0.25"), text: "" } as const;
  const r = eventRecord(e);
  assertPair(r.before!.text, r.after!.text, "the shader code");
  assert.ok(r.before!.text.includes("return c * 0.5;") && r.after!.text.includes("return c * 0.25;"));
  assert.deepEqual([r.before!.type, r.before!.cut, r.before!.exact], ["string", true, undefined]);
});
