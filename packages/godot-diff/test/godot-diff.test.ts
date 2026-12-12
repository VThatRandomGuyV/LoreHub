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

test("changes beyond the limit are counted, not kept, and the result is partial", () => {
  const nodes = (n: number) => Array.from({ length: n }, (_, i) => `[node name="N${i}" type="Node" parent="." unique_id=${i + 2}]\n`).join("\n");
  const head = "[gd_scene format=3]\n\n[node name=\"Root\" type=\"Node\" unique_id=1]\n\n";
  const r = diffBytes(text(head), text(head + nodes(MAX_CHANGES + 5)));
  assert.equal(r.status, "partial");
  assert.equal(r.changes.length, MAX_CHANGES);
  assert.equal(r.omittedChanges, 5);
});

// The handler, as the report pipeline calls it ------------------------------------------------

test("handler output follows the shared engine-handler contract", () => {
  assert.equal(godotHandler.id, "godot-diff");
  assert.ok(godotHandler.accepts("levels/Main.tscn") && godotHandler.accepts("data/Stats.TRES"));
  assert.ok(!godotHandler.accepts("enemy.scn") && !godotHandler.accepts("player.gd") && !godotHandler.accepts("project.godot"));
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
