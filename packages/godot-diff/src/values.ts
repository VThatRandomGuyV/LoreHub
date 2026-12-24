/**
 * Comparing and showing Variant values.
 *
 * Equality is structural and lossless: numbers compare by their source text, dictionaries by
 * key (insertion order is not meaningful), arrays and constructor arguments in order.
 * `ExtResource(...)` and `SubResource(...)` compare by the resource they resolve to on each
 * side, never by their local ids, so renumbering alone is no change.
 */
import type { Value } from "./parse.ts";

/** How one side's local resource ids resolve. */
export interface Side {
  /** Local ext id to a display label (path, else uid, else the id). */
  extLabel(id: string): string | undefined;
  /** Local sub id to its display label. */
  subLabel(id: string): string | undefined;
}

/** Resolution across the two sides: a token per local id, equal when the resources are the same. */
export interface Resolver {
  ext(side: 0 | 1, id: string): string | undefined;
  sub(side: 0 | 1, id: string): string | undefined;
  /** Called when a dictionary key names a resource that does not resolve: its identity is unknown. */
  unresolvedKey?(): void;
}

/** The local id a reference call names, if it is ExtResource("id") / SubResource("id"). */
export function refId(v: Value, name: "ExtResource" | "SubResource"): string | undefined {
  if (v.t !== "call" || v.name !== name || v.typeArgs || v.args.length !== 1) return undefined;
  const a = v.args[0];
  return a.t === "str" ? a.v : a.t === "num" ? a.text : undefined;
}

/** Whether `a` (side 0) and `b` (side 1) are the same value. */
export function equal(a: Value, b: Value, r: Resolver): boolean {
  for (const name of ["ExtResource", "SubResource"] as const) {
    const ia = refId(a, name), ib = refId(b, name);
    if (ia !== undefined || ib !== undefined) {
      if (ia === undefined || ib === undefined) return false;
      const ta = name === "ExtResource" ? r.ext(0, ia) : r.sub(0, ia);
      const tb = name === "ExtResource" ? r.ext(1, ib) : r.sub(1, ib);
      // An unresolved reference (no such resource declared) equals only the same unresolved id.
      return ta !== undefined && tb !== undefined ? ta === tb : ta === undefined && tb === undefined && ia === ib;
    }
  }
  if (a.t !== b.t) return false;
  switch (a.t) {
    case "num": return a.text === (b as typeof a).text;
    case "str": return a.v === (b as typeof a).v && a.p === (b as typeof a).p;
    case "id": return a.name === (b as typeof a).name;
    case "pair": return equal(a.k, (b as typeof a).k, r) && equal(a.v, (b as typeof a).v, r);
    case "arr": return equalLists(a.items, (b as typeof a).items, r);
    case "call": {
      const c = b as typeof a;
      if (a.name !== c.name || !!a.typeArgs !== !!c.typeArgs) return false;
      if (a.typeArgs && !equalLists(a.typeArgs, c.typeArgs!, r)) return false;
      return equalLists(a.args, c.args, r);
    }
    case "dict": {
      const d = b as typeof a;
      if (a.entries.length !== d.entries.length) return false;
      const mine = new Map(a.entries.map(([k, v]) => [keyIdentity(k, 0, r), v] as const));
      const other = new Map(d.entries.map(([k, v]) => [keyIdentity(k, 1, r), v] as const));
      // Repeated keys (Godot does not write them): compared in order instead.
      if (mine.size !== a.entries.length || other.size !== d.entries.length) {
        return a.entries.every(([k, v], i) => equal(k, d.entries[i][0], r) && equal(v, d.entries[i][1], r));
      }
      return [...mine].every(([k, v]) => {
        const w = other.get(k);
        return w !== undefined && equal(v, w, r);
      });
    }
  }
}

function equalLists(a: Value[], b: Value[], r: Resolver): boolean {
  return a.length === b.length && a.every((v, i) => equal(v, b[i], r));
}

/**
 * A dictionary key's identity on one side: lossless, with resource references replaced by what
 * they resolve to. A reference that does not resolve gets a token of its own side, so it never
 * equals a key of the other side, and is reported through `unresolvedKey`.
 */
function keyIdentity(v: Value, side: 0 | 1, r: Resolver): string {
  return identityText(v, (kind, id) => {
    const token = kind === "ExtResource" ? r.ext(side, id) : r.sub(side, id);
    if (token !== undefined) return token;
    r.unresolvedKey?.();
    return `?${side}:${id}`;
  });
}

/**
 * A value as an unambiguous, unbounded text: equal texts mean equal values (for structural
 * identity, never for display). Resource references go through `ref` when given, else they
 * keep their local id.
 */
export function identityText(v: Value, ref?: (kind: "ExtResource" | "SubResource", id: string) => string): string {
  if (ref) {
    for (const kind of ["ExtResource", "SubResource"] as const) {
      const id = refId(v, kind);
      if (id !== undefined) return `${kind}#${JSON.stringify(ref(kind, id))}`;
    }
  }
  const list = (items: Value[]) => items.map(x => identityText(x, ref)).join(",");
  switch (v.t) {
    case "num": return `n${v.text}`;
    case "str": return `s${v.p}${JSON.stringify(v.v)}`;
    case "id": return `i${v.name}`;
    case "pair": return `p(${identityText(v.k, ref)}:${identityText(v.v, ref)})`;
    case "arr": return `a[${list(v.items)}]`;
    case "call": return `c${v.name}${v.typeArgs ? `<${list(v.typeArgs)}>` : ""}(${list(v.args)})`;
    case "dict": return `d{${v.entries.map(([k, x]) => `${identityText(k, ref)}:${identityText(x, ref)}`).join(",")}}`;
  }
}

/** Whether a value contains a resource reference anywhere. */
export function hasReference(v: Value): boolean {
  if (refId(v, "ExtResource") !== undefined || refId(v, "SubResource") !== undefined) return true;
  switch (v.t) {
    case "pair": return hasReference(v.k) || hasReference(v.v);
    case "arr": return v.items.some(hasReference);
    case "call": return (v.typeArgs ?? []).some(hasReference) || v.args.some(hasReference);
    case "dict": return v.entries.some(([k, x]) => hasReference(k) || hasReference(x));
    default: return false;
  }
}

/** The longest value text kept in a change. */
export const MAX_VALUE_TEXT = 200;
/** The longest label (node path, resource label, connection, field name) shown in a change (F127). */
export const MAX_LABEL_TEXT = 200;

/** `s` for display: at most `limit` characters, cut with "…", never inside a surrogate pair. */
export function cut(s: string, limit: number): string {
  if (s.length <= limit) return s;
  let end = limit;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return s.slice(0, end) + "…";
}

/** How much of two long values is compared to find where they differ; past it, each is cut from its start. */
export const MAX_COMPARED_TEXT = 1024 * 1024;
/**
 * How much text is written out for that in one file, all its values together; past it, each value is
 * cut from its start. A reference is written as its resource's whole path, so a small file can hold
 * a thousand values that each take up MAX_COMPARED_TEXT.
 */
export const MAX_COMPARED_TOTAL = 16 * MAX_COMPARED_TEXT;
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

/**
 * A value as Godot-style text, at most `limit` characters (cut with "…"). With a side,
 * resource references show what they point to: `ExtResource("res://enemy.tscn")`,
 * `SubResource("RectangleShape2D_7mycd")`.
 */
export function render(v: Value, side: Side | null, limit = MAX_VALUE_TEXT): string {
  return renderBounded(v, side, limit).text;
}

/**
 * render, saying whether the text was cut. `cut` is the evidence, not the length: `cut` may back
 * up over a surrogate pair, so a cut text can have any length up to `limit` + 1.
 */
export function renderBounded(v: Value, side: Side | null, limit: number): { text: string; cut: boolean } {
  const out: string[] = [];
  let length = 0;
  let full = false;
  // Nothing past the limit is shown, so nothing past it is quoted: a string or a path can be megabytes long.
  const quoted = (s: string) => quote(s.length > limit ? s.slice(0, limit + 1) : s);
  const put = (s: string) => {
    if (full) return;
    out.push(s);
    length += s.length;
    if (length > limit) full = true;
  };
  const walk = (v: Value): void => {
    if (full) return;
    if (side) {
      const ext = refId(v, "ExtResource");
      if (ext !== undefined) return put(`ExtResource(${quoted(side.extLabel(ext) ?? ext)})`);
      const sub = refId(v, "SubResource");
      if (sub !== undefined) return put(`SubResource(${quoted(side.subLabel(sub) ?? sub)})`);
    }
    switch (v.t) {
      case "num": return put(v.text);
      case "str": return put(v.p + quoted(v.v));
      case "id": return put(v.name);
      case "pair": walk(v.k); put(": "); return walk(v.v);
      case "arr": put("["); list(v.items); return put("]");
      case "call":
        put(v.name);
        if (v.typeArgs) { put("["); list(v.typeArgs); put("]"); }
        put("("); list(v.args); return put(")");
      case "dict":
        put("{");
        v.entries.forEach(([k, val], i) => { if (i) put(", "); walk(k); put(": "); walk(val); });
        return put("}");
    }
  };
  const list = (items: Value[]) => items.forEach((x, i) => { if (i) put(", "); walk(x); });
  walk(v);
  const whole = out.join("");
  return { text: cut(whole, limit), cut: whole.length > limit };
}

/** A string in Godot's quoted form. */
export function quote(s: string): string {
  return "\"" + s.replace(/[\\"\n\t\r]/g, c => (c === "\n" ? "\\n" : c === "\t" ? "\\t" : c === "\r" ? "\\r" : "\\" + c)) + "\"";
}
