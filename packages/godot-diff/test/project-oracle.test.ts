// F180: the replay coverage oracle (scripts/g15/project-godot-oracle.ts), which checks godot-diff's
// project.godot records against settings read by lines alone. Positive cases run the differ on
// synthetic pairs; negative cases change its records by hand and must be caught.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChangeRecord } from "@lorehub/core";
import { godotHandler } from "../src/index.ts";
import { checkFile, recordIdentity, settingsByLines } from "../../../scripts/g15/project-godot-oracle.ts";

const records = async (a: string, b: string) => {
  const enc = (s: string) => new TextEncoder().encode(s);
  return (await godotHandler.diff(enc(a), enc(b), "project.godot")).records as ChangeRecord[];
};
const al = (...names: string[]) => "[autoload]\n" + names.map(n => `${n}="*res://${n.toLowerCase()}.gd"`).join("\n") + "\n";
const act = (...codes: number[]) => `fire={\n"deadzone": 0.5,\n"events": [${codes.map(c => `Object(InputEventKey,"device":-1,"physical_keycode":${c})`).join(", ")}]\n}\n`;

test("settings by lines: full names, whitespace dropped from keys, an empty tag keeps the section", () => {
  const s = settingsByLines("config_version=5\n[a]\nb/c=1\n my key = 2\n[]\nd={\n\"k\": 1\n}\n");
  assert.deepEqual(s.order, ["config_version", "a/b/c", "a/mykey", "a/d"]);
  assert.equal(s.text.get("a/d"), "{\n\"k\": 1\n}");
});

test("positive: every changed setting named by exact identity, records and settings counted apart", async () => {
  const a = "config_version=5\n[application]\nrun/main_scene=\"res://a.tscn\"\n[display]\nwindow/size/viewport_width=1152\n[input]\n" + act(65, 66) + "[layer_names]\nx=[1, 2]\n" + al("A", "B");
  const b = "config_version=5\n[application]\nrun/main_scene=\"res://b.tscn\"\n[input]\n" + act(66, 67, 65) + "[layer_names]\nx=[1,2]\n" + al("B", "New", "A");
  const r = await records(a, b);
  const c = checkFile(a, b, r);
  assert.deepEqual(c.settings, { changed: 5, named: 4, formattingOnly: 1, uncheckable: 0, missing: 0 });
  // One action has two records (an added event, a reorder), so records outnumber the settings they name.
  assert.deepEqual(c.records, { total: 6, matched: 5, order: 1, spurious: 0, uncheckable: 0 });
  assert.deepEqual(c.autoloadOrder, { expected: 1, found: 1, missing: 0, uncheckable: 0, spurious: 0 });

  // A pure autoload reorder changes no setting's text: an order record, expected, not spurious.
  const pure = checkFile(al("A", "B"), al("B", "A"), await records(al("A", "B"), al("B", "A")));
  assert.deepEqual([pure.settings.changed, pure.records, pure.autoloadOrder],
    [0, { total: 1, matched: 0, order: 1, spurious: 0, uncheckable: 0 }, { expected: 1, found: 1, missing: 0, uncheckable: 0, spurious: 0 }]);
});

test("negative: a record for another name, a missing record, a missing or unrelated order record", async () => {
  // A record for "fire fast" never names "fire" (row text "[s] fire fast: …" starts with "[s] fire ").
  const a = "[s]\nfire=1\n", b = "[s]\nfire=2\n";
  const other: ChangeRecord = { op: "changed", kind: "setting", section: [{ id: "section:s", label: "[s]" }], field: ["fire fast"] };
  assert.deepEqual(recordIdentity(other), { setting: "s/fire fast" });
  const c = checkFile(a, b, [other]);
  assert.deepEqual([c.settings.missing, c.records.spurious], [1, 1]);
  // A dropped record.
  assert.equal(checkFile("[s]\nx=1\ny=1\n", "[s]\nx=2\ny=2\n", (await records("[s]\nx=1\ny=1\n", "[s]\nx=2\ny=2\n")).slice(1)).settings.missing, 1);
  // A reorder without its order record.
  assert.equal(checkFile(al("A", "B"), al("B", "A"), []).autoloadOrder.missing, 1);
  // An autoload path change does not stand for an order record, and an order record with no reorder is spurious.
  const moved = al("A", "B").replace("res://a.gd", "res://z.gd");
  const changedOnly = await records(al("A", "B"), moved);
  const order: ChangeRecord = { op: "reordered", kind: "autoload", section: [{ id: "section:autoload", label: "[autoload]" }] };
  assert.deepEqual(checkFile(al("A", "B"), al("B", "A"), changedOnly).autoloadOrder, { expected: 1, found: 0, missing: 1, uncheckable: 0, spurious: 0 });
  assert.deepEqual(checkFile(al("A", "B"), moved, [...changedOnly, order]).autoloadOrder, { expected: 0, found: 0, missing: 0, uncheckable: 0, spurious: 1 });
});

test("uncheckable: a cut id or field, or a partial comparison, is not counted as missing", () => {
  const a = "[s]\nx=1\n", b = "[s]\nx=2\n";
  const cutField: ChangeRecord = { op: "changed", kind: "setting", section: [{ id: "section:s", label: "[s]" }], field: ["x…"], fieldCut: true };
  const c = checkFile(a, b, [cutField]);
  assert.deepEqual([c.records.uncheckable, c.settings.uncheckable, c.settings.missing], [1, 1, 0]);
  assert.deepEqual(recordIdentity({ op: "changed", kind: "setting", section: [{ label: "[s]", cut: true }], field: ["x"] }), { uncheckable: true });
  const partial = checkFile(a, b, [], undefined, false);
  assert.deepEqual([partial.settings.uncheckable, partial.settings.missing], [1, 0]);
});
