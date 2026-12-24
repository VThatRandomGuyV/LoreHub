/**
 * Stored change records for unity-diff (docs/design/replay-findings-bulk-plan.md, section 7.1;
 * processor version 7). One record per change, built where the change is made, from the exact
 * data the comparison used, never from its display text.
 *
 * - Section: the matched document, by its fileID (the identity it was matched on, 9.3): a
 *   component is GameObject → component, anything else one segment. A GameObject segment has an
 *   id only when both sides name the same GameObject by a fileID used once in the file.
 * - Parent: for a GameObject, prefab instance or placeholder added or removed, the fileID of the
 *   GameObject or prefab instance that holds it (processor version 13).
 * - Field: the property path as exact keys, `[i]` for a sequence position.
 * - Values: a scalar is exact when its display is its text as written; a reference when it is
 *   shown in its canonical form (`none`, `{fileID: N}`, `{fileID: N, guid: G, type: T}`); a
 *   flow vector or colour of plain numbers in its rendering. Everything else is display only.
 */
import type { ChangeRecord, RecordSegment, RecordValue } from "@lorehub/core";
import { MAX_VALUE_TEXT } from "./limits.ts";
import { GAME_OBJECT, type SideModel } from "./model.ts";
import type { Doc, Node, Ref } from "./read.ts";
import { get, render, showRef, showRefBounded, showScalarBounded } from "./values.ts";

/** Bounds shared with the stored-record validation (report-store records.ts). */
export const RECORD_TEXT = 200;
const FIELD_SEGMENTS = 16;
const FIELD_TOTAL = 1024;
const FILE_ID = /^-?[0-9]{1,20}$/;

const isCut = (label: string) => label.startsWith("…/") || label.endsWith("…");

function segment(id: string | undefined, label: string): RecordSegment {
  const shown = label.length > RECORD_TEXT ? `${label.slice(0, RECORD_TEXT - 1)}…` : label;
  const s: RecordSegment = { label: shown };
  if (id !== undefined && FILE_ID.test(id)) s.id = id;
  if (shown !== label || isCut(label)) s.cut = true;
  return s;
}

/** The GameObject a component names through `m_GameObject` (a local reference), if any. */
function gameObjectOf(d: Doc): string | undefined {
  if (d.stripped || d.body.dups?.has("m_GameObject")) return undefined;
  const v = get(d.body, "m_GameObject");
  return v?.k === "r" && v.guid === undefined && v.fileID !== "0" ? v.fileID : undefined;
}

/**
 * The section of a matched document (`a` and `b`), or of one added or removed (`a` or `b` alone).
 * Labels are the current side's when it has the document.
 */
export function docSection(a: { m: SideModel; d: Doc } | undefined, b: { m: SideModel; d: Doc } | undefined): RecordSegment[] {
  const main = (b ?? a)!;
  const goB = b && gameObjectOf(b.d), goA = a && gameObjectOf(a.d);
  const go = b ? goB : goA;
  if (go === undefined) return [segment(main.d.fileId, main.m.label(main.d))];
  // The GameObject segment is an identity only when every side that has the document names the
  // same GameObject, and on each of those sides that fileID is one valid GameObject document: not
  // a duplicated fileID (SideModel.byId leaves those out), not missing, not another class (F170).
  // Otherwise the segment has no id (never grouped).
  const parentOk = (s: { m: SideModel; d: Doc }) => !s.m.dupIds.has(go) && s.m.byId.get(go)?.classId === GAME_OBJECT;
  const same = (!a || !b || goA === goB) && (!a || parentOk(a)) && (!b || parentOk(b));
  const goLabel = main.m.objectLabel(go) ?? `{fileID: ${go}}`;
  return [segment(same ? go : undefined, goLabel), segment(main.d.fileId, main.m.typeName(main.d))];
}

/**
 * The id of the object that holds a whole object added or removed, when the file proves it
 * (SideModel.parentOf): the fileID the parent's own record section has, so a reader can nest one
 * row in the other without reading a label. A component needs none: its section names its GameObject.
 */
export function parentOf(m: SideModel, d: Doc): string | undefined {
  const id = m.parentOf(d)?.fileId;
  return id !== undefined && FILE_ID.test(id) ? id : undefined;
}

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
  return text.length > RECORD_TEXT ? { type: "other", text: `${text.slice(0, RECORD_TEXT - 1)}…`, cut: true } : { type: "other", text };
}

const INT = /^-?[0-9]+$/;
const FLOAT = /^-?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][-+]?[0-9]+)?$/;
const numeric = (t: string) => INT.test(t) || FLOAT.test(t);

/**
 * A scalar: exact when shown exactly as written (no quoting) and not cut. A cut value keeps its
 * ellipsis within RECORD_TEXT (R60-4): the store refuses a longer text, and with it every record
 * of the file.
 */
export function scalarValue(text: string): RecordValue {
  const type = INT.test(text) ? "int" : FLOAT.test(text) ? "float" : "string";
  const full = showScalarBounded(text, RECORD_TEXT);
  if (!full.cut && full.text.length <= RECORD_TEXT) return full.text === text ? { type, text, exact: true } : { type, text: full.text };
  return { type, text: showScalarBounded(text, RECORD_TEXT - 1).text, cut: true };
}

/** A section of one segment without an identity (never grouped). */
export const labelSection = (label: string): RecordSegment[] => [segment(undefined, label)];

/** The canonical text of a reference: injective over (fileID, guid, type). */
export function canonicalRef(r: Ref): string {
  if (r.fileID === "0" && r.guid === undefined && r.type === undefined) return "none";
  return `{fileID: ${r.fileID}${r.guid !== undefined ? `, guid: ${r.guid}` : ""}${r.type !== undefined ? `, type: ${r.type}` : ""}}`;
}

/** A reference as the change shows it; exact only when that is its canonical form. */
export function refValue(r: Ref, labels: SideModel | null): RecordValue {
  const bounded = showRefBounded(r, labels, MAX_VALUE_TEXT);
  // A cut label keeps its ellipsis within RECORD_TEXT (R60-4).
  const shown = bounded.cut && bounded.text.length > RECORD_TEXT ? showRef(r, labels, RECORD_TEXT - 1) : bounded.text;
  const canonical = canonicalRef(r);
  if (canonical.length > RECORD_TEXT) return { type: "ref", text: shown.slice(0, RECORD_TEXT), cut: true };
  if (shown === canonical) return { type: "ref", text: canonical, exact: true };
  return shown.endsWith("…") ? { type: "ref", text: shown, cut: true } : { type: "ref", text: shown };
}

/** A node as the change shows it (render), typed; exact as documented above. */
export function nodeValue(v: Node, labels: SideModel): RecordValue {
  if (v.k === "s") return scalarValue(v.text);
  if (v.k === "r") return refValue(v, labels);
  const text = render(v, labels, MAX_VALUE_TEXT);
  const over = text.length > RECORD_TEXT || text.endsWith("…");
  if (v.k === "q") return over ? { type: "list", text: text.slice(0, RECORD_TEXT), cut: true } : { type: "list", text };
  const keys = [...v.keys].sort().join(",");
  const plainNumbers = !v.dups && !v.malformedRef && v.values.every(x => x.k === "s" && x.plain && numeric(x.text));
  const type = keys === "a,b,g,r" ? "color" : /^(w,)?x,y(,z)?$/.test(keys) && v.keys.length >= 2 ? "vector" : "map";
  if (over) return { type, text: text.slice(0, RECORD_TEXT), cut: true };
  return type !== "map" && plainNumbers ? { type, text, exact: true } : { type, text };
}
