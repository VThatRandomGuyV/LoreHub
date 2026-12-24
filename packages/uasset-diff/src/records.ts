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

/** A decoded value as a record value; undefined stays absent (not saved on that side). */
export function eventValue(v: unknown, ref = false): RecordValue | undefined {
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
  if (text.length > RECORD_TEXT) return { type, text: `${text.slice(0, RECORD_TEXT - 1)}…`, cut: true };
  return { type, text, exact: true };
}

/** A value as display text: `exact` is not set. */
const displayValue = (type: RecordValue["type"], text: string): RecordValue =>
  (text.length > RECORD_TEXT ? { type, text: `${text.slice(0, RECORD_TEXT - 1)}…`, cut: true } : { type, text });

/** A pin's value: the default typed into it, or, as display text, where its value comes from. */
const pinValue = (v: unknown): RecordValue | undefined => (isPinSources(v) ? displayValue("ref", sourcesText(v)) : eventValue(v));

/** A named field's value: a reference, or, as display text, the names of an order. */
const fieldValue = (name: string, v: unknown): RecordValue | undefined =>
  (Array.isArray(v) ? displayValue("list", v.join(", ")) : eventValue(v, REF_FIELDS.has(name)));

/** Fields whose values are object references (format.ts shortens them for display). */
const REF_FIELDS = new Set(["class", "parent", "parent class", "base class", "enum"]);

function field(segs: string[]): Pick<ChangeRecord, "field" | "fieldCut"> {
  const out = segs.map(s => (s.length > RECORD_TEXT ? `${s.slice(0, RECORD_TEXT - 1)}…` : s));
  return { field: out, ...(out.some((s, i) => s !== segs[i]) && { fieldCut: true as const }) };
}

function values(r: ChangeRecord, before: RecordValue | undefined, after: RecordValue | undefined): ChangeRecord {
  if (before) r.before = before;
  if (after) r.after = after;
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
        pinValue(e.before), pinValue(e.after));
    case "property":
    case "default":
      return values({ ...base, section: ownerSection(e.owner, e.graph), ...field([e.name]) }, eventValue(e.before), eventValue(e.after));
    case "package":
      return values({ ...base, section: [segment("package", "Package data")], ...field([e.region]) }, eventValue(e.before), eventValue(e.after));
    case "graph":
      return { ...base, section: [segment(e.id !== undefined ? `graph:${e.id}` : undefined, e.name)] };
    case "node":
      return { ...base, section: [...(e.graph ? [segment(`graph:${e.graph.id}`, e.graph.name)] : []), segment(e.id !== undefined ? `node:${e.id}` : undefined, e.name)] };
    case "object":
      if (e.op === "changed") return values({ ...base, section: e.id !== undefined ? objectSection(e.id) : [segment(undefined, e.name)], ...field([e.field]) }, eventValue(e.before, true), eventValue(e.after, true));
      return { ...base, section: e.id !== undefined ? objectSection(e.id) : [segment(undefined, e.name)] };
    case "compiled":
      return { ...base, section: [segment("compiled", e.name)] };
    case "asset":
    case "blueprint":
    case "blackboard":
      return values({ ...base, section: [segment(e.kind, e.name)], ...field([e.field]) }, fieldValue(e.field, e.before), fieldValue(e.field, e.after));
    default: {
      // key, variable, component, widget, animation, interface: added, removed, renamed or a field change.
      const section = [segment(e.id !== undefined ? `${e.kind}:${e.id}` : undefined, e.name)];
      if (e.op === "renamed") return values({ ...base, section, ...field(["(name)"]) }, eventValue(e.before), eventValue(e.after));
      if (e.op === "changed") return values({ ...base, section, ...field([e.field]) }, fieldValue(e.field, e.before),
        e.previous === undefined ? fieldValue(e.field, e.after) : displayValue("ref", `${e.after}${placeText(e.previous)}`));
      return { ...base, section };
    }
  }
}
