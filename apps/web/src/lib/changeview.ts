/**
 * The change view of one semantic file (docs/design/replay-findings-bulk-plan.md, sections 7.2 and
 * 7.3; G1.5 PR 3). Pure: no DOM, no React. It decides where each change row goes; the rows
 * themselves are always the ones the API sent, in their order, and none is dropped or repeated:
 *
 * - **Sections** from full chains of record segment ids (Unity GameObject → component, Godot node,
 *   Unreal Level → actor → component). A segment without an id never groups anything, and a
 *   label never stands in for an id.
 * - **Repeated changes**: rows fold into one only when op, kind and field are equal and uncut,
 *   their values are exact and equal in type and text, and their id chains are distinct. A fold
 *   always lists its original rows.
 * - **Other changes**: every row that can't be placed by its record, in its original order (no
 *   record sent, a cut or missing id, or a file whose records are legacy, invalid or unavailable).
 * - **Blueprint rows** (uasset-diff outside the object tree) keep the existing grouping by kind
 *   and graph id (report.ts groupEvents).
 * - **Editor-only** rows (records marked `editorOnly`) are collapsed, never hidden or uncounted.
 *
 * Plain wording comes only from a template whose fields are all present and uncut; every worded
 * row keeps its original text one click away.
 */
import type { ProjectedRecord, RecordValue, ReportFile, SemanticEvent } from "@lorehub/api-types";
import { showValue, type ShownValue } from "./valueformat.ts";

export type EngineHandler = "unity-diff" | "godot-diff" | "uasset-diff";
export const ENGINE_HANDLERS: ReadonlySet<string> = new Set<EngineHandler>(["unity-diff", "godot-diff", "uasset-diff"]);
export const isEngineHandler = (h: string | null): h is EngineHandler => h !== null && ENGINE_HANDLERS.has(h);

/** Property rows that fold into one, across the file: at least this many. Two alike rows stay in their sections. */
export const FOLD_MIN = 3;
/**
 * Whole objects added or removed (rows without a field) fold only with their siblings: leaf
 * sections of one parent, at least this many. A new GameObject keeps its components listed under
 * it; a long run of alike connections or nodes reads as one row.
 */
export const ENTITY_FOLD_MIN = 10;

/** One change row as sent: summary line i (unity-diff, godot-diff) or event i (uasset-diff). */
export interface Row {
  index: number;
  /** The original text, as sent (the response may have cut it: `record.rowCut`). */
  text: string;
  event: SemanticEvent | null;
  /** Record i, when the file's records are usable and it was sent. */
  record: ProjectedRecord | null;
}

/** A section: one id at one depth of a chain. */
export interface Group {
  key: string;
  label: string;
  labelCut: boolean;
  depth: number;
  /** Rows whose chain ends here, in their order. */
  rows: Row[];
  /** Alike whole-object rows of child sections, folded in this section (ENTITY_FOLD_MIN). */
  folds: Fold[];
  children: Group[];
  /** Rows in this section and every section inside it, folded ones included. */
  total: number;
}

export interface Category { key: string; title: string | null; folds: Fold[]; groups: Group[]; total: number }

export interface Fold {
  key: string;
  /** `file`: alike property rows anywhere in the file ("Repeated changes"); `section`: sibling objects. */
  scope: "file" | "section";
  /** Every original row, in order; at least FOLD_MIN, with distinct id chains. */
  rows: Row[];
  /** The full section chain of each row (labels), for the expanded list. */
  where: string[][];
}

/** Why a file is shown flat. */
export type FlatReason =
  /** Records are from before processor version 7. */
  | "legacy"
  /** The stored records failed validation (on the server, or their shape here). */
  | "invalid"
  /** Version 7, but none were stored for this file. */
  | "unavailable"
  /** An API server too old to send records. */
  | "absent"
  /** Records were sent, but none has a complete identity to group by. */
  | "no_identity";

export const FLAT_WORDING: Record<FlatReason, string> = {
  legacy: "Older report: regenerate it for the sectioned view. Changes are listed as recorded.",
  invalid: "The stored change records for this file failed validation, so changes are listed as recorded.",
  unavailable: "No change records were stored for this file (a report leaves them out when it runs out of record space or a file's records fail its checks), so changes are listed as recorded.",
  absent: "The server sent no change records, so changes are listed as recorded.",
  no_identity: "None of these changes has a complete identity to group by, so they are listed as recorded.",
};

export type RecordsState = "legacy" | "stored" | "invalid" | "unavailable" | "absent";

export interface FileView {
  handler: EngineHandler;
  /** `blueprint`: the existing grouping by kind and graph only (uasset-diff without object sections). */
  mode: "sectioned" | "blueprint" | "flat";
  /** Set exactly when mode is `flat`, or when records are not usable (then also shown beside Blueprint groups). */
  reason: FlatReason | null;
  records: RecordsState;
  /** Every row sent, in order. */
  rows: Row[];
  folds: Fold[];
  categories: Category[];
  /** uasset-diff rows for the existing Blueprint grouping, in order. */
  blueprint: Row[];
  editorOnly: Row[];
  /** Rows that can't be placed, in their original order. */
  other: Row[];
  /** Rows sent without their record (state stored): `eventsShown − shown`. */
  withoutRecord: number;
  /** Summary lines after the change lines (unity-diff, godot-diff), e.g. why the comparison is partial. */
  extraLines: string[];
}

// ---------------------------------------------------------------- identities

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** Each handler's id grammar (report-store records.ts validates the same on the server). */
const ID_GRAMMAR: Record<EngineHandler, RegExp> = {
  "unity-diff": /^-?[0-9]{1,20}$/,
  "godot-diff": /^(?:file|resource|node:[^]+|sub:[^]+|ext:uid:[^]+|ext:path:[^]+|conn:[^]+)$/,
  "uasset-diff": /^(?:asset|blueprint|blackboard|defaults|package|(?:object|graph|node|variable|component|key|interface):[^]+)$/,
};

export const validId = (handler: EngineHandler, id: string): boolean =>
  id.length > 0 && id.length <= 1024 && !CONTROL.test(id) && ID_GRAMMAR[handler].test(id);

/**
 * The full id chain of a record, or null when any segment has no valid id. For uasset-diff, only
 * object chains (Level → actor → component) are sections; everything else keeps the Blueprint
 * grouping.
 */
export function chainOf(handler: EngineHandler, r: ProjectedRecord): string[] | null {
  if (r.section.length === 0) return null;
  const ids: string[] = [];
  for (const s of r.section) {
    if (s.id === undefined || !validId(handler, s.id)) return null;
    ids.push(s.id);
  }
  if (handler === "uasset-diff" && !ids.every(id => id.startsWith("object:"))) return null;
  return ids;
}

/** The category a chain's first id belongs to, in display order. */
function categoryOf(handler: EngineHandler, id: string): { key: string; title: string | null; order: number } {
  if (handler === "godot-diff") {
    if (id === "file") return { key: "file", title: "File", order: 0 };
    if (id.startsWith("node:")) return { key: "nodes", title: "Nodes", order: 1 };
    if (id.startsWith("conn:")) return { key: "connections", title: "Connections", order: 3 };
    return { key: "resources", title: "Resources", order: 2 };
  }
  if (handler === "uasset-diff") return { key: "objects", title: "Objects", order: 0 };
  return { key: "objects", title: null, order: 0 };
}

// ---------------------------------------------------------------- rows

/**
 * The records of a file as the client can use them: the server's state, checked here against the
 * rows they annotate. A shape that doesn't fit (more records than rows, or a uasset record whose
 * op or kind is not its event's) makes the whole file `invalid`: nothing is placed by a record
 * that may belong to another row.
 */
export function recordsOf(file: ReportFile): { state: RecordsState; items: ProjectedRecord[] } {
  const s = file.semantic!;
  const r = s.records;
  if (r === undefined) return { state: "absent", items: [] };
  if (r.state !== "stored") return { state: r.state, items: [] };
  const uasset = file.handler === "uasset-diff";
  const rows = uasset ? s.events.length : s.eventsShown;
  if (r.items.length !== r.shown || r.shown > rows) return { state: "invalid", items: [] };
  if (uasset && r.items.some((item, i) => item.op !== s.events[i]!.op || item.kind !== s.events[i]!.kind)) return { state: "invalid", items: [] };
  return { state: "stored", items: r.items };
}

/** The change rows of a file, in order, each with its record if one was sent. */
export function rowsOf(file: ReportFile, items: ProjectedRecord[]): Row[] {
  const s = file.semantic!;
  if (file.handler === "uasset-diff") return s.events.map((event, index) => ({ index, text: event.text, event, record: items[index] ?? null }));
  return s.summary.slice(0, s.eventsShown).map((text, index) => ({ index, text, event: null, record: items[index] ?? null }));
}

// ---------------------------------------------------------------- folding

const usableExact = (v: RecordValue | undefined) => v === undefined || (v.exact === true && v.cut !== true);

/** The fold key of a placed row, or null when the row may not fold (7.3). */
export function foldKey(category: string, r: ProjectedRecord): string | null {
  if (r.editorOnly || r.fieldCut || !r.field || r.field.length === 0) return null;
  if (!usableExact(r.before) || !usableExact(r.after)) return null;
  // Additions and removals have different ops, so they never share a key.
  return JSON.stringify([category, r.op, r.kind, r.field ?? null, r.before ? [r.before.type, r.before.text] : null, r.after ? [r.after.type, r.after.text] : null]);
}

// ---------------------------------------------------------------- the view

interface Placed { row: Row; chain: string[]; category: ReturnType<typeof categoryOf> }

/** The view of one engine-format file. `file.semantic` must be present. */
export function buildFileView(file: ReportFile): FileView {
  const handler = file.handler as EngineHandler;
  const s = file.semantic!;
  const { state, items } = recordsOf(file);
  const rows = rowsOf(file, items);
  const extraLines = handler === "uasset-diff" ? [] : s.summary.slice(Math.max(s.eventCount, s.eventsShown));

  const editorOnly: Row[] = [];
  const blueprint: Row[] = [];
  const other: Row[] = [];
  const placed: Placed[] = [];
  for (const row of rows) {
    const r = row.record;
    if (r?.editorOnly) { editorOnly.push(row); continue; }
    const chain = r ? chainOf(handler, r) : null;
    if (chain && r) placed.push({ row, chain, category: categoryOf(handler, chain[0]!) });
    else if (handler === "uasset-diff") blueprint.push(row);
    else other.push(row);
  }

  // Property folds: alike rows across distinct identities, at least FOLD_MIN of them.
  const classes = new Map<string, Placed[]>();
  for (const p of placed) {
    const key = foldKey(p.category.key, p.row.record!);
    if (key === null) continue;
    const list = classes.get(key);
    if (list) list.push(p);
    else classes.set(key, [p]);
  }
  const folded = new Set<Row>();
  const folds: Fold[] = [];
  for (const [key, members] of classes) {
    if (members.length < FOLD_MIN) continue;
    const chains = new Set(members.map(m => JSON.stringify(m.chain)));
    if (chains.size !== members.length) continue; // the same identity twice: not "repeated across objects"
    for (const m of members) folded.add(m.row);
    folds.push({ key, scope: "file", rows: members.map(m => m.row), where: members.map(m => m.row.record!.section.map(seg => seg.label)) });
  }
  folds.sort((a, b) => a.rows[0]!.index - b.rows[0]!.index);

  // Entity folds: rows without a field or values (an object, node or connection added or
  // removed) whose section is a leaf holding only that row, alike among one parent's children.
  const chainRows = new Map<string, number>();
  const inner = new Set<string>();
  for (const p of placed) {
    const k = JSON.stringify(p.chain);
    chainRows.set(k, (chainRows.get(k) ?? 0) + 1);
    for (let d = 1; d < p.chain.length; d++) inner.add(JSON.stringify(p.chain.slice(0, d)));
  }
  const siblings = new Map<string, Placed[]>();
  for (const p of placed) {
    const r = p.row.record!;
    const k = JSON.stringify(p.chain);
    if (folded.has(p.row) || r.field !== undefined || r.before || r.after || inner.has(k) || chainRows.get(k) !== 1) continue;
    const key = JSON.stringify([p.category.key, p.chain.slice(0, -1), r.op, r.kind]);
    const list = siblings.get(key);
    if (list) list.push(p);
    else siblings.set(key, [p]);
  }
  /** Parent chain key → its entity folds. */
  const entityFolds = new Map<string, Fold[]>();
  const entityFolded = new Set<Row>();
  for (const [key, members] of siblings) {
    if (members.length < ENTITY_FOLD_MIN) continue;
    const parent = JSON.stringify([members[0]!.category.key, members[0]!.chain.slice(0, -1)]);
    for (const m of members) entityFolded.add(m.row);
    const fold: Fold = { key, scope: "section", rows: members.map(m => m.row), where: members.map(m => m.row.record!.section.map(seg => seg.label)) };
    entityFolds.set(parent, [...(entityFolds.get(parent) ?? []), fold]);
  }

  // Sections: first appearance order, rows in their order.
  interface Building { group: Group; index: Map<string, Building> }
  const cats = new Map<string, { category: Category; order: number; index: Map<string, Building> }>();
  for (const p of placed) {
    if (folded.has(p.row)) continue;
    let cat = cats.get(p.category.key);
    if (!cat) cats.set(p.category.key, (cat = { category: { key: p.category.key, title: p.category.title, folds: [], groups: [], total: 0 }, order: p.category.order, index: new Map() }));
    cat.category.total++;
    let level = cat.index;
    let list = cat.category.groups;
    let foldsHere = cat.category.folds;
    const segs = p.row.record!.section;
    // An entity-folded row stops at its parent, where its fold is drawn (once, at its first row).
    const depth = entityFolded.has(p.row) ? p.chain.length - 1 : p.chain.length;
    for (let d = 0; d < depth; d++) {
      const id = p.chain[d]!;
      let b = level.get(id);
      if (!b) {
        b = { group: { key: JSON.stringify(p.chain.slice(0, d + 1)), label: segs[d]!.label, labelCut: segs[d]!.cut === true, depth: d, rows: [], folds: [], children: [], total: 0 }, index: new Map() };
        level.set(id, b);
        list.push(b.group);
      }
      b.group.total++;
      if (d === p.chain.length - 1) b.group.rows.push(p.row);
      list = b.group.children;
      foldsHere = b.group.folds;
      level = b.index;
    }
    if (entityFolded.has(p.row)) {
      const fold = entityFolds.get(JSON.stringify([p.category.key, p.chain.slice(0, -1)]))!.find(f => f.rows.includes(p.row))!;
      if (fold.rows[0] === p.row) foldsHere.push(fold);
    }
  }
  const categories: Category[] = [...cats.values()].sort((a, b) => a.order - b.order).map(c => c.category);

  const usable = state === "stored";
  // With no rows there is nothing to place, so no reason is given either.
  const why: FlatReason | null = rows.length === 0 ? null : usable ? "no_identity" : state as FlatReason;
  let mode: FileView["mode"];
  let reason: FlatReason | null;
  if (folds.length > 0 || categories.length > 0) { mode = "sectioned"; reason = null; }
  else if (handler === "uasset-diff" && blueprint.length > 0) { mode = "blueprint"; reason = usable ? null : why; }
  else { mode = "flat"; reason = why; }
  return {
    handler, mode, reason, records: state, rows, folds, categories, blueprint, editorOnly, other,
    withoutRecord: usable ? rows.length - items.length : 0, extraLines,
  };
}

/** Every row's index placed by the view, once each (accounting, 7.2 step 4). */
export function placedIndexes(v: FileView): number[] {
  const out: number[] = [];
  const folds = (fs: Fold[]) => { for (const f of fs) for (const r of f.rows) out.push(r.index); };
  const walk = (g: Group) => { for (const r of g.rows) out.push(r.index); folds(g.folds); g.children.forEach(walk); };
  folds(v.folds);
  for (const c of v.categories) { folds(c.folds); c.groups.forEach(walk); }
  for (const list of [v.blueprint, v.editorOnly, v.other]) for (const r of list) out.push(r.index);
  return out;
}

/** True when the view places exactly the rows sent, each once. */
export function accountsForEveryRow(v: FileView): boolean {
  const placed = placedIndexes(v).sort((a, b) => a - b);
  return placed.length === v.rows.length && placed.every((n, i) => n === v.rows[i]!.index);
}

// ---------------------------------------------------------------- plain wording

export interface Worded {
  /** What changed, in words: usually the property path. */
  title: string;
  /** Absent: not saved on that side. */
  before?: ShownValue;
  after?: ShownValue;
}

/** A field path for people: `m_LocalPosition.x`, `m_Materials[0]`, `tile_data (3, 4)`, `@name` → `name`. */
export function fieldTitle(field: string[]): string {
  let out = "";
  field.forEach((seg, i) => {
    const s = seg.startsWith("@") && seg.length > 1 ? seg.slice(1) : seg;
    if (i === 0) out = s;
    else if (s.startsWith("[")) out += s;
    else if (s.startsWith("(")) out += ` ${s}`;
    else out += `.${s}`;
  });
  return out;
}

/** A value a template may show: present, uncut, and not display-only text of no known type. */
const templatable = (v: RecordValue | undefined): v is RecordValue => v !== undefined && v.cut !== true && !(v.type === "other" && v.exact !== true);

/** Kinds whose original wording says more than a template could. */
const ORIGINAL_ONLY: Record<EngineHandler, ReadonlySet<string>> = {
  // Overrides name their target and property path in the field (F171: reference-valued additions
  // and removals are display-only); list rows are display text; placeholders have no field.
  "unity-diff": new Set(["override", "list", "placeholder"]),
  "godot-diff": new Set(["editable"]),
  "uasset-diff": new Set(["link", "graph", "node", "pin"]),
};

/**
 * The plain wording of a row, or null when its original text is shown instead. A template needs a
 * record whose field and values are all present and uncut, and an original text the response did
 * not cut (cut text is shown as it is, 7.3).
 */
export function wording(handler: EngineHandler, r: ProjectedRecord | null): Worded | null {
  if (!r || r.rowCut || r.textCut || r.fieldCut || !r.field || r.field.length === 0) return null;
  if (r.field.some(f => f.length === 0) || ORIGINAL_ONLY[handler].has(r.kind)) return null;
  const title = fieldTitle(r.field);
  if (handler === "godot-diff" && r.kind === "group" && r.field.length === 1 && r.field[0] === "@groups") {
    if (r.op === "added" && templatable(r.after) && !r.before) return { title: "Added to group", after: showValue(r.after) };
    if (r.op === "removed" && templatable(r.before) && !r.after) return { title: "Removed from group", before: showValue(r.before) };
    return null;
  }
  switch (r.op) {
    case "changed":
    case "renamed":
      if (!templatable(r.before) || !templatable(r.after)) return null;
      return { title: r.op === "renamed" ? "Renamed" : title, before: showValue(r.before), after: showValue(r.after) };
    case "added":
      if (r.before || !templatable(r.after)) return null;
      return { title: `${title} added`, after: showValue(r.after) };
    case "removed":
      if (r.after || !templatable(r.before)) return null;
      return { title: `${title} removed`, before: showValue(r.before) };
    default:
      return null;
  }
}
