// project.godot (G1.5 PR 4a; docs/godot-diff.md, "Project settings"): engine-saved pairs from
// Godot 4.4 and 4.6.3 with expected rows written from the raw text of each pair, and synthetic
// inputs for what the editor does not write (repeats, null, quoted keys, malformed text, limits).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ChangeRecord, HandlerOutput } from "@lorehub/core";
import { acceptsPath, diffProjectBytes, eventLabel, formatText, godotHandler, parseConfig, ParseError, readProject } from "../src/index.ts";

const fixture = (version: string, step: string) =>
  readFileSync(fileURLToPath(new URL(`./fixtures/project/godot-${version}/project-${step}.godot`, import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);
const lines = (a: Uint8Array, b: Uint8Array) => formatText(diffProjectBytes(a, b));
const synthetic = (a: string, b: string) => diffProjectBytes(text(a), text(b));

/** Each step against the one before, with the rows expected from its raw diff. */
const STEPS: [string, string[]][] = [
  ["40-editor-save", []],
  ["42-main-scene", [
    "[application] config/description: set to \"Fixture project\"",
    "[application] run/main_scene: set to \"res://level.tscn\"",
  ]],
  ["43-input", [
    "[input] move_left: action added (A (physical) on device 0, Left (physical) on device 0)",
    "[input] jump: action added (Space (physical) on device 0, joypad button 0 (A) on device 0)",
  ]],
  ["44-input-edit", [
    "[input] move_left: deadzone 0.5 → 0.2",
    "[input] move_left: event removed: Left (physical) on device 0",
    "[input] move_left: event added: mouse left on device 0",
    "[input] save: action added (Ctrl+S (physical) on device 0)",
    "[input] jump: action removed (Space (physical) on device 0, joypad button 0 (A) on device 0)",
  ]],
  ["45-input-reorder", [
    "[input] move_left: events reordered: A (physical) on device 0, mouse left on device 0 → mouse left on device 0, A (physical) on device 0",
  ]],
  ["46-autoload", [
    "[autoload] Game: added, res://main.gd (global variable)",
    "[autoload] Hud: added, res://hud.gd",
  ]],
  ["47-autoload-edit", [
    "[autoload] Hud: global variable enabled",
    "[autoload] Game: res://main.gd → res://stats.gd",
    "[autoload] load order: Game, Hud → Hud, Game",
  ]],
  ["48-settings", [
    "[display] window/size/viewport_width: set to 1920",
    "[display] window/size/viewport_width.mobile: set to 1280",
    "[layer_names] 2d_physics/layer_1: set to \"player\"",
    "[rendering] environment/defaults/default_clear_color: set to Color(0.1, 0.2, 0.3, 1)",
  ]],
  ["49-settings-reset", [
    "[display] window/size/viewport_width.mobile: 1280 → 720",
    "[display] window/size/viewport_width: unset (was 1920)",
    "[layer_names] 2d_physics/layer_1: unset (was \"player\")",
  ]],
];

test("engine-saved pairs (4.4 and 4.6.3): main scene, input actions and events, autoloads, other settings", () => {
  for (const version of ["4.4", "4.6.3"]) {
    for (let i = 1; i < STEPS.length; i++) {
      const [prev] = STEPS[i - 1], [step, expected] = STEPS[i];
      const r = diffProjectBytes(fixture(version, prev), fixture(version, step));
      assert.equal(r.status, "ok", `${version} ${step}`);
      assert.deepEqual(r.changes.map(c => c.text), expected, `${version} ${step}`);
      assert.deepEqual(r.warnings, []);
      assert.deepEqual([r.before?.class, r.after?.class, r.after?.format], ["ProjectSettings", "ProjectSettings", "5"]);
    }
  }
  // An upgrade from 4.4 to 4.6: the only difference the engines write.
  assert.deepEqual(lines(fixture("4.4", "49-settings-reset"), fixture("4.6.3", "49-settings-reset")), [
    "[application] config/features: PackedStringArray(\"4.4\") → PackedStringArray(\"4.6\")",
  ]);
  const same = diffProjectBytes(fixture("4.6.3", "40-editor-save"), fixture("4.6.3", "40-editor-save"));
  assert.deepEqual([same.identical, formatText(same)], [true, ["No changes"]]);
});

test("records: sections and settings by name, action keys and events under the action, exact values", async () => {
  const o = await godotHandler.diff(fixture("4.6.3", "43-input"), fixture("4.6.3", "44-input-edit"), "project.godot") as HandlerOutput & { records: ChangeRecord[] };
  const input = { id: "section:input", label: "[input]" };
  const moveLeft = [input, { id: "setting:input/move_left", label: "move_left" }];
  assert.deepEqual(o.records.map(r => [r.op, r.kind, r.section, r.field]), [
    ["changed", "setting", moveLeft, ["deadzone"]],
    ["removed", "input_event", moveLeft, ["events"]],
    ["added", "input_event", moveLeft, ["events"]],
    ["added", "input_action", [input], ["save"]],
    ["removed", "input_action", [input], ["jump"]],
  ]);
  assert.deepEqual([o.records[0].before, o.records[0].after], [{ type: "float", text: "0.5", exact: true }, { type: "float", text: "0.2", exact: true }]);
  // An event is a long Object(...) value: its record keeps the start, marked cut (never exact).
  assert.equal(o.records[1].before?.cut, true);
  assert.equal(o.records[1].before?.exact, undefined);
  assert.equal(o.limitations, undefined);

  const settings = await godotHandler.diff(fixture("4.6.3", "47-autoload-edit"), fixture("4.6.3", "48-settings"), "project.godot") as HandlerOutput & { records: ChangeRecord[] };
  assert.deepEqual(settings.records[0], {
    op: "added", kind: "setting", section: [{ id: "section:display", label: "[display]" }], field: ["window/size/viewport_width"], after: { type: "int", text: "1920", exact: true },
  });
  const autoload = await godotHandler.diff(fixture("4.6.3", "46-autoload"), fixture("4.6.3", "47-autoload-edit"), "project.godot") as HandlerOutput & { records: ChangeRecord[] };
  assert.deepEqual(autoload.records[0], {
    op: "changed", kind: "autoload", section: [{ id: "section:autoload", label: "[autoload]" }], field: ["Hud"],
    before: { type: "string", text: "\"res://hud.gd\"", exact: true }, after: { type: "string", text: "\"*res://hud.gd\"", exact: true },
  });
  assert.deepEqual(autoload.records[2].field, undefined, "the load order row belongs to the section");
});

test("routing: project.godot by name, scenes and resources as before", async () => {
  for (const path of ["project.godot", "demo/project.godot", "Project.GODOT"]) assert.equal(acceptsPath(path), true, path);
  for (const path of ["myproject.godot", "project.godot.bak", "override.cfg", "export_presets.cfg"]) assert.equal(acceptsPath(path), false, path);
  const a = fixture("4.6.3", "46-autoload"), b = fixture("4.6.3", "47-autoload-edit");
  assert.equal((await godotHandler.diff(a, b, "game/project.godot")).status, "ok");
  // The same bytes under a scene's name are not a scene.
  assert.equal((await godotHandler.diff(a, b, "game/level.tscn")).status, "error");
});

test("the engine's reading: section-less keys, full names, repeats, null, quoted and spaced keys, escaped ]", () => {
  const doc = readProject([
    "; comment",
    "config_version=5",
    "custom_features=\"x\"",
    "[a]",
    "b/c=1",
    "  my key = 2 ; keys drop their whitespace",
    "\"quoted key\"=3",
    "[a/b]",
    "c=4",
    "[ odd\\]name ]",
    "k=null",
    "k=5",
    "[z]",
    "gone=1",
    "gone=null",
  ].join("\n"));
  assert.deepEqual([...doc.settings].map(([n, s]) => [n, s.value]), [
    ["config_version", { t: "num", text: "5" }],
    ["custom_features", { t: "str", v: "x", p: "" }],
    ["a/b/c", { t: "num", text: "4" }], // [a] b/c and [a/b] c are one setting: the later value, the first place
    ["a/mykey", { t: "num", text: "2" }],
    ["a/quoted key", { t: "num", text: "3" }],
    ["odd\\]name/k", { t: "num", text: "5" }],
  ]);
  assert.deepEqual([doc.configVersion, doc.repeats, doc.unsets], ["5", 1, 2]);

  const r = synthetic("config_version=5\n[a]\nx=1\nx=2\n", "config_version=5\n[a]\nx=2\ny=null\n");
  assert.deepEqual([r.status, r.changes.length], ["ok", 0], "last assignment wins; null is unset");
  assert.deepEqual(r.warnings, [
    "previous version: 1 settings are assigned more than once; as Godot does, the last assignment is compared",
    "current version: 1 settings are assigned null, which Godot reads as unset; they are compared as unset",
  ]);
  assert.deepEqual(formatText(synthetic("config_version=4\n[a]\nx=1\n", "config_version=5\n\n; moved\n[a]\nx=1\n")), ["config_version: 4 → 5"]);
  assert.deepEqual(formatText(synthetic("[a]\nx=1\ny=2\n", "; reordered\n[a]\ny=2\n\nx=1\n")),
    ["No setting changes (the bytes differ only in comments, spacing, or the order of settings other than autoloads)"]);
  // A section added or removed reads as its settings set or unset.
  assert.deepEqual(formatText(synthetic("[a]\nx=1\n", "[a]\nx=1\n[new]\np=Vector2(1, 2)\nq={\"k\": [1, 2]}\n")),
    ["[new] p: set to Vector2(1, 2)", "[new] q: set to {\"k\": [1, 2]}"]);
});

test("unexpected shapes compare whole; same-looking events say so", () => {
  assert.deepEqual(formatText(synthetic("[input]\njump=1\n[autoload]\nA=3\n", "[input]\njump=2\n[autoload]\nA=\"res://a.gd\"\n")), [
    "[input] jump: 1 → 2",
    "[autoload] A: 3 → \"res://a.gd\"",
  ]);
  const ev = (device: number) => `Object(InputEventKey,"device":${device},"physical_keycode":65,"ctrl_pressed":false)`;
  const act = (e: string) => `[input]\nfire={\n"deadzone": 0.5,\n"events": [${e}]\n}\n`;
  // Device 3 and device 4 read "on device 3" / "on device 4": told apart by the label.
  assert.deepEqual(formatText(synthetic(act(ev(3)), act(ev(4)))), [
    "[input] fire: event removed: A (physical) on device 3",
    "[input] fire: event added: A (physical) on device 4",
  ]);
  // Differing only in a property the label does not show.
  const ev2 = (echo: string) => `Object(InputEventKey,"device":-1,"physical_keycode":65,"echo":${echo})`;
  assert.deepEqual(formatText(synthetic(act(ev2("false")), act(ev2("true")))), [
    "[input] fire: event removed: A (physical); an added event has the same description, so they differ in values not shown here",
    "[input] fire: event added: A (physical); a removed event has the same description, so they differ in values not shown here",
  ]);
  // A duplicate event added: counted, not lost.
  assert.deepEqual(formatText(synthetic(act(ev(-1)), act(`${ev(-1)}, ${ev(-1)}`))), ["[input] fire: event added: A (physical)"]);
  assert.deepEqual(formatText(synthetic(act(ev(-1)), "[input]\nfire={\n\"deadzone\": 0.5\n}\n")), ["[input] fire: events unset (was [Object(InputEventKey, \"device\": -1, \"physical_keycode\": 65, \"ctrl_pressed\": false)])"]);
});

test("event labels", () => {
  const label = (s: string) => eventLabel(parseConfig(`v=${s}`)[0].value);
  assert.equal(label(`Object(InputEventKey,"device":-1,"ctrl_pressed":true,"shift_pressed":true,"keycode":4194309)`), "Ctrl+Shift+Enter");
  assert.equal(label(`Object(InputEventKey,"device":-1,"key_label":4194332,"location":2)`), "F1 (key label), right");
  assert.equal(label(`Object(InputEventMouseButton,"device":-1,"button_index":2,"double_click":true)`), "mouse right double-click");
  assert.equal(label(`Object(InputEventJoypadMotion,"device":-1,"axis":1,"axis_value":-1.0)`), "joypad axis 1 (left stick Y) −");
  assert.equal(label(`Object(InputEventJoypadButton,"device":-1,"button_index":99)`), "joypad button 99");
  assert.equal(label(`Object(InputEventMIDI,"device":-1)`), "InputEventMIDI");
  assert.equal(label(`Object(InputEventKey,"device":-1,"physical_keycode":123456)`), "key 123456 (physical)");
  assert.equal(label(`"not an event"`), "\"not an event\"");
});

test("malformed and unsupported input, never a guess", () => {
  const ok = text("config_version=5\n[a]\nx=1\n");
  const error = (bad: string) => {
    const r = diffProjectBytes(ok, text(bad));
    assert.equal(r.status, "error", bad);
    assert.deepEqual(r.changes, []);
    return r.reason!;
  };
  assert.match(error("[a\nx=1\n"), /current version: malformed text: unterminated section header/);
  assert.match(error("[a]\nx\n"), /a key without '=' at the end of the file/);
  assert.match(error("[a]\n=1\n"), /expected a key before '='/);
  assert.match(error("[a]\nx=Vector2(1,\n"), /malformed text/);
  assert.match(error("[a]\nx=\"\\uD800\"\n"), /unpaired lead surrogate/);
  assert.equal(diffProjectBytes(ok, new Uint8Array([0x5b, 0xff, 0x5d])).reason, "current version: not valid UTF-8 text");
  const newer = diffProjectBytes(ok, text("config_version=6\n[a]\nx=1\n"));
  assert.deepEqual([newer.status, newer.reason], ["unsupported", "current version: config_version 6 is newer than the Godot versions LoreHub reads (5)"]);
  assert.equal(diffProjectBytes(ok, text("RSRC\0\0\0")).status, "unsupported");
  assert.throws(() => parseConfig("x=" + "[".repeat(100)), ParseError);
});

test("the change limit: a partial result, the rest counted", async () => {
  const many = (n: number, v: number) => "[s]\n" + Array.from({ length: n }, (_, i) => `k${i}=${v}`).join("\n") + "\n";
  const r = synthetic(many(1005, 1), many(1005, 2));
  assert.deepEqual([r.status, r.changes.length, r.omittedChanges, r.partialReasons], ["partial", 1000, 5, ["5 more changes were found than are kept (limit 1000)"]]);
  const o = await godotHandler.diff(text(many(1005, 1)), text(many(1005, 2)), "project.godot");
  assert.deepEqual(o.limitations, [{ code: "changes_truncated", count: 5 }]);
  assert.equal((o.records as ChangeRecord[]).length, 1000);
  // Long names and values are cut for display and in records, never used to match.
  const long = "x".repeat(300);
  const c = synthetic(`[s]\n${long}=1\n`, `[s]\n${long}=2\n`);
  assert.equal(c.changes.length, 1);
  assert.ok(c.changes[0].text.includes("…"));
});
