// project.godot (G1.5 PR 4a; docs/godot-diff.md, "Project settings"): engine-saved pairs from
// Godot 4.4 and 4.6.3 with expected rows written from the raw text of each pair, and synthetic
// inputs for what the editor does not write (repeats, null, quoted keys, malformed text, limits).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ChangeRecord, HandlerOutput } from "@lorehub/core";
import { acceptsPath, compareProjects, diffProjectBytes, eventLabel, formatText, godotHandler, parseConfig, ParseError, readProject, type ProjectDocument } from "../src/index.ts";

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
    "[input] move_left: event removed: Left (physical) on device 0 (was event 2 of 2)",
    "[input] move_left: event added: mouse left on device 0 (event 2 of 2)",
    "[input] save: action added (Ctrl+S (physical) on device 0)",
    "[input] jump: action removed (Space (physical) on device 0, joypad button 0 (A) on device 0)",
  ]],
  ["45-input-reorder", [
    "[input] move_left: events reordered: A (physical) on device 0, mouse left on device 0 → mouse left on device 0, A (physical) on device 0",
  ]],
  ["46-autoload", [
    "[autoload] Game: added, res://main.gd (global variable), loaded first",
    "[autoload] Hud: added, res://hud.gd, loaded after Game",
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
    "[input] fire: event removed: A (physical) on device 3 (was event 1 of 1)",
    "[input] fire: event added: A (physical) on device 4 (event 1 of 1)",
  ]);
  // Differing only in a property the label does not show.
  const ev2 = (echo: string) => `Object(InputEventKey,"device":-1,"physical_keycode":65,"echo":${echo})`;
  assert.deepEqual(formatText(synthetic(act(ev2("false")), act(ev2("true")))), [
    "[input] fire: event removed: A (physical) (was event 1 of 1); an added event has the same description, so they differ in values not shown here",
    "[input] fire: event added: A (physical) (event 1 of 1); a removed event has the same description, so they differ in values not shown here",
  ]);
  // A duplicate event added: counted, not lost.
  assert.deepEqual(formatText(synthetic(act(ev(-1)), act(`${ev(-1)}, ${ev(-1)}`))), ["[input] fire: event added: A (physical) (event 2 of 2)"]);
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
  assert.deepEqual([newer.status, newer.reason], ["unsupported", "current version: config_version 6 on line 1 is newer than the Godot versions LoreHub reads (5)"]);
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

// F178: config_version and empty section tags as the pinned engines read them
// (ProjectSettings::_load_settings_text, identical at 4.4-stable and 4.6.3-stable).
test("F178: every config_version assignment is checked in order; an empty tag keeps the section", () => {
  const ok = text("config_version=5\n[a]\nx=1\n");
  const status = (s: string) => {
    const r = diffProjectBytes(ok, text(s));
    return [r.status, r.reason];
  };
  // Negative: a newer version stops the reading, even when a later assignment is older.
  assert.deepEqual(status("config_version=6\nconfig_version=5\n[a]\nx=1\n"),
    ["unsupported", "current version: config_version 6 on line 1 is newer than the Godot versions LoreHub reads (5)"]);
  // ...and before text the engine never reaches: unsupported, not malformed.
  assert.deepEqual(status("config_version=6\n[a]\nx=Vector2(1,\n")[0], "unsupported");
  // Malformed text before a newer version is malformed.
  assert.deepEqual(status("[a\nconfig_version=6\n")[0], "error");
  // A version that is not a plain whole number: the engine converts it; LoreHub refuses it.
  for (const v of ["\"6\"", "5.0", "null", "true", "9999999999", "0x5"]) {
    const [st, reason] = status(`config_version=${v}\n[a]\nx=1\n`);
    assert.equal(st, "unsupported", v);
    assert.match(reason!, /^current version: config_version on line 1 is .*, not a whole number LoreHub reads as a version$/, v);
  }
  // Positive: older then current, the last holds and the repeat is noted; under a section it is a setting.
  const r = synthetic("config_version=5\n[a]\nx=1\n", "config_version=4\nconfig_version=5\n[a]\nx=1\n[b]\nconfig_version=9\n");
  assert.deepEqual([r.status, r.after?.format, formatText(r)], ["ok", "5", ["[b] config_version: set to 9"]]);
  assert.deepEqual(r.warnings, ["current version: 1 settings are assigned more than once; as Godot does, the last assignment is compared"]);

  // An empty or blank tag leaves the section as it was.
  const doc = readProject("[a]\nx=1\n[]\ny=2\n[ \t ]\nz=3\n[b]\nw=4\n");
  assert.deepEqual([...doc.settings.keys()], ["a/x", "a/y", "a/z", "b/w"]);
  assert.deepEqual(formatText(synthetic("[a]\nx=1\n[b]\ny=2\n", "[a]\nx=1\n[]\ny=2\n")), ["[a] y: set to 2", "[b] y: unset (was 2)"]);
  // Before any section an empty tag keeps "no section": config_version is still the version.
  assert.equal(status("[]\nconfig_version=6\n")[0], "unsupported");
  assert.deepEqual([...readProject("[]\nconfig_version=5\nk=1\n").settings.keys()], ["config_version", "k"]);
});

// F179: where added autoloads and events go, and reorders with the same labels.
test("F179: insertion positions, numbered labels and bounded order rows", async () => {
  const al = (...names: string[]) => "[autoload]\n" + names.map(n => `${n}="*res://${n.toLowerCase()}.gd"`).join("\n") + "\n";
  // A,B → A,New,B and A,B → A,B,New read differently; the rows rebuild the current order.
  assert.deepEqual(formatText(synthetic(al("A", "B"), al("A", "New", "B"))), ["[autoload] New: added, res://new.gd (global variable), loaded after A"]);
  assert.deepEqual(formatText(synthetic(al("A", "B"), al("A", "B", "New"))), ["[autoload] New: added, res://new.gd (global variable), loaded after B"]);
  assert.deepEqual(formatText(synthetic(al("A", "B"), al("New", "A", "B"))), ["[autoload] New: added, res://new.gd (global variable), loaded first"]);
  assert.deepEqual(formatText(synthetic(al("A"), al("N1", "N2", "A"))), [
    "[autoload] N1: added, res://n1.gd (global variable), loaded first",
    "[autoload] N2: added, res://n2.gd (global variable), loaded after N1",
  ]);
  // A removal moves nothing else: no order row.
  assert.deepEqual(formatText(synthetic(al("A", "B", "C"), al("A", "C"))), ["[autoload] B: removed (was res://b.gd (global variable))"]);
  // A reorder shows the run that moved, "…" for the ends that did not.
  assert.deepEqual(formatText(synthetic(al("A", "B", "C", "D", "E"), al("A", "C", "B", "D", "E"))), ["[autoload] load order: …, B, C, … → …, C, B, …"]);

  const ev = (code: number, echo = false) => `Object(InputEventKey,"device":-1,"physical_keycode":${code},"echo":${echo})`;
  const act = (...e: string[]) => `[input]\nfire={\n"deadzone": 0.5,\n"events": [${e.join(", ")}]\n}\n`;
  // An event inserted between two and one appended read differently.
  assert.deepEqual(formatText(synthetic(act(ev(65), ev(66)), act(ev(65), ev(67), ev(66)))), ["[input] fire: event added: C (physical) (event 2 of 3)"]);
  assert.deepEqual(formatText(synthetic(act(ev(65), ev(66)), act(ev(65), ev(66), ev(67)))), ["[input] fire: event added: C (physical) (event 3 of 3)"]);
  // Different events with one label, swapped: numbered, never "A, A → A, A".
  assert.deepEqual(formatText(synthetic(act(ev(65), ev(65, true)), act(ev(65, true), ev(65)))), [
    "[input] fire: events reordered: A (physical) #1, A (physical) #2 → A (physical) #2, A (physical) #1; events with the same description are numbered to tell them apart",
  ]);
  // The same event twice is not a reorder.
  assert.deepEqual(formatText(synthetic(act(ev(65), ev(65), ev(66)), act(ev(65), ev(65), ev(66)))), ["No changes"]);
  assert.deepEqual(formatText(synthetic(act(ev(65), ev(66)), act(ev(66), ev(65)))), ["[input] fire: events reordered: A (physical), B (physical) → B (physical), A (physical)"]);

  // Bounded: a long reorder is cut to 200 characters a side, and the record says so.
  const codes = Array.from({ length: 60 }, (_, i) => 65 + (i % 26) + (i >= 26 ? 0x1000 : 0));
  const reversed = [...codes].reverse();
  const o = await godotHandler.diff(text(act(...codes.map(c => ev(c)))), text(act(...reversed.map(c => ev(c)))), "project.godot") as HandlerOutput & { records: ChangeRecord[]; result: { changes: { before: string; after: string }[] } };
  assert.equal(o.records.length, 1);
  assert.deepEqual([o.records[0].op, o.records[0].textCut, o.records[0].before?.cut], ["reordered", true, true]);
  assert.ok(o.result.changes[0].before.length <= 201 && o.result.changes[0].after.length <= 201, "200 characters and the cut mark");
  // A long autoload name before an added one: cut, and the record says so.
  const long = "L".repeat(300);
  const cutRow = await godotHandler.diff(text(al(long)), text(al(long, "New")), "project.godot") as HandlerOutput & { records: ChangeRecord[] };
  assert.equal(cutRow.records[0].textCut, true);
  assert.ok(cutRow.summary[0].endsWith("…"));
});

// F179 residual: no work per added autoload or per same-label event that grows with their number,
// and nothing built for omitted rows. Bounds are counted, never timed.
test("F179: bounded processing: one settings scan per comparison, map-numbered labels, exact omissions", () => {
  /** A document whose settings count every full iteration. */
  const counted = (text: string) => {
    const doc = readProject(text);
    let scans = 0;
    class Counting<K, V> extends Map<K, V> {
      override keys() { scans++; return super.keys(); }
      override entries() { scans++; return super.entries(); }
      override [Symbol.iterator]() { scans++; return super[Symbol.iterator](); }
    }
    const settings = new Counting(doc.settings);
    scans = 0;
    return { doc: { ...doc, settings } as ProjectDocument, scans: () => scans };
  };
  const al = (names: string[]) => "[autoload]\n" + names.map(n => `${n}="*res://${n}.gd"`).join("\n") + "\n";
  const names = (n: number) => Array.from({ length: n }, (_, i) => `L${i}`);
  const scansFor = (n: number) => {
    const before = readProject(al(["Base"])), after = counted(al(["Base", ...names(n)]));
    const r = compareProjects(before, after.doc, 1000);
    return { scans: after.scans(), rows: r.changes.map(c => c.text), omitted: r.omitted };
  };
  const small = scansFor(3), large = scansFor(5000);
  // The current version's settings are scanned the same number of times for 3 and 5,000 additions.
  assert.equal(large.scans, small.scans);
  assert.ok(small.scans <= 3, `scans: ${small.scans}`);
  // Unchanged output: each addition after its predecessor; the cap keeps the first 1,000 and counts the rest.
  assert.deepEqual(small.rows, [
    "[autoload] L0: added, res://L0.gd (global variable), loaded after Base",
    "[autoload] L1: added, res://L1.gd (global variable), loaded after L0",
    "[autoload] L2: added, res://L2.gd (global variable), loaded after L1",
  ]);
  assert.deepEqual([large.rows.length, large.rows[999], large.omitted], [1000, "[autoload] L999: added, res://L999.gd (global variable), loaded after L998", 4000]);

  // Same-label events: 3,000 different events with one label, reversed. Numbered by first
  // appearance, per label; the other label is not numbered.
  const ev = (code: number, u: number) => `Object(InputEventKey,"device":-1,"physical_keycode":${code},"unicode":${u})`;
  const act = (e: string[]) => `[input]\nfire={\n"deadzone": 0.5,\n"events": [${e.join(", ")}]\n}\n`;
  const list = [...Array.from({ length: 3000 }, (_, i) => ev(65, i)), ev(66, 0)];
  const rev = [...list.slice(0, 3000).reverse(), ev(66, 0)];
  const [row] = formatText(synthetic(act(list), act(rev)));
  assert.ok(row.startsWith("[input] fire: events reordered: A (physical) #1, A (physical) #2, A (physical) #3"), row);
  assert.ok(row.includes(" → A (physical) #3000, A (physical) #2999, A (physical) #2998"), row);
  assert.ok(!row.includes("B (physical)"), "the unchanged end is left out");
  assert.ok(row.endsWith("; events with the same description are numbered to tell them apart"), row);
});

test("F179: a capped comparison keeps the uncapped rows' first part and counts the rest exactly", () => {
  const ev = (code: number) => `Object(InputEventKey,"device":-1,"physical_keycode":${code})`;
  const action = (name: string, codes: number[]) => `${name}={\n"deadzone": 0.5,\n"events": [${codes.map(ev).join(", ")}]\n}\n`;
  const before = "[a]\nx=1\n[input]\n" + action("fire", [65, 66, 67]) + action("gone", [70]) + "[autoload]\nA=\"res://a.gd\"\nB=\"res://b.gd\"\n";
  const after = "[a]\nx=2\n[input]\n" + action("fire", [67, 66, 68, 69]) + action("new", [71]) + "[autoload]\nB=\"res://b.gd\"\nN=\"*res://n.gd\"\nA=\"res://a2.gd\"\n";
  const full = compareProjects(readProject(before), readProject(after), 1000);
  assert.equal(full.omitted, 0);
  const total = full.changes.length;
  assert.equal(total, 10); // x; 1 removed and 2 added events, a reorder; the new and gone actions; N, A, the load order
  for (let max = 0; max <= total; max++) {
    const r = compareProjects(readProject(before), readProject(after), max);
    assert.deepEqual(r.changes.map(c => c.text), full.changes.slice(0, max).map(c => c.text), `max ${max}`);
    assert.deepEqual(r.records, full.records.slice(0, max), `max ${max}`);
    assert.equal(r.omitted, total - max, `max ${max}`);
    assert.deepEqual(r.limitations, total > max ? [{ code: "changes_truncated", count: total - max }] : []);
  }
});
