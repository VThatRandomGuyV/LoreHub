/**
 * `TileMapLayer.tile_map_data`: the cells a layer stores, decoded from its PackedByteArray
 * (G1.5 PR 1; docs/godot-diff.md, "Tile map layers").
 *
 * Pinned to the engine source, identical at 4.3-stable (77dcf97), 4.4-stable (4c311cb) and
 * 4.6-stable (89cea14): `TileMapLayer::get_tile_map_data_as_array` and
 * `set_tile_map_data_from_array` in scene/2d/tile_map_layer.cpp, `TileMapLayerDataFormat` in
 * tile_map_layer.h, `encode_uint16` in core/io/marshalls.h (little-endian).
 *
 * - An empty layer is an empty array.
 * - Otherwise: a uint16 format (only 0, `TILE_MAP_LAYER_DATA_FORMAT_0`, exists), then 12-byte
 *   cells: x, y, source id, atlas x, atlas y, alternative, each 16 bits.
 * - The engine holds the last four as `int16_t` (`TileMapCell` in scene/resources/2d/tile_set.h,
 *   the same at the three tags) and writes their bit patterns with `encode_uint16`; loading puts
 *   them back into `int16_t`. So they are read as signed here, as the engine reads them: a
 *   stored 40000 is source -25536 (verified on engine-saved fixtures). Coordinates are int16.
 * - Cells are written in HashMap iteration order, so the order carries no meaning.
 * - A cell whose source is -1 (`TileSet::INVALID_SOURCE`) is empty: `get_used_cells` skips it.
 *
 * The text form (core/variant/variant_parser.cpp, `_parse_byte_array` and the PACKED_BYTE_ARRAY
 * writer) is `PackedByteArray("<base64>")` (text format 4), `PackedByteArray(1, 2, ...)` (the
 * compat form) or `PackedByteArray()`. Only canonical forms are decoded: padded base64 that
 * re-encodes to the same text, and plain decimal bytes 0–255. Anything else is "not a byte array".
 *
 * Validation is stricter than the engine's loader, never looser: the engine skips a bad format
 * or truncated data with an error, and lets a repeated coordinate overwrite the earlier cell;
 * here each of those makes the value undecoded, so no cell is ever invented or dropped.
 */
import type { Value } from "./parse.ts";

/** The most cells decoded per side. */
export const MAX_TILE_CELLS = 1_048_576;
/** Cell rows listed per layer; the rest are counted in the summary line. */
export const MAX_TILE_ROWS = 50;
/** `tile data not decoded` reasons listed per file; one more reason counts the rest (F168). */
export const MAX_TILE_REASONS = 10;

const CELL_BYTES = 12;

/** One side's cells: `keys` sorted by y then x (each `key * 2^20 + index`), `bytes` the raw array. */
export interface TileCells {
  readonly count: number;
  /** Sorted cell keys with their index: key = (y + 32768) * 65536 + (x + 32768). */
  readonly order: Float64Array;
  readonly bytes: Uint8Array;
  /** Byte length of the array (for the not-decoded line). */
  readonly length: number;
}

export type TileDecode = { ok: true; cells: TileCells } | { ok: false; cause: string; length?: number };

export interface Cell {
  x: number;
  y: number;
  source: number;
  atlasX: number;
  atlasY: number;
  alternative: number;
}

const INDEX_SPAN = 2 ** 20; // > MAX_TILE_CELLS, so key * INDEX_SPAN + index is exact in a double

/** Padded base64 shape, checked in one linear pass (a regular expression overflows its stack on megabytes). */
function isBase64(s: string): boolean {
  if (s.length % 4 !== 0) return false;
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  for (let i = 0; i < s.length - pad; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47)) return false;
  }
  return true;
}
const BYTE = /^(?:0|[1-9][0-9]{0,2})$/;

/** The bytes of a PackedByteArray value, or a cause. Its length is checked before decoding base64. */
function byteArray(v: Value): { bytes: Uint8Array } | { cause: string; length?: number } {
  if (v.t !== "call" || v.name !== "PackedByteArray" || v.typeArgs) return { cause: "not a byte array" };
  if (v.args.length === 0) return { bytes: new Uint8Array(0) };
  const first = v.args[0];
  if (first.t === "str") {
    const s = first.v;
    if (v.args.length !== 1 || first.p !== "" || s.length % 4 !== 0) return { cause: "not a byte array" };
    const length = (s.length / 4) * 3 - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
    if (length >= 2 && (length - 2) / CELL_BYTES > MAX_TILE_CELLS) return { cause: `over ${MAX_TILE_CELLS} cells`, length };
    if (!isBase64(s)) return { cause: "not a byte array" };
    const bytes = Buffer.from(s, "base64");
    // Canonical only: unused bits set in the last character would re-encode differently.
    if (bytes.length !== length || bytes.toString("base64") !== s) return { cause: "not a byte array" };
    return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
  }
  if (v.args.length >= 2 && (v.args.length - 2) / CELL_BYTES > MAX_TILE_CELLS) return { cause: `over ${MAX_TILE_CELLS} cells`, length: v.args.length };
  const bytes = new Uint8Array(v.args.length);
  for (let i = 0; i < v.args.length; i++) {
    const a = v.args[i];
    if (a.t !== "num" || !BYTE.test(a.text) || Number(a.text) > 255) return { cause: "not a byte array" };
    bytes[i] = Number(a.text);
  }
  return { bytes };
}

/** Decode and validate one side's `tile_map_data` value. */
export function decodeTiles(v: Value): TileDecode {
  const arr = byteArray(v);
  if ("cause" in arr) return { ok: false, cause: arr.cause, ...(arr.length !== undefined && { length: arr.length }) };
  const { bytes } = arr;
  const length = bytes.length;
  if (length === 0) return { ok: true, cells: { count: 0, order: new Float64Array(0), bytes, length } };
  if (length < 2 || (length - 2) % CELL_BYTES !== 0) return { ok: false, cause: `bad length ${length}`, length };
  const format = bytes[0] | (bytes[1] << 8);
  if (format !== 0) return { ok: false, cause: `format ${format}`, length };
  const count = (length - 2) / CELL_BYTES;
  if (count > MAX_TILE_CELLS) return { ok: false, cause: `over ${MAX_TILE_CELLS} cells`, length };
  const order = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const at = 2 + i * CELL_BYTES;
    // (int16 + 32768) is the uint16 with its top bit flipped.
    const x = (bytes[at] | (bytes[at + 1] << 8)) ^ 0x8000;
    const y = (bytes[at + 2] | (bytes[at + 3] << 8)) ^ 0x8000;
    order[i] = (y * 65536 + x) * INDEX_SPAN + i;
  }
  order.sort();
  for (let i = 1; i < count; i++) {
    if (Math.floor(order[i] / INDEX_SPAN) === Math.floor(order[i - 1] / INDEX_SPAN)) return { ok: false, cause: "duplicate cell", length };
  }
  // A record whose source is -1 (TileSet::INVALID_SOURCE) is an empty cell: the engine's
  // get_used_cells skips it. 4.6.3 saves one for a cell erased just before the save (seen on
  // the engine-saved fixtures); it is not a cell, so it is never reported.
  let used = 0;
  for (let s = 0; s < count; s++) {
    const index = order[s] % INDEX_SPAN, at = 2 + index * CELL_BYTES + 4;
    if ((bytes[at] | (bytes[at + 1] << 8)) !== 0xffff) order[used++] = order[s];
  }
  return { ok: true, cells: { count: used, order: used === count ? order : order.slice(0, used), bytes, length } };
}

function cellAt(c: TileCells, slot: number): Cell {
  const v = c.order[slot];
  const key = Math.floor(v / INDEX_SPAN), index = v - key * INDEX_SPAN;
  const at = 2 + index * CELL_BYTES, b = c.bytes;
  const s16 = (o: number) => ((b[at + o] | (b[at + o + 1] << 8)) << 16) >> 16;
  return { x: (key % 65536) - 32768, y: Math.floor(key / 65536) - 32768, source: s16(4), atlasX: s16(6), atlasY: s16(8), alternative: s16(10) };
}

const sameTile = (a: Cell, b: Cell) => a.source === b.source && a.atlasX === b.atlasX && a.atlasY === b.atlasY && a.alternative === b.alternative;

export type CellChange = { op: "added"; after: Cell } | { op: "removed"; before: Cell } | { op: "changed"; before: Cell; after: Cell };

export interface TileDiff {
  added: number;
  removed: number;
  changed: number;
  /** The first MAX_TILE_ROWS changes, by y then x. */
  rows: CellChange[];
  /** Bounding box of every changed cell (both sides' coordinates), when any changed. */
  box?: { minX: number; minY: number; maxX: number; maxY: number };
}

/** Cells compared by coordinate: one merge over both sides' sorted keys (linear after the sort). */
export function diffTiles(a: TileCells, b: TileCells, maxRows = MAX_TILE_ROWS): TileDiff {
  const out: TileDiff = { added: 0, removed: 0, changed: 0, rows: [] };
  const keyOf = (c: TileCells, slot: number) => Math.floor(c.order[slot] / INDEX_SPAN);
  const touch = (c: Cell) => {
    const box = (out.box ??= { minX: c.x, minY: c.y, maxX: c.x, maxY: c.y });
    box.minX = Math.min(box.minX, c.x); box.maxX = Math.max(box.maxX, c.x);
    box.minY = Math.min(box.minY, c.y); box.maxY = Math.max(box.maxY, c.y);
  };
  const row = (r: CellChange) => {
    if (out.rows.length < maxRows) out.rows.push(r);
  };
  let i = 0, j = 0;
  while (i < a.count || j < b.count) {
    const ka = i < a.count ? keyOf(a, i) : Infinity, kb = j < b.count ? keyOf(b, j) : Infinity;
    if (ka === kb) {
      const x = cellAt(a, i++), y = cellAt(b, j++);
      if (!sameTile(x, y)) {
        out.changed++;
        touch(y);
        row({ op: "changed", before: x, after: y });
      }
    } else if (ka < kb) {
      const x = cellAt(a, i++);
      out.removed++;
      touch(x);
      row({ op: "removed", before: x });
    } else {
      const y = cellAt(b, j++);
      out.added++;
      touch(y);
      row({ op: "added", after: y });
    }
  }
  return out;
}

/** The bounding box of all of one side's cells (sorted by y then x, so y is first and last). */
export function cellBox(c: TileCells): { minX: number; minY: number; maxX: number; maxY: number } | undefined {
  if (!c.count) return undefined;
  let minX = Infinity, maxX = -Infinity;
  for (let s = 0; s < c.count; s++) {
    const x = (Math.floor(c.order[s] / INDEX_SPAN) % 65536) - 32768;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
  }
  return { minX, maxX, minY: cellAt(c, 0).y, maxY: cellAt(c, c.count - 1).y };
}

export const showCell = (c: Cell) => `source ${c.source}, atlas (${c.atlasX}, ${c.atlasY}), alternative ${c.alternative}`;
export const showBox = (b: { minX: number; minY: number; maxX: number; maxY: number }) => `(${b.minX}, ${b.minY})–(${b.maxX}, ${b.maxY})`;
