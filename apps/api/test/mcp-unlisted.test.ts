// What a stored row stands for without listing it (src/mcp/unlisted.ts, issue #82), checked against rows
// the handlers really write. Each case is one thing in three versions of a small file: not there, there,
// and changed inside. The rows of the change inside it say which filters a row for the whole thing,
// added or removed, must not answer with "no".
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ProjectedRecord, ReportFile } from "@lorehub/api-types";
import { diffSnapshots, type Snapshot } from "@lorehub/uasset-diff";
import { eventRecord } from "../../../packages/uasset-diff/src/records.ts";
import { HANDLERS } from "../../cli/src/report/handlers.ts";
import { ENGINE_HANDLERS, fileSelected, rowVerdict, type Engine, type Filters, type Row } from "../src/mcp/evidence.ts";
import { ENTRY_ROWS, WHOLE_ROWS } from "../src/mcp/unlisted.ts";

interface Case {
  handler: string;
  kind: string;
  /** Not there, there, and changed inside (absent: nothing can change inside it). */
  versions: [unknown, unknown, unknown?];
  rows: (before: unknown, after: unknown) => Promise<Row[]>;
}
const enc = (s: string) => new TextEncoder().encode(s);

const textRows = (path: string) => async (before: unknown, after: unknown): Promise<Row[]> => {
  const handler = HANDLERS.find(h => h.accepts(path))!;
  const out = await handler.diff(enc(before as string), enc(after as string), path);
  assert.ok(out.status === "ok" || out.status === "partial", out.summary.join("\n"));
  return (out.records as ProjectedRecord[]).map((record, index) => ({ index, handler: handler.id, text: out.summary[index]!, event: null, record }));
};
const snapshotRows = async (before: unknown, after: unknown): Promise<Row[]> => diffSnapshots(before as Snapshot, after as Snapshot).map((c, index) => ({
  index, handler: "uasset-diff", text: c.text, record: eventRecord(c),
  event: { op: c.op, kind: c.kind, name: c.name, text: c.text, graph: c.graph ?? null },
}));

// ---------------------------------------------------------------- Godot

const godot = (kind: string, path: string, frame: (thing: string) => string, there: string, changed?: string): Case =>
  ({ handler: "godot-diff", kind, versions: [frame(""), frame(there), ...(changed === undefined ? [] : [frame(changed)])] as Case["versions"], rows: textRows(path) });
const MAIN = `[node name="Main" type="Node2D"]\n`;
const scene = (before: string, after = "") => (thing: string) => `[gd_scene format=3]\n\n${before && thing}${MAIN}${after || !before ? thing : ""}`;
const inScene = scene(""), beforeNodes = scene("x");

const GODOT: Case[] = [
  godot("node", "a.tscn", inScene, `\n[node name="Music" type="AudioStreamPlayer" parent="." groups=["sounds"]]\nvolume_db = -30.0\n`,
    `\n[node name="Music" type="AudioStreamPlayer" parent="." groups=["loud"]]\nvolume_db = -12.0\n`),
  godot("sub_resource", "a.tscn", beforeNodes, `[sub_resource type="CircleShape2D" id="Circle_1"]\nradius = 4.0\n\n`, `[sub_resource type="CircleShape2D" id="Circle_1"]\nradius = 8.0\n\n`),
  godot("connection", "a.tscn", inScene, `\n[connection signal="hit" from="." to="." method="_on_hit" flags=3 binds=[1]]\n`, `\n[connection signal="hit" from="." to="." method="_on_hit" flags=6 binds=[2]]\n`),
  godot("ext_resource", "a.tscn", beforeNodes, `[ext_resource type="Script" uid="uid://b0ru75t64g0ix" path="res://a.gd" id="1"]\n\n`, `[ext_resource type="Resource" uid="uid://b0ru75t64g0ix" path="res://b.gd" id="1"]\n\n`),
  godot("editable", "a.tscn", inScene, `\n[editable path="Enemy"]\n`),
  godot("input_action", "project.godot", t => `config_version=5\n\n[input]\n\n${t}`, `jump={\n"deadzone": 0.5,\n"events": []\n}\n`, `jump={\n"deadzone": 0.2,\n"events": [Object(InputEventKey,"physical_keycode":32)]\n}\n`),
];

// ---------------------------------------------------------------- Unity

const G = "704f4cb2e17c4a34bbcefcfaffe6172d";
const yaml = (...docs: string[]) => `%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n${docs.join("")}`;
const behaviour = (id: number, body: string) => `--- !u!114 &${id}\nMonoBehaviour:\n${body}`;
const unity = (kind: string, path: string, frame: (thing: string) => string, there: string, changed: string): Case =>
  ({ handler: "unity-diff", kind, versions: [frame(""), frame(there), frame(changed)], rows: textRows(path) });
const list = (name: string, thing: string) => (thing ? `  ${name}:\n${thing}` : `  ${name}: []\n`);
const key = (time: number, slope: number) => `      - serializedVersion: 3\n        time: ${time}\n        value: 1\n        inSlope: ${slope}\n`;
const curve = (keys: string) => `  - curve:\n      serializedVersion: 2\n      m_Curve:\n${keys}      m_PreInfinity: 2\n      m_PostInfinity: 2\n      m_RotationOrder: 4\n    attribute: m_Alpha\n    path: Body\n    classID: 212\n    script: {fileID: 0}\n`;
const clip = (curves: string, events = "") => yaml(`--- !u!74 &7400000\nAnimationClip:\n  m_Name: Walk\n${list("m_FloatCurves", curves)}${list("m_Events", events)}`);
const placeholder = (source: number, prefab: number, enabled: number, script: number) => `--- !u!114 &3 stripped\nMonoBehaviour:\n  m_CorrespondingSourceObject: {fileID: ${source}, guid: ${G}, type: 3}\n`
  + `  m_PrefabInstance: {fileID: ${prefab}}\n  m_PrefabAsset: {fileID: 0}\n  m_GameObject: {fileID: 0}\n  m_Enabled: ${enabled}\n  m_EditorHideFlags: 0\n`
  + `  m_Script: {fileID: ${script}, guid: ${G}, type: 3}\n  m_Name: \n  m_EditorClassIdentifier: \n`;
const event = (value: number) => `  - time: 0.5\n    functionName: Step\n    floatParameter: ${value}\n`;
const instance = (overrides: string, added = "") => yaml(`--- !u!1001 &100\nPrefabInstance:\n  m_ObjectHideFlags: 0\n  serializedVersion: 2\n  m_Modification:\n    serializedVersion: 3\n    m_TransformParent: {fileID: 0}\n`
  + `  ${list("m_Modifications", overrides)}    m_RemovedComponents: []\n    m_RemovedGameObjects: []\n    m_AddedGameObjects: []\n  ${list("m_AddedComponents", added)}  m_SourcePrefab: {fileID: 100100000, guid: ${G}, type: 3}\n`);

const UNITY: Case[] = [
  unity("object", "a.unity", t => yaml(behaviour(1, "  m_Name: A\n"), t), behaviour(2, "  m_Name: B\n  speed: 1\n"), behaviour(2, "  m_Name: B\n  speed: 2\n")),
  unity("placeholder", "a.unity", t => yaml(behaviour(1, "  m_Name: A\n"), t), placeholder(5, 4, 1, 11500000), placeholder(6, 7, 0, 11500001)),
  unity("curve", "a.anim", t => clip(t), curve(key(0, 1)), curve(key(0, 2) + key(1, 0))),
  unity("key", "a.anim", t => clip(curve(key(0, 1) + t)), key(1, 1), key(1, 2)),
  unity("event", "a.anim", t => clip("", t), event(1), event(2)),
  unity("entry", "a.controller", t => yaml(`--- !u!91 &9100000\nAnimatorController:\n  m_Name: P\n${list("m_AnimatorParameters", t)}`),
    "  - m_Name: Speed\n    m_Type: 1\n    m_DefaultFloat: 0\n", "  - m_Name: Speed\n    m_Type: 1\n    m_DefaultFloat: 3\n"),
  unity("scene", "ProjectSettings/EditorBuildSettings.asset", t => yaml(`--- !u!1045 &1\nEditorBuildSettings:\n  serializedVersion: 2\n${list("m_Scenes", t)}`),
    `  - enabled: 1\n    path: Assets/Menu.unity\n    guid: ${G}\n`, `  - enabled: 0\n    path: Assets/Start.unity\n    guid: ${G}\n`),
  unity("override", "a.unity", t => instance(t),
    `    - target: {fileID: 7, guid: ${G}, type: 3}\n      propertyPath: m_Material\n      value: A\n      objectReference: {fileID: 0}\n`,
    `    - target: {fileID: 7, guid: ${G}, type: 3}\n      propertyPath: m_Material\n      value: B\n      objectReference: {fileID: 9}\n`),
  unity("set", "a.unity", t => instance("", t),
    `    - targetCorrespondingSourceObject: {fileID: 8, guid: ${G}, type: 3}\n      insertIndex: -1\n      addedObject: {fileID: 11}\n`,
    `    - targetCorrespondingSourceObject: {fileID: 9, guid: ${G}, type: 3}\n      insertIndex: 2\n      addedObject: {fileID: 11}\n`),
];

// ---------------------------------------------------------------- Unreal

const pin = (name: string, value: string, links: string[] = [], direction = "in") => ({ name, direction, type: "string", defaultValue: value, links });
const node = (id: string, title: string, pins: unknown[], props = {}) => ({ id, class: "K2Node_CallFunction", title, pos: [0, 0], comment: "", enabled: true, pins, props });
const graph = (id: string, name: string, nodes: unknown[]) => ({ id, name, kind: "function", nodes });
const blueprint = (over: object) => ({
  asset: { path: "/Game/BP_Test", class: "Blueprint", engine: "5.8.4" }, errors: [], warnings: [],
  blueprint: { parentClass: "Actor", interfaces: [], variables: [], components: [], graphs: [], defaults: {}, ...over },
});
const nodes = (...n: unknown[]) => blueprint({ graphs: [graph("G1", "EventGraph", [node("N1", "Begin", [pin("Out", "", [], "out")]), node("N2", "Print", [pin("In", "")]), ...n])] });
const blackboard = (...keys: unknown[]) => ({ asset: { path: "/Game/BB", class: "BlackboardData", engine: "5.8.4" }, blackboard: { parent: null, keys }, errors: [], warnings: [] });
const bbKey = (enumType: string) => ({ id: "K1", index: 0, keyName: "Mode", keyType: "Enum", baseClass: null, enumType, isInstanceSynced: false, category: "", description: "" });
const component = (radius: number) => ({ id: "C1", name: "Sight", class: "AIPerceptionComponent", parent: null, props: { Radius: radius } });
const variable = (type: string, category: string) => ({ id: "V1", name: "Health", type, defaultValue: "", category, props: { Tooltip: category } });
const wired = (link: boolean) => blueprint({ graphs: [graph("G1", "EventGraph", [node("N1", "Begin", [pin("Out", "", link ? ["N2/In"] : [], "out")]), node("N2", "Print", [pin("In", "", link ? ["N1/Out"] : [])])])] });
const withPin = (...p: unknown[]) => blueprint({ graphs: [graph("G1", "EventGraph", [node("N1", "Print", p)])] });
const part = (name: string, cls: string, props: object, more: object = {}) => ({ name, path: `WBP_Menu.${name}`, class: cls, classPath: `/Script/UMG.${cls}`, props, ...more });
const design = (labels: string[], lengths: number[]) => ({
  tree: { path: "WBP_Menu.WidgetTree", props: {}, widgets: [part("Root", "CanvasPanel", {}, { parent: null, children: labels.map((_, i) => `Label${i}`) }), ...labels.map((Text, i) => part(`Label${i}`, "TextBlock", { Text }, { parent: "Root" }))] },
  animations: lengths.map((Length, i) => part(`Fade${i}`, "WidgetAnimation", { Length })),
});
const menu = (labels: string[], lengths: number[] = []) => blueprint({ widgets: design(labels, lengths) });
const unreal = (kind: string, ...versions: Case["versions"]): Case => ({ handler: "uasset-diff", kind, versions, rows: snapshotRows });

const UNREAL: Case[] = [
  unreal("graph", blueprint({}), blueprint({ graphs: [graph("G2", "Fire", [node("N9", "Spawn", [pin("Class", "A")])])] }), blueprint({ graphs: [graph("G2", "Fire", [node("N9", "Spawn", [pin("Class", "B")]), node("N8", "Delay", [])])] })),
  unreal("node", nodes(), nodes(node("N3", "Delay", [pin("Duration", "1.0")], { Latent: true })), nodes(node("N3", "Delay", [pin("Duration", "2.0"), pin("Extra", "")], { Latent: false }))),
  unreal("component", blueprint({}), blueprint({ components: [component(1)] }), blueprint({ components: [component(2)] })),
  unreal("widget", menu([]), menu(["Play"]), menu(["Start"])),
  unreal("animation", menu([]), menu([], [1]), menu([], [2])),
  unreal("variable", blueprint({}), blueprint({ variables: [variable("int", "Stats")] }), blueprint({ variables: [variable("float", "Combat")] })),
  unreal("key", blackboard(), blackboard(bbKey("EMode")), blackboard(bbKey("EState"))),
  unreal("object", { ...blueprint({}), otherObjects: {} }, { ...blueprint({}), otherObjects: { "BP_Test.Timeline": { Length: 5 } } }, { ...blueprint({}), otherObjects: { "BP_Test.Timeline": { Length: 6 } } }),
  unreal("pin", withPin(), withPin(pin("Text", "a")), withPin({ ...pin("Text", "b"), type: "name" })),
  unreal("interface", blueprint({}), blueprint({ interfaces: ["BPI_Use"] })),
  unreal("link", wired(false), wired(true)),
];

// ---------------------------------------------------------------- the checks

const CASES = [...GODOT, ...UNITY, ...UNREAL];
const answer = (row: Row, f: Filters): string => { const v = rowVerdict(row, f, false); return v.verdict === "undetermined" ? v.reason : v.verdict; };
/** Rows whose text, ids and values show all there is, so `query` is decided. */
const SHOWN = new Set(["input_action", "scene", "override", "set", "editable", "interface", "link", "ext_resource added"]);

test("a row for a whole thing never says no to what a change inside it is listed under, and still decides every other filter", async () => {
  for (const c of CASES) {
    const [without, there, changed] = c.versions;
    const inside = changed === undefined ? [] : await c.rows(there, changed);
    assert.equal(inside.length > 0, changed !== undefined, `${c.handler} ${c.kind}: a change inside it`);
    for (const op of ["added", "removed"]) {
      const at = `${c.handler} ${c.kind} ${op}`;
      const rows = op === "added" ? await c.rows(without, there) : await c.rows(there, without);
      const whole = rows.find(r => r.record!.op === op && r.record!.kind === c.kind);
      assert.ok(whole, `${at}: ${rows.map(r => r.text).join("\n")}`);

      const possible = (f: Filters) => assert.ok(["match", "not_itemized"].includes(answer(whole, f)), `${at}: ${JSON.stringify(f)}`);
      for (const { record } of inside) {
        possible({ kind: record!.kind });
        if (record!.field !== undefined) possible({ property: record!.field.at(-1)!.toLowerCase() });
      }
      if (c.kind === "placeholder") for (const property of ["m_script", "m_enabled"]) possible({ property });
      // Decided whatever is inside: its operation, and its object unless other objects are in it too.
      assert.equal(answer(whole, { property: "speed", operation: "changed" }), "no", at);
      const nested = c.kind === "graph" || (c.handler === "uasset-diff" && c.kind === "node");
      assert.equal(answer(whole, { object: "nowhere" }), nested ? "not_itemized" : "no", at);
      assert.equal(answer(whole, { query: "nowhere" }), SHOWN.has(c.kind) || SHOWN.has(`${c.kind} ${op}`) ? "no" : "not_itemized", at);
      if (changed === undefined) assert.equal(answer(whole, { property: "speed" }), "no", at);
    }
  }
  // Every kind in the tables has a case, and every case is in them.
  const listed = [WHOLE_ROWS, ENTRY_ROWS].flatMap(t => Object.entries(t).flatMap(([handler, kinds]) => Object.keys(kinds).map(kind => `${handler} ${kind}`)));
  assert.deepEqual(CASES.map(c => `${c.handler} ${c.kind}`).sort(), listed.sort());
});

test("an Unreal struct written as text never says no to its fields, and a plain text does", async () => {
  const setting = (value: string) => `[/Script/Engine.CollisionProfile]\nProfileA=${value}\n`;
  const config = async (before: string, after: string) => { const rows = await textRows("Config/DefaultEngine.ini")(setting(before), setting(after)); assert.equal(rows.length, 1); return rows[0]!; };
  const pad = "x".repeat(300);
  const structs: [Row, string][] = [
    [await config(`(Name="A",CollisionEnabled=NoCollision)`, `(Name="A",CollisionEnabled=QueryOnly)`), "not_itemized"],
    // Cut around its difference (processor version 15), which is after the setting asked for.
    [await config(`(CollisionEnabled=No,Pad="${pad}",Z=1)`, `(CollisionEnabled=No,Pad="${pad}",Z=2)`), "cut"],
    // As the engine writes a vector (FVector::ToString), and a setting only one version has.
    [await config("CollisionEnabled=0 Y=1", "CollisionEnabled=1 Y=1"), "not_itemized"],
    [(await textRows("Config/DefaultEngine.ini")(setting("1").replace("ProfileA", "B"), setting("(CollisionEnabled=QueryOnly)").replace("ProfileA", "B=1\nProfileA")))[0]!, "not_itemized"],
    [(await snapshotRows(withPin(pin("ProfileA", "(CollisionEnabled=No)")), withPin(pin("ProfileA", "(CollisionEnabled=QueryOnly)"))))[0]!, "not_itemized"],
  ];
  for (const [row, inside] of structs) {
    const path = row.record!.field!.join(".").toLowerCase();
    assert.equal(answer(row, { property: "collisionenabled" }), inside, row.text);
    assert.equal(answer(row, { property: `${path}.collisionenabled` }), "not_itemized", row.text);
    assert.equal(answer(row, { property: path }), "match", row.text);
    assert.equal(answer(row, { property: "collisionenabled", operation: "renamed" }), "no", row.text);
    if (inside !== "cut") assert.equal(answer(row, { property: "volume_db" }), "no", `shown whole, without it: ${row.text}`);
  }
  // Shown from its middle, a long text doesn't say what it is.
  const [long] = structs[1]!, middle: Row = { ...long, record: { ...long.record!, after: { type: "string", text: `…${pad.slice(0, 150)}`, cut: true }, before: undefined } };
  assert.deepEqual([answer(middle, { property: "collisionenabled" }), answer(middle, { property: "profilea.collisionenabled" })], ["cut", "not_itemized"]);
  // A vector on a pin doesn't name its components: only a path that names the property asks for one.
  const [vector] = await snapshotRows(withPin(pin("Offset", "0, 0, 0")), withPin(pin("Offset", "0, 0, -5.5")));
  assert.deepEqual([answer(vector!, { property: "offset.default.z" }), answer(vector!, { property: "z" })], ["not_itemized", "no"]);
  for (const [before, after] of [["/Game/Lobby", "/Game/Arena"], [`"See http://a.example?arena=1"`, `"${pad} arena"`]] as const) {
    const row = await config(before, after);
    for (const property of ["arena", "profilea.arena"]) assert.equal(answer(row, { property }), "no", `${property}: ${row.text}`);
  }
});

test("the object filter reads every name a row has for its object, and a shortened one never says no", async () => {
  const long = "x".repeat(250);
  // An input action's name is its property path: its section is only `[input]`.
  const action = (name: string) => `config_version=5\n\n[input]\n\n${name && `${name}={\n"deadzone": 0.5,\n"events": []\n}\n`}`;
  // A renamed object: Godot has an operation for it, Unity writes another `m_Name`, for a prefab instance as an override.
  const godotNode = (name: string) => `[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n\n[node name="${name}" type="Node2D" parent="." unique_id=7]\n`;
  const unityObject = (name: string) => yaml(`--- !u!1 &5\nGameObject:\n  m_Name: ${name}\n  m_IsActive: 1\n`);
  const unityInstance = (name: string) => instance(`    - target: {fileID: 7, guid: ${G}, type: 3}\n      propertyPath: m_Name\n      value: ${name}\n      objectReference: {fileID: 0}\n`);
  const renames: [string, (name: string) => string][] = [["a.tscn", godotNode], ["a.unity", unityObject], ["a.unity", unityInstance]];
  const only = async (path: string, before: string, after: string) => { const rows = await textRows(path)(before, after); assert.equal(rows.length, 1, rows.map(r => r.text).join("\n")); return rows[0]!; };
  const cases: [Row, Row, string?][] = [
    [await only("project.godot", action(""), action("Jump")), await only("project.godot", action(""), action(`Jump${long}End`))],
    [await only("project.godot", action("Jump"), action("")), await only("project.godot", action(`Jump${long}End`), action(""))],
  ];
  for (const [path, named] of renames) {
    cases.push([await only(path, named("Jump"), named("Other")), await only(path, named(`Jump${long}End`), named("Other"))]);
    // Godot's exact id of a node is its path now, in full, so the new name is found whole.
    cases.push([await only(path, named("Other"), named("Jump")), await only(path, named("Other"), named(`Jump${long}End`)), path === "a.tscn" ? "match" : undefined]);
  }
  for (const [whole, shortened, end = "cut"] of cases) {
    const at = `${whole.handler} ${whole.record!.kind} ${whole.record!.op}`;
    assert.deepEqual([answer(whole, { object: "jump" }), answer(whole, { object: "end" })], ["match", "no"], `${at}: the whole name decides`);
    assert.deepEqual([answer(shortened, { object: "jump" }), answer(shortened, { object: "end" })], ["match", end], `${at}: what is left of it can only match`);
    assert.equal(answer(shortened, { object: "end", operation: "moved" }), "no", `${at}: another filter still decides`);
  }
  // Only a name counts: a shortened property path or value of another row decides nothing about its object.
  const speech = (text: string) => `[gd_scene format=3]\n\n[node name="Main" type="Label"]\ntext = "${text}"\n`;
  const value = await only("a.tscn", speech("Hi"), speech(`Hi ${long}End`));
  assert.equal(value.record!.after!.cut, true);
  assert.equal(answer(value, { object: "end" }), "no");
  assert.equal(answer({ ...value, record: { ...value.record!, fieldCut: true } }, { object: "end" }), "no");
});

test("a long value is cut around its difference: what is left out at its start or its end is never ruled out", async () => {
  const pad = "x".repeat(700);
  const godotNode = (name: string) => `[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n\n[node name="${name}" type="Node2D" parent="." unique_id=7]\n`;
  const godotText = (text: string) => `[gd_scene format=3]\n\n[node name="Main" type="Label"]\ntext = "${text}"\n`;
  const unityObject = (name: string) => yaml(`--- !u!1 &5\nGameObject:\n  m_Name: ${name}\n  m_IsActive: 1\n`);
  const unityText = (text: string) => yaml(`--- !u!1 &5\nGameObject:\n  m_Name: Sign\n  m_TagString: ${text}\n`);
  const both = (make: (v: string) => string, path: string) => (at: "start" | "end") => textRows(path)(make(at === "start" ? `Old${pad}Tail` : `Head${pad}Old`), make(at === "start" ? `New${pad}Tail` : `Head${pad}New`));
  const pinned = (at: "start" | "end") => snapshotRows(withPin(pin("Text", at === "start" ? `Old${pad}Tail` : `Head${pad}Old`)), withPin(pin("Text", at === "start" ? `New${pad}Tail` : `Head${pad}New`)));
  for (const [name, rows, filter] of [
    ["a renamed Godot node", both(godotNode, "a.tscn"), "object"], ["a renamed Unity object", both(unityObject, "a.unity"), "object"],
    ["a Godot value", both(godotText, "a.tscn"), "query"], ["a Unity value", both(unityText, "a.unity"), "query"], ["an Unreal default", pinned, "query"],
  ] as const) {
    for (const [at, hidden] of [["start", "tail"], ["end", "head"]] as const) {
      const [row, ...more] = await rows(at);
      assert.deepEqual([more.length, row!.record!.before!.cut, row!.record!.after!.cut], [0, true, true], `${name}, ${at}: ${row!.text}`);
      assert.equal(answer(row!, { query: "new" }), "match", `${name}: the difference is shown`);
      const said = answer(row!, { [filter]: hidden });
      assert.ok(said === "cut" || said === "match", `${name}, the difference at the ${at}: "${hidden}" → ${said}`);
    }
  }
});

test("a link is found by each node its text names, also the one it was linked to before", async () => {
  const from = (source: string) => blueprint({ graphs: [graph("G1", "EventGraph", [
    node("N1", "Apply", [pin("Damage", "", [`${source}/Value`])]), ...[["N2", "Get Base"], ["N3", "Get Bonus"]].map(([id, title]) => node(id!, title!, [pin("Value", "", id === source ? ["N1/Damage"] : [], "out")])),
  ])] });
  const [rewired] = await snapshotRows(from("N2"), from("N3"));
  assert.equal(rewired!.record!.op, "rewired");
  for (const object of ["apply", "get base", "get bonus", "eventgraph"]) assert.equal(answer(rewired!, { object }), "match", object);
  assert.equal(answer(rewired!, { object: "get hidden" }), "no");
  assert.equal(answer({ ...rewired!, record: { ...rewired!.record!, rowCut: true } }, { object: "get hidden" }), "cut");
});

test("a list position in a property path is found as the row spells it, and as its parts are joined", async () => {
  const layers = (weight: number) => yaml(`--- !u!91 &9100000\nAnimatorController:\n  m_Name: P\n  m_AnimatorLayers:\n${["Base", "Upper"].map((n, i) => `  - serializedVersion: 5\n    m_Name: ${n}\n    m_DefaultWeight: ${i * weight}\n`).join("")}`);
  const grid = (v: number) => yaml(behaviour(1, `  grid:\n  - - 7\n  - - ${v}\n    - 7\n`));
  const cases: [Row[], string, string[], string[]][] = [
    [await textRows("a.controller")(layers(0), layers(1)), "m_AnimatorLayers[1]",
      ["m_animatorlayers[1].m_defaultweight", "m_animatorlayers.[1].m_defaultweight", "m_animatorlayers[1]", "[1].m_def", "layers.", "m_animatorlayers"], ["m_animatorlayers[0]", "m_animatorlayers[11]"]],
    [await textRows("a.asset")(grid(1), grid(2)), "grid[1][0]", ["grid[1][0]", "grid.[1].[0]", "grid[1].[0]", "grid[1]", "[0]"], ["grid[0]", "grid[1][1]"]],
  ];
  for (const [rows, spelled, found, others] of cases) {
    const row = rows.find(r => r.text.includes(spelled));
    assert.ok(row, `${spelled}: ${rows.map(r => r.text).join("\n")}`);
    for (const property of found) assert.equal(answer(row, { property }), "match", property);
    for (const property of others) assert.equal(answer(row, { property }), "no", property);
  }
});

test("a row that only counts what a display cap left out never says no to it", async () => {
  // Unity: a nested list with 60 changed elements lists 50 of them and counts the rest.
  const grid = (v: number) => yaml(behaviour(1, `  grid:\n${`  - - ${v}\n    - 7\n`.repeat(60)}`));
  const nested = await textRows("a.asset")(grid(1), grid(2));
  const count = nested.at(-1)!;
  assert.match(count.text, /grid: 10 more element changes not listed \(50 of 60 listed\)$/);
  for (const f of [{ property: "[55]" }, { kind: "property" }, { operation: "added" }, { query: "nowhere" }] as Filters[]) assert.equal(answer(count, f), "not_itemized", JSON.stringify(f));
  assert.equal(answer(count, { object: "nowhere", property: "[55]" }), "no", "another object's elements are not in it");
  assert.equal(answer(nested[0]!, { property: "[55]" }), "no", "a listed element decides");

  // Unity: a member list names ten of its members.
  const roots = (n: number) => yaml(`--- !u!1660057539 &9223372036854775807\nSceneRoots:\n  m_ObjectHideFlags: 0\n  m_Roots:\n${Array.from({ length: n }, (_, i) => `  - {fileID: ${100 + i}}\n`).join("")}`);
  const [many] = await textRows("a.unity")(roots(1), roots(20)), [few] = await textRows("a.unity")(roots(1), roots(5));
  assert.deepEqual([answer(many!, { query: "fileid: 118" }), answer(many!, { property: "nowhere" })], ["not_itemized", "no"]);
  assert.equal(answer(few!, { query: "fileid: 118" }), "no");

  // Godot: a tile map layer with 60 new cells lists 50 of them; the same row with all of them listed says it all.
  const level = (name: string) => readFileSync(new URL(`../../../packages/godot-diff/test/fixtures/tiles/godot-4.6.3/level-${name}.tscn`, import.meta.url), "utf8");
  const layer = async (before: string, after: string) => (await textRows("level.tscn")(level(before), level(after))).filter(r => r.record!.field?.length === 1);
  const [ground] = await layer("33-clear-deco", "34-fill"), [painted] = await layer("30-editor-save", "32-paint");
  assert.match(ground!.text, /50 of 60 listed\)$/);
  for (const f of [{ property: "(5, 15)" }, { operation: "added" }, { query: "(5, 15): " }] as Filters[]) assert.equal(answer(ground!, f), "not_itemized", JSON.stringify(f));
  assert.equal(answer(ground!, { property: "volume_db" }), "no", "only cells are left out");
  for (const f of [{ property: "(5, 15)" }, { operation: "added" }, { query: "(5, 15): " }] as Filters[]) assert.equal(answer(painted!, f), "no", JSON.stringify(f));
});

test("the row of a Widget Blueprint's compiled copy decides: its changes are the ones listed above it", async () => {
  const both = (label: string) => blueprint({ widgets: design([label], []), compiledWidgets: design([label], []) });
  const rows = await snapshotRows(both("Play"), both("Start"));
  assert.deepEqual(rows.map(r => r.record!.kind), ["property", "compiled"]);
  for (const f of [{ property: "text" }, { object: "nowhere" }, { kind: "property" }, { query: "nowhere" }] as Filters[]) assert.equal(answer(rows[1]!, f), "no", JSON.stringify(f));
});

test("an input linked to more nodes than its row names can't rule out the others", async () => {
  const names = ["A", "B", "C", "D", "Hidden"];
  const target = (links: number) => blueprint({ graphs: [graph("G1", "EventGraph", [
    ...names.map((n, i) => node(`S${i}`, n, [pin("Out", "", i < links ? ["N1/In"] : [], "out")])), node("N1", "Print", [pin("In", links ? "" : "typed", names.slice(0, links).map((_, i) => `S${i}/Out`))]),
  ])] });
  const [many] = await snapshotRows(target(0), target(5)), [few] = await snapshotRows(target(0), target(3));
  assert.match(many!.text, /from A, B, C, D and 1 more/);
  assert.deepEqual([answer(many!, { query: "hidden" }), answer(many!, { object: "hidden" }), answer(many!, { property: "nowhere" })], ["not_itemized", "not_itemized", "no"]);
  assert.deepEqual([answer(few!, { query: "hidden" }), answer(few!, { object: "hidden" })], ["no", "no"]);
  // The node is found by its name, as it is in the row of a link.
  assert.deepEqual(["b", "c", "print"].map(object => answer(few!, { object })), ["match", "match", "match"]);
  const [unlinked] = await snapshotRows(target(3), target(0));
  assert.deepEqual(["b", "hidden"].map(object => answer(unlinked!, { object })), ["match", "no"]);
  const long = (links: string[]) => blueprint({ graphs: [graph("G1", "EventGraph", [node("S0", `${"Long".repeat(300)}Hidden`, [pin("Out", "", links.length ? ["N1/In"] : [], "out")]), node("N1", "Print", [pin("In", links.length ? "" : "typed", links)])])] });
  const [cut] = await snapshotRows(long([]), long(["S0/Out"]));
  assert.deepEqual([cut!.record!.after!.cut, answer(cut!, { object: "longlong" }), answer(cut!, { object: "hidden" })], [true, "match", "cut"]);
});

test("a file without a recorded handler belongs to the engine whose handler takes its path", () => {
  const paths = [
    "a.tscn", "A.TRES", "project.godot", "game/project.godot", "myproject.godot", "a.gd", "a.unity", "a.prefab", "a.asset", "a.MAT", "a.anim", "a.controller", "a.cs", "a.meta",
    "a.uasset", "a.umap", "a.uexp", "Config/DefaultGame.ini", "Game/Config/Windows/Engine.INI", "config/a.ini", "Config/readme.txt", "a.ini",
  ];
  for (const path of paths) {
    const handler = HANDLERS.find(h => h.accepts(path))?.id;
    for (const [engine, handlers] of Object.entries(ENGINE_HANDLERS)) {
      const file: ReportFile = { path, kind: "added", contentChanged: true, processing: "skipped", code: "added", handler: null, semantic: null };
      assert.equal(fileSelected(file, { engine: engine as Engine }), handler !== undefined && handlers.includes(handler), `${path} ${engine}`);
    }
  }
});
