import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HandlerOutput } from "@lorehub/core";
import { diffBytes, formatText, godotHandler, MAX_CHANGES, type GodotDiffResult } from "../src/index.ts";

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)));
const diff = (a: string, b: string) => diffBytes(fixture(a), fixture(b));
const text = (s: string) => new TextEncoder().encode(s);
const lines = (r: GodotDiffResult) => r.changes.map(c => c.text);

// Editor-saved pairs (Godot 4.6.3, unique_id on every node) ------------------------------------

test("4.6: a rename is one event, matched by unique_id", () => {
  const r = diff("godot-4.6.3/main-01.tscn", "godot-4.6.3/main-02-rename.tscn");
  assert.equal(r.status, "ok");
  assert.deepEqual(lines(r), ["node ScoreLabel: renamed from Score"]);
  // Six scene-owned nodes by id; the Enemy instance root and its Body override by path.
  assert.equal(r.coverage!.nodes.matchedById, 6);
  assert.equal(r.coverage!.nodes.matchedByPath, 2);
});

test("4.6: reparenting is a move of the same node, not removed plus added", () => {
  const r = diff("godot-4.6.3/main-02-rename.tscn", "godot-4.6.3/main-03-reparent.tscn");
  assert.equal(r.status, "ok");
  // Godot stores the position that keeps the sprite where it was: a real property change.
  assert.deepEqual(lines(r), ["node Sprite: moved from Player to Main", "node Sprite: position (not stored) → Vector2(64, 32)"]);
});

test("4.6: a sibling reorder is one order event", () => {
  const r = diff("godot-4.6.3/main-03-reparent.tscn", "godot-4.6.3/main-04-reorder.tscn");
  assert.deepEqual(lines(r), ["node Timer: moved to position 0 among the children of Main"]);
});

test("4.6: property, sub-resource, group and connection field changes", () => {
  const r = diff("godot-4.6.3/main-04-reorder.tscn", "godot-4.6.3/main-05-props-signal.tscn");
  assert.equal(r.status, "ok");
  assert.deepEqual(lines(r), [
    "node Player: removed from group \"savable\"",
    "node Player: position Vector2(64, 32) → Vector2(80, 32)",
    "node Enemy: position Vector2(200, 40) → Vector2(220, 40)",
    "sub-resource RectangleShape2D (Player/Shape.shape): size Vector2(16, 24) → Vector2(20, 24)",
    "connection Timer.timeout → Main._on_timer_timeout: flags (not stored) → 6",
    "connection Timer.timeout → Main._on_timer_timeout: binds [1] → [2]",
  ]);
});

test("4.6: a second instance placed above an existing one takes its id; the existing instance is still the same node", () => {
  // Godot re-assigns Enemy's unique_id here (1034083160 → 2085659114) and gives the old id to
  // Boss. Instance roots are matched by path, so this is never read as "Enemy renamed to Boss".
  const r = diff("godot-4.6.3/main-05-props-signal.tscn", "godot-4.6.3/main-06-add-instance.tscn");
  assert.equal(r.status, "ok");
  assert.deepEqual(lines(r), [
    "external resource res://hud.gd (Script): added",
    "node Boss: added (instance of res://enemy.tscn)",
    "node Hud: added (CanvasLayer)",
  ]);
});

test("4.6: overrides inside two instances of one scene share the inner ids without being partial", () => {
  const r = diff("godot-4.6.3/main-06-add-instance.tscn", "godot-4.6.3/main-07-boss-override.tscn");
  assert.equal(r.status, "ok");
  assert.deepEqual(lines(r), ["node Boss/Body: added (overrides on an instanced node)", "editable children: Boss enabled"]);
});

test("4.6: .tres properties and a sub-resource reached through its single reference", () => {
  const r = diff("godot-4.6.3/stats-01.tres", "godot-4.6.3/stats-02-edit.tres");
  assert.equal(r.status, "ok");
  assert.equal(r.after?.class, "Resource");
  assert.deepEqual(lines(r).slice(0, 2), [
    "resource: health (not stored) → 120",
    "resource: tags PackedStringArray(\"fast\", \"small\") → PackedStringArray(\"fast\", \"small\", \"elite\")",
  ]);
  assert.match(lines(r)[2], /^sub-resource Curve \(resource\.curve\): _data .*Vector2\(1, 0\.75\).* → .*Vector2\(1, 0\.5\)/);
  assert.equal(r.coverage!.subResources.matchedByReference, 1);
});

// Older and mixed versions --------------------------------------------------------------------

test("4.5 (no ids): a rename is removed plus added, never inferred", () => {
  const r = diff("godot-4.5.2/main-01.tscn", "godot-4.5.2/main-02-rename.tscn");
  assert.equal(r.status, "ok");
  assert.deepEqual(lines(r), ["node ScoreLabel: added (Label)", "node Score: removed (Label)"]);
});

test("first 4.6 save of a 4.5 scene: one warning, no per-node events", () => {
  const r = diff("godot-4.5.2/main-01.tscn", "migration/main-01-first-resave-4.6.3.tscn");
  assert.equal(r.status, "ok");
  assert.equal(r.identical, false);
  assert.deepEqual(r.changes, []);
  assert.deepEqual(r.warnings, ["6 nodes matched by path: unique ids added in this revision"]);
  assert.match(formatText(r)[0], /^No semantic changes/);
});

test("after migration, a rename is matched by the new ids", () => {
  const r = diff("migration/main-01-first-resave-4.6.3.tscn", "migration/main-02-rename-4.6.3.tscn");
  assert.deepEqual(lines(r), ["node ScoreLabel: renamed from Score"]);
});

// Fail closed and resources -------------------------------------------------------------------

test("a duplicate unique_id leaves those nodes out and gives partial", () => {
  const r = diff("godot-4.6.3/main-01.tscn", "derived/main-duplicate-ids.tscn");
  assert.equal(r.status, "partial");
  // Timer and ScoreLabel are left out; the old Score and Timer may be either of them, so neither is claimed removed.
  assert.deepEqual(r.changes, []);
  assert.deepEqual(r.partialReasons, [
    "current version: 2 nodes share a unique_id and were left out",
    "2 unmatched nodes were not reported added or removed, because they may be nodes that were left out",
  ]);
  assert.match(formatText(r).at(-1)!, /^Partial comparison: current version: 2 nodes share a unique_id/);
});

test("renumbered external and sub-resource ids alone are no change", () => {
  const r = diff("godot-4.6.3/main-05-props-signal.tscn", "derived/main-renumbered.tscn");
  assert.equal(r.status, "ok");
  assert.equal(r.identical, false);
  assert.deepEqual(r.changes, []);
});

test("different known ids at the same path are removed plus added", () => {
  const scene = (id: number) => `[gd_scene format=3]\n\n[node name="Root" type="Node" unique_id=1]\n\n[node name="A" type="Node2D" parent="." unique_id=${id}]\n`;
  const r = diffBytes(text(scene(10)), text(scene(11)));
  assert.deepEqual(lines(r), ["node A: added (Node2D)", "node A: removed (Node2D)"]);
});

test("an external resource with the same uid and a new path reports the path; numbers keep their source text", () => {
  const scene = (path: string, x: string) => `[gd_scene format=3]\n\n[ext_resource type="Script" uid="uid://abc" path="${path}" id="1_a"]\n\n[node name="Root" type="Node" unique_id=1]\nscript = ExtResource("1_a")\nvalue = ${x}\n`;
  const r = diffBytes(text(scene("res://a.gd", "0.10000000149011612")), text(scene("res://b.gd", "0.1")));
  assert.deepEqual(lines(r), [
    "external resource uid://abc: path res://a.gd → res://b.gd",
    "node Root: value 0.10000000149011612 → 0.1",
  ]);
});

// Bad input -----------------------------------------------------------------------------------

test("binary scenes and Godot 3 text are unsupported; malformed text is an error without throwing", () => {
  assert.equal(diff("godot-4.6.3/enemy.tscn", "godot-4.6.3/enemy.scn").status, "unsupported");
  const godot3 = text("[gd_scene load_steps=2 format=2]\n\n[node name=\"Root\" type=\"Node\"]\n");
  assert.equal(diffBytes(godot3, godot3).status, "unsupported");
  const bad = diff("godot-4.6.3/main-05-props-signal.tscn", "derived/main-malformed.tscn");
  assert.equal(bad.status, "error");
  assert.match(bad.reason!, /^current version: malformed text: unexpected end of file \(line \d+\)$/);
  const deep = text(`[gd_resource type="Resource" format=3]\n\n[resource]\nx = ${"[".repeat(200)}${"]".repeat(200)}\n`);
  assert.match(diffBytes(deep, deep).reason!, /nested deeper than 64/);
  assert.equal(diffBytes(text("hello"), text("world")).status, "error");
});

test("changes beyond the limit are counted while collected, never kept; the kept ones are the first, in order (F124)", () => {
  const nodes = (n: number) => Array.from({ length: n }, (_, i) => `[node name="N${i}" type="Node" parent="." unique_id=${i + 2}]\nvalue = ${i}\n`).join("\n");
  const head = "[gd_scene format=3]\n\n[node name=\"Root\" type=\"Node\" unique_id=1]\n\n";
  const added = diffBytes(text(head), text(head + nodes(MAX_CHANGES + 5)));
  assert.equal(added.status, "partial");
  assert.equal(added.changes.length, MAX_CHANGES);
  assert.equal(added.omittedChanges, 5);
  assert.deepEqual([added.changes[0].text, added.changes.at(-1)!.text], ["node N0: added (Node)", `node N${MAX_CHANGES - 1}: added (Node)`]);
  assert.ok(added.partialReasons!.includes(`5 more changes were found than are kept (limit ${MAX_CHANGES})`));
  // Property changes past the limit (counted without being rendered), with a small limit.
  const changed = diffBytes(text(head + nodes(10)), text(head + nodes(10).replace(/value = (\d+)/g, "value = 1$1")), 3);
  assert.deepEqual([changed.changes.map(c => c.text), changed.omittedChanges, changed.status], [
    ["node N0: value 0 → 10", "node N1: value 1 → 11", "node N2: value 2 → 12"], 7, "partial",
  ]);
});

// Review F121–F123 ----------------------------------------------------------------------------

const resource = (body: string, subs = "", exts = "") => text(`[gd_resource type="Resource" format=3]\n\n${exts}${subs}[resource]\n${body}\n`);

test("F121: dictionary keys are compared losslessly, also past any display length", () => {
  const long = "k".repeat(5000);
  const r = diffBytes(resource(`d = {"${long}x": 1}`), resource(`d = {"${long}y": 1}`));
  assert.equal(r.changes.length, 1, "keys that differ after 5000 equal characters are different keys");
  assert.equal(r.changes[0].field, "d");
});

test("F121: resource keys compare by the resource they resolve to; an unresolved key is never equal and is partial", () => {
  const ext = (id: string) => `[ext_resource type="Texture2D" uid="uid://tex" path="res://t.png" id="${id}"]\n\n`;
  const same = diffBytes(resource(`d = {ExtResource("1_a"): 1}`, "", ext("1_a")), resource(`d = {ExtResource("9_z"): 1}`, "", ext("9_z")));
  assert.deepEqual([same.status, same.changes], ["ok", []], "a renumbered key resource is the same key");
  // No ext declared; the bytes differ only by a trailing line break.
  const dangling = diffBytes(resource(`d = {ExtResource("1_a"): 1}`), resource(`d = {ExtResource("1_a"): 1}\n`));
  assert.equal(dangling.status, "partial");
  assert.ok(dangling.partialReasons!.some(p => /dictionary keys refer to resources that could not be resolved/.test(p)));
  assert.equal(dangling.changes.length, 1, "compared as different rather than claimed equal");
});

test("F121: sub-resources in dictionary values under keys with a long common prefix are matched by their exact position", () => {
  const p = "p".repeat(300);
  const subs = (x: string, y: string) => `[sub_resource type="Gradient" id="${x}"]\noffsets = PackedFloat32Array(0)\n\n[sub_resource type="Gradient" id="${y}"]\noffsets = PackedFloat32Array(1)\n\n`;
  const r = diffBytes(
    resource(`d = {"${p}1": SubResource("A"), "${p}2": SubResource("B")}`, subs("A", "B")),
    resource(`d = {"${p}1": SubResource("C"), "${p}2": SubResource("D")}`, subs("C", "D")),
  );
  assert.deepEqual([r.status, r.changes], ["ok", []]);
  assert.equal(r.coverage!.subResources.matchedByReference, 2);
});

test("F122: a reference from a connection's binds counts, so a shared sub-resource is not matched through its other reference", () => {
  const scene = (shape: string, subs: string, bind: string) => text(`[gd_scene format=3]\n\n${subs}[node name="Root" type="Node2D" unique_id=1]\n\n[node name="S" type="CollisionShape2D" parent="." unique_id=2]\nshape = SubResource("${shape}")\n\n[connection signal="ready" from="S" to="." method="m" binds= [SubResource("${bind}")]]\n`);
  const rect = (id: string, size: number) => `[sub_resource type="RectangleShape2D" id="${id}"]\nsize = Vector2(${size}, ${size})\n\n`;
  // The shape now uses a new resource B; the binds keep A. Matching A to B through "S.shape" would
  // report a size change of one resource instead of a different resource.
  const r = diffBytes(scene("A", rect("A", 1), "A"), scene("B", rect("A", 1) + rect("B", 2), "A"));
  assert.deepEqual(r.changes.map(c => c.text), [
    "node S: shape SubResource(\"A\") → SubResource(\"B\")",
    "sub-resource RectangleShape2D (S.shape): added",
  ]);
  const dangling = diffBytes(scene("A", rect("A", 1), "A"), scene("A", rect("A", 1), "Z"));
  assert.ok(dangling.partialReasons!.includes("current version: 1 references to resources the file does not declare"));
});

test("F123: an id shared with a node left out for its path is not unique; a repeated connection makes no claims", () => {
  const scene = (nodes: string, conns = "") => text(`[gd_scene format=3]\n\n[node name="Root" type="Node" unique_id=1]\n\n${nodes}${conns}`);
  const node = (name: string, id: number) => `[node name="${name}" type="Node" parent="." unique_id=${id}]\n\n`;
  const r = diffBytes(scene(node("A", 5)), scene(node("A", 5) + node("A", 6) + node("B", 5)));
  assert.equal(r.status, "partial");
  assert.deepEqual(r.changes, [], "B shares id 5 with a left-out A: never claimed as A renamed to B");
  assert.ok(r.partialReasons!.includes("current version: 2 nodes share a path and were left out"));
  assert.ok(r.partialReasons!.some(p => /share a unique_id/.test(p)));

  const conn = `[connection signal="ready" from="." to="." method="m"]\n`;
  const c = diffBytes(scene(node("A", 5), conn + conn), scene(node("A", 5), conn));
  assert.equal(c.status, "partial");
  assert.deepEqual(c.changes, [], "the single connection is not claimed added or changed");
});

// Review F126–F128 ----------------------------------------------------------------------------

test("F126: escaped UTF-16 surrogates must pair, as in Godot's VariantParser; valid pairs and other escapes are unchanged", () => {
  const str = (s: string) => resource(`s = "${s}"`);
  // A valid pair is one character: the same value as the \U escape and as the raw character.
  for (const same of ["\\U01F600", "😀"]) {
    const r = diffBytes(str("\\ud83d\\ude00"), str(same));
    assert.deepEqual([r.status, r.changes], ["ok", []], same);
  }
  // Other escapes, and a backslash before a raw non-BMP character, decode as before.
  assert.deepEqual(diffBytes(str("a\\\"b\\\\c\\n\\😀"), str("a\\\"b\\\\c\\n😀")).changes, []);
  for (const bad of ["\\ud83d", "\\ud83dx", "\\ud83d\\n", "\\ud83d\\ud83d", "\\ude00", "x\\ude00\\ud83d", "\\U00D800"]) {
    const r = diffBytes(str("ok"), str(bad));
    assert.equal(r.status, "error", bad);
    assert.match(r.reason!, /^current version: malformed text: invalid UTF-16 sequence in string, unpaired (lead|trail) surrogate \(line 4\)$/, bad);
  }
});

test("F127: display labels are bounded; matching still uses the exact dictionary positions", () => {
  const long = "k".repeat(5000);
  const rect = (id: string, size: number) => `[sub_resource type="RectangleShape2D" id="${id}"]\nsize = Vector2(${size}, ${size})\n\n`;
  const r = diffBytes(
    resource(`d = {"${long}1": SubResource("A"), "${long}2": SubResource("B")}`, rect("A", 1) + rect("B", 1)),
    resource(`d = {"${long}1": SubResource("C"), "${long}2": SubResource("D")}`, rect("C", 1) + rect("D", 2)),
  );
  // Both keys display the same shortened text, yet each sub-resource is matched through its own
  // exact position: only the one under "…2" changed.
  assert.equal(r.status, "ok");
  assert.equal(r.coverage!.subResources.matchedByReference, 2);
  assert.equal(r.changes.length, 1);
  const c = r.changes[0];
  assert.deepEqual([c.field, c.before, c.after], ["size", "Vector2(1, 1)", "Vector2(2, 2)"]);
  assert.match(c.target, /^sub-resource RectangleShape2D \(resource\.d\{"k+…/);
  assert.ok(c.target.length <= 201, `target has ${c.target.length} characters`);
  assert.ok(c.text.length <= 1001, `summary line has ${c.text.length} characters`);
  // Node names and paths are bounded the same way.
  const scene = (extra: string) => text(`[gd_scene format=3]\n\n[node name="Root" type="Node" unique_id=1]\n${extra}`);
  const added = diffBytes(scene(""), scene(`\n[node name="${"n".repeat(5000)}" type="Node" parent="." unique_id=2]\n`));
  assert.ok(added.changes[0].target.length <= 201 && added.changes[0].text.length <= 1001);
});

test("F128: uid paths into instanced scenes are not resolved; entries they could make the same are not claimed", () => {
  // Hand-written in the 4.6 layout (Godot writes these fields when a parent, owner or connection
  // endpoint is inside an instanced scene). Between the versions, the instanced scene's Body was
  // renamed Hull: the paths change, the uid paths do not.
  const scene = (inner: string, ids = true) => {
    const id = (field: string) => (ids ? ` ${field}=PackedInt32Array(100, 200)` : "");
    return text(`[gd_scene format=3]\n\n[ext_resource type="PackedScene" uid="uid://enemy" path="res://enemy.tscn" id="1_e"]\n\n`
      + `[node name="Root" type="Node2D" unique_id=1]\n\n[node name="Enemy" parent="." instance=ExtResource("1_e") unique_id=100]\n\n`
      + `[node name="Light" parent="Enemy/${inner}"${id("parent_id_path")} index="0"]\nenergy = 2.0\n\n`
      + `[node name="Extra" type="Node2D" parent="Enemy/${inner}"${id("parent_id_path")} owner="Enemy/${inner}"${id("owner_uid_path")} unique_id=7]\n\n`
      + `[connection signal="hit" from="Enemy/${inner}" to="." method="_on_hit"${id("from_uid_path")}]\n`);
  };
  const r = diffBytes(scene("Body"), scene("Hull"));
  assert.equal(r.status, "partial");
  // Extra keeps its unique_id: its path changes are reported, with the caveat below. The Light
  // override and the connection are neither added nor removed.
  assert.deepEqual(lines(r), [
    "node Enemy/Hull/Extra: moved from Enemy/Body to Enemy/Hull",
    "node Enemy/Hull/Extra: owner \"Enemy/Body\" → \"Enemy/Hull\"",
  ]);
  assert.deepEqual(r.partialReasons, [
    "2 unmatched nodes were not reported added or removed, because a parent stored with parent_id_path (a uid path into an instanced scene, which LoreHub does not resolve) may make them the same node",
    "2 unmatched connections were not reported added or removed, because an endpoint stored with from_uid_path or to_uid_path (a uid path into an instanced scene, which LoreHub does not resolve) may make them the same connection",
    "2 parent or owner paths changed on nodes that also store a uid path into an instanced scene (parent_id_path, owner_uid_path); LoreHub does not resolve those, so the parent or owner may be the same node, renamed inside that scene",
  ]);
  // Without uid paths, the same edit reads by path as before: removed plus added, complete.
  const plain = diffBytes(scene("Body", false), scene("Hull", false));
  assert.equal(plain.status, "ok");
  assert.deepEqual(plain.changes.filter(c => c.op === "added" || c.op === "removed").map(c => `${c.op} ${c.kind}`).sort(), [
    "added connection", "added node", "removed connection", "removed node",
  ]);
  // Unchanged paths with uid paths: matched as before, complete.
  assert.deepEqual([diffBytes(scene("Body"), scene("Body")).status], ["ok"]);
});

// The handler, as the report pipeline calls it ------------------------------------------------

test("handler output follows the shared engine-handler contract", () => {
  assert.equal(godotHandler.id, "godot-diff");
  assert.ok(godotHandler.accepts("levels/Main.tscn") && godotHandler.accepts("data/Stats.TRES"));
  assert.ok(!godotHandler.accepts("enemy.scn") && !godotHandler.accepts("player.gd"));
  assert.ok(godotHandler.accepts("project.godot"), "since processor version 8 (project.test.ts)");
  for (const [a, b] of [
    ["godot-4.6.3/main-04-reorder.tscn", "godot-4.6.3/main-05-props-signal.tscn"],
    ["godot-4.6.3/main-01.tscn", "derived/main-duplicate-ids.tscn"],
    ["godot-4.6.3/main-01.tscn", "godot-4.6.3/main-01.tscn"],
  ]) {
    const out = godotHandler.diff(fixture(a), fixture(b), "main.tscn") as HandlerOutput; // synchronous
    const result = out.result as GodotDiffResult;
    assert.equal(result.status, out.status);
    assert.equal(typeof result.identical, "boolean");
    assert.ok(result.changes.length <= out.summary.length);
    result.changes.forEach((c, i) => assert.equal(out.summary[i], c.text));
    if (result.identical) assert.deepEqual(result.changes, []);
    assert.equal(result.after?.class, "PackedScene");
  }
});
