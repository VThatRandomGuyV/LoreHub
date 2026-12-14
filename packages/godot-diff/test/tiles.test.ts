// G1.5 PR 1: TileMapLayer.tile_map_data decoded into cells (src/tiles.ts). Expected data is
// independent of the decoder: hand-written cell lists for synthetic arrays, and for the
// engine-saved fixtures the cells the engine itself read back from each saved file
// (fixtures/tiles/*/*.cells.json, written by the generator's "tiles" plan).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decodeTiles, diffBytes, diffTiles, formatText, readDocument, type Cell, type TileDecode, type Value } from "../src/index.ts";

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/tiles/${name}`, import.meta.url)));
const VERSIONS = ["godot-4.4", "godot-4.6.3"];
const STEPS = ["30-editor-save", "32-paint", "33-clear-deco", "34-fill"];

type Row = [number, number, number, number, number, number];
/** Little-endian bytes of format 0 and the given cells ([x, y, source, atlas x, atlas y, alternative]). */
function bytes(cells: Row[], format = 0): Buffer {
  const b = Buffer.alloc(2 + cells.length * 12);
  b.writeUInt16LE(format, 0);
  cells.forEach((c, i) => c.forEach((v, j) => b.writeInt16LE(v, 2 + i * 12 + j * 2)));
  return b;
}
const packed = (b: Uint8Array | string): Value => ({ t: "call", name: "PackedByteArray", args: [{ t: "str", v: typeof b === "string" ? b : Buffer.from(b).toString("base64"), p: "" }] });
const row = (c: Cell): Row => [c.x, c.y, c.source, c.atlasX, c.atlasY, c.alternative];
/** Every cell of a decoded side, in y-then-x order (as added rows against an empty layer). */
function cellsOf(d: TileDecode): Row[] {
  assert.ok(d.ok, d.ok ? "" : d.cause);
  const empty = decodeTiles({ t: "call", name: "PackedByteArray", args: [] });
  assert.ok(empty.ok);
  return diffTiles(empty.cells, d.cells, Infinity).rows.map(r => row((r as { after: Cell }).after));
}
const cause = (v: Value) => {
  const d = decodeTiles(v);
  return d.ok ? "ok" : d.cause;
};

test("engine-saved fixtures (4.4, 4.6.3): every layer decodes to exactly the cells the engine read back", () => {
  for (const version of VERSIONS) {
    for (const step of STEPS) {
      const record = JSON.parse(fixture(`${version}/level-${step}.cells.json`).toString("utf8")) as { layers: Record<string, Row[]> };
      const doc = readDocument(fixture(`${version}/level-${step}.tscn`));
      for (const [path, expected] of Object.entries(record.layers)) {
        const node = doc.nodes.find(n => n.path === path)!;
        const prop = node.props.find(p => p.key === "tile_map_data");
        // Godot does not store an empty layer's data (4.4 after clear()); 4.6.3 stores an erased cell as -1.
        if (!prop) {
          assert.deepEqual(expected, [], `${version} ${step} ${path}: not stored, so the engine has no cells`);
          continue;
        }
        assert.deepEqual(cellsOf(decodeTiles(prop.value)), expected, `${version} ${step} ${path}`);
      }
    }
  }
});

const PAINT = [
  "node Ground: tile_map_data cells 2 added, 1 removed, 2 changed (6 cells → 7 cells; changed area (-5, -5)–(2, 2))",
  "node Ground: cell (-5, -5) added: source 3, atlas (1, 0), alternative 0",
  "node Ground: cell (0, 0) source 0, atlas (1, 1), alternative 0 → source 0, atlas (2, 2), alternative 0",
  "node Ground: cell (1, 0) removed (was source 0, atlas (2, 1), alternative 0)",
  "node Ground: cell (2, 0) added: source 0, atlas (3, 1), alternative 0",
  "node Ground: cell (-1, 2) source 1, atlas (0, 0), alternative 2 → source 2, atlas (0, 0), alternative 1",
];

test("engine-saved fixtures: the paint, clear and fill edits read as cell changes (hand-written expectations)", () => {
  for (const version of VERSIONS) {
    const diff = (a: string, b: string) => diffBytes(fixture(`${version}/level-${a}.tscn`), fixture(`${version}/level-${b}.tscn`));
    const paint = diff("30-editor-save", "32-paint");
    assert.equal(paint.status, "ok", version);
    assert.deepEqual(formatText(paint), PAINT, version);

    const clear = formatText(diff("32-paint", "33-clear-deco"));
    // 4.4 drops the property; 4.6.3 stores the erased cell with source -1, which is no cell, and
    // also wrote Ground's unchanged cells in another order.
    assert.deepEqual(clear, version === "godot-4.4"
      ? ["node Deco: tile_map_data 1 cell in (2, 2)–(2, 2) → (not stored)"]
      : [
        "node Ground: tile_map_data re-serialized, no cell changes (7 cells)",
        "node Deco: tile_map_data cells 1 removed (1 cell → 0 cells; changed area (2, 2)–(2, 2))",
        "node Deco: cell (2, 2) removed (was source 0, atlas (0, 0), alternative 0)",
      ], version);

    const fill = diff("33-clear-deco", "34-fill");
    const lines = formatText(fill);
    assert.equal(fill.status, "ok", version);
    // 4.6.3 flushed the erased Deco cell by this save and stopped storing the property; an
    // absent property is not taken to be empty, so that is stated, not dropped.
    assert.equal(lines.length, version === "godot-4.4" ? 51 : 52, version);
    if (version === "godot-4.6.3") assert.equal(lines[51], "node Deco: tile_map_data 0 cells → (not stored)");
    assert.equal(lines[0], "node Ground: tile_map_data cells 60 added (7 cells → 67 cells; changed area (-4, 10)–(5, 15); 50 of 60 listed)", version);
    assert.equal(lines[1], "node Ground: cell (-4, 10) added: source 0, atlas (0, 2), alternative 0", version);
    assert.equal(lines[50], "node Ground: cell (5, 14) added: source 0, atlas (1, 2), alternative 0", version);
  }
});

test("synthetic: empty, negative and extreme coordinates, signed fields, the compat form", () => {
  assert.deepEqual(cellsOf(decodeTiles({ t: "call", name: "PackedByteArray", args: [] })), []);
  assert.deepEqual(cellsOf(decodeTiles(packed(bytes([])))), [], "format only: no cells");
  const cells: Row[] = [[32767, 32767, 0, 0, 0, 0], [-32768, -32768, 1, 2, 3, 4], [-1, 0, 32767, -32768, -2, 7], [0, -1, 9, 9, 9, 9]];
  assert.deepEqual(cellsOf(decodeTiles(packed(bytes(cells)))), [
    [-32768, -32768, 1, 2, 3, 4], [0, -1, 9, 9, 9, 9], [-1, 0, 32767, -32768, -2, 7], [32767, 32767, 0, 0, 0, 0],
  ]);
  // A source of 0xffff (-1, INVALID_SOURCE) is an empty cell.
  assert.deepEqual(cellsOf(decodeTiles(packed(bytes([[5, 5, -1, -1, -1, -1], [6, 5, 0, 1, 1, 0]])))), [[6, 5, 0, 1, 1, 0]]);
  // PackedByteArray(0, 0, 1, 0, ...): the form Godot writes in compat mode.
  const compat: Value = { t: "call", name: "PackedByteArray", args: [...bytes([[1, 2, 3, 4, 5, 6]])].map(n => ({ t: "num", text: String(n) })) };
  assert.deepEqual(cellsOf(decodeTiles(compat)), [[1, 2, 3, 4, 5, 6]]);
});

test("synthetic: each failure cause, and the cell cap checked before decoding", () => {
  assert.equal(cause(packed(bytes([[0, 0, 0, 0, 0, 0]], 1))), "format 1");
  assert.equal(cause(packed(Buffer.from([0]))), "bad length 1");
  assert.equal(cause(packed(Buffer.concat([bytes([[0, 0, 0, 0, 0, 0]]), Buffer.from([0])]))), "bad length 15");
  assert.equal(cause(packed(bytes([[3, 4, 0, 0, 0, 0], [1, 1, 0, 0, 0, 0], [3, 4, 1, 0, 0, 0]]))), "duplicate cell");
  assert.equal(cause({ t: "call", name: "PackedInt32Array", args: [] }), "not a byte array");
  assert.equal(cause({ t: "str", v: "AAAA", p: "" }), "not a byte array");
  assert.equal(cause({ t: "call", name: "PackedByteArray", args: [{ t: "str", v: "AAAA", p: "&" }] }), "not a byte array");
  assert.equal(cause(packed("AAB=")), "not a byte array", "unused bits set: not canonical");
  assert.equal(cause(packed("AA A")), "not a byte array");
  assert.equal(cause({ t: "call", name: "PackedByteArray", args: [{ t: "num", text: "256" }] }), "not a byte array");
  assert.equal(cause({ t: "call", name: "PackedByteArray", args: [{ t: "num", text: "-1" }] }), "not a byte array");
  // One cell over the cap: 2 + 12 * 1,048,577 bytes, base64 length only (all zeros, never decoded).
  const over = 2 + 12 * 1_048_577;
  const b64 = "A".repeat(Math.ceil(over / 3) * 4 - 1) + "=";
  const started = performance.now();
  assert.equal(cause(packed(b64)), "over 1048576 cells");
  assert.ok(performance.now() - started < 1000);
});

const scene = (data: string | null, type = "TileMapLayer") => new TextEncoder().encode(
  `[gd_scene format=4 uid="uid://abc"]\n\n[node name="Root" type="Node2D"]\n\n[node name="Ground" type="${type}" parent="."]\n${data === null ? "" : `tile_map_data = ${data}\n`}visible = true\n`);
const pba = (cells: Row[], format = 0) => `PackedByteArray("${bytes(cells, format).toString("base64")}")`;

test("in a scene: re-serialized only, one side not stored, a failure, and nodes that are not TileMapLayers", () => {
  const a: Row[] = [[0, 0, 0, 1, 1, 0], [1, 0, 0, 2, 1, 0]];
  assert.deepEqual(formatText(diffBytes(scene(pba(a)), scene(pba([a[1], a[0]])))), ["node Ground: tile_map_data re-serialized, no cell changes (2 cells)"]);
  assert.deepEqual(formatText(diffBytes(scene(null), scene(pba(a)))), ["node Ground: tile_map_data (not stored) → 2 cells in (0, 0)–(1, 0)"]);

  const failed = diffBytes(scene(pba(a)), scene(pba(a, 1)));
  assert.equal(failed.status, "partial");
  assert.deepEqual(failed.partialReasons, ["tile data not decoded: Ground (format 1)"]);
  assert.ok(failed.warnings.includes("tile data not decoded: Ground (format 1)"));
  assert.deepEqual(formatText(failed), [
    "node Ground: tile_map_data 26 bytes → 26 bytes (not decoded)",
    "Partial comparison: tile data not decoded: Ground (format 1) (see warnings)",
  ]);
  // A node not declared a TileMapLayer on both sides keeps the whole value, as before.
  const other = formatText(diffBytes(scene(pba(a), "Node2D"), scene(pba([a[0]]), "Node2D")));
  assert.equal(other.length, 1);
  assert.match(other[0], /^node Ground: tile_map_data PackedByteArray\("/);
});

test("F166: under the per-file change limit, the summary says how many cell rows are listed, and the rest are omitted", () => {
  // 60 added cells: the layer would list 50. Room for 10 changes: the summary and 9 rows; the
  // other 41 rows are counted as omitted (the 10 past the layer's own cap are not).
  const fill: Row[] = Array.from({ length: 60 }, (_, i) => [i % 10, Math.floor(i / 10), 0, 1, 0, 0]);
  const r = diffBytes(scene(pba([])), scene(pba(fill)), 10);
  assert.equal(r.status, "partial");
  assert.equal(r.changes.length, 10);
  assert.equal(r.changes[0].text, "node Ground: tile_map_data cells 60 added (0 cells → 60 cells; changed area (0, 0)–(9, 5); 9 of 60 listed)");
  assert.deepEqual(r.changes.slice(1).map(c => c.text), Array.from({ length: 9 }, (_, i) => `node Ground: cell (${i}, 0) added: source 0, atlas (1, 0), alternative 0`));
  assert.equal(r.omittedChanges, 41);
  assert.deepEqual(r.partialReasons, ["41 more changes were found than are kept (limit 10)"]);
  // Room for the summary only: no row listed, all 50 omitted.
  const one = diffBytes(scene(pba([])), scene(pba(fill)), 1);
  assert.deepEqual(one.changes.map(c => c.text), ["node Ground: tile_map_data cells 60 added (0 cells → 60 cells; changed area (0, 0)–(9, 5); 0 of 60 listed)"]);
  assert.equal(one.omittedChanges, 50);
  // Exactly enough room: no "listed" note and nothing omitted.
  const exact = diffBytes(scene(pba([])), scene(pba(fill.slice(0, 4))), 5);
  assert.deepEqual([exact.status, exact.changes.length, exact.omittedChanges ?? 0], ["ok", 5, 0]);
  assert.equal(exact.changes[0].text, "node Ground: tile_map_data cells 4 added (0 cells → 4 cells; changed area (0, 0)–(3, 0))");
});

test("F168: tile failure reasons are bounded, with one more reason counting the other layers", () => {
  const layers = (n: number, format: number, y: number) => new TextEncoder().encode(`[gd_scene format=4 uid="uid://abc"]\n\n[node name="Root" type="Node2D"]\n` +
    Array.from({ length: n }, (_, i) => `\n[node name="L${i}" type="TileMapLayer" parent="."]\ntile_map_data = ${pba([[i, y, 0, 0, 0, 0]], format)}\n`).join(""));
  // 15 layers failing with the same cause on both sides: one reason per layer, 10 listed.
  const r = diffBytes(layers(15, 1, 0), layers(15, 1, 1));
  assert.equal(r.status, "partial");
  const expected = [...Array.from({ length: 10 }, (_, i) => `tile data not decoded: L${i} (format 1)`), "tile data not decoded: 5 more layers (not listed)"];
  assert.deepEqual(r.partialReasons, expected);
  for (const reason of expected) assert.ok(r.warnings.includes(reason), reason);
  assert.equal(r.changes.length, 15); // one "not decoded" line per layer, as before
  assert.ok(r.changes.every(c => c.text.endsWith("tile_map_data 14 bytes → 14 bytes (not decoded)")), r.changes[0].text);
  // Different causes on the two sides: a reason for each; a layer past the bound is counted once.
  const two = diffBytes(layers(7, 1, 0), layers(7, 2, 0));
  assert.deepEqual(two.partialReasons, [
    ...Array.from({ length: 5 }, (_, i) => [`tile data not decoded: L${i} (format 1)`, `tile data not decoded: L${i} (format 2)`]).flat(),
    "tile data not decoded: 2 more layers (not listed)",
  ]);
  // Under the bound, every layer is listed and there is no count.
  const few = diffBytes(layers(3, 1, 0), layers(3, 1, 1));
  assert.deepEqual(few.partialReasons, [0, 1, 2].map(i => `tile data not decoded: L${i} (format 1)`));
});

test("F168: layers whose display labels are cut to the same text are still told apart", () => {
  // Two layers under one parent whose name is longer than a label: both paths are cut to the same
  // label, but they are different layers, so each gets its reason.
  const long = "P".repeat(300);
  const twoLayers = (format: number, y: number) => new TextEncoder().encode(`[gd_scene format=4 uid="uid://abc"]\n\n[node name="Root" type="Node2D"]\n\n[node name="${long}" type="Node2D" parent="."]\n` +
    ["A", "B"].map(n => `\n[node name="${n}" type="TileMapLayer" parent="${long}"]\ntile_map_data = ${pba([[0, y, 0, 0, 0, 0]], format)}\n`).join(""));
  const r = diffBytes(twoLayers(1, 0), twoLayers(1, 1));
  assert.equal(r.status, "partial");
  assert.equal(r.changes.length, 2);
  assert.equal(r.changes[0].target, r.changes[1].target, "the two layers' labels are cut to the same text");
  const reasons = r.partialReasons ?? [];
  assert.equal(reasons.length, 2);
  assert.equal(reasons[0], reasons[1]);
  assert.match(reasons[0], /^tile data not decoded: .*… \(format 1\)$/);
  assert.equal(r.warnings.filter(w => w === reasons[0]).length, 2);
});
