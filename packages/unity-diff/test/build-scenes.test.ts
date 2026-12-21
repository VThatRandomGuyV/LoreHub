// W5 (docs/unity-diff.md, "Build scene list"): EditorBuildSettings `m_Scenes`, on files Unity
// 6000.3.19f1 saved after each edit, and on inputs derived from them. The expected rows are the
// edits the generator made; its steps.log lists the scenes as the editor's own API returned them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { diffBytes, type UnityDiffResult } from "../src/index.ts";

const FILE = "EditorBuildSettings.asset";
const fx = (step: string) => readFileSync(fileURLToPath(new URL(`./fixtures/unity-6000.3.19f1-build-scenes/${step}/${FILE}`, import.meta.url)));
const diff = (a: Uint8Array, b: Uint8Array) => diffBytes(a, b, { path: `ProjectSettings/${FILE}` });
const lines = (r: UnityDiffResult) => r.changes.map(c => c.text.replace("EditorBuildSettings: ", "").replaceAll("Assets/LoreHubScenes/Out/", ""));

const G = (c: string) => c.repeat(32);
const ZERO = G("0");
type Scene = [path: string, guid: string | null, enabled?: number | null];
/** A settings file with these scenes, in the form the editor writes. */
const settings = (...scenes: Scene[]) => new TextEncoder().encode(`%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!1045 &1
EditorBuildSettings:
  m_ObjectHideFlags: 0
  serializedVersion: 2
  m_Scenes:${scenes.length ? "" : " []"}
${scenes.map(([path, guid, enabled = 1]) => `  - ${enabled === null ? "" : `enabled: ${enabled}\n    `}path: ${path}\n${guid === null ? "" : `    guid: ${guid}\n`}`).join("")}  m_configObjects: {}
`);

test("the editor's own edits: one row per scene added, removed, enabled, disabled, moved or renamed", () => {
  const steps: [string, string, string[]][] = [
    ["00-empty", "01-created", ["scene added: Menu.unity (enabled, position 1 of 5)", "scene added: Level1.unity (enabled, position 2 of 5)", "scene added: Level2.unity (enabled, position 3 of 5)",
      "scene added: Boss.unity (enabled, position 4 of 5)", "scene added: Credits.unity (disabled, position 5 of 5)"]],
    ["01-created", "02-resave", []],
    ["02-resave", "03-disable", ["scene disabled: Level2.unity (enabled 1 → 0)"]],
    ["03-disable", "04-enable", ["scene enabled: Credits.unity (enabled 0 → 1)"]],
    ["04-enable", "05-reorder", ["scene reordered: Credits.unity (position 5 of 5 → position 1 of 5)"]],
    // Scenes that only shift because of an insertion or a removal did not move.
    ["05-reorder", "06-insert", ["scene added: Bonus.unity (enabled, position 2 of 6)"]],
    ["06-insert", "07-remove", ["scene removed: Level1.unity (was enabled, position 4 of 6)"]],
    ["07-remove", "08-combined", ["scene disabled: Boss.unity (enabled 1 → 0)", "scene added: Secret.unity (enabled, position 6 of 6)", "scene reordered: Boss.unity (position 5 of 5 → position 2 of 6)"]],
    // The guid is the scene's identity: a renamed file is not a removal and an addition.
    ["08-combined", "09-rename-scene", ["scene file moved or renamed: Bonus.unity → FinalBonus.unity"]],
    ["13-cleared", "20-session2-resave", []],
  ];
  for (const [from, to, want] of steps) {
    const r = diff(fx(from), fx(to));
    assert.deepEqual([r.status, r.warnings, lines(r)], ["ok", [], want], `${from} → ${to}`);
  }
});

test("records: the scene's guid is the field's identity, flags and paths are exact", () => {
  const r = diff(fx("07-remove"), fx("08-combined"));
  const boss = "21bdf80480240c543aefa7c68938691d";
  assert.deepEqual(r.records!.map(x => [x.op, x.kind, x.field, x.before, x.after]), [
    ["changed", "scene", ["m_Scenes", boss, "enabled"], { type: "int", text: "1", exact: true }, { type: "int", text: "0", exact: true }],
    ["added", "scene", ["m_Scenes", "0d5afea78e1da42438b1d72742aaed5b"], undefined, { type: "other", text: "Assets/LoreHubScenes/Out/Secret.unity (enabled, position 6 of 6)" }],
    ["reordered", "scene", ["m_Scenes", boss], { type: "other", text: "position 5 of 5" }, { type: "other", text: "position 2 of 6" }],
  ]);
  assert.deepEqual(r.records![0]!.section, [{ label: "EditorBuildSettings", id: "1" }]);
});

test("an all-zero or absent guid is no identity: the path is, and the result says so", () => {
  const added = diff(fx("09-rename-scene"), fx("10-missing-path"));
  assert.deepEqual([added.status, lines(added)], ["ok", ["scene added: Missing.unity (enabled, position 7 of 7)"]]);
  assert.match(added.warnings.join(), /entries without a scene guid \(0 in the previous version, 1 in the current one\) are matched by path/);
  // Two paths without a scene file are two entries, though both have the zero guid.
  assert.deepEqual(lines(diff(settings(["A.unity", ZERO], ["B.unity", ZERO]), settings(["B.unity", ZERO, 0], ["A.unity", ZERO]))),
    ["scene disabled: B.unity (enabled 1 → 0)", "scene reordered: B.unity (position 2 of 2 → position 1 of 2)"]);
  // A guid written for a path that had none: the same entry, its guid shown.
  assert.deepEqual(lines(diff(settings(["A.unity", null], ["B.unity", ZERO]), settings(["A.unity", G("a")], ["B.unity", G("b")]))),
    [`scene A.unity guid (not stored) → ${G("a")}`, `scene B.unity guid ${ZERO} → ${G("b")}`]);
  // The scene with guid a now has path A: it is that scene, not the old guid-less entry at A.
  assert.deepEqual(lines(diff(settings(["A.unity", ZERO], ["B.unity", G("a")]), settings(["A.unity", G("a")]))),
    ["scene file moved or renamed: B.unity → A.unity", `scene removed: A.unity (was enabled, position 1 of 2)`]);
});

test("two guids at one path are two scenes, named apart", () => {
  assert.deepEqual(lines(diff(settings(["A.unity", G("a")]), settings(["A.unity", G("b")]))),
    [`scene added: A.unity (guid ${G("b")}) (enabled, position 1 of 1)`, `scene removed: A.unity (guid ${G("a")}) (was enabled, position 1 of 1)`]);
});

test("an ambiguous scene: partial, compared by position, no change attributed to a scene", () => {
  const dup = diff(fx("10-missing-path"), fx("11-duplicate")); // the editor saves a scene listed twice
  assert.deepEqual([dup.status, dup.limitations, lines(dup)], ["partial", [{ code: "duplicate_identity", count: 2 }], ["m_Scenes[7] added {enabled: 0, path: Menu.unity, guid: da299ff4fe2c8bc4b9904c5d6624ef9a}"]]);
  const moved = diff(settings(["A.unity", G("a")], ["A.unity", G("a"), 0], ["B.unity", G("b")]), settings(["A.unity", G("a"), 0], ["A.unity", G("a")], ["B.unity", G("b")]));
  assert.deepEqual([moved.status, lines(moved)], ["partial", [
    `m_Scenes[0] {enabled: 1, path: A.unity, guid: ${G("a")}} → {enabled: 0, path: A.unity, guid: ${G("a")}}`,
    `m_Scenes[1] {enabled: 0, path: A.unity, guid: ${G("a")}} → {enabled: 1, path: A.unity, guid: ${G("a")}}`,
  ]]);
  // Only the two versions together show this one: which of the two is the guid-less A?
  const cross = diff(settings(["A.unity", ZERO]), settings(["A.unity", G("a")], ["A.unity", G("b")]));
  assert.deepEqual([cross.status, cross.limitations, cross.changes.length], ["partial", [{ code: "duplicate_identity", count: 1 }], 2]);
});

test("a list that is missing or not of the expected form is compared whole and partial; unknown fields are kept", () => {
  const good = new TextDecoder().decode(settings(["A.unity", G("a")]));
  const edit = (from: string, to: string) => { assert.ok(good.includes(from)); return new TextEncoder().encode(good.replace(from, to)); };
  const noPath = diff(settings(["A.unity", G("a")]), edit("path: A.unity", "scene: A.unity"));
  assert.deepEqual([noPath.status, noPath.limitations, noPath.changes.length], ["partial", [{ code: "compared_as_whole", count: 1 }], 1]);
  const missing = diff(settings(["A.unity", G("a")]), edit(/ {2}m_Scenes:[\s\S]*?(?= {2}m_config)/.exec(good)![0], ""));
  assert.deepEqual([missing.status, missing.changes.length], ["partial", 1]);
  assert.match(lines(missing)[0]!, /→ \(not stored\)$/);
  assert.deepEqual(lines(diff(settings(["A.unity", G("a")]), edit(`guid: ${G("a")}\n`, `guid: ${G("a")}\n    m_New: 3\n`))), ["scene A.unity m_New (not stored) → 3"]);
  assert.deepEqual(lines(diff(settings(["A.unity", G("a")]), settings(["A.unity", G("a"), null]))), ["scene A.unity enabled 1 → (not stored)"]);
});

test("a long list keeps every change where one whole-list row was cut; past the change limit rows are counted", () => {
  const list = (n: number, off: number): Scene[] => Array.from({ length: n }, (_, i): Scene => [`Assets/Scenes/Level${i}.unity`, i.toString(16).padStart(31, "0") + "f", i === off ? 0 : 1]);
  assert.deepEqual(lines(diff(settings(...list(60, -1)), settings(...list(60, 57)))), ["scene disabled: Assets/Scenes/Level57.unity (enabled 1 → 0)"]);
  const many = diff(settings(), settings(...list(1010, -1)));
  assert.deepEqual([many.status, many.changes.length, many.omittedChanges], ["partial", 1000, 10]);
});
