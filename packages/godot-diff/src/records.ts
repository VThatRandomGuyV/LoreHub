/**
 * Stored change records for godot-diff (docs/design/replay-findings-bulk-plan.md, section 7.1;
 * processor version 7). One record per change, built where the change is made, from the exact
 * data the comparison used, never from its display text.
 *
 * Section ids (the grammar report-store checks), each the identity the comparison matched on,
 * on the current side:
 * - `file`, `resource`: the file header, the `[resource]` section;
 * - `node:<path>`: a node by its path from the scene root (`.` is the root);
 * - `ext:uid:<uid>` / `ext:path:<path>`: an external resource by what it was matched on;
 * - `sub:<id>`: a sub-resource by its local id in the current version;
 * - `conn:<JSON [from, signal, to, method]>`: a connection.
 * A removed entity has no id (its row stands alone), and neither has anything over the id limit.
 *
 * Values are exact when they hold no resource reference (references show what they resolve to,
 * which is display) and render uncut: Godot's own text form of a value is injective.
 */
import type { ChangeRecord, RecordSegment, RecordValue } from "@lorehub/core";
import type { Value } from "./parse.ts";
import { cutPair, hasReference, MAX_COMPARED_TEXT, refId, render, renderBounded, type Side } from "./values.ts";

const RECORD_TEXT = 200;
const MAX_ID = 1024;
const FIELD_SEGMENTS = 16;
const FIELD_TOTAL = 1024;

/** A segment; the id is left out (and the segment marked cut) when it is over the limit. */
export function segment(id: string | undefined, label: string): RecordSegment {
  const shownLabel = label.length > RECORD_TEXT ? `${label.slice(0, RECORD_TEXT - 1)}…` : label;
  const s: RecordSegment = { label: shownLabel };
  const tooLong = id !== undefined && (id.length > MAX_ID || /[\u0000-\u001f\u007f-\u009f]/.test(id));
  if (id !== undefined && !tooLong) s.id = id;
  if (tooLong || shownLabel !== label || label.endsWith("…")) s.cut = true;
  return s;
}

export const labelSection = (label: string): RecordSegment[] => [segment(undefined, label)];

/** A record's field from exact path segments, bounded; `fieldCut` when anything was shortened. */
export function fieldOf(segs: readonly string[]): Pick<ChangeRecord, "field" | "fieldCut"> {
  let cutAny = segs.length > FIELD_SEGMENTS;
  const out: string[] = [];
  let total = 0;
  for (const s of segs.slice(0, FIELD_SEGMENTS)) {
    let t = s;
    if (t.length > RECORD_TEXT) { t = `${t.slice(0, RECORD_TEXT - 1)}…`; cutAny = true; }
    if (total + t.length > FIELD_TOTAL) { cutAny = true; break; }
    total += t.length;
    out.push(t);
  }
  return { field: out, ...(cutAny && { fieldCut: true as const }) };
}

/** Display-only text (never exact). */
export function shownValue(text: string): RecordValue {
  return text.length > RECORD_TEXT || text.endsWith("…")
    ? { type: "other", text: text.length > RECORD_TEXT ? `${text.slice(0, RECORD_TEXT - 1)}…` : text, cut: true }
    : { type: "other", text };
}

const VECTORS = /^Vector[234]i?$/;
const PACKED = /^Packed[A-Za-z0-9]*Array$/;

function typeOf(v: Value): RecordValue["type"] {
  if (refId(v, "ExtResource") !== undefined || refId(v, "SubResource") !== undefined) return "ref";
  switch (v.t) {
    case "num": return /^-?[0-9]+$/.test(v.text) ? "int" : "float";
    case "str": return "string";
    case "id": return v.name === "true" || v.name === "false" ? "bool" : "other";
    case "arr": return "list";
    case "dict": return "map";
    case "pair": return "other";
    case "call":
      if (VECTORS.test(v.name)) return "vector";
      if (v.name === "Color") return "color";
      if (v.name === "PackedByteArray") return "bytes";
      return PACKED.test(v.name) ? "list" : "other";
  }
}

/** A value as the change shows it (render with the side's labels), typed; exact as documented above. */
export function godotValue(v: Value, side: Side): RecordValue {
  const type = typeOf(v);
  // Cut (F169) is what render reports, never inferred from the length: render may back up over a
  // surrogate pair, so a cut text can be shorter than the limit. A limit of RECORD_TEXT − 1 keeps
  // the text with its "…" within RECORD_TEXT.
  const { text, cut } = renderBounded(v, side, RECORD_TEXT - 1);
  if (cut) return { type, text, cut: true };
  return hasReference(v) ? { type, text } : { type, text, exact: true };
}

/**
 * A changed value's two sides, as the change and its record show them. Values too long to show
 * whole are cut around their first difference (cutPair), never both before it (#73), as long as
 * the file's `compared` has any of MAX_COMPARED_TOTAL left.
 */
export function changedValue(a: Value, sideA: Side, b: Value, sideB: Side, compared: { left: number }): { before: string; after: string; values: { before: RecordValue; after: RecordValue } } {
  const x = godotValue(a, sideA), y = godotValue(b, sideB);
  const whole = (v: Value, side: Side) => {
    const text = render(v, side, MAX_COMPARED_TEXT);
    compared.left -= text.length;
    return text;
  };
  const pair = (x.cut || y.cut) && compared.left > 0 ? cutPair(whole(a, sideA), whole(b, sideB), RECORD_TEXT - 1) : undefined;
  if (!pair) return { before: render(a, sideA), after: render(b, sideB), values: { before: x, after: y } };
  const [before, after] = pair;
  return { before, after, values: { before: { type: x.type, text: before, cut: true }, after: { type: y.type, text: after, cut: true } } };
}

/** A text the source wrote as it is (a name, a type, a uid): exact unless over the limit. */
export function textValue(text: string): RecordValue {
  return text.length > RECORD_TEXT ? { type: "string", text: `${text.slice(0, RECORD_TEXT - 1)}…`, cut: true } : { type: "string", text, exact: true };
}
