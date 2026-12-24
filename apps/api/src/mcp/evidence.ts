/**
 * Read-only MCP (docs/mcp.md): the evidence the tools return and search, taken only from a projected
 * report, the same `ReportLookup` the browser receives (report-projection.ts). Nothing here reads a
 * stored report, an asset or Lore, so the tools can return and match only what a person signed in
 * to LoreHub could already see on the revision page.
 *
 * A row is one change as the page lists it: event i of a uasset-diff file, else summary line i
 * (i < eventsShown), with record i when the response carried it. Pure functions.
 */
import type { ProjectedRecord, RecordValue, ReportFile, RevisionReport, SemanticEvent } from "@lorehub/api-types";
import { cutDisplay } from "../report-projection.ts";
import { unlisted, type Unlisted } from "./unlisted.ts";

/** Characters of one returned text field (record values are already at most 200). */
export const FIELD_CHARS = 200;
/** Characters of a row's display text. */
export const ROW_TEXT_CHARS = 300;

export const cut = (text: string, max = FIELD_CHARS): string => cutDisplay(text, max);

export interface Row { index: number; handler: string | null; text: string; event: SemanticEvent | null; record: ProjectedRecord | null }

/** The rows of one file entry as the change view lists them (apps/web/src/lib/changeview.ts). */
export function rowsOf(file: ReportFile): Row[] {
  const s = file.semantic;
  if (!s) return [];
  const items = s.records?.items ?? [], handler = file.handler;
  if (handler === "uasset-diff") return s.events.map((event, index) => ({ index, handler, text: event.text, event, record: items[index] ?? null }));
  return s.summary.slice(0, s.eventsShown).map((text, index) => ({ index, handler, text, event: null, record: items[index] ?? null }));
}

export type Engine = "unity" | "godot" | "unreal";
export const ENGINE_HANDLERS: Readonly<Record<Engine, readonly string[]>> = {
  unity: ["unity-diff"], godot: ["godot-diff"], unreal: ["uasset-diff", "unreal-config-diff"],
};
/** The paths those handlers take, for files a report names no handler for (added, removed or unchanged ones are given to none). */
export const ENGINE_PATHS: Readonly<Record<Engine, readonly RegExp[]>> = {
  unity: [/\.(?:unity|prefab|asset|mat|anim|controller)$/i],
  godot: [/\.(?:tscn|tres)$/i, /(?:^|\/)project\.godot$/i],
  unreal: [/\.(?:uasset|umap)$/i, /(?:^|\/)Config\/(?:[^/]+\/)*[^/]+\.[iI][nN][iI]$/],
};

/**
 * Search filters, all optional, all combined with AND. Text filters are compared as lower-case
 * literal substrings (no patterns); `operation` and `kind` are exact, lower-case.
 */
export interface Filters {
  query?: string;
  path?: string;
  object?: string;
  property?: string;
  operation?: string;
  kind?: string;
  engine?: Engine;
}

/** Filters only a row's structured fields can satisfy (`query` can also be satisfied by the file's path). */
export const hasFieldFilters = (f: Filters): boolean =>
  f.object !== undefined || f.property !== undefined || f.operation !== undefined || f.kind !== undefined;

const has = (text: string | undefined | null, needle: string): boolean => text != null && text.toLowerCase().includes(needle);

const ofEngine = (file: ReportFile, engine: Engine): boolean =>
  file.handler !== null ? ENGINE_HANDLERS[engine].includes(file.handler) : ENGINE_PATHS[engine].some(p => p.test(file.path));

/** The file passes the path and engine filters. */
export function fileSelected(file: ReportFile, f: Filters): boolean {
  if (f.engine !== undefined && !ofEngine(file, f.engine)) return false;
  if (f.path !== undefined && !has(file.path, f.path) && !has(file.previousPath, f.path)) return false;
  return true;
}

/** `query` names this file's path or previous path: one file-level match, whatever its rows say. */
export const pathNamesQuery = (file: ReportFile, f: Filters): boolean =>
  f.query !== undefined && (has(file.path, f.query) || has(file.previousPath, f.query));

/**
 * Whether a file that was not compared whole may hold a match the report doesn't list. A file added
 * or removed as a whole may, but only of that operation. One whose content did not change can't (it
 * was moved), unless it is a copy: its content is new at that path.
 */
export function mayHoldMatch(file: ReportFile, f: Filters): boolean {
  if (file.processing !== "skipped") return true;
  const op = file.kind === "copied" ? "added" : file.kind;
  return (op === "added" || op === "removed") && (f.operation === undefined || f.operation === op);
}

/** Every row field `query` looks at. */
function rowFields(row: Row): (string | undefined)[] {
  const e = row.event, r = row.record;
  return [
    row.text, e?.name, e?.graph?.name, e?.op, e?.kind,
    r?.op, r?.kind, ...(r?.section.flatMap(s => [s.label, s.id]) ?? []), ...(r?.field ?? []), r?.before?.text, r?.after?.text,
  ];
}

/**
 * Why a row's evidence can't decide a filter: `no_record` (the field the filter needs is not in
 * the report: the row is text only), `cut` (that field was shortened, so a substring may be in
 * the part left out) or `not_itemized` (the row stands for more than it lists, a whole added node
 * for example, and the filter could match what it leaves out: unlisted.ts).
 */
export type UndeterminedReason = "no_record" | "cut" | "not_itemized";

/** A row against the row filters: a match, a definite non-match, or undetermined (and why). */
export type Verdict = { verdict: "match" } | { verdict: "no" } | { verdict: "undetermined"; reason: UndeterminedReason };

type Test = true | false | UndeterminedReason;

/** Values with parts of their own, which no property path names: a dictionary's keys, a list's elements, a struct's fields. */
const HAS_PARTS: ReadonlySet<RecordValue["type"]> = new Set(["list", "map", "other"]);
const IS_PLAIN: ReadonlySet<RecordValue["type"]> = new Set(["bool", "int", "float", "string"]);
/**
 * A struct in an Unreal config file or on a Blueprint pin is text, `(Name="A",X=1)`, `X=1 Y=2` or `1.0, 2.0`,
 * and the report stores it as a string. A text without its start ("…") may be one; without its end it still shows.
 */
const STRUCT_TEXT = /^(?:…|["\s]*(?:\(|[\w.]+=|-?[\d.]+\s*,))/;
const isStructText = (handler: string | null, v: RecordValue): boolean =>
  v.type === "string" && handler !== null && ENGINE_HANDLERS.unreal.includes(handler) && STRUCT_TEXT.test(v.text);

/** A list position is a part of its own in a stored path (`items.[2]`), and `items[2]` in the row's text. Either spelling finds it. */
const withPositions = (path: string): string => path.replaceAll(".[", "[");

/** Whether `wanted` names something below `path`: `size.x` below `shape.size`, `items[2]` below `items`. */
const isBelow = (path: string, wanted: string): boolean =>
  [...wanted.matchAll(/[.[]/g)].some(m => m.index > 0 && path.endsWith(wanted.slice(0, m.index)));

function propertyTest({ record: r, handler }: Row, rest: Unlisted | null, wanted: string): Test {
  if (r === null) return "no_record";
  const path = (r.field ?? []).join(".").toLowerCase();
  if (path.includes(wanted) || withPositions(path).includes(withPositions(wanted))) return true;
  const below = isBelow(withPositions(path), withPositions(wanted));
  if (rest !== null && (rest.property(wanted) || below)) return "not_itemized";
  if (r.fieldCut) return "cut";
  const values = [r.before, r.after].filter(v => v !== undefined);
  if (below && values.some(v => !IS_PLAIN.has(v.type) || isStructText(handler, v))) return "not_itemized";
  const parts = values.filter(v => HAS_PARTS.has(v.type) || isStructText(handler, v));
  return parts.some(v => has(v.text, wanted)) ? "not_itemized" : parts.some(v => v.cut) ? "cut" : false;
}

/** Unity records a rename as another `m_Name` of the object, for a prefab instance as an override of it. */
function isUnityRename({ handler, record: r }: Row): boolean {
  if (handler === null || !ENGINE_HANDLERS.unity.includes(handler) || r?.op !== "changed" || r.field === undefined) return false;
  return r.kind === "override" ? r.field.at(-2) === "m_Name" && r.field.at(-1) === "value" : r.field.length === 1 && r.field[0] === "m_Name";
}

/**
 * The names a row has for its object besides its sections', and whether one was shortened: every node
 * a link's text names (a rewired one also the node it was linked to before), an input action's own name
 * (its section is only `[input]`), both names of a renamed object, and the nodes an Unreal input was or
 * is now linked to ("from Get Health, Get Armor").
 */
function otherNames(row: Row, op: string | undefined, kind: string | undefined): { names: (string | undefined)[]; cut?: boolean } {
  const r = row.record;
  if (kind === "link") return { names: [row.text.slice(row.text.indexOf(": ") + 1)], cut: r?.rowCut || r?.textCut };
  if (kind === "input_action") return { names: r?.field ?? [], cut: r?.fieldCut };
  if (kind === "pin") {
    const linked = [r?.before, r?.after].filter(v => v?.type === "ref" && v.text.startsWith("from "));
    return { names: linked.map(v => v!.text.slice("from ".length)), cut: linked.some(v => v!.cut) };
  }
  if (op === "renamed" || isUnityRename(row)) return { names: [r?.before?.text, r?.after?.text], cut: r?.before?.cut || r?.after?.cut };
  return { names: [] };
}

/**
 * Tests a row against every given row filter (AND). One definite failure makes it a non-match;
 * otherwise a filter the row's evidence can't decide makes it undetermined, never a non-match.
 * `queryOnPath`: the file's path already satisfies `query` for every row of the file.
 */
export function rowVerdict(row: Row, f: Filters, queryOnPath: boolean): Verdict {
  const e = row.event, r = row.record;
  const op = r?.op ?? e?.op, kind = r?.kind ?? e?.kind;
  const rest = op === undefined || kind === undefined ? null : unlisted(row.handler, op, kind, r, row.text);
  const tests: Test[] = [];
  if (f.query !== undefined && !queryOnPath) {
    const found = rowFields(row).some(t => has(t, f.query!));
    const shortened = r !== null && (r.rowCut || r.textCut || r.fieldCut || r.section.some(s => s.cut) || r.before?.cut || r.after?.cut);
    tests.push(found ? true : shortened ? "cut" : r === null ? "no_record" : rest !== null && !rest.shown ? "not_itemized" : false);
  }
  if (f.object !== undefined) {
    const others = otherNames(row, op, kind);
    const objects = [...(r?.section.flatMap(s => [s.label, s.id]) ?? []), e?.name, e?.graph?.name, ...others.names];
    tests.push(objects.some(t => has(t, f.object!)) ? true
      : r === null ? "no_record" : others.cut || r.section.some(s => s.cut) ? "cut" : rest?.objects ? "not_itemized" : false);
  }
  if (f.property !== undefined) tests.push(propertyTest(row, rest, f.property));
  const exact = (value: string | undefined, wanted: string, leftOut: boolean | undefined): Test =>
    (value === undefined ? "no_record" : value.toLowerCase() === wanted ? true : leftOut ? "not_itemized" : false);
  if (f.operation !== undefined) tests.push(exact(op, f.operation, rest?.operations));
  if (f.kind !== undefined) tests.push(exact(kind, f.kind, rest?.kinds === "any" || rest?.kinds.includes(f.kind)));
  if (tests.includes(false)) return { verdict: "no" };
  const reason = tests.find((t): t is UndeterminedReason => t !== true);
  return reason === undefined ? { verdict: "match" } : { verdict: "undetermined", reason };
}

// ---------------------------------------------------------------- what is returned

export interface ValueOut { type: RecordValue["type"]; text: string; cut?: true }
export interface RowOut {
  row: number;
  op?: string;
  kind?: string;
  /** Section labels, outermost first, joined with " > ". */
  object?: string;
  /** The exact ids the handler matched on, outermost first, where present. */
  ids?: string[];
  /** The field path, joined with ".". */
  property?: string;
  before?: ValueOut;
  after?: ValueOut;
  graph?: string;
  text: string;
  /** What was shortened: `text` (this answer or the handler cut the row text), `values`, `object`, `property`, `graph`. */
  cut?: string[];
  /** The row has no structured record in the report: only `text` (and event fields) are known. */
  noRecord?: true;
  /** Shortened further to fit the answer (oversized-match policy): get_semantic_diff returns the row whole. */
  compact?: true;
}

const value = (v: RecordValue | undefined, cuts: Set<string>): ValueOut | undefined => {
  if (!v) return undefined;
  const text = cut(v.text);
  if (v.cut || text !== v.text) cuts.add("values");
  return { type: v.type, text, ...((v.cut || text !== v.text) && { cut: true as const }) };
};

/** A row, compact: structured fields first, display text cut, cut fields listed. */
export function rowOut(row: Row): RowOut {
  const cuts = new Set<string>();
  const r = row.record, e = row.event;
  const out: RowOut = { row: row.index, text: cut(row.text, ROW_TEXT_CHARS) };
  if (out.text !== row.text || r?.rowCut || r?.textCut) cuts.add("text");
  const op = r?.op ?? e?.op, kind = r?.kind ?? e?.kind;
  if (op) out.op = cut(op, 40);
  if (kind) out.kind = cut(kind, 40);
  if (r) {
    if (r.section.length > 0) {
      const object = r.section.map(s => s.label).join(" > ");
      out.object = cut(object);
      if (out.object !== object || r.section.some(s => s.cut)) cuts.add("object");
      const ids = r.section.flatMap(s => (s.id === undefined ? [] : [cut(s.id, FIELD_CHARS)]));
      if (ids.length > 0) out.ids = ids;
    }
    if (r.field && r.field.length > 0) {
      const property = r.field.join(".");
      out.property = cut(property);
      if (out.property !== property || r.fieldCut) cuts.add("property");
    }
    const before = value(r.before, cuts), after = value(r.after, cuts);
    if (before) out.before = before;
    if (after) out.after = after;
  } else {
    out.noRecord = true;
    if (e && out.object === undefined && e.name) out.object = cut(e.name);
  }
  if (e?.graph) out.graph = cut(e.graph.name);
  if (cuts.size > 0) out.cut = [...cuts];
  return out;
}

/**
 * How completely a file was compared, in one word, with the typed reasons:
 * - `complete`: compared, nothing left out by the handler;
 * - `partial`: compared with something left out (`limitations` say what);
 * - `not_compared`: added, removed or unchanged content (no two-sided comparison);
 * - `unsupported`: no handler, or one that can't read this file;
 * - `limited`: over the report's own file, size or download limits;
 * - `error`: the comparison failed, or its stored output was malformed.
 */
export type FileCoverage = "complete" | "partial" | "not_compared" | "unsupported" | "limited" | "error";

export function fileCoverage(file: ReportFile): FileCoverage {
  switch (file.processing) {
    case "diffed": return file.semantic?.status === "partial" ? "partial" : "complete";
    case "skipped": return "not_compared";
    case "unsupported": return "unsupported";
    case "error": return file.code === "file_limit" || file.code === "size_limit" || file.code === "download_limit" ? "limited" : "error";
  }
}

export interface FileOut {
  /** The file's index in the report (paths need not be unique). */
  entry: number;
  path: string;
  previousPath?: string;
  change: ReportFile["kind"];
  handler: string | null;
  assetClass?: string;
  coverage: FileCoverage;
  /** Why it was not compared, or failed (a closed list of codes). */
  code?: string;
  /** Typed reasons a partial comparison is incomplete, with counts. */
  limitations?: { code: string; count: number }[] | "unknown";
  /** Typed reasons a version could not be read (coverage `unsupported`); a side left out was read. */
  unreadable?: { before?: string; after?: string };
  /** Rows the report stores for this file. */
  rows: number;
  /** Rows the report stores that its projection (the web page's response limit) leaves out: not searched or sent. */
  rowsNotSent?: number;
  /** Changes the handler found and did not store (its own per-file limit). */
  changesNotStored?: number;
  /** Rows sent without a structured record. */
  rowsWithoutRecords?: number;
  /** `path`: the path (or previous path) was shortened to fit the answer; get_semantic_diff's `path` filter takes the shortened text. */
  cut?: string[];
}

/** Characters of each text field of a compact match. */
export const COMPACT_CHARS = 120;

/**
 * A file entry shortened so that one match always fits an answer (the oversized-match policy):
 * paths cut to COMPACT_CHARS and marked. Every other field is already bounded.
 */
export function compactFileOut(meta: FileOut): FileOut {
  const path = cut(meta.path, COMPACT_CHARS), previousPath = meta.previousPath === undefined ? undefined : cut(meta.previousPath, COMPACT_CHARS);
  const shortened = path !== meta.path || previousPath !== meta.previousPath;
  return { ...meta, path, ...(previousPath !== undefined && { previousPath }), ...(shortened && { cut: ["path"] }) };
}

/** A row shortened the same way: every text cut to COMPACT_CHARS, ids left out, marked `compact`. */
export function compactRowOut(row: RowOut): RowOut {
  const cuts = new Set(row.cut ?? []);
  const short = (text: string, what: string) => {
    const c = cut(text, COMPACT_CHARS);
    if (c !== text) cuts.add(what);
    return c;
  };
  const shortValue = (v: ValueOut | undefined): ValueOut | undefined => {
    if (!v) return undefined;
    const text = short(v.text, "values");
    return { type: v.type, text, ...((v.cut || text !== v.text) && { cut: true as const }) };
  };
  const { ids: _ids, ...rest } = row;
  const out: RowOut = { ...rest, text: short(row.text, "text"), compact: true };
  if (row.object !== undefined) out.object = short(row.object, "object");
  if (row.property !== undefined) out.property = short(row.property, "property");
  if (row.graph !== undefined) out.graph = short(row.graph, "graph");
  if (row.before) out.before = shortValue(row.before);
  if (row.after) out.after = shortValue(row.after);
  if (cuts.size > 0) out.cut = [...cuts];
  return out;
}

/** A file entry, compact: identity, coverage and counts, no rows. */
export function fileOut(file: ReportFile, entry: number): FileOut {
  const s = file.semantic;
  const out: FileOut = {
    entry, path: file.path, ...(file.previousPath !== undefined && { previousPath: file.previousPath }),
    change: file.kind, handler: file.handler, coverage: fileCoverage(file), rows: s?.eventCount ?? 0,
  };
  if (s?.assetClass) out.assetClass = cut(s.assetClass, 100);
  if (file.code !== null) out.code = file.code;
  if (s?.status === "partial") out.limitations = s.limitations == null ? "unknown" : s.limitations.map(l => ({ code: l.code, count: l.count }));
  if (s?.unreadable) out.unreadable = s.unreadable;
  if (s) {
    const sent = file.handler === "uasset-diff" ? s.events.length : s.eventsShown;
    if (s.eventCount > sent) out.rowsNotSent = s.eventCount - sent;
    if (s.eventsNotStored > 0) out.changesNotStored = s.eventsNotStored;
    const withRecords = s.records?.state === "stored" ? s.records.shown : 0;
    if (sent > withRecords) out.rowsWithoutRecords = sent - withRecords;
  }
  return out;
}

/** Whole-report counts for an overview. */
export function reportOverview(report: RevisionReport) {
  return {
    generation: report.generation,
    base: report.base,
    processorVersion: report.processor.version,
    status: report.status,
    coverage: report.coverage,
    /** The projection left out display text or rows to keep the page's response within its limit. */
    limited: report.limited,
    warnings: report.warnings.slice(0, 10).map(w => cut(w)),
    ...(report.warnings.length > 10 && { warningsNotShown: report.warnings.length - 10 }),
  };
}
