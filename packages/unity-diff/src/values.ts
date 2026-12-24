/**
 * Values: equality, identity keys and display text.
 *
 * Equality is exact and structural (9.4): scalars by decoded text (style alone is no change,
 * numbers are never converted), mappings by key (order is not meaningful, repeated keys are
 * not compared), sequences in order, references by their (fileID, guid, type) texts. The only
 * exception is the evidence-backed zero sign of 9.4.2, applied by the caller at its declared
 * paths only.
 */
import { MAX_VALUE_TEXT } from "./limits.ts";
import type { Mapping, Node, Ref } from "./read.ts";

/**
 * An identity key from a tuple of exact texts. JSON encoding of the array is injective, so
 * `["a|b", "c"]` and `["a", "b|c"]` never collide (F131). Never shown to people.
 */
export function tupleKey(parts: readonly (string | undefined)[]): string {
  return JSON.stringify(parts.map(p => (p === undefined ? null : p)));
}

export const refKey = (r: Ref): string => tupleKey([r.fileID, r.guid, r.type]);

/** A local reference (no guid) to a real object: not `{fileID: 0}`. */
export const isLocal = (r: Ref): boolean => r.guid === undefined && r.fileID !== "0";

/** A value by key. Linear for small mappings; repeated keys are found but not compared by callers. */
export function get(m: Mapping, key: string): Node | undefined {
  const i = m.keys.indexOf(key);
  return i < 0 ? undefined : m.values[i];
}

/** A mapping's keys and values as a map, skipping repeated keys. */
export function entries(m: Mapping): Map<string, Node> {
  const out = new Map<string, Node>();
  for (let i = 0; i < m.keys.length; i++) if (!m.dups?.has(m.keys[i])) out.set(m.keys[i], m.values[i]);
  return out;
}

export function scalarText(v: Node | undefined): string | undefined {
  return v !== undefined && v.k === "s" ? v.text : undefined;
}

/** Whether two values are the same (exact). */
export function equal(a: Node, b: Node): boolean {
  if (a.k !== b.k) return false;
  switch (a.k) {
    case "s": return a.text === (b as typeof a).text;
    case "r": {
      const r = b as Ref;
      return a.fileID === r.fileID && a.guid === r.guid && a.type === r.type;
    }
    case "q": {
      const items = (b as typeof a).items;
      if (a.items.length !== items.length) return false;
      for (let i = 0; i < items.length; i++) if (!equal(a.items[i], items[i])) return false;
      return true;
    }
    case "m": return equalMappings(a, b as Mapping, () => false);
  }
}

/**
 * Mappings by key, in any order; repeated keys are not compared. `scalarEqual` may accept two
 * different direct scalar children (the zero-sign rule); otherwise children are exact.
 */
export function equalMappings(a: Mapping, b: Mapping, scalarEqual: (key: string, x: string, y: string) => boolean): boolean {
  const ea = entries(a), eb = entries(b);
  const skipped = (k: string) => a.dups?.has(k) || b.dups?.has(k);
  for (const [k, v] of eb) {
    if (skipped(k)) continue;
    const w = ea.get(k);
    if (w === undefined) return false;
    if (w.k === "s" && v.k === "s" && w.text !== v.text && w.plain && v.plain && scalarEqual(k, w.text, v.text)) continue;
    if (!equal(w, v)) return false;
  }
  for (const k of ea.keys()) if (!skipped(k) && !eb.has(k)) return false;
  return true;
}

/** Cut to `limit` characters with "…", never splitting a surrogate pair (F126, F127). */
export function cut(s: string, limit: number): string {
  if (s.length <= limit) return s;
  let end = limit;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return s.slice(0, end) + "…";
}

/** A first difference this near the start shows when each side is cut from its start; otherwise this many characters lead up to it. */
const NEAR_START = 100, LEAD = 60;

/**
 * Two texts that differ, each cut to `limit` characters around the first difference (#73): both
 * start at the same place shortly before it and, when all that differs fits, end at the same place
 * after it, with "…" at every cut end and no half of a surrogate pair. Undefined when neither is too
 * long, cutting each from its start shows the difference as well, or the texts are the same.
 * Each differ has this function: they share no code (apps/cli/test/long-values.test.ts keeps them equal).
 */
export function cutPair(a: string, b: string, limit: number): [string, string] | undefined {
  if (a.length <= limit && b.length <= limit) return undefined;
  const short = Math.min(a.length, b.length);
  let p = 0, q = 0; // what both have in common at the start and at the end
  while (p < short && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  if (p <= NEAR_START || a === b) return undefined;
  while (q < short - p && a.charCodeAt(a.length - 1 - q) === b.charCodeAt(b.length - 1 - q)) q++;
  const start = p - LEAD, last = start + limit - 2;
  const rest = last - (Math.max(a.length, b.length) - q); // room after all that differs
  const side = (s: string) => {
    const end = rest >= 0 ? s.length - q + Math.min(q, rest) : last;
    return `…${s.slice(start, end).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, "")}${end < s.length ? "…" : ""}`;
  };
  return [side(a), side(b)];
}

/** The last `limit` characters, starting with "…/" when cut (labels keep their tail). */
export function cutTail(s: string, limit: number): string {
  if (s.length <= limit) return s;
  let start = s.length - (limit - 2);
  const first = s.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start++;
  return "…/" + s.slice(start);
}

/** How a side shows local references: the label of the object a fileID names, if any. */
export interface Labels {
  objectLabel(fileID: string): string | undefined;
}

/** Whether a scalar is shown quoted: as written it would mislead (empty, spaces at an end, line breaks). */
export const needsQuotes = (text: string): boolean => text === "" || /^\s|\s$|[\x00-\x1f]/.test(text);

/** A scalar for display: as written, or quoted (needsQuotes). */
export function showScalar(text: string, limit = MAX_VALUE_TEXT): string {
  return showScalarBounded(text, limit).text;
}

/**
 * showScalar's text, and whether it was cut. Only the first `limit` characters are ever quoted,
 * so the cost is bounded by `limit` whatever the scalar's length (F171): the whole scalar is
 * never escaped just to learn whether its display was cut.
 */
export function showScalarBounded(text: string, limit = MAX_VALUE_TEXT, quoted = needsQuotes(text)): { text: string; cut: boolean } {
  if (quoted) {
    const quoted = JSON.stringify(cut(text, limit));
    return { text: cut(quoted, limit), cut: text.length > limit || quoted.length > limit };
  }
  return { text: cut(text, limit), cut: text.length > limit };
}

export function showRef(r: Ref, labels: Labels | null, limit = MAX_VALUE_TEXT): string {
  return showRefBounded(r, labels, limit).text;
}

/** showRef's text, and whether it was cut; parts are cut before joining, so the cost is bounded by `limit`. */
export function showRefBounded(r: Ref, labels: Labels | null, limit = MAX_VALUE_TEXT): { text: string; cut: boolean } {
  if (r.fileID === "0" && r.guid === undefined) return { text: "none", cut: false };
  if (r.guid === undefined) {
    const label = labels?.objectLabel(r.fileID);
    if (label !== undefined) return { text: cut(label, limit), cut: label.length > limit };
    return joined(["{fileID: ", r.fileID, "}"], limit);
  }
  return joined(["{fileID: ", r.fileID, ", guid: ", r.guid, ", type: ", String(r.type), "}"], limit);
}

/**
 * cut(parts.join(""), limit), without joining whole parts: a part longer than `limit` is sliced
 * to `limit + 1` characters first, which leaves the first `limit + 1` characters of the
 * joined text, and whether it is longer than `limit`, unchanged.
 */
function joined(parts: string[], limit: number): { text: string; cut: boolean } {
  let length = 0;
  for (const p of parts) length += p.length;
  return { text: cut(parts.map(p => (p.length > limit ? p.slice(0, limit + 1) : p)).join(""), limit), cut: length > limit };
}

/**
 * A value as compact text of at most `limit` characters. Rendering stops as soon as the limit
 * is passed, so a huge value costs no more than its first `limit` characters.
 */
export function render(v: Node, labels: Labels | null, limit = MAX_VALUE_TEXT): string {
  const out: string[] = [];
  let length = 0;
  const put = (s: string): boolean => {
    out.push(s);
    length += s.length;
    return length <= limit;
  };
  const walk = (x: Node): boolean => {
    switch (x.k) {
      case "s": return put(showScalar(x.text, limit));
      case "r": return put(showRef(x, labels, limit));
      case "q":
        if (!put("[")) return false;
        for (let i = 0; i < x.items.length; i++) if ((i > 0 && !put(", ")) || !walk(x.items[i])) return false;
        return put("]");
      case "m":
        if (!put("{")) return false;
        for (let i = 0; i < x.keys.length; i++) {
          if ((i > 0 && !put(", ")) || !put(`${cut(x.keys[i], 40)}: `) || !walk(x.values[i])) return false;
        }
        return put("}");
    }
  };
  walk(v);
  return cut(out.join(""), limit);
}

/** Compare two signed 64-bit decimal texts numerically (canonical form assumed). */
export function compareFileIds(a: string, b: string): number {
  const na = a.charCodeAt(0) === 45, nb = b.charCodeAt(0) === 45;
  if (na !== nb) return na ? -1 : 1;
  const mag = a.length !== b.length ? a.length - b.length : a < b ? -1 : a > b ? 1 : 0;
  return na ? -mag : mag;
}
