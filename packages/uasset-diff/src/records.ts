/**
 * Stored change records for uasset-diff (docs/design/replay-findings-bulk-plan.md, section 7.1;
 * processor version 7): one per change event, in order, built from the typed event itself
 * (events.ts), never from its text.
 *
 * Section ids (the grammar report-store checks), each an identity the diff matched on:
 * - `object:<export path>`: a generic comparison's export, one segment per level of its outer
 *   chain (Level → actor → component), each id that level's own path;
 * - `graph:<GUID>`, then `node:<GUID>`: a Blueprint graph and a node in it;
 * - `variable:<id>`, `component:<id>`, `key:<id>`, `interface:<id>`: a matched entity;
 * - `widget:<name>`, `animation:<name>`: a widget or an animation of a Widget Blueprint;
 * - `asset`, `blueprint`, `blackboard`, `defaults`, `package`: the one of each in a file;
 * - `compiled`, above the widget or animation: the compiled copy of a Widget Blueprint's.
 * An entity without an id has a segment without one (never grouped).
 *
 * Values are the decoded values as JSON (strings as they are): exact unless cut or undecoded.
 */
import type { ChangeRecord, RecordSegment, RecordValue } from "@lorehub/core";
import { isPinSources, type Change, type Owner } from "./events.ts";
import { placeText, sourcesText } from "./format.ts";

const RECORD_TEXT = 200;
const MAX_ID = 1024;
const SECTION_SEGMENTS = 8;

function segment(id: string | undefined, label: string): RecordSegment {
  const shown = label.length > RECORD_TEXT ? `${label.slice(0, RECORD_TEXT - 1)}…` : label;
  const s: RecordSegment = { label: shown };
  const tooLong = id !== undefined && (id.length > MAX_ID || /[\u0000-\u001f\u007f-\u009f]/.test(id));
  if (id !== undefined && !tooLong) s.id = id;
  if (tooLong || shown !== label) s.cut = true;
  return s;
}

/** An export path as its outer chain: one segment per level, each id the path up to that level. */
function objectSection(path: string): RecordSegment[] {
  const names = path.split(".");
  // Deeper than the section allows: the outermost levels are kept, and the last one stands for the rest without an id.
  const levels = names.length > SECTION_SEGMENTS ? SECTION_SEGMENTS - 1 : names.length;
  const out: RecordSegment[] = [];
  for (let i = 0; i < levels; i++) out.push(segment(`object:${names.slice(0, i + 1).join(".")}`, names[i]!));
  if (levels < names.length) out.push({ ...segment(undefined, names.slice(levels).join(".")), cut: true });
  return out;
}

function ownerSection(o: Owner | undefined, graph: Change["graph"]): RecordSegment[] {
  const g = graph ? [segment(`graph:${graph.id}`, graph.name)] : [];
  if (!o) return [...g, segment("defaults", "Class defaults")];
  if (o.kind === "object" && o.id !== undefined) return objectSection(o.id);
  if (o.kind === "blueprint" || o.kind === "blackboard" || o.kind === "asset") return [...g, segment(o.kind, o.name)];
  if (o.kind === "node") return [...g, segment(o.id !== undefined ? `node:${o.id}` : undefined, o.name)];
  return [...g, segment(o.id !== undefined ? `${o.kind}:${o.id}` : undefined, o.name)];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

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

const cutValue = (v: RecordValue | undefined): RecordValue | undefined =>
  v && v.text.length > RECORD_TEXT ? { type: v.type, text: `${v.text.slice(0, RECORD_TEXT - 1)}…`, cut: true } : v;

/** A decoded value as a record value, not cut yet; undefined stays absent (not saved on that side). */
function wholeValue(v: unknown, ref: boolean): RecordValue | undefined {
  if (v === undefined) return undefined;
  if (isObj(v) && "$unparsed" in v) return { type: "other", text: "(undecoded)" };
  let type: RecordValue["type"];
  let text: string;
  if (typeof v === "string") { type = ref ? "ref" : "string"; text = v; }
  else if (typeof v === "boolean") { type = "bool"; text = String(v); }
  else if (typeof v === "number") { type = Number.isInteger(v) ? "int" : "float"; text = JSON.stringify(v); }
  else if (v === null) { type = "other"; text = "null"; }
  else if (Array.isArray(v)) { type = "list"; text = JSON.stringify(v); }
  else if (typeof (v as Record<string, unknown>).hash === "string" && typeof (v as Record<string, unknown>).bytes === "number") { type = "bytes"; text = JSON.stringify(v); }
  else if (typeof (v as Record<string, unknown>).$array === "number") return { type: "list", text: `${(v as { $array: number }).$array} elements` };
  else { type = "map"; text = JSON.stringify(v); }
  return { type, text, exact: true };
}

/** How a change's value is read, before a long text is cut. Display text has no `exact`. */
type Read = (v: unknown) => RecordValue | undefined;
const asValue: Read = v => wholeValue(v, false), asRef: Read = v => wholeValue(v, true);

/** A pin's value: the default typed into it, or, as display text, where its value comes from. */
const pinValue: Read = v => (isPinSources(v) ? { type: "ref", text: sourcesText(v) } : asValue(v));

/** A named field's value: a reference, or, as display text, the names of an order. */
const fieldValue = (name: string): Read => v => (Array.isArray(v) ? { type: "list", text: v.join(", ") } : wholeValue(v, REF_FIELDS.has(name)));

/** Fields whose values are object references (format.ts shortens them for display). */
const REF_FIELDS = new Set(["class", "parent", "parent class", "base class", "enum"]);

function field(segs: string[]): Pick<ChangeRecord, "field" | "fieldCut"> {
  const out = segs.map(s => (s.length > RECORD_TEXT ? `${s.slice(0, RECORD_TEXT - 1)}…` : s));
  return { field: out, ...(out.some((s, i) => s !== segs[i]) && { fieldCut: true as const }) };
}

/**
 * `r` with a change's two values. Values too long to show whole are cut around their first
 * difference (cutPair), never both before it (#73).
 */
function values(r: ChangeRecord, before: unknown, after: unknown, read = asValue, readAfter = read): ChangeRecord {
  const x = read(before), y = readAfter(after);
  const pair = x && y && cutPair(x.text, y.text, RECORD_TEXT);
  const b = pair ? { type: x!.type, text: pair[0], cut: true as const } : cutValue(x);
  const a = pair ? { type: y!.type, text: pair[1], cut: true as const } : cutValue(y);
  if (b) r.before = b;
  if (a) r.after = a;
  return r;
}

/** Change i's record. */
export function eventRecord(e: Change): ChangeRecord {
  const r = ownRecord(e);
  return e.compiled ? { ...r, section: [segment("compiled", "Compiled copy"), ...r.section.filter(s => s.id !== "blueprint")] } : r;
}

function ownRecord(e: Change): ChangeRecord {
  const base = { op: e.op, kind: e.kind };
  switch (e.kind) {
    case "link":
      return { ...base, section: [e.graph ? segment(`graph:${e.graph.id}`, e.graph.name) : segment(undefined, e.name)] };
    case "pin":
      return values({ ...base, section: ownerSection(e.owner, e.graph), ...field([e.name, ...(e.field ? [e.unused ? "unused default" : e.field] : [])]) },
        e.before, e.after, pinValue);
    case "property":
    case "default":
      return values({ ...base, section: ownerSection(e.owner, e.graph), ...field([e.name]) }, e.before, e.after);
    case "package":
      return values({ ...base, section: [segment("package", "Package data")], ...field([e.region]) }, e.before, e.after);
    case "graph":
      return { ...base, section: [segment(e.id !== undefined ? `graph:${e.id}` : undefined, e.name)] };
    case "node":
      return { ...base, section: [...(e.graph ? [segment(`graph:${e.graph.id}`, e.graph.name)] : []), segment(e.id !== undefined ? `node:${e.id}` : undefined, e.name)] };
    case "object":
      if (e.op === "changed") return values({ ...base, section: e.id !== undefined ? objectSection(e.id) : [segment(undefined, e.name)], ...field([e.field]) }, e.before, e.after, asRef);
      return { ...base, section: e.id !== undefined ? objectSection(e.id) : [segment(undefined, e.name)] };
    case "compiled":
      return { ...base, section: [segment("compiled", e.name)] };
    case "asset":
    case "blueprint":
    case "blackboard":
      return values({ ...base, section: [segment(e.kind, e.name)], ...field([e.field]) }, e.before, e.after, fieldValue(e.field));
    default: {
      // key, variable, component, widget, animation, interface: added, removed, renamed or a field change.
      const section = [segment(e.id !== undefined ? `${e.kind}:${e.id}` : undefined, e.name)];
      if (e.op === "renamed") return values({ ...base, section, ...field(["(name)"]) }, e.before, e.after);
      if (e.op === "changed") return values({ ...base, section, ...field([e.field]) }, e.before, e.after, fieldValue(e.field),
        e.previous === undefined ? undefined : () => ({ type: "ref", text: `${e.after}${placeText(e.previous)}` }));
      return { ...base, section };
    }
  }
}
