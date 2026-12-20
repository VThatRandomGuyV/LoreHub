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

/** Characters of one returned text field (record values are already at most 200). */
export const FIELD_CHARS = 200;
/** Characters of a row's display text. */
export const ROW_TEXT_CHARS = 300;

export const cut = (text: string, max = FIELD_CHARS): string => cutDisplay(text, max);

export interface Row { index: number; text: string; event: SemanticEvent | null; record: ProjectedRecord | null }

/** The rows of one file entry as the change view lists them (apps/web/src/lib/changeview.ts). */
export function rowsOf(file: ReportFile): Row[] {
  const s = file.semantic;
  if (!s) return [];
  const items = s.records?.items ?? [];
  if (file.handler === "uasset-diff") return s.events.map((event, index) => ({ index, text: event.text, event, record: items[index] ?? null }));
  return s.summary.slice(0, s.eventsShown).map((text, index) => ({ index, text, event: null, record: items[index] ?? null }));
}

export type Engine = "unity" | "godot" | "unreal";
export const ENGINE_HANDLERS: Readonly<Record<Engine, readonly string[]>> = {
  unity: ["unity-diff"], godot: ["godot-diff"], unreal: ["uasset-diff", "unreal-config-diff"],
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

/** Filters that look inside rows; without any, a matching file is one file-level match. */
export const hasRowFilters = (f: Filters): boolean =>
  f.query !== undefined || f.object !== undefined || f.property !== undefined || f.operation !== undefined || f.kind !== undefined;

const has = (text: string | undefined | null, needle: string): boolean => text != null && text.toLowerCase().includes(needle);

/** The file passes the path and engine filters. */
export function fileSelected(file: ReportFile, f: Filters): boolean {
  if (f.engine !== undefined && !(file.handler !== null && ENGINE_HANDLERS[f.engine].includes(file.handler))) return false;
  if (f.path !== undefined && !has(file.path, f.path) && !has(file.previousPath, f.path)) return false;
  return true;
}

/** `query` names this file's path or previous path: one file-level match, whatever its rows say. */
export const pathNamesQuery = (file: ReportFile, f: Filters): boolean =>
  f.query !== undefined && (has(file.path, f.query) || has(file.previousPath, f.query));

/** Every row field `query` looks at. */
function rowFields(row: Row): (string | undefined)[] {
  const e = row.event, r = row.record;
  return [
    row.text, e?.name, e?.graph?.name, e?.op, e?.kind,
    r?.op, r?.kind, ...(r?.section.flatMap(s => [s.label, s.id]) ?? []), ...(r?.field ?? []), r?.before?.text, r?.after?.text,
  ];
}

/** Whether a row passes the row filters (all given ones). */
export function rowMatches(row: Row, f: Filters): boolean {
  const e = row.event, r = row.record;
  if (f.query !== undefined && !rowFields(row).some(t => has(t, f.query!))) return false;
  if (f.object !== undefined) {
    const objects = [...(r?.section.flatMap(s => [s.label, s.id]) ?? []), e?.name, e?.graph?.name];
    if (!objects.some(t => has(t, f.object!))) return false;
  }
  if (f.property !== undefined && !(r?.field && (has(r.field.join("."), f.property)))) return false;
  if (f.operation !== undefined && (r?.op ?? e?.op)?.toLowerCase() !== f.operation) return false;
  if (f.kind !== undefined && (r?.kind ?? e?.kind)?.toLowerCase() !== f.kind) return false;
  return true;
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
  /** What was shortened: `text` (this answer or the handler cut the row text), `values`, `object`, `property`. */
  cut?: string[];
  /** The row has no structured record in the report: only `text` (and event fields) are known. */
  noRecord?: true;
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
  /** Rows the report stores for this file. */
  rows: number;
  /** Rows the report stores that its projection (the web page's response limit) leaves out: not searched or sent. */
  rowsNotSent?: number;
  /** Changes the handler found and did not store (its own per-file limit). */
  changesNotStored?: number;
  /** Rows sent without a structured record. */
  rowsWithoutRecords?: number;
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
