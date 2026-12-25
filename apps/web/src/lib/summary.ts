/**
 * The revision summary (UI improvement 1): a short, bounded account of what a revision changed,
 * drawn above the changed files. Pure: no DOM, no React.
 *
 * It only selects and counts what the page already has. Every line comes from the revision's
 * details (paths and kinds), a report entry's typed outcome, or a change row and its record as the
 * change view shows them (lib/changeview.ts), with the same plain wording and the same original
 * text. It never infers what a change does to the game and never writes a description of its own.
 *
 * Every changed path lands in exactly one bucket (`bucketOf`). Generated and local files
 * (lib/generated.ts) are counted apart from source files. Files whose comparison is incomplete,
 * failed or missing are listed under coverage, whatever bucket they are in, so a short summary is
 * never read as a complete one.
 */
import type { ChangedPath, ReportFile } from "@lorehub/api-types";
import { buildFileView, isEngineHandler, lineRows, planOf, type PlanLine } from "./changeview.ts";
import { changesFound, fileSignals } from "./report.ts";
import { mayBeText } from "./sidecars.ts";
import { supportOf } from "./support.ts";
import type { Generated } from "./generated.ts";
import type { ShownValue } from "./valueformat.ts";
import { ambiguousPaths, chainKey, foldText, pathText, valueLines, type PathPart, type ValueLine } from "./unified.ts";

/** Files with changes listed with their rows. */
export const SUMMARY_FILES = 6;
/** Rows shown under each of those files. */
export const SUMMARY_ROWS = 3;
/** Names shown in each list (added, removed, text …) before "and N more". */
export const SUMMARY_NAMES = 8;

/** One changed path as the page holds it. */
export interface SummaryRow {
  change: ChangedPath;
  /** The DOM id of its file box. */
  id: string;
  /** What the report says about it, or null when there is no usable report. */
  entry: { state: "matched"; file: ReportFile } | { state: "absent" } | { state: "disagrees" } | null;
  generated: Generated | null;
  /** A source file moved into a generated or local folder (lib/generated.ts `movedInto`); it stays a source change. */
  movedInto?: Generated | null;
  /** Shown inside another changed path's box (a sidecar of it). */
  nested: boolean;
}

export type Bucket =
  /** Semantic changes found (complete or not). */
  | "changed"
  | "added" | "removed"
  /** Moved or copied, content unchanged. */
  | "moved"
  /** A source file moved into a generated or local folder, with no semantic change found. */
  | "moved_out"
  /** Meant to be compared, but incomplete, failed, unsupported or not compared, with no change found. */
  | "unclear"
  /** Compared completely: no semantic change found. */
  | "no_changes"
  /** No semantic comparison exists for its type; a text diff may exist. */
  | "text"
  /** No semantic comparison, and not text (images, audio …). */
  | "other"
  /** No usable report: modified, nothing known inside. */
  | "modified"
  /** Shown inside its asset's box. */
  | "sidecar"
  | "generated";

/** `unsupported`: none of the file's changes can be shown; `cut`: it has more than the report keeps (lib/support.ts). */
export type GapReason = "incomplete" | "cut" | "failed" | "not_compared" | "unsupported" | "not_in_report" | "contradicts";

export const GAP_WORDING: Record<GapReason, string> = {
  incomplete: "partly supported",
  cut: "more changes than are listed",
  failed: "could not be read",
  not_compared: "not compared",
  unsupported: "not supported",
  not_in_report: "not in the report",
  contradicts: "the report contradicts this revision's details",
};

export interface FileRef { index: number; id: string; path: string; previousPath?: string }

/** One summary line under a file: a worded row, a repeated change, or a row's original text. */
export interface Highlight {
  op: string;
  /** Section labels of the object the row belongs to (empty when its text names it). */
  where: string[];
  whereCut: boolean;
  /**
   * The object's identity: its section's id chain (lib/unified.ts chainKey). Highlights share a
   * context line only when this is equal; absent, a highlight never shares one.
   */
  whereKey?: string;
  /** The object's own id, set only when another object of the file has the same `where` (as the change view shows it). */
  whereId?: string;
  /** A template's title (lib/changeview.ts `wording`) or the row's original text. */
  title: string;
  /** True when `title` is the original text, as sent. */
  original: boolean;
  cut: boolean;
  before?: ShownValue;
  after?: ShownValue;
  /** The unified diff lines of a worded highlight (lib/unified.ts valueLines); empty when `title` is all there is. */
  values: ValueLine[];
  /** A repeated change: the number of objects. */
  objects?: number;
}

export interface ChangedFile extends FileRef {
  /** Changes the reader found, stored or not (report.ts changesFound). */
  found: number;
  /** Of those, the ones the stored report does not keep. */
  notStored: number;
  highlights: Highlight[];
  /** Found changes not covered by the highlights (a repeated change covers all its rows). */
  more: number;
  incomplete: boolean;
}

export interface Listed { total: number; items: FileRef[] }

export interface RevisionSummary {
  report: "available" | "none";
  source: { files: number; withChanges: number; changes: number; notStored: number };
  generated: { files: number; withChanges: number; changes: number; gaps: number; first: FileRef | null };
  changed: { total: number; items: ChangedFile[] };
  /** Files with changes beyond SUMMARY_FILES, by name only. */
  changedRest: Listed;
  added: Listed; removed: Listed; moved: Listed; movedOut: Listed; text: Listed; other: Listed; modified: Listed; noChanges: Listed;
  /** Source files whose coverage is missing or partial, in order, each with why. */
  gaps: { total: number; items: Array<FileRef & { why: GapReason }> };
  sidecars: number;
  /** One bucket per changed path, in order. */
  buckets: Bucket[];
}

// ---------------------------------------------------------------- per file

/** Why a file's coverage is missing or partial, or null. */
export function gapOf(row: SummaryRow): GapReason | null {
  const e = row.entry;
  if (e === null) return null;
  if (e.state === "absent") return "not_in_report";
  if (e.state === "disagrees") return "contradicts";
  const f = e.file;
  switch (f.code) {
    case "handler_threw": case "handler_error": case "malformed_output": return "failed";
    case "file_limit": case "size_limit": case "size_unknown": case "download_limit": case "read_failed": case "no_content": return "not_compared";
    case "handler_unsupported": return "unsupported";
    default: break;
  }
  if (f.code === null && !f.semantic) return "failed";
  switch (supportOf(f)) {
    case "partly": return "incomplete";
    case "none": return "unsupported";
    case "cut": return "cut";
    case null: return null;
  }
}

const matched = (row: SummaryRow): ReportFile | null => (row.entry?.state === "matched" ? row.entry.file : null);

export function bucketOf(row: SummaryRow, report: boolean): Bucket {
  if (row.generated) return "generated";
  const f = matched(row);
  if (f?.semantic && changesFound(f.semantic) > 0) return "changed";
  if (row.nested) return "sidecar";
  if (row.movedInto) return "moved_out";
  const { kind } = row.change;
  if (kind === "added") return "added";
  if (kind === "removed") return "removed";
  if ((kind === "moved" || kind === "copied") && !row.change.contentChanged) return "moved";
  if (!report) return "modified";
  if (gapOf(row) !== null) return "unclear";
  if (f?.code === "no_handler") return mayBeText(row.change.path) ? "text" : "other";
  if (f?.processing === "diffed") return "no_changes";
  // Anything else the report says (an unchanged entry for a path the details list as changed) has nothing to show.
  return "unclear";
}

const ref = (row: SummaryRow, index: number): FileRef =>
  ({ index, id: row.id, path: row.change.path, ...(row.change.previousPath !== undefined && { previousPath: row.change.previousPath }) });

/** Rows of a plan line in the order the summary prefers them: worded rows, then repeated changes, then original text. */
function highlightOf(line: PlanLine): Highlight | null {
  switch (line.t) {
    case "row": {
      const r = line.row.record;
      const op = r?.op ?? line.row.event?.op ?? "";
      if (line.words) {
        const segs = r?.section ?? [];
        const key = chainKey(segs);
        const id = segs[segs.length - 1]?.id;
        return {
          op, where: segs.map(s => s.label), whereCut: segs.some(s => s.cut === true), ...(key !== undefined && { whereKey: key }), ...(id !== undefined && { whereId: id }),
          title: line.words.title, original: false, cut: false, values: valueLines(line.words),
          ...(line.words.before && { before: line.words.before }), ...(line.words.after && { after: line.words.after }),
        };
      }
      return { op, where: [], whereCut: false, title: line.row.text, original: true, cut: line.cut, values: [] };
    }
    case "event":
      return { op: line.row.event!.op, where: [], whereCut: false, title: line.row.text, original: true, cut: line.cut, values: [] };
    case "fold": {
      const r = line.fold.rows[0]!.record!;
      if (line.words) {
        return {
          op: r.op, where: [], whereCut: false, title: line.words.title, original: false, cut: false, objects: line.fold.rows.length, values: valueLines(line.words),
          ...(line.words.before && { before: line.words.before }), ...(line.words.after && { after: line.words.after }),
        };
      }
      return { op: r.op, where: [], whereCut: false, title: foldText(r), original: false, cut: false, objects: line.fold.rows.length, values: [] };
    }
    default:
      return null;
  }
}

/** One line of a file's highlights as drawn: the object's context line, a gap, or a highlight. */
export type SummaryLine =
  | { t: "context"; key: string; path: PathPart[]; id?: string }
  | { t: "gap"; key: string }
  | { t: "highlight"; key: string; h: Highlight };

/**
 * A file's highlights as lines: a context line before each run of highlights on one object (by
 * `whereKey`, never by labels), with the object's id where the file has another of the same name;
 * a gap before a highlight that names its object itself, or is a repeated change, after a context.
 */
export function summaryLines(list: Highlight[]): SummaryLine[] {
  const out: SummaryLine[] = [];
  let last: string | null = null;
  list.forEach((h, i) => {
    if (h.where.length > 0) {
      // Without an identity a highlight never shares a context line.
      const key = h.whereKey ?? `h${i}`;
      if (key !== last) {
        out.push({ t: "context", key: `c${i}`, path: h.where.map((label, j) => ({ label, cut: h.whereCut && j === h.where.length - 1 })), ...(h.whereId !== undefined && { id: h.whereId }) });
      }
      last = key;
    } else {
      if (last !== null) out.push({ t: "gap", key: `g${i}` });
      last = null;
    }
    out.push({ t: "highlight", key: `h${i}`, h });
  });
  return out;
}

const RANK = (l: PlanLine): number => (l.t === "row" && l.words ? 0 : l.t === "fold" ? 1 : 2);

/**
 * The first rows of a file for the summary, bounded, and how many found changes they leave out.
 * Engine files: their change view's lines (editor-only rows are never among them), worded rows
 * first, then repeated changes, then original text, each in the view's order. Other files: their
 * first events' text.
 */
export function fileHighlights(file: ReportFile, limit = SUMMARY_ROWS): { highlights: Highlight[]; more: number } {
  const s = file.semantic!;
  const found = changesFound(s);
  let picked: Array<{ h: Highlight; rows: number }>;
  if (isEngineHandler(file.handler)) {
    const plan = planOf(buildFileView(file), s);
    // Ids only where the file has two objects whose paths read the same, as in the change view.
    const ambiguous = ambiguousPaths(plan);
    const lines = plan.filter(l => l.t !== "heading");
    const ordered = lines.map((l, i) => ({ l, i })).sort((a, b) => RANK(a.l) - RANK(b.l) || a.i - b.i).slice(0, limit);
    picked = ordered.flatMap(({ l }) => {
      const h = highlightOf(l);
      if (h && h.whereId !== undefined && !ambiguous.has(pathText(h.where))) delete h.whereId;
      return h ? [{ h, rows: lineRows(l) }] : [];
    });
  } else {
    picked = s.events.slice(0, limit).map(e => ({ h: { op: e.op, where: [], whereCut: false, title: e.text, original: true, cut: false, values: [] }, rows: 1 }));
  }
  const covered = picked.reduce((n, p) => n + p.rows, 0);
  return { highlights: picked.map(p => p.h), more: Math.max(0, found - covered) };
}

// ---------------------------------------------------------------- order of names

/** Engine assets (scenes, prefabs, levels, resources …) first, then scripts, then the rest: by type, never by content. */
const ASSET = /\.(?:unity|prefab|asset|mat|anim|controller|overrideController|playable|mask|tscn|scn|tres|res|uasset|umap)$/i;
const SCRIPT = /\.(?:cs|gd|gdshader|shader|hlsl|cginc|cpp|cc|c|h|hpp)$/i;
const typeRank = (path: string) => (ASSET.test(path) ? 0 : SCRIPT.test(path) ? 1 : 2);

function listed(refs: FileRef[], ranked: boolean): Listed {
  const items = ranked ? refs.map((r, i) => ({ r, i })).sort((a, b) => typeRank(a.r.path) - typeRank(b.r.path) || a.i - b.i).map(x => x.r) : refs;
  return { total: refs.length, items: items.slice(0, SUMMARY_NAMES) };
}

// ---------------------------------------------------------------- the summary

export function summarize(rows: SummaryRow[], report: boolean): RevisionSummary {
  const buckets = rows.map(r => bucketOf(r, report));
  const by = (b: Bucket) => rows.flatMap((r, i) => (buckets[i] === b ? [ref(r, i)] : []));
  const source = { files: 0, withChanges: 0, changes: 0, notStored: 0 };
  const generated = { files: 0, withChanges: 0, changes: 0, gaps: 0, first: null as FileRef | null };
  const changed: ChangedFile[] = [];
  const changedRest: FileRef[] = [];
  const gaps: Array<FileRef & { why: GapReason }> = [];
  let sidecars = 0;
  rows.forEach((row, i) => {
    const f = matched(row);
    const found = f?.semantic ? changesFound(f.semantic) : 0;
    const gap = gapOf(row);
    if (buckets[i] === "generated") {
      generated.files++;
      generated.first ??= ref(row, i);
      generated.changes += found;
      if (found > 0) generated.withChanges++;
      if (gap !== null) generated.gaps++;
      return;
    }
    source.files++;
    source.changes += found;
    if (found > 0) source.withChanges++;
    if (gap !== null) gaps.push({ ...ref(row, i), why: gap });
    if (buckets[i] === "sidecar") sidecars++;
    if (buckets[i] === "changed") {
      source.notStored += f!.semantic!.eventsNotStored;
      if (changed.length < SUMMARY_FILES) {
        const { highlights, more } = fileHighlights(f!);
        changed.push({ ...ref(row, i), found, notStored: f!.semantic!.eventsNotStored, highlights, more, incomplete: gap !== null });
      } else changedRest.push(ref(row, i));
    }
  });
  return {
    report: report ? "available" : "none",
    source, generated,
    changed: { total: source.withChanges, items: changed },
    changedRest: listed(changedRest, false),
    added: listed(by("added"), true), removed: listed(by("removed"), true), moved: listed(by("moved"), true), movedOut: listed(by("moved_out"), false),
    text: listed(by("text"), true), other: listed(by("other"), false), modified: listed(by("modified"), true), noChanges: listed(by("no_changes"), true),
    gaps: { total: gaps.length, items: gaps.slice(0, SUMMARY_NAMES) },
    sidecars,
    buckets,
  };
}
