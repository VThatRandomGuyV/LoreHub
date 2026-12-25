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
 * - **Blueprint rows**: uasset-diff events of a Blueprint or Blackboard (by their kind, graph or
 *   record section, never by a label) keep the existing grouping by kind and graph id (report.ts
 *   groupEventList). Generic object and package rows that can't be placed are Other changes (F175).
 * - **Editor-only** rows (records marked `editorOnly`) are collapsed, never hidden or uncounted.
 * - **Readable change groups** (`groups: true`, roadmap December 20): edits first; whole objects
 *   added or removed after them, objects inside one nested below it when complete id chains say
 *   so; an object's changes that LoreHub can't read as one note after its others, and an Unreal
 *   level's undecoded engine data last, as one collapsed line. Raw and the summary
 *   keep the plain view.
 *
 * Plain wording comes only from a handler- and kind-specific template over exact, uncut values,
 * and only for a row drawn in its section, so the object it belongs to is never lost (F174). Every
 * worded row keeps its original text one click away.
 *
 * `planOf` turns a view into the lines drawn, each with its rows and cut flags (F175), so what is
 * drawn can be checked here without a DOM.
 */
import type { ProjectedRecord, RecordValue, ReportFile, SemanticDiff, SemanticEvent } from "@lorehub/api-types";
import { groupEventList, plural } from "./report.ts";
import { readableField, unityName, unityPath } from "./labels.ts";
import { showValue, type ShownValue } from "./valueformat.ts";

export type EngineHandler = "unity-diff" | "godot-diff" | "uasset-diff" | "unreal-config-diff";
export const ENGINE_HANDLERS: ReadonlySet<string> = new Set<EngineHandler>(["unity-diff", "godot-diff", "uasset-diff", "unreal-config-diff"]);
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

/**
 * Readable change groups (roadmap, December 20): rows of one kind collapsed together, each still
 * listing its original rows. `where`: each row's section labels, from below the group's own object.
 */
export interface Collapsed { key: string; rows: Row[]; where: string[][] }

/**
 * The rows nested below a whole object that was added or removed with them, as a tree in reading
 * order: each row follows the one it is directly inside (`inside`), `depth` steps below the group's
 * own object. `where` is the whole section of a row whose section does not hold that object.
 */
export interface Nest extends Collapsed { depth: number[]; inside: Row[] }

export interface FileView {
  handler: EngineHandler;
  /**
   * Readable's grouping (`buildFileView(file, { groups: true })`): decoded edits first, whole
   * objects added or removed after them (`objects`, `nested`), undecoded level data last
   * (`undecoded`). Raw and the summary keep the plain view, which has none of these.
   */
  grouped: boolean;
  /** `blueprint`: the existing grouping by kind and graph only (uasset-diff without object sections). */
  mode: "sectioned" | "blueprint" | "flat";
  /** Set exactly when mode is `flat`, or when records are not usable (then also shown beside Blueprint groups). */
  reason: FlatReason | null;
  records: RecordsState;
  /** Every row sent, in order. */
  rows: Row[];
  folds: Fold[];
  /** Sections of every placed row; when `grouped`, of the rows that are not in `objects` or `undecoded`. */
  categories: Category[];
  /** `grouped` only: whole objects added or removed, in their own sections (nested rows left out: `nested`). */
  objects: Category[];
  /**
   * `grouped` only: by the index of an object's row, the rows of objects inside it added or removed
   * with it, which complete ids place below it (none when two rows share an id chain).
   */
  nested: Map<number, Nest>;
  /** `grouped` only: undecoded engine data (`$native`) of an Unreal level, every such row of the file. */
  undecoded: Collapsed | null;
  /** uasset-diff rows for the existing Blueprint grouping, in order. */
  blueprint: Row[];
  editorOnly: Row[];
  /** Rows that can't be placed, in their original order. */
  other: Row[];
  /** Rows sent without their record (state stored): `eventsShown − shown`. */
  withoutRecord: number;
  /** Of those, the ones under Other changes (the rest are Blueprint events in their groups). */
  withoutRecordOther: number;
  /** Summary lines after the change lines (unity-diff, godot-diff), e.g. why the comparison is partial. */
  extraLines: string[];
}

// ---------------------------------------------------------------- identities

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** Each handler's id grammar (report-store records.ts validates the same on the server). */
const ID_GRAMMAR: Record<EngineHandler, RegExp> = {
  "unity-diff": /^-?[0-9]{1,20}$/,
  "godot-diff": /^(?:file|resource|section:[^]*|node:[^]+|sub:[^]+|ext:uid:[^]+|ext:path:[^]+|conn:[^]+|setting:[^]+)$/,
  "uasset-diff": /^(?:asset|blueprint|blackboard|defaults|package|compiled|(?:object|graph|node|variable|component|widget|animation|key|interface):[^]+)$/,
  "unreal-config-diff": /^section:[^]*$/,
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
    // project.godot (processor version 8): every section is a group of settings.
    if (id.startsWith("section:")) return { key: "settings", title: "Settings", order: 0 };
    if (id.startsWith("node:")) return { key: "nodes", title: "Nodes", order: 1 };
    if (id.startsWith("conn:")) return { key: "connections", title: "Connections", order: 3 };
    return { key: "resources", title: "Resources", order: 2 };
  }
  if (handler === "uasset-diff") return { key: "objects", title: "Objects", order: 0 };
  // Unreal config files (processor version 9): every section is a group of settings.
  if (handler === "unreal-config-diff") return { key: "settings", title: "Settings", order: 0 };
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

/** The fold key of a placed row, or null when the row may not fold (7.3). A row whose text was cut never folds (F175). */
export function foldKey(category: string, r: ProjectedRecord): string | null {
  if (r.editorOnly || r.rowCut || r.textCut || r.fieldCut || !r.field || r.field.length === 0) return null;
  if (!usableExact(r.before) || !usableExact(r.after)) return null;
  // Additions and removals have different ops, so they never share a key.
  return JSON.stringify([category, r.op, r.kind, r.field ?? null, r.before ? [r.before.type, r.before.text] : null, r.after ? [r.after.type, r.after.text] : null]);
}

// ---------------------------------------------------------------- Blueprint rows (uasset-diff)

/** Event kinds only the Blueprint and Blackboard comparison emits; the generic one emits object, package and property. */
const BLUEPRINT_KINDS: ReadonlySet<string> = new Set(["blueprint", "blackboard", "asset", "default", "variable", "component", "widget", "animation", "compiled", "interface", "key", "graph", "node", "link", "pin"]);
/** Record sections of Blueprint and Blackboard owners (uasset-diff records.ts ownerSection). */
const BLUEPRINT_SECTION = /^(?:blueprint|blackboard|asset|defaults|compiled|(?:graph|node|variable|component|widget|animation|key|interface):[^]+)$/;

/** Whether a file's events come from the Blueprint or Blackboard comparison: one of its kinds, or an event in a graph. */
export const blueprintEvents = (s: SemanticDiff): boolean => s.events.some(e => BLUEPRINT_KINDS.has(e.kind) || e.graph !== null);

/**
 * Whether a uasset row keeps the existing Blueprint grouping. By the event's kind or graph; a
 * property event (both comparisons emit them) by its record's first section id, or, without a
 * usable record, by whether the file is a Blueprint or Blackboard at all. Never by a label.
 */
function blueprintRow(row: Row, file: boolean): boolean {
  const e = row.event!;
  if (BLUEPRINT_KINDS.has(e.kind) || e.graph !== null) return true;
  if (e.kind !== "property") return false;
  const id = row.record?.section[0]?.id;
  if (row.record) return id !== undefined && validId("uasset-diff", id) && BLUEPRINT_SECTION.test(id);
  return file;
}

/**
 * Whether a row may fold with its siblings (ENTITY_FOLD_MIN): a whole object, node or connection
 * added or removed, with no field or values, and nothing cut (F175). Any other op (a reordered
 * node, say) is a different change on each sibling, so it stays listed.
 */
export const entityFoldable = (r: ProjectedRecord): boolean =>
  wholeObject(r) && !r.rowCut && !r.textCut && !r.fieldCut && !r.editorOnly;

/** A whole object, node, connection or resource added or removed: no field and no values. */
export const wholeObject = (r: ProjectedRecord): boolean =>
  (r.op === "added" || r.op === "removed") && r.field === undefined && !r.before && !r.after;

/** What a whole-object row of a Unity file is about. */
export type UnityThing = "gameObject" | "object" | "component" | "placeholder";

/**
 * What each whole-object row of a Unity file is, from its typed record alone, never from its text or
 * a label (#81). A component's section is GameObject → component. An object is a GameObject when a
 * component was added or removed with it, under its id: every GameObject has at least its Transform.
 * Everything else (a prefab instance, a material) stays an object.
 */
export function unityThings(records: Iterable<ProjectedRecord | null>): (r: ProjectedRecord) => UnityThing {
  const owners = new Set<string>();
  for (const r of records) {
    const chain = r && wholeObject(r) ? chainOf("unity-diff", r) : null;
    if (chain && chain.length > 1) owners.add(`${r!.op} ${chain[0]}`);
  }
  return r => (r.kind === "placeholder" ? "placeholder" : r.section.length > 1 ? "component" : owners.has(`${r.op} ${r.section[0]?.id}`) ? "gameObject" : "object");
}

/**
 * Undecoded engine data of an Unreal level (`$native` of an export of a World asset), as Readable
 * collapses it: a change whose note `wording` gives, so each row keeps its sizes when listed.
 */
export function levelEngineData(handler: EngineHandler, semantic: SemanticDiff, r: ProjectedRecord): boolean {
  if (handler !== "uasset-diff" || semantic.assetClass !== "World" || r.kind !== "property") return false;
  if (r.field?.length !== 1 || r.field[0] !== "$native") return false;
  return wording(handler, r)?.undecoded !== undefined;
}

// ---------------------------------------------------------------- the view

interface Placed { row: Row; chain: string[]; category: ReturnType<typeof categoryOf> }

export interface ViewOptions {
  /**
   * Readable change groups (roadmap, December 20): decoded edits first, then whole objects added or
   * removed, objects inside one added or removed with it nested below it, then undecoded engine data
   * of a level, collapsed. Off for Raw and the summary, which keep the plain view.
   */
  groups?: boolean;
}

/** The view of one engine-format file. `file.semantic` must be present. */
export function buildFileView(file: ReportFile, options: ViewOptions = {}): FileView {
  const handler = file.handler as EngineHandler;
  const s = file.semantic!;
  const grouped = options.groups === true;
  const { state, items } = recordsOf(file);
  const rows = rowsOf(file, items);
  // uasset-diff: a result without events keeps its summary lines, as notes.
  const extraLines = handler === "uasset-diff" ? (s.events.length === 0 ? s.summary : []) : s.summary.slice(Math.max(s.eventCount, s.eventsShown));
  const bpFile = handler === "uasset-diff" && blueprintEvents(s);

  const editorOnly: Row[] = [];
  const blueprint: Row[] = [];
  const other: Row[] = [];
  const all: Placed[] = [];
  let withoutRecordOther = 0;
  for (const row of rows) {
    const r = row.record;
    if (r?.editorOnly) { editorOnly.push(row); continue; }
    const chain = r ? chainOf(handler, r) : null;
    if (chain && r) all.push({ row, chain, category: categoryOf(handler, chain[0]!) });
    else if (handler === "uasset-diff" && blueprintRow(row, bpFile)) blueprint.push(row);
    else {
      other.push(row);
      if (!r && state === "stored") withoutRecordOther++;
    }
  }

  // Undecoded level data (Readable): every such placed row of the file, in one collapsed group.
  const undecodedRows = grouped ? all.filter(p => levelEngineData(handler, s, p.row.record!)) : [];
  const undecodedSet = new Set(undecodedRows.map(p => p.row));
  const placed = all.filter(p => !undecodedSet.has(p.row));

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

  // Nesting (Readable): a whole object added or removed goes below the highest object that holds it
  // and has its own row with the same op. Only complete ids prove that: a row is directly inside the
  // nearest such object of its own id chain or, for a Unity object, the one its record names as its
  // `parent` (#81); an object without such a row ends the climb. A chain two whole-object rows share
  // proves nothing, so those rows stay apart (and never take others in). Uniqueness counts every
  // whole-object row on a chain before eligibility: cut and editor-only ones too (PR #66 F2).
  const nested = new Map<number, Nest>();
  const nestedRows = new Set<Row>();
  if (grouped) {
    const competing = new Map<string, number>();
    for (const row of rows) {
      const chain = row.record && wholeObject(row.record) ? chainOf(handler, row.record) : null;
      if (chain) competing.set(JSON.stringify(chain), (competing.get(JSON.stringify(chain)) ?? 0) + 1);
    }
    const byChain = new Map<string, Placed>();
    for (const p of placed) if (wholeObject(p.row.record!)) byChain.set(JSON.stringify(p.chain), p);
    /** The chain's one whole-object row, when no other competes with it and it can be nested or take others in. */
    const sole = (k: string) => {
      const p = byChain.get(k);
      return p && competing.get(k) === 1 && !folded.has(p.row) && entityFoldable(p.row.record!) ? p : undefined;
    };
    const inside = new Map<Placed, Placed>();
    const holds = new Map<Placed, Placed[]>();
    for (const k of byChain.keys()) {
      const p = sole(k);
      if (!p) continue;
      const r = p.row.record!;
      const above = p.chain.length > 1 ? p.chain.map((_, i) => p.chain.slice(0, i)).slice(1).reverse() : r.parent !== undefined ? [[r.parent]] : [];
      const holder = above.map(c => sole(JSON.stringify(c))).find(q => q !== undefined && q !== p && q.row.record!.op === r.op);
      if (!holder) continue;
      inside.set(p, holder);
      const list = holds.get(holder);
      if (list) list.push(p);
      else holds.set(holder, [p]);
    }
    // The parts an object's own section holds (components) first, then the objects inside it, in row order.
    const part = (p: Placed) => (p.chain.length > 1 ? 0 : 1);
    for (const list of holds.values()) list.sort((a, b) => part(a) - part(b) || a.row.index - b.row.index);
    // Down from every object that is inside none. Rows whose parents go round in a loop are below no
    // such object, so they are never reached and stay apart.
    for (const top of holds.keys()) {
      if (inside.has(top)) continue;
      const nest: Nest = { key: `nest:${top.row.index}`, rows: [], where: [], depth: [], inside: [] };
      const next = (q: Placed, depth: number) => (holds.get(q) ?? []).map(p => ({ p, q, depth })).reverse();
      const todo = next(top, 1);
      while (todo.length > 0) {
        const { p, q, depth } = todo.pop()!;
        nestedRows.add(p.row);
        nest.rows.push(p.row);
        nest.where.push(p.row.record!.section.slice(p.chain[0] === top.chain[0] ? top.chain.length : 0).map(seg => seg.label));
        nest.depth.push(depth);
        nest.inside.push(q.row);
        todo.push(...next(p, depth + 1));
      }
      nested.set(top.row.index, nest);
    }
  }
  /** Rows a section holds for a placed row: the row and the rows nested below it. */
  const weight = (p: Placed) => 1 + (nested.get(p.row.index)?.rows.length ?? 0);

  // Readable puts whole objects added or removed after the edits, in sections of their own.
  const objectRows = grouped ? placed.filter(p => !folded.has(p.row) && !nestedRows.has(p.row) && wholeObject(p.row.record!)) : [];
  const objectSet = new Set(objectRows.map(p => p.row));
  const editRows = placed.filter(p => !folded.has(p.row) && !nestedRows.has(p.row) && !objectSet.has(p.row));

  // Entity folds: rows without a field or values (an object, node or connection added or
  // removed) whose section is a leaf holding only that row, alike among one parent's children.
  // A row with rows nested below it is not a leaf.
  const chainRows = new Map<string, number>();
  const inner = new Set<string>();
  for (const p of placed) {
    const k = JSON.stringify(p.chain);
    chainRows.set(k, (chainRows.get(k) ?? 0) + 1);
    for (let d = 1; d < p.chain.length; d++) inner.add(JSON.stringify(p.chain.slice(0, d)));
  }
  const siblings = new Map<string, Placed[]>();
  for (const p of grouped ? objectRows : placed) {
    const r = p.row.record!;
    const k = JSON.stringify(p.chain);
    if (folded.has(p.row) || !entityFoldable(r) || inner.has(k) || chainRows.get(k) !== 1 || nested.has(p.row.index)) continue;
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
  const sections = (list: Placed[]): Category[] => {
    const cats = new Map<string, { category: Category; order: number; index: Map<string, Building> }>();
    for (const p of list) {
      let cat = cats.get(p.category.key);
      if (!cat) cats.set(p.category.key, (cat = { category: { key: p.category.key, title: p.category.title, folds: [], groups: [], total: 0 }, order: p.category.order, index: new Map() }));
      const w = weight(p);
      cat.category.total += w;
      let level = cat.index;
      let groups = cat.category.groups;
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
          groups.push(b.group);
        }
        b.group.total += w;
        if (d === p.chain.length - 1) b.group.rows.push(p.row);
        groups = b.group.children;
        foldsHere = b.group.folds;
        level = b.index;
      }
      if (entityFolded.has(p.row)) {
        const fold = entityFolds.get(JSON.stringify([p.category.key, p.chain.slice(0, -1)]))!.find(f => f.rows.includes(p.row))!;
        if (fold.rows[0] === p.row) foldsHere.push(fold);
      }
    }
    return [...cats.values()].sort((a, b) => a.order - b.order).map(c => c.category);
  };
  const categories = sections(editRows);
  const objects = sections(objectRows);
  const undecoded: Collapsed | null = undecodedRows.length === 0 ? null : {
    key: "undecoded", rows: undecodedRows.map(p => p.row), where: undecodedRows.map(p => p.row.record!.section.map(seg => seg.label)),
  };

  const usable = state === "stored";
  // A reason is given only for rows drawn without sections: none when every row is placed,
  // collapsed as editor-only or in its Blueprint group by usable records.
  const why: FlatReason | null = usable ? (other.length === 0 ? null : "no_identity") : rows.length === editorOnly.length ? null : state as FlatReason;
  let mode: FileView["mode"];
  let reason: FlatReason | null;
  if (folds.length > 0 || categories.length > 0 || objects.length > 0 || undecoded !== null) { mode = "sectioned"; reason = null; }
  else if (blueprint.length > 0) { mode = "blueprint"; reason = usable ? null : why; }
  else { mode = "flat"; reason = why; }
  return {
    handler, grouped, mode, reason, records: state, rows, folds, categories, objects, nested, undecoded, blueprint, editorOnly, other,
    withoutRecord: usable ? rows.length - items.length : 0, withoutRecordOther, extraLines,
  };
}

/** Every row of a category: its folds' rows, its sections' rows and the rows nested below those. */
function categoryRows(v: FileView, c: Category): Row[] {
  const out: Row[] = c.folds.flatMap(f => f.rows);
  const walk = (g: Group) => {
    for (const r of g.rows) out.push(r, ...(v.nested.get(r.index)?.rows ?? []));
    out.push(...g.folds.flatMap(f => f.rows));
    g.children.forEach(walk);
  };
  c.groups.forEach(walk);
  return out;
}

/** Every row's index placed by the view, once each (accounting, 7.2 step 4). */
export function placedIndexes(v: FileView): number[] {
  const sections = [...v.categories, ...v.objects].flatMap(c => categoryRows(v, c));
  return [v.folds.flatMap(f => f.rows), sections, v.blueprint, v.editorOnly, v.other, v.undecoded?.rows ?? []].flat().map(r => r.index);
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
  /**
   * The property's name in the unified diff (PR #62): a readable label (lib/labels.ts) where its
   * handler has a rule and no other field of the file shares it, otherwise `field`.
   */
  label: string;
  /** The exact field path as stored (`fieldTitle`), for a title and the Raw view. */
  field: string;
  /**
   * What the single side means when it is not a plain addition or removal, in the original's
   * words: a project setting `set` / `unset`, a config line `set in this file` / `no longer set in
   * this file`.
   */
  note?: string;
  /** Absent: the record has no value on that side. */
  before?: ShownValue;
  after?: ShownValue;
  /**
   * A change whose other side the file does not save (record: `op` changed, that side absent): the
   * engine's default there, whose value the reader does not know. Drawn as a line of its own, so a
   * change always reads as a previous and a new line (owner walkthrough, December 20).
   */
  unsaved?: "before" | "after";
  /**
   * The values are the reader's display text (a reference, a list, a map), not exact: shown as
   * sent, never reformatted, and never folded or compared by the page.
   */
  display?: true;
  /**
   * Data the reader does not decode changed (Unreal native data, an undecoded property value): no
   * values to show, only a note, with each side's size when the record gives one.
   */
  undecoded?: { before: string | null; after: string | null };
  /** What the two values leave unsaid (`pairRemark`). */
  remark?: string;
}

/**
 * What a change's two values leave unsaid, in words, or null (#73). A shortened value shows its first
 * difference, not every one. Values that read the same differ all the same: past the part shown, by
 * the object a name stands for, by the id of a path (Godot's `ExtResource`), or in a way their text
 * does not show.
 */
export function pairRemark(r: ProjectedRecord | null): string | null {
  if (!r?.before || !r.after) return null;
  const cut = r.before.cut === true || r.after.cut === true;
  if (r.before.text !== r.after.text) return cut ? "there may be more differences" : null;
  if (cut) return "they differ in a part that is not shown";
  if (r.before.type !== "ref" || r.after.type !== "ref") return "the values differ, but read the same here";
  return r.before.text.startsWith("ExtResource(\"res://") ? "the same path with another id" : "a different object with the same name";
}

/**
 * `pairRemark` for a row drawn in its original text, which has the values as its record has them. An
 * Unreal event's text has them whole or says what it leaves out, so it needs none.
 */
export function textRemark(row: Row): string | null {
  const remark = row.event === null ? pairRemark(row.record) : null;
  return remark !== null && (row.record!.before!.cut || row.record!.after!.cut) ? `values shortened; ${remark}` : remark;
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

/**
 * A value a template may show as exact: present, exact and uncut (F174). Byte summaries and untyped
 * text never are.
 */
const templatable = (v: RecordValue | undefined): v is RecordValue =>
  v !== undefined && v.exact === true && v.cut !== true && v.type !== "other" && v.type !== "bytes";

/**
 * A value that may be shown as the reader's display text: uncut and typed (a reference, a list, a
 * map, a string), but not exact. Shown as sent (valueformat.ts rewrites only exact numbers, vectors
 * and colours), so it says no more than the row's original text says.
 */
const displayable = (v: RecordValue | undefined): v is RecordValue =>
  v !== undefined && v.type !== "other" && v.type !== "bytes";

/** A value as a line: an exact uncut one tidied (`showValue`), any other one as sent. */
const asLine = (v: RecordValue): ShownValue => (v.exact === true && v.cut !== true ? showValue(v) : { ...showValue(v), text: v.text });
const notExact = (v: RecordValue) => v.exact !== true || v.cut === true;

/** Undecoded data: a byte summary, or a value the reader marks `(undecoded)`. */
const undecodedValue = (v: RecordValue | undefined) => v !== undefined && (v.type === "bytes" || (v.type === "other" && v.text === "(undecoded)"));

/** A byte summary's size (`{"bytes":214,"hash":"…"}`, uasset-diff), or null when it doesn't parse. */
function byteSize(v: RecordValue | undefined): string | null {
  if (v?.type !== "bytes" || v.cut) return null;
  try {
    const n = (JSON.parse(v.text) as { bytes?: unknown }).bytes;
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? plural(n, "byte") : null;
  } catch {
    return null;
  }
}

/**
 * The kinds each handler may word, and nothing else (F174). Each is a property of the section the
 * row is drawn in, so a previous and a new line under that section say what the original says:
 * - unity-diff `property`: a key path of the GameObject or component (not list or set membership,
 *   placeholders or whole objects); `override`: one property override of a prefab instance, added or
 *   removed (`m_Modification.m_Modifications.<target>.<property>`), or its changed value or
 *   reference (the same, then `value` or `objectReference`); `key`: a changed
 *   value of one animation key (`<curves>.<path>.<attribute>.<class>.<script>.curve.<time>.value`,
 *   the path empty for the root object, the time in seconds as Unity saved it);
 * - godot-diff `node`, `sub_resource`, `resource`: a property of that node or resource (not
 *   connections or editable children), plus the group template; `setting`: a project.godot setting
 *   of its section, or a key of an input action; a changed header attribute of a node, an external
 *   resource or the file (`GODOT_ATTRIBUTES`);
 * - uasset-diff `property`: a decoded property of the export in its object section, or of a
 *   Blueprint component, widget or animation; `default`: a class default; `pin`: a pin's default
 *   value or type, or what an input uses when it was linked or unlinked; `widget`, `animation`: a
 *   new name, the panel a widget is in, the order of its children; `package`: undecoded package
 *   data (a note);
 * - unreal-config-diff `setting`: a key of one plain line in its section (array commands keep their
 *   original text, which names the command).
 */
const TEMPLATE_KINDS: Record<EngineHandler, ReadonlySet<string>> = {
  "unity-diff": new Set(["property", "override", "key"]),
  "godot-diff": new Set(["node", "sub_resource", "resource", "group", "setting", "ext_resource", "file"]),
  "uasset-diff": new Set(["property", "default", "pin", "widget", "animation", "package"]),
  "unreal-config-diff": new Set(["setting"]),
};

/**
 * Header attributes of Godot nodes, external resources and files whose change is worded, with their
 * label. Maps, not objects: a field is file data, and a property named `constructor` or `__proto__`
 * must never find something inherited (PR #65 review F1).
 */
const GODOT_ATTRIBUTES: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  ["node", new Map([["@type", "Type"], ["@instance", "Instance of"]])],
  ["ext_resource", new Map([["@path", "Path"]])],
  ["file", new Map([["@uid", "UID"]])],
]);

/** What changed on a Blueprint pin (uasset-diff records, second field segment), as the note after its value. */
const PIN_NOTES: ReadonlyMap<string, string> = new Map([
  ["default", "pin default"],
  ["unused default", "pin default, not in use"],
  ["value", "pin value"],
  ["type", "pin type"],
]);

/** Named fields of a widget (uasset-diff) and their labels. A class change keeps its text, which shortens the paths. */
const WIDGET_FIELDS: ReadonlyMap<string, string> = new Map([["parent", "Parent"], ["order of children", "Order of children"]]);

/**
 * The plain wording of a row, or null when its original text is shown instead. A template needs a
 * kind its handler may word (TEMPLATE_KINDS), a record whose field is present and uncut, values
 * that are uncut, and an original text the response did not cut (cut text is shown as it is, 7.3).
 * Two long values are the exception (#73): the record has both, cut around their first difference and
 * marked so, while a text cut because of them may end before it.
 * Only rows drawn in their section may use it (`planOf`): without the section, the original text is
 * the only thing that names the object (F174).
 *
 * A change is a previous and a new line (owner walkthrough, December 20): exact values as such;
 * display-only values as sent (`display`); a side the file does not save as its own line
 * (`unsaved`); undecoded data as a note (`undecoded`). Additions and removals need exact values,
 * except a prefab override's: what it sets is often a reference, shown by its object's name (#81).
 */
export function wording(handler: EngineHandler, r: ProjectedRecord | null): Worded | null {
  if (!r || r.fieldCut || !r.field || r.field.length === 0) return null;
  if ((r.rowCut || r.textCut) && !(r.op === "changed" && r.before && r.after && (r.before.cut || r.after.cut))) return null;
  if (!TEMPLATE_KINDS[handler].has(r.kind)) return null;
  // An animation key's object path is empty for the root object; no other field has an empty segment.
  const animationKey = handler === "unity-diff" && r.kind === "key";
  if (r.field.some((f, i) => f.length === 0 && !(animationKey && i === 1))) return null;
  let title = fieldTitle(r.field);
  let label: string | null = null;
  let note: string | undefined;
  if (handler === "godot-diff") {
    const groups = r.field.length === 1 && r.field[0] === "@groups";
    if (r.kind === "group" || groups) {
      if (!(r.kind === "group" && groups)) return null;
      if (r.op === "added" && templatable(r.after) && !r.before) return { title: "Added to group", label: "Groups", field: "@groups", after: showValue(r.after) };
      if (r.op === "removed" && templatable(r.before) && !r.after) return { title: "Removed from group", label: "Groups", field: "@groups", before: showValue(r.before) };
      return null;
    }
    // Attributes (`@type`, `@instance`, `@parent`…) are the header, not a property: only a rename,
    // and a change of the attributes GODOT_ATTRIBUTES names, are worded.
    const attribute = r.field.length === 1 ? GODOT_ATTRIBUTES.get(r.kind)?.get(r.field[0]!) : undefined;
    const rename = r.op === "renamed" && r.field.length === 1 && r.field[0] === "@name";
    if (attribute !== undefined && r.op === "changed") label = attribute;
    else if (r.kind === "ext_resource" || r.kind === "file" || (r.field.some(f => f.startsWith("@")) && !rename)) return null;
  }
  const override = handler === "unity-diff" && r.kind === "override";
  if (override) {
    // One override: the property path is its label; the target object stays in the title.
    const f = r.field;
    if (f[0] !== "m_Modification" || f[1] !== "m_Modifications") return null;
    if (r.op === "changed" ? f.length !== 5 || (f[4] !== "value" && f[4] !== "objectReference") : f.length !== 4) return null;
    label = unityPath(f[3]!) ?? f[3]!;
    note = "prefab override";
    title = `${f[3]}${f[4] === "objectReference" ? " reference" : ""} (override on ${f[2]})`;
  }
  if (animationKey) {
    const f = r.field;
    if (r.op !== "changed" || f.length !== 8 || f[5] !== "curve" || f[7] !== "value" || !/^-?\d+(?:\.\d+)?(?:[eE]-?\d+)?$/.test(f[6]!)) return null;
    label = `${f[1] ? `${f[1]} › ` : ""}${unityName(f[2]!) ?? f[2]} key at ${f[6]} s`;
    note = "animation key";
    title = `${f[0]} ${f[1] || "(root)"} ${f[2]} key at ${f[6]} s`;
  }
  if (handler === "uasset-diff" && r.kind === "pin") {
    note = r.field.length === 2 ? PIN_NOTES.get(r.field[1]!) : undefined;
    if (note === undefined) return null;
    label = r.field[0]!;
  }
  if (handler === "uasset-diff" && (r.kind === "widget" || r.kind === "animation") && r.op === "changed") {
    label = WIDGET_FIELDS.get(title) ?? null;
    if (label === null) return null;
  }
  // Package data is only ever a note: its payloads are not decoded.
  if (handler === "uasset-diff" && r.kind === "package") {
    if (r.op !== "changed" || !undecodedValue(r.before) || !undecodedValue(r.after)) return null;
    label = r.field.length === 1 && r.field[0] === "trailer" ? "Package payloads" : `Package ${title}`;
  }
  // An empty config value reads as nothing in a template, and one with white space at an edge as
  // the same value without it; the original text quotes both.
  const quoted = (v: RecordValue | undefined) => v !== undefined && (v.text === "" || /^\s|\s$/.test(v.text));
  if (handler === "unreal-config-diff" && (quoted(r.before) || quoted(r.after))) return null;
  if (handler === "uasset-diff" && r.field.length === 1 && r.field[0] === "$native") label = "Engine data";
  label ??= readableField(handler, r.kind, r.field, r.before, r.after) ?? title;
  const noted = note !== undefined ? { note } : {};
  const setting = handler === "godot-diff" && r.kind === "setting";
  // A config file is one layer: a line it no longer has leaves the value to other files or the code.
  const layer = handler === "unreal-config-diff";
  /** The one side of an addition or removal: exact, or for an override as the reader shows it. */
  const single = (v: RecordValue | undefined): v is RecordValue => (override ? displayable(v) : templatable(v));
  const sideOf = (v: RecordValue): ShownValue => {
    // Unity stores an empty text and a reference set to None alike: neither a value nor a reference.
    if (override && v.type === "string" && !v.exact && v.text === '""') return { ...showValue(v), text: "none or empty" };
    return asLine(v);
  };
  switch (r.op) {
    case "changed":
    case "renamed": {
      if (r.op === "changed" && (undecodedValue(r.before) || undecodedValue(r.after))) {
        if (r.before?.cut || r.after?.cut) return null;
        return { title, label, field: title, undecoded: { before: byteSize(r.before), after: byteSize(r.after) } };
      }
      if (r.before && r.after) {
        if (!displayable(r.before) || !displayable(r.after)) return null;
        // A shortened value is a line too, marked so (its `cut`): never a sentence with an arrow.
        const display = notExact(r.before) || notExact(r.after);
        // Two values that read the same would say nothing changed: the original text says what did.
        if (r.before.text === r.after.text) return null;
        const before = asLine(r.before);
        const after = asLine(r.after);
        if (before.text === after.text) return null;
        if (r.op === "renamed") return { title: "Renamed", label: "Name", field: title, before, after, ...(display && { display: true as const }) };
        const remark = pairRemark(r);
        return { title, label, field: title, before, after, ...noted, ...(display && { display: true as const }), ...(remark !== null && { remark }) };
      }
      // One side not saved in the file: the engine's default there.
      if (r.op !== "changed") return null;
      const side = r.before ?? r.after;
      if (!displayable(side)) return null;
      const display = notExact(side);
      const value = asLine(side);
      return { title, label, field: title, ...noted, ...(r.before ? { before: value, unsaved: "after" as const } : { after: value, unsaved: "before" as const }), ...(display && { display: true as const }) };
    }
    case "added":
      if (r.before || !single(r.after)) return null;
      // A project setting that is not written has its default: "set" and "unset", as the original says.
      return { title: `${title} ${setting || layer ? "set" : "added"}`, label, field: title, ...noted, ...(setting && { note: "set" }), ...(layer && { note: "set in this file" }), after: sideOf(r.after), ...(notExact(r.after) && { display: true as const }) };
    case "removed":
      if (r.after || !single(r.before)) return null;
      return { title: `${title} ${layer ? "no longer set in this file" : setting ? "unset" : "removed"}`, label, field: title, ...noted, ...(setting && { note: "unset" }), ...(layer && { note: "no longer set in this file" }), before: sideOf(r.before), ...(notExact(r.before) && { display: true as const }) };
    default:
      return null;
  }
}

// ---------------------------------------------------------------- what is drawn

/** Whether a row's text was cut, by the handler or the response. Without a record it is not known. */
export const textCut = (row: Row): boolean => row.record?.rowCut === true || row.record?.textCut === true;

/** One line of a file's table, in order. Every change row of the view is in exactly one line (F175). */
export type PlanLine =
  | { t: "heading"; key: string; text: string; count: number; depth: number; strong: boolean; title?: string }
  /**
   * A change row. `words`: its template, only for a row drawn in its section (F174); `label`: the
   * section of a section that holds only this row, drawn inline instead of as a heading.
   */
  | { t: "row"; key: string; row: Row; depth: number; label?: string; labelCut?: boolean; words: Worded | null; cut: boolean }
  /** Alike rows on several objects; it opens to every original row, each with its section path and cut flag. */
  | { t: "fold"; key: string; fold: Fold; depth: number; words: Worded | null; members: Array<{ row: Row; where: string[]; cut: boolean }> }
  /**
   * A Blueprint or Blackboard event in its existing group. `words`: its template, only when its
   * record names the node, component or defaults it belongs to (`eventPath`), drawn above it.
   */
  | { t: "event"; key: string; row: Row; cut: boolean; words: Worded | null; path: string[] }
  /**
   * Readable only: a whole object added or removed, in its original wording, with the objects inside
   * it added or removed with it (`FileView.nested`), listed on request as a tree.
   */
  | { t: "nest"; key: string; row: Row; depth: number; label?: string; labelCut?: boolean; cut: boolean; members: NestMember[] }
  /**
   * Readable only: changes whose data LoreHub can't read, one note that opens to every row with its
   * sizes. A level's engine data (`depth` 0, each with the object it is in, `where`), or two or more
   * of one object, after its other changes.
   */
  | { t: "undecoded"; key: string; depth: number; members: Array<{ row: Row; where: string[]; cut: boolean; words: Worded }> };

/** Owners whose name alone doesn't say what they are. */
const NAMED_OWNER: ReadonlyMap<string, string> = new Map([["component", "Component"], ["widget", "Widget"], ["animation", "Animation"]]);

/**
 * One row of a nest's tree. `shown`: the part of its original text (from, to) that its place in the
 * tree does not already say; the whole text when that is not certain. `thing`: Unity only.
 */
export interface NestMember { row: Row; where: string[]; cut: boolean; depth: number; shown: [number, number]; thing?: UnityThing }

/** Steps of a nest's tree that are drawn indented; a row further down keeps its whole text. */
export const NEST_LEVELS = 8;

/**
 * The part of a nested Unity row's text to show under the row it is directly inside: a component's
 * type, or an object's text after the path of the object above it. Only where the text starts with
 * exactly those section labels, none of them shortened.
 */
function shownPart(handler: EngineHandler, row: Row, inside: Row, depth: number): [number, number] {
  const all: [number, number] = [0, row.text.length];
  const own = row.record!.section, above = inside.record!.section.at(-1)!;
  if (handler !== "unity-diff" || depth > NEST_LEVELS || above.cut || own.some(s => s.cut)) return all;
  const from = above.label.length + 1;
  if (own.length === 1) return row.text.startsWith(`${above.label}/`) ? [from, row.text.length] : all;
  const type = own.at(-1)!.label;
  return row.text.startsWith(`${above.label}/${type}: `) ? [from, from + type.length] : all;
}

/**
 * What a Blueprint event's record says it belongs to, below its graph (the group heading names the
 * graph): a node, a component, a widget, the class defaults. Empty when a segment has no id or a cut
 * label, so a worded event never loses its object (F174). A component, a widget and an animation
 * read as such.
 */
export function eventPath(r: ProjectedRecord | null): string[] {
  if (!r || r.section.length === 0 || r.section.some(s => s.id === undefined || s.cut)) return [];
  const below = r.section.filter(s => !s.id!.startsWith("graph:"));
  return below.map(s => {
    const what = NAMED_OWNER.get(s.id!.slice(0, s.id!.indexOf(":")));
    return what === undefined ? s.label : `${what} ${s.label}`;
  });
}

/** A uasset-diff record about the package itself (section `package`), which names no object. */
const wholePackage = (h: EngineHandler, r: ProjectedRecord | null): boolean =>
  h === "uasset-diff" && r?.kind === "package" && r.section.length === 1 && r.section[0]!.id === "package" && !r.section[0]!.cut;

/** The change rows a line stands for: a fold all of its rows, a heading none. */
export function lineRows(l: PlanLine): number {
  switch (l.t) {
    case "heading": return 0;
    case "fold": return l.fold.rows.length;
    case "nest": return 1 + l.members.length;
    case "undecoded": return l.members.length;
    default: return 1;
  }
}

const rowLine = (row: Row, depth: number, words: Worded | null, label?: string, labelCut = false): PlanLine =>
  ({ t: "row", key: `r:${row.index}`, row, depth, words, cut: textCut(row), ...(label !== undefined && { label }), ...(labelCut && { labelCut }) });

function foldLine(handler: EngineHandler, fold: Fold, depth: number): PlanLine {
  return {
    t: "fold", key: `fold:${fold.key}`, fold, depth, words: wording(handler, fold.rows[0]!.record),
    members: fold.rows.map((row, i) => ({ row, where: fold.where[i]!, cut: textCut(row) })),
  };
}

/**
 * The lines of the table (editor-only rows are apart: `editorOnlyLines`). Plain view: repeated
 * changes, then the sections. Readable (`view.grouped`): the sections of decoded edits first, then
 * repeated changes, then whole objects added or removed per category, then a level's undecoded
 * engine data; Blueprint groups and Other changes follow as in the plain view.
 */
export function planOf(view: FileView, semantic: SemanticDiff): PlanLine[] {
  const h = view.handler;
  const out: PlanLine[] = [];
  const thing = h === "unity-diff" ? unityThings(view.rows.map(r => r.record)) : null;
  const repeated = () => {
    if (view.folds.length === 0) return;
    out.push({ t: "heading", key: "folds", text: "Repeated changes", count: view.folds.reduce((n, f) => n + f.rows.length, 0), depth: 0, strong: true });
    for (const f of view.folds) out.push(foldLine(h, f, 0));
  };
  /** A row, or a whole object with the objects nested below it. */
  const line = (row: Row, depth: number, label?: string, labelCut = false): PlanLine => {
    const nest = view.nested.get(row.index);
    if (!nest) return rowLine(row, depth, wording(h, row.record), label, labelCut);
    return {
      t: "nest", key: `r:${row.index}`, row, depth, cut: textCut(row), ...(label !== undefined && { label }), ...(labelCut && { labelCut }),
      members: nest.rows.map((r, i) => ({
        row: r, where: nest.where[i]!, cut: textCut(r), depth: nest.depth[i]!, shown: shownPart(h, r, nest.inside[i]!, nest.depth[i]!), ...(thing && { thing: thing(r.record!) }),
      })),
    };
  };
  const undecoded = (key: string, depth: number, rows: readonly Row[], where: (i: number) => string[]): PlanLine =>
    ({ t: "undecoded", key, depth, members: rows.map((row, i) => ({ row, where: where(i), cut: textCut(row), words: wording(h, row.record)! })) });
  const walk = (g: Group) => {
    if (g.rows.length === 1 && g.folds.length === 0 && g.children.length === 0) {
      out.push(line(g.rows[0]!, g.depth, g.label, g.labelCut));
      return;
    }
    out.push({ t: "heading", key: `g:${g.key}`, text: g.label, count: g.total, depth: g.depth, strong: false, ...(g.labelCut && { title: "Name shortened" }) });
    // Readable: what can be read first, then the rest of the object's own changes as one note.
    const unread = view.grouped ? g.rows.filter(r => wording(h, r.record)?.undecoded !== undefined) : [];
    const together = new Set(unread.length > 1 ? unread : []);
    for (const r of g.rows) if (!together.has(r)) out.push(line(r, g.depth + 1));
    for (const f of g.folds) out.push(foldLine(h, f, g.depth + 1));
    if (together.size > 0) out.push(undecoded(`u:${g.key}`, g.depth + 1, unread, () => []));
    g.children.forEach(walk);
  };
  if (!view.grouped) repeated();
  for (const c of view.categories) {
    if (c.title !== null && (view.categories.length > 1 || h !== "unity-diff")) out.push({ t: "heading", key: `c:${c.key}`, text: c.title, count: c.total, depth: 0, strong: true });
    for (const f of c.folds) out.push(foldLine(h, f, 0));
    c.groups.forEach(walk);
  }
  if (view.grouped) {
    repeated();
    for (const c of view.objects) {
      // The count is of rows, components included, so a Unity heading names them (#81).
      const things = thing ? new Set(categoryRows(view, c).map(r => (thing(r.record!) === "component" ? "components" : "objects"))) : null;
      const what = things?.has("components") ? (things.has("objects") ? "Objects and components" : "Components") : c.title ?? "Objects";
      out.push({ t: "heading", key: `o:${c.key}`, text: `${what} added or removed`, count: c.total, depth: 0, strong: true });
      for (const f of c.folds) out.push(foldLine(h, f, 0));
      c.groups.forEach(walk);
    }
    const u = view.undecoded;
    if (u) {
      out.push({ t: "heading", key: "engine-data", text: "Engine data", count: u.rows.length, depth: 0, strong: true });
      out.push(undecoded(u.key, 0, u.rows, i => u.where[i]!));
    }
  }
  if (view.blueprint.length > 0) {
    const byEvent = new Map(view.blueprint.map(r => [r.event!, r]));
    for (const g of groupEventList(semantic, view.blueprint.map(r => r.event!), e => byEvent.get(e)?.record?.section[0]?.id)) {
      out.push({ t: "heading", key: `bp:${g.key}`, text: g.title, count: g.events.length, depth: 0, strong: true, ...(g.graphId !== null && { title: `Graph id ${g.graphId}` }) });
      for (const e of g.events) {
        const row = byEvent.get(e)!;
        const path = eventPath(row.record);
        out.push({ t: "event", key: `e:${row.index}`, row, cut: textCut(row), path, words: path.length > 0 ? wording(h, row.record) : null });
      }
    }
  }
  if (view.other.length > 0) {
    // In a flat file every row is here, and the note above the table says why; no heading needed then.
    if (view.mode !== "flat") out.push({ t: "heading", key: "other", text: "Other changes", count: view.other.length, depth: 0, strong: true });
    // Not in a section: the original text is all that names the object, so it is never reworded (F174).
    // Package data is the whole file, not an object: its note loses no name.
    for (const r of view.other) out.push(rowLine(r, 0, wholePackage(h, r.record) ? wording(h, r.record) : null));
  }
  return distinctLabels(out);
}

/**
 * Readable labels that two different fields of one file would share are replaced by their exact
 * fields (lib/labels.ts): a label never makes two properties read as one. A prefab override is
 * compared with the other overrides of its own prefab instance, whose name is above it: its exact
 * field names an object of the source prefab, so two instances never share one. A repeated override
 * is compared with the other repeated ones, and with the overrides of every instance it is on.
 */
export function distinctLabels(lines: PlanLine[]): PlanLine[] {
  const fields = new Map<string, Set<string>>();
  /** The rows a wording stands for; `fold`: they are a repeated change. */
  interface Labelled { rows: readonly Row[]; words: Worded; fold: boolean }
  const labelled = (l: PlanLine): Labelled[] =>
    l.t === "undecoded" ? l.members.map(m => ({ rows: [m.row], words: m.words, fold: false }))
      : (l.t === "row" || l.t === "fold") && l.words ? [{ rows: l.t === "fold" ? l.fold.rows : [l.row], words: l.words, fold: l.t === "fold" }] : [];
  /** Where a wording's label must not be another field's too. */
  const keys = ({ rows, fold }: Labelled, label: string): string[] => {
    const instances = () => rows.map(r => r.record!.section.map(s => s.id));
    const places = rows[0]?.record?.kind !== "override" ? [null] : fold ? ["overrides", ...instances()] : instances();
    return places.map(p => JSON.stringify([p, label]));
  };
  const all = lines.flatMap(labelled);
  for (const w of all) {
    if (w.words.label === w.words.field) continue;
    for (const k of keys(w, w.words.label)) {
      const set = fields.get(k) ?? new Set<string>();
      set.add(w.words.field);
      fields.set(k, set);
    }
  }
  // An exact field that reads like another field's label is a clash too.
  for (const w of all) for (const k of keys(w, w.words.field)) fields.get(k)?.add(w.words.field);
  const distinct = (w: Labelled): Worded =>
    w.words.label !== w.words.field && keys(w, w.words.label).some(k => fields.get(k)!.size > 1) ? { ...w.words, label: w.words.field } : w.words;
  return lines.map(l => {
    if (l.t === "undecoded") return { ...l, members: l.members.map(m => ({ ...m, words: distinct({ rows: [m.row], words: m.words, fold: false }) })) };
    const [w] = labelled(l);
    return (l.t === "row" || l.t === "fold") && w ? { ...l, words: distinct(w) } : l;
  });
}

/** Editor-only rows, collapsed apart: original text only, since they are drawn outside their sections. */
export const editorOnlyLines = (view: FileView): PlanLine[] => view.editorOnly.map(r => rowLine(r, 0, null));

/** Every row index in a plan, once per appearance (accounting: with `editorOnlyLines`, each row exactly once). */
export function planIndexes(lines: PlanLine[]): number[] {
  const out: number[] = [];
  for (const l of lines) {
    if (l.t === "fold" || l.t === "undecoded") for (const m of l.members) out.push(m.row.index);
    else if (l.t === "nest") { out.push(l.row.index); for (const m of l.members) out.push(m.row.index); }
    else if (l.t !== "heading") out.push(l.row.index);
  }
  return out;
}

/** Lines drawn before "Show all" (approved: 25). */
export const PREVIEW_LINES = 25;

/**
 * The lines drawn at first: the first `limit` change lines (a fold is one line), with no heading
 * left without a line under it. The counts are of change rows, folded ones included (F175):
 * `total` in the table, `hidden` of those not drawn yet.
 */
export function previewOf(lines: PlanLine[], limit = PREVIEW_LINES): { lines: PlanLine[]; total: number; hidden: number } {
  const total = lines.reduce((n, l) => n + lineRows(l), 0);
  let n = 0;
  const end = lines.findIndex(l => l.t !== "heading" && ++n > limit);
  if (end < 0) return { lines, total, hidden: 0 };
  let shown = lines.slice(0, end);
  while (shown.length > 0 && shown[shown.length - 1]!.t === "heading") shown = shown.slice(0, -1);
  return { lines: shown, total, hidden: total - shown.reduce((k, l) => k + lineRows(l), 0) };
}

/** The note for rows sent without their record, saying where they are drawn (F175). */
export function withoutRecordNotice(view: FileView): string | null {
  const n = view.withoutRecord;
  if (n === 0) return null;
  const sent = `${plural(n, "change was", "changes were")} sent without ${n === 1 ? "its record" : "their records"}`;
  if (view.withoutRecordOther === n) return `${sent} and ${n === 1 ? "is" : "are"} listed under Other changes as recorded.`;
  if (view.withoutRecordOther === 0) return `${sent} and ${n === 1 ? "is" : "are"} listed in ${n === 1 ? "its" : "their"} Blueprint group as recorded.`;
  return `${sent}: ${view.withoutRecordOther} ${view.withoutRecordOther === 1 ? "is" : "are"} listed under Other changes and ${n - view.withoutRecordOther} in ${n - view.withoutRecordOther === 1 ? "its" : "their"} Blueprint group, as recorded.`;
}
