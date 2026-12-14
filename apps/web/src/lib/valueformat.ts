/**
 * How a change record's values are shown (docs/design/replay-findings-bulk-plan.md, section 7.3;
 * G1.5 PR 3). Display only: nothing here compares values or decides what is equal, and the
 * value's own text is always kept (as `exact`) for a title or the original-text view.
 *
 * Every rewriting is a strict parse of a shape the handler documents; anything else is shown as
 * it was sent. Colours get a swatch beside their numbers, never instead of them.
 */
import type { RecordValue } from "@lorehub/api-types";

export interface ShownValue {
  /** What the column shows. */
  text: string;
  /** The value's text as sent, for the title. */
  exact: string;
  type: RecordValue["type"];
  /** The value's text was shortened by the handler or the response. */
  cut: boolean;
  /** Colour components 0..1 (r, g, b, a) when the value is a colour that parsed: drawn as a swatch. */
  rgba: [number, number, number, number] | null;
}

const NUM = String.raw`-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?`;
/** Unity flow mapping of plain numbers: `{x: 1, y: 2}`, keys in written order. */
const FLOW = new RegExp(String.raw`^\{\s*((?:[a-z]+:\s*${NUM}\s*,\s*)*[a-z]+:\s*${NUM})\s*\}$`);
/** Godot constructor of plain numbers: `Vector3(1, 2, 3)`, `Color(1, 0, 0, 1)`. */
const CALL = new RegExp(String.raw`^([A-Za-z][A-Za-z0-9]*)\(\s*((?:${NUM}\s*,\s*)*${NUM})\s*\)$`);

function flowPairs(text: string): Array<[string, string]> | null {
  const m = FLOW.exec(text);
  if (!m) return null;
  return m[1]!.split(",").map(p => {
    const i = p.indexOf(":");
    return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as [string, string];
  });
}

function callArgs(text: string): { name: string; args: string[] } | null {
  const m = CALL.exec(text);
  return m ? { name: m[1]!, args: m[2]!.split(",").map(s => s.trim()) } : null;
}

/** A vector as `(1, 2, 3)` when its components are x, y[, z[, w]] in that order; otherwise labelled. */
function vectorText(text: string): string | null {
  const pairs = flowPairs(text);
  if (pairs) {
    const keys = pairs.map(([k]) => k).join(",");
    if (keys === "x,y" || keys === "x,y,z" || keys === "x,y,z,w") return `(${pairs.map(([, v]) => v).join(", ")})`;
    return `(${pairs.map(([k, v]) => `${k} ${v}`).join(", ")})`;
  }
  const call = callArgs(text);
  if (call && /^Vector[234]i?$/.test(call.name)) return `(${call.args.join(", ")})`;
  return null;
}

/** A colour's components, from Unity `{r:, g:, b:, a:}` (any key order) or Godot `Color(r, g, b[, a])`. */
export function colourOf(text: string): { components: string[]; rgba: [number, number, number, number] } | null {
  const pairs = flowPairs(text);
  let parts: string[] | null = null;
  if (pairs) {
    const map = new Map(pairs);
    if (pairs.length === 4 && map.size === 4 && ["r", "g", "b", "a"].every(k => map.has(k))) parts = ["r", "g", "b", "a"].map(k => map.get(k)!);
  } else {
    const call = callArgs(text);
    if (call?.name === "Color" && (call.args.length === 3 || call.args.length === 4)) parts = call.args.length === 3 ? [...call.args, "1"] : call.args;
  }
  if (!parts) return null;
  const n = parts.map(Number);
  if (n.some(x => !Number.isFinite(x))) return null;
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  return { components: parts, rgba: [clamp(n[0]!), clamp(n[1]!), clamp(n[2]!), clamp(n[3]!)] };
}

/** Thousands separators for a whole number of five or more digits; anything else as written. */
function numberText(text: string, type: "int" | "float"): string {
  if (type === "int" && /^-?\d{5,}$/.test(text)) {
    const negative = text.startsWith("-");
    const digits = negative ? text.slice(1) : text;
    return `${negative ? "-" : ""}${digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
  }
  return text;
}

/** An Unreal object path's last name (`/Game/A/B.B_C` → `B_C`), or null when it is not one. */
function objectName(text: string): string | null {
  if (!/^\/[^\s]*[.:][^\s./:]+$/.test(text)) return null;
  const name = text.slice(Math.max(text.lastIndexOf("."), text.lastIndexOf(":")) + 1);
  return name.length > 0 && name.length < text.length ? name : null;
}

function refText(text: string): string {
  if (text === "none") return "None";
  return objectName(text) ?? text;
}

/** A record value for its column. */
export function showValue(v: RecordValue): ShownValue {
  const base = { exact: v.text, type: v.type, cut: v.cut === true, rgba: null };
  // A cut value is shown as sent: a partial text is never reparsed into something tidier.
  if (v.cut) return { ...base, text: v.text };
  switch (v.type) {
    case "vector": return { ...base, text: vectorText(v.text) ?? v.text };
    case "color": {
      const c = colourOf(v.text);
      return c ? { ...base, text: `(${c.components.join(", ")})`, rgba: c.rgba } : { ...base, text: v.text };
    }
    case "int": case "float": return { ...base, text: numberText(v.text, v.type) };
    case "ref": return { ...base, text: refText(v.text) };
    default: return { ...base, text: v.text };
  }
}

/** A CSS colour for a swatch (an SVG fill attribute: no inline style, so the page's CSP holds). */
export const swatchFill = ([r, g, b, a]: [number, number, number, number]): string =>
  `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${Number(a.toFixed(3))})`;
