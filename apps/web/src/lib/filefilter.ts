/**
 * Finding files in a large revision (PR #64; roadmap "Finding files and tracking review"). Pure: no
 * DOM, no React. The revision page keeps one `Filters` value per visit and draws the file list, the
 * tree and the counts from these functions, so every part of the page agrees on what is listed.
 *
 * A file is listed when it passes every active filter:
 * - **search**: each word must appear, case-insensitively, in its path or its previous path (moves
 *   and copies). A word written as an extension (`.gd`, `*.gd`) matches the file's extension exactly,
 *   so `.gd` finds `player.gd` and not `player.gd.uid` or `water.gdshader`;
 * - **types**: its file type (lib/filetypes.ts) is one of the selected categories;
 * - **coverage**: its comparison is incomplete, failed or not compared (summary.ts `gapOf`), and that
 *   group is selected. Needs a usable report;
 * - **with semantic changes**: the report found changes in it (the filter shipped in UI 1).
 *
 * It only reads what the page already holds: the revision's paths, the shared classifier and the
 * report's typed outcome. No request, no file content, and no guess about what matters in a game.
 */
import { CATEGORIES, extensionOf, type FileCategory } from "./filetypes.ts";
import type { GapReason } from "./summary.ts";

/** Coverage groups a reviewer can filter on, from summary.ts's gap reasons. */
export type CoverageGroup = "incomplete" | "failed" | "not_compared";

export const COVERAGE_GROUPS: ReadonlyArray<{ group: CoverageGroup; name: string; title: string }> = [
  { group: "incomplete", name: "Incomplete", title: "Compared, but the reader left parts out or the report did not keep every change" },
  { group: "failed", name: "Failed", title: "The comparison failed: the file could not be read" },
  {
    group: "not_compared", name: "Not compared",
    title: "Not compared: over a size or file limit, an asset type the reader does not support, missing from the report, or contradicted by it",
  },
];

export const COVERAGE_NAME: Record<CoverageGroup, string> = Object.fromEntries(COVERAGE_GROUPS.map(c => [c.group, c.name])) as Record<CoverageGroup, string>;

export function coverageGroup(gap: GapReason | null): CoverageGroup | null {
  switch (gap) {
    case null: return null;
    case "incomplete": return "incomplete";
    case "failed": return "failed";
    case "not_compared": case "unsupported": case "not_in_report": case "contradicts": return "not_compared";
  }
}

/** What the filters read of one changed path. */
export interface FilterRow {
  path: string;
  previousPath?: string;
  category: FileCategory;
  /** Null without a usable report, or when nothing is known to be missing. */
  coverage: CoverageGroup | null;
  /** Changes found (report.ts changesFound), 0 without a usable report. */
  changes: number;
}

export interface Filters {
  query: string;
  types: ReadonlySet<FileCategory>;
  coverage: ReadonlySet<CoverageGroup>;
  onlyChanges: boolean;
}

export const NO_FILTERS: Filters = { query: "", types: new Set(), coverage: new Set(), onlyChanges: false };

/** One filter, as named in the "hidden by" line and switched off on its own. */
export type FilterPart = "query" | "types" | "coverage" | "onlyChanges";

type Term = { ext: string } | { text: string };

const EXTENSION = /^\*?\.([^./\\*\s]+)$/;

/** The words of a search, lower-cased. An empty search has none. */
export function parseQuery(query: string): Term[] {
  return query.toLowerCase().split(/\s+/).filter(w => w.length > 0 && w !== "*").map(w => {
    const m = EXTENSION.exec(w);
    return m ? { ext: m[1]! } : { text: w };
  });
}

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

function termMatches(term: Term, path: string): boolean {
  return "ext" in term ? extensionOf(fileName(path)) === term.ext : path.toLowerCase().includes(term.text);
}

/** Every word in the path or in the previous path (each word on its own, so `old new` can span both). */
export function matchesQuery(row: Pick<FilterRow, "path" | "previousPath">, terms: ReadonlyArray<Term>): boolean {
  return terms.every(t => termMatches(t, row.path) || (row.previousPath !== undefined && termMatches(t, row.previousPath)));
}

/** The filters a row fails, in display order; [] when it is listed. */
export function hiddenBy(row: FilterRow, f: Filters, terms: ReadonlyArray<Term> = parseQuery(f.query)): FilterPart[] {
  const out: FilterPart[] = [];
  if (!matchesQuery(row, terms)) out.push("query");
  if (f.types.size > 0 && !f.types.has(row.category)) out.push("types");
  if (f.coverage.size > 0 && (row.coverage === null || !f.coverage.has(row.coverage))) out.push("coverage");
  if (f.onlyChanges && row.changes === 0) out.push("onlyChanges");
  return out;
}

export const isListed = (row: FilterRow, f: Filters, terms?: ReadonlyArray<Term>): boolean => hiddenBy(row, f, terms).length === 0;

export const filtersActive = (f: Filters): boolean => parseQuery(f.query).length > 0 || f.types.size > 0 || f.coverage.size > 0 || f.onlyChanges;

/** The filters with the given parts switched off (opening a file they hide). */
export function without(f: Filters, parts: ReadonlyArray<FilterPart>): Filters {
  return {
    query: parts.includes("query") ? "" : f.query,
    types: parts.includes("types") ? new Set() : f.types,
    coverage: parts.includes("coverage") ? new Set() : f.coverage,
    onlyChanges: parts.includes("onlyChanges") ? false : f.onlyChanges,
  };
}

export interface FilterCounts {
  /** Rows listed under all filters. */
  listed: boolean[];
  shown: number;
  /**
   * Per category present in the revision (and any selected one), in display order: the files that
   * would be listed with that category selected alone among the types, every other filter kept.
   */
  types: Array<{ category: FileCategory; count: number }>;
  /** The same for coverage groups that any file falls in (or that are selected). */
  coverage: Array<{ group: CoverageGroup; count: number }>;
}

/**
 * What the filters list, and the counts beside each type and coverage filter. Each count keeps the
 * other filters (a search for `player` counts the player's files per type), so a count is what
 * selecting that filter alone would show.
 */
export function filterCounts(rows: ReadonlyArray<FilterRow>, f: Filters): FilterCounts {
  const terms = parseQuery(f.query);
  const types = new Map<FileCategory, number>();
  const coverage = new Map<CoverageGroup, number>();
  for (const c of f.types) types.set(c, 0);
  for (const c of f.coverage) coverage.set(c, 0);
  const listed = rows.map(r => {
    const hidden = hiddenBy(r, f, terms);
    if (!types.has(r.category)) types.set(r.category, 0);
    if (r.coverage !== null && !coverage.has(r.coverage)) coverage.set(r.coverage, 0);
    if (hidden.every(p => p === "types")) types.set(r.category, types.get(r.category)! + 1);
    if (r.coverage !== null && hidden.every(p => p === "coverage")) coverage.set(r.coverage, coverage.get(r.coverage)! + 1);
    return hidden.length === 0;
  });
  return {
    listed,
    shown: listed.filter(Boolean).length,
    types: CATEGORIES.filter(c => types.has(c.category)).map(c => ({ category: c.category, count: types.get(c.category)! })),
    coverage: COVERAGE_GROUPS.filter(c => coverage.has(c.group)).map(c => ({ group: c.group, count: coverage.get(c.group)! })),
  };
}

/** A toggled member of a set, as a new set. */
export function toggled<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
  const next = new Set(set);
  if (!next.delete(value)) next.add(value);
  return next;
}

/**
 * Changes found and files not fully compared among the rows given: the generated group's header
 * counts the files it lists, so its numbers agree with the filters (PR #64 review, F2). The summary
 * keeps the revision-wide numbers.
 */
export function tally(rows: ReadonlyArray<Pick<FilterRow, "coverage" | "changes">>): { changes: number; gaps: number } {
  let changes = 0, gaps = 0;
  for (const r of rows) { changes += r.changes; if (r.coverage !== null) gaps++; }
  return { changes, gaps };
}
