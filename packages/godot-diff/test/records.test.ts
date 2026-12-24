// Processor version 7 (docs/design/replay-findings-bulk-plan.md, sections 6 and 7.1): typed
// limitations and change records, value by value, on editor-saved pairs and derived inputs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ChangeRecord, HandlerOutput } from "@lorehub/core";
import { diffBytes, godotHandler, MAX_CHANGES } from "../src/index.ts";

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);
const run = async (a: Uint8Array, b: Uint8Array) => (await godotHandler.diff(a, b, "x.tscn")) as HandlerOutput & { records: ChangeRecord[] };
const pair = (a: string, b: string) => run(fixture(a), fixture(b));

test("records: node properties by node path, sub-resources by id, connections by their identity", async () => {
  const o = await pair("godot-4.6.3/main-04-reorder.tscn", "godot-4.6.3/main-05-props-signal.tscn");
  assert.deepEqual(o.records, [
    { op: "removed", kind: "group", section: [{ label: "Player", id: "node:Player" }], field: ["@groups"], before: { type: "string", text: "\"savable\"", exact: true } },
    {
      op: "changed", kind: "node", section: [{ label: "Player", id: "node:Player" }], field: ["position"],
      before: { type: "vector", text: "Vector2(64, 32)", exact: true }, after: { type: "vector", text: "Vector2(80, 32)", exact: true },
    },
    {
      op: "changed", kind: "node", section: [{ label: "Enemy", id: "node:Enemy" }], field: ["position"],
      before: { type: "vector", text: "Vector2(200, 40)", exact: true }, after: { type: "vector", text: "Vector2(220, 40)", exact: true },
    },
    {
      op: "changed", kind: "sub_resource", section: [{ label: "sub-resource RectangleShape2D (Player/Shape.shape)", id: "sub:RectangleShape2D_7mycd" }], field: ["size"],
      before: { type: "vector", text: "Vector2(16, 24)", exact: true }, after: { type: "vector", text: "Vector2(20, 24)", exact: true },
    },
    {
      op: "changed", kind: "connection", section: [{ label: "connection Timer.timeout → Main._on_timer_timeout", id: "conn:[\"Timer\",\"timeout\",\".\",\"_on_timer_timeout\"]" }],
      field: ["@flags"], after: { type: "int", text: "6", exact: true },
    },
    {
      op: "changed", kind: "connection", section: [{ label: "connection Timer.timeout → Main._on_timer_timeout", id: "conn:[\"Timer\",\"timeout\",\".\",\"_on_timer_timeout\"]" }],
      field: ["@binds"], before: { type: "list", text: "[1]", exact: true }, after: { type: "list", text: "[2]", exact: true },
    },
  ]);
  assert.equal(o.limitations, undefined, "ok: no limitations");
  assert.equal("limitations" in (o.result as object) || "records" in (o.result as object), false, "both are passed beside the result, not in it");
});

test("records: a move is the node's parent, display only; a value not stored on one side is absent", async () => {
  const o = await pair("godot-4.6.3/main-02-rename.tscn", "godot-4.6.3/main-03-reparent.tscn");
  assert.deepEqual(o.records, [
    { op: "moved", kind: "node", section: [{ label: "Sprite", id: "node:Sprite" }], field: ["@parent"], before: { type: "other", text: "Player" }, after: { type: "other", text: "Main" } },
    { op: "changed", kind: "node", section: [{ label: "Sprite", id: "node:Sprite" }], field: ["position"], after: { type: "vector", text: "Vector2(64, 32)", exact: true } },
  ]);
});

test("records: a value holding a resource reference is never exact; a long value is cut", async () => {
  const scene = (shape: string, label: string) => text(`[gd_scene format=3]\n\n[sub_resource type="RectangleShape2D" id="A"]\nsize = Vector2(1, 1)\n\n[sub_resource type="CircleShape2D" id="B"]\nradius = 2.0\n\n`
    + `[node name="Root" type="Node2D" unique_id=1]\nshape = SubResource("${shape}")\ntext = "${label}"\n`);
  const o = await run(scene("A", "x"), scene("B", "y".repeat(300)));
  const shape = o.records.find(r => r.field?.[0] === "shape")!;
  assert.deepEqual([shape.before, shape.after], [{ type: "ref", text: "SubResource(\"A\")" }, { type: "ref", text: "SubResource(\"B\")" }]);
  const label = o.records.find(r => r.field?.[0] === "text")!;
  assert.deepEqual([label.after?.type, label.after?.exact, label.after?.cut, label.after?.text.length], ["string", undefined, true, 200]);
});

test("records: one per change, op and kind equal, summary line i is change i's text, on every editor pair", async () => {
  const steps = ["main-01", "main-02-rename", "main-03-reparent", "main-04-reorder", "main-05-props-signal", "main-06-add-instance", "main-07-boss-override"];
  const pairs = steps.slice(1).map((s, i) => [`godot-4.6.3/${steps[i]}.tscn`, `godot-4.6.3/${s}.tscn`]);
  pairs.push(["godot-4.6.3/stats-01.tres", "godot-4.6.3/stats-02-edit.tres"]);
  for (const [a, b] of pairs) {
    const o = await pair(a!, b!);
    const changes = (o.result as { changes: { op: string; kind: string; text: string }[] }).changes;
    assert.equal(o.records.length, changes.length, b);
    changes.forEach((c, j) => {
      assert.deepEqual([o.records[j]!.op, o.records[j]!.kind, o.summary[j]], [c.op, c.kind, c.text]);
      for (const s of o.records[j]!.section) if (s.id !== undefined) assert.match(s.id, /^(?:file|resource|(?:node|sub|ext:uid|ext:path|conn):[\s\S]+)$/);
    });
  }
});

test("limitations: a code for each partial reason, counted as the reason counts", () => {
  const dup = diffBytes(fixture("godot-4.6.3/main-01.tscn"), fixture("derived/main-duplicate-ids.tscn"));
  assert.deepEqual([dup.status, dup.limitations], ["partial", [{ code: "duplicate_identity", count: 2 }, { code: "identity_unresolved", count: 2 }]],
    "2 nodes share a unique_id; 2 unmatched nodes not claimed added or removed");

  const node = (i: number, v: number) => `[node name="N${i}" type="Node" parent="." unique_id=${i + 2}]\nvalue = ${v}\n\n`;
  const head = "[gd_scene format=3]\n\n[node name=\"Root\" type=\"Node\" unique_id=1]\n\n";
  const nodes = (v: number) => Array.from({ length: 10 }, (_, i) => node(i, v + i)).join("");
  const cut = diffBytes(text(head + nodes(0)), text(head + nodes(10)), 3);
  assert.deepEqual([cut.status, cut.limitations], ["partial", [{ code: "changes_truncated", count: 7 }]]);
  assert.ok(MAX_CHANGES > 3);

  const resource = (body: string) => text(`[gd_resource type="Resource" format=3]\n\n[resource]\n${body}\n`);
  const dangling = diffBytes(resource(`d = {ExtResource("1_a"): 1}`), resource(`d = {ExtResource("1_a"): 1}\n`));
  assert.equal(dangling.status, "partial");
  assert.ok(dangling.limitations!.some(l => l.code === "compared_as_whole"), "unresolved dictionary keys: compared as different values");

  const ok = diffBytes(fixture("godot-4.6.3/main-04-reorder.tscn"), fixture("godot-4.6.3/main-05-props-signal.tscn"));
  assert.deepEqual([ok.status, ok.limitations], ["ok", undefined]);
});

test("tiles: a cell change is a record on the layer's tile_map_data, by cell; data not decoded is tile_data_not_decoded", async () => {
  const bytes = (cells: number[][], format = 0) => {
    const b = Buffer.alloc(2 + cells.length * 12);
    b.writeUInt16LE(format, 0);
    cells.forEach((c, i) => c.forEach((v, j) => b.writeInt16LE(v, 2 + i * 12 + j * 2)));
    return `PackedByteArray("${b.toString("base64")}")`;
  };
  const scene = (data: string) => text(`[gd_scene format=4 uid="uid://abc"]\n\n[node name="Root" type="Node2D"]\n\n[node name="Ground" type="TileMapLayer" parent="."]\ntile_map_data = ${data}\n`);
  const cells = [[0, 0, 0, 1, 1, 0], [1, 0, 0, 2, 1, 0]];
  const o = await run(scene(bytes(cells)), scene(bytes([cells[0]!, [1, 0, 0, 3, 1, 0]])));
  const cell = o.records.find(r => r.field?.length === 2);
  assert.deepEqual([o.records.length, cell?.section, cell?.field], [o.summary.filter(l => !l.startsWith("Partial")).length, [{ label: "Ground", id: "node:Ground" }], ["tile_map_data", "(1, 0)"]]);

  const failed = diffBytes(scene(bytes(cells)), scene(bytes(cells, 1)));
  assert.deepEqual([failed.status, failed.limitations], ["partial", [{ code: "tile_data_not_decoded", count: 1 }]]);
});

test("F169: cut is tracked, never inferred from length: a cut value is never exact", async () => {
  const resource = (s: string) => text(`[gd_resource type="Resource" format=3]\n\n[resource]\nv = "${s}"\n`);
  const recordOf = async (a: string, b: string) => {
    const o = await run(resource(a), resource(b));
    assert.equal(o.records.length, 1);
    return o.records[0]!;
  };
  // Rendered: the quote, then the string. A surrogate pair straddling the cut point makes the cut
  // back up one character, so the cut text is one character shorter than an ordinary cut.
  for (const head of [197, 198, 199]) {
    const r = await recordOf(`x${"a".repeat(head - 1)}😀z`, `y${"a".repeat(head - 1)}😀z`);
    assert.deepEqual([r.before!.cut, r.before!.exact, r.after!.cut, r.after!.exact], [true, undefined, true, undefined], `${head}`);
    assert.ok(r.before!.text.length <= 200 && r.before!.text.endsWith("…"), `${head}`);
  }
  // Values equal up to where they used to be cut are cut around their difference (#73), and are not exact either.
  for (const head of [197, 198, 199]) {
    const r = await recordOf(`${"a".repeat(head)}😀x`, `${"a".repeat(head)}😀y`);
    assert.deepEqual([r.before, r.after].map(v => [v!.cut, v!.exact, v!.text.slice(-4)]), [[true, undefined, "😀x\""], [true, undefined, "😀y\""]], `${head}`);
  }
  const plain = await recordOf(`${"b".repeat(300)}1`, `${"b".repeat(300)}2`);
  assert.deepEqual([plain.before, plain.after], ["1", "2"].map(x => ({ type: "string", text: `…${"b".repeat(60)}${x}"`, cut: true })));
  // The longest value kept whole (quotes included: 199 characters) is exact; one more is cut.
  const whole = await recordOf("c".repeat(197), "d".repeat(197));
  assert.deepEqual([whole.before!.exact, whole.before!.cut, whole.before!.text.length], [true, undefined, 199]);
  const over = await recordOf("c".repeat(198), "d".repeat(198));
  assert.deepEqual([over.before!.exact, over.before!.cut], [undefined, true]);
  // A whole value that ends with a surrogate pair stays exact.
  const pair = await recordOf(`${"e".repeat(195)}😀`, `${"f".repeat(195)}😀`);
  assert.deepEqual([pair.before!.exact, pair.before!.text], [true, `"${"e".repeat(195)}😀"`]);
});
