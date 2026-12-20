/**
 * Read-only MCP `search_changes` (docs/mcp.md, "Search"): a bounded, deterministic scan of stored
 * reports along one pinned history, newest revision first, then files in report order, then rows
 * in order. No index: each revision's projected report comes from the report service (its cache,
 * read queue and checks), one revision at a time, never in parallel.
 *
 * Every call stops at the first limit it reaches and says which, with a cursor at the exact
 * position (revision, file entry, row) to continue from. Counts describe this call only.
 */
import type { HistoryPage, ReportLookup, RevisionSummary } from "@lorehub/api-types";
import { BrowseError } from "@lorehub/lore-client";
import { cut, fileCoverage, fileOut, fileSelected, hasRowFilters, pathNamesQuery, rowMatches, rowOut, rowsOf, type FileOut, type Filters, type RowOut } from "./evidence.ts";

export interface SearchSource {
  /** A page of the pinned history starting at `start` (included), newest first. */
  history(start: string, limit: number): Promise<HistoryPage>;
  /** The projected report lookup of one revision, and its size. Throws BrowseError `busy` when the read queue is full. */
  report(revision: string): Promise<{ lookup: ReportLookup; bytes: number }>;
  /** The browser link of a revision. */
  link(revision: string): string;
}

export interface SearchLimits {
  /** Matches (rows or file-level matches) in one answer. */
  maxMatches: number;
  /** Revisions examined in one call. */
  maxRevisions: number;
  /** Rows examined in one call; checked between revisions. */
  maxRows: number;
  /** Bytes of projected reports read in one call; checked between revisions. */
  maxReportBytes: number;
  /** Bytes of the matches in one answer. */
  maxAnswerBytes: number;
}

/** Where to continue: the next revision to examine, the file entry and row in it, and what is left of the range. */
export interface SearchPosition {
  revision: string;
  entry: number;
  /** -1: the file's file-level match is still to come. */
  row: number;
  /** The report generation `entry` and `row` refer to; null at the start of a revision. */
  generation: string | null;
  /** Revisions left in the range, this one included. */
  remaining: number;
}

/** Where the range ends besides `remaining`: after the revision with this hash, or at this number. */
export interface RangeEnd { hash: string | null; number: number | null }

export type StopReason = "match_limit" | "answer_size" | "revision_limit" | "row_limit" | "report_bytes" | "busy";

export interface FileMatch extends FileOut {
  /** `file`: the file itself matched (path filters only, or `query` names its path). `rows`: rows matched. */
  match: "file" | "rows";
  rows_matched?: RowOut[];
}

export interface RevisionMatch {
  revision: string;
  number: number;
  /** The revision this one is compared with (first parent), or null for the first revision. */
  base: string | null;
  timestamp: string | null;
  author: string | null;
  message: string | null;
  link: string;
  files: FileMatch[];
}

export interface Unsearched { revision: string; number: number; reason: string }

/** A searched revision with selected files whose rows are not complete evidence (first 5 files listed). */
export interface PartlySearched {
  revision: string;
  number: number;
  files: { path: string; coverage: string; code?: string; rowsNotSearched?: number; changesNotStored?: number }[];
  filesNotListed?: number;
}

export interface SearchCoverage {
  revisionsExamined: number;
  /** Revisions whose report was available and searched. */
  reportsSearched: number;
  reportsMissing: number;
  reportsInvalid: number;
  /** Searched reports in which some file was compared only partly or not at all, or the response left rows out. */
  reportsIncomplete: number;
  filesSearched: number;
  /** Files that passed the path and engine filters but have no semantic rows to search, by why. */
  filesWithoutSemanticRows: { not_compared: number; unsupported: number; limited: number; error: number; partial_empty: number };
  /** Files compared partly (some changes may be missing from their rows). */
  filesPartial: number;
  rowsExamined: number;
  /** Rows searched by their text only: the report has no structured record for them. */
  rowsWithoutRecords: number;
  /** Rows stored for the selected files but not in the projected report (its response limit): not searched. */
  rowsNotSearched: number;
  /** Changes the handlers found but did not store (their per-file limits): not searchable. */
  changesNotStored: number;
  /** Revisions examined without a usable report (first 20). */
  unsearched: Unsearched[];
  unsearchedNotListed?: number;
  /** Searched revisions where some selected file was not compared completely, or its rows were not all searchable (first 20). */
  partlySearched: PartlySearched[];
  partlySearchedNotListed?: number;
}

export type Outcome =
  /** Matches were found (more may exist: see `stopped` and `moreHistory`). */
  | "matches"
  /** No matches, every examined revision had a report and every selected file was compared completely. */
  | "no_matches_complete"
  /** No matches in what could be searched, but some evidence was missing, partial or unsupported. */
  | "no_matches_partial"
  /** No matches yet; a processing limit stopped the call before the range ended (continue with the cursor). */
  | "no_matches_stopped"
  /** Nothing could be searched: no examined revision had a usable report. */
  | "evidence_unavailable";

export interface SearchAnswer {
  outcome: Outcome;
  revisions: RevisionMatch[];
  matchesReturned: number;
  coverage: SearchCoverage;
  /** Why this call stopped before its range ended, or null when it ended its range. */
  stopped: StopReason | null;
  /** How the range ended, when it did. */
  rangeEnded: "from_revision" | "revision_count" | "first_revision" | null;
  /** Revisions of the range not examined yet: continue with `next`. */
  moreHistory: boolean;
  /** Where to continue (null: nothing left). */
  next: SearchPosition | null;
}

const MAX_UNSEARCHED_LISTED = 20;
const MAX_PARTLY_FILES_LISTED = 5;
const MAX_HISTORY_PAGE = 100;

const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");

function revisionHeader(summary: RevisionSummary, base: string | null, link: string): Omit<RevisionMatch, "files"> {
  const firstLine = summary.message === null ? null : summary.message.split(/\r\n|\r|\n/, 1)[0]!;
  return {
    revision: summary.revision, number: summary.number, base,
    timestamp: summary.timestamp === null ? null : new Date(summary.timestamp).toISOString(),
    author: summary.author === null ? null : cut(summary.author, 100),
    message: firstLine === null ? null : cut(firstLine, 160),
    link,
  };
}

/** Runs one call of the search from `start`. */
export async function searchChanges(source: SearchSource, filters: Filters, start: SearchPosition, end: RangeEnd, limits: SearchLimits): Promise<SearchAnswer> {
  const rowFilters = hasRowFilters(filters);
  const coverage: SearchCoverage = {
    revisionsExamined: 0, reportsSearched: 0, reportsMissing: 0, reportsInvalid: 0, reportsIncomplete: 0, filesSearched: 0,
    filesWithoutSemanticRows: { not_compared: 0, unsupported: 0, limited: 0, error: 0, partial_empty: 0 }, filesPartial: 0,
    rowsExamined: 0, rowsWithoutRecords: 0, rowsNotSearched: 0, changesNotStored: 0, unsearched: [], partlySearched: [],
  };
  const revisions: RevisionMatch[] = [];
  let matches = 0, answerBytes = 0, reportBytes = 0;
  let stopped: StopReason | null = null;
  let rangeEnded: SearchAnswer["rangeEnded"] = null;
  let next: SearchPosition | null = null;
  const unsearched = (summary: RevisionSummary, reason: string) => {
    if (coverage.unsearched.length < MAX_UNSEARCHED_LISTED) coverage.unsearched.push({ revision: summary.revision, number: summary.number, reason });
    else coverage.unsearchedNotListed = (coverage.unsearchedNotListed ?? 0) + 1;
  };

  let cursor: string | null = start.revision;
  let remaining = start.remaining;
  let resume: SearchPosition | null = start;

  scan: while (cursor !== null && remaining > 0) {
    if (coverage.revisionsExamined >= limits.maxRevisions) { stopped = "revision_limit"; next = { revision: cursor, entry: 0, row: -1, generation: null, remaining }; break; }
    const page = await source.history(cursor, Math.min(remaining, limits.maxRevisions - coverage.revisionsExamined, MAX_HISTORY_PAGE));
    for (let p = 0; p < page.revisions.length; p++) {
      const summary = page.revisions[p]!;
      const following = page.revisions[p + 1]?.revision ?? page.nextCursor;
      const here = (entry: number, row: number, generation: string | null): SearchPosition => ({ revision: summary.revision, entry, row, generation, remaining });
      if (end.number !== null && summary.number < end.number) { rangeEnded = "from_revision"; remaining = 0; break scan; }
      // Limits checked between revisions only, so one revision is never split by them.
      if (coverage.revisionsExamined >= limits.maxRevisions) { stopped = "revision_limit"; next = here(0, -1, null); break scan; }
      if (coverage.rowsExamined >= limits.maxRows) { stopped = "row_limit"; next = here(0, -1, null); break scan; }
      if (reportBytes >= limits.maxReportBytes) { stopped = "report_bytes"; next = here(0, -1, null); break scan; }

      let read: { lookup: ReportLookup; bytes: number };
      try {
        read = await source.report(summary.revision);
      } catch (e) {
        if (e instanceof BrowseError && e.code === "busy") { stopped = "busy"; next = here(0, -1, null); break scan; }
        throw e;
      }
      reportBytes += read.bytes;
      const lookup = read.lookup;
      const resumed = resume !== null && resume.revision === summary.revision ? resume : null;
      resume = null;
      coverage.revisionsExamined++;

      if (lookup.state !== "available") {
        const job = lookup.processing ? `; report job ${lookup.processing.state}` : "";
        if (lookup.state === "missing") { coverage.reportsMissing++; unsearched(summary, `report missing${job}`); }
        else { coverage.reportsInvalid++; unsearched(summary, `report unusable (${lookup.reason})${job}`); }
      } else {
        const report = lookup.report;
        coverage.reportsSearched++;
        // A replaced report (new generation) is searched again from its start.
        const from = resumed !== null && resumed.generation === report.generation ? { entry: resumed.entry, row: resumed.row } : { entry: 0, row: -1 };
        let incomplete = report.limited;
        let partly: PartlySearched | null = null;
        let header: RevisionMatch | null = null;
        /** Adds a file-level match (`row` null) or a row match; false when the answer is full. */
        const add = (meta: FileOut, row: RowOut | null): boolean => {
          const fresh = header === null ? { ...revisionHeader(summary, report.base, source.link(summary.revision)), files: [] as FileMatch[] } : null;
          const last = header?.files[header.files.length - 1];
          const target = last !== undefined && last.entry === meta.entry ? last : null;
          const cost = (row ? jsonBytes(row) + 1 : 0) + (target ? 0 : jsonBytes(meta) + 24) + (fresh ? jsonBytes(fresh) + 1 : 0);
          if (matches >= limits.maxMatches || answerBytes + cost > limits.maxAnswerBytes) return false;
          answerBytes += cost;
          matches++;
          if (fresh) { header = fresh; revisions.push(fresh); }
          let holder = target;
          if (!holder) { holder = { ...meta, match: row ? "rows" : "file" }; header!.files.push(holder); }
          if (row) (holder.rows_matched ??= []).push(row);
          return true;
        };

        for (let e = from.entry; e < report.files.length; e++) {
          const file = report.files[e]!;
          if (!fileSelected(file, filters)) continue;
          let rowStart = e === from.entry ? from.row : -1;
          const meta = fileOut(file, e);
          const cov = fileCoverage(file);
          if (rowStart === -1) {
            coverage.filesSearched++;
            if (cov === "partial") coverage.filesPartial++;
            const rowsSent = rowsOf(file).length;
            if (cov !== "complete" && cov !== "partial") coverage.filesWithoutSemanticRows[cov]++;
            else if (cov === "partial" && rowsSent === 0) coverage.filesWithoutSemanticRows.partial_empty++;
            coverage.rowsNotSearched += meta.rowsNotSent ?? 0;
            coverage.changesNotStored += meta.changesNotStored ?? 0;
            if (cov !== "complete" || meta.rowsNotSent || meta.changesNotStored) {
              incomplete = true;
              if (partly === null) {
                partly = { revision: summary.revision, number: summary.number, files: [] };
                if (coverage.partlySearched.length < MAX_UNSEARCHED_LISTED) coverage.partlySearched.push(partly);
                else coverage.partlySearchedNotListed = (coverage.partlySearchedNotListed ?? 0) + 1;
              }
              if (partly.files.length < MAX_PARTLY_FILES_LISTED) {
                partly.files.push({
                  path: cut(file.path, 300), coverage: cov, ...(meta.code !== undefined && { code: meta.code }),
                  ...(meta.rowsNotSent && { rowsNotSearched: meta.rowsNotSent }), ...(meta.changesNotStored && { changesNotStored: meta.changesNotStored }),
                });
              } else {
                partly.filesNotListed = (partly.filesNotListed ?? 0) + 1;
              }
            }
            if (!rowFilters || pathNamesQuery(file, filters)) {
              if (!add(meta, null)) { stopped = matches >= limits.maxMatches ? "match_limit" : "answer_size"; next = here(e, -1, report.generation); break scan; }
            }
            rowStart = 0;
          }
          if (!rowFilters) continue;
          const rows = rowsOf(file);
          for (let i = rowStart; i < rows.length; i++) {
            const row = rows[i]!;
            coverage.rowsExamined++;
            if (!row.record) coverage.rowsWithoutRecords++;
            if (!rowMatches(row, filters)) continue;
            if (!add(meta, rowOut(row))) { stopped = matches >= limits.maxMatches ? "match_limit" : "answer_size"; next = here(e, i, report.generation); break scan; }
          }
        }
        if (incomplete) coverage.reportsIncomplete++;
      }

      remaining--;
      if (end.hash !== null && summary.revision === end.hash) { rangeEnded = "from_revision"; remaining = 0; break scan; }
      if (end.number !== null && summary.number === end.number) { rangeEnded = "from_revision"; remaining = 0; break scan; }
      if (remaining === 0) { rangeEnded = "revision_count"; break scan; }
      if (following === null) { rangeEnded = "first_revision"; remaining = 0; break scan; }
      cursor = following;
    }
    if (page.revisions.length === 0) { rangeEnded = "first_revision"; remaining = 0; break; }
  }

  const moreHistory = next !== null;
  const incompleteEvidence = coverage.reportsMissing + coverage.reportsInvalid > 0 || coverage.reportsIncomplete > 0;
  const outcome: Outcome = matches > 0 ? "matches"
    : coverage.reportsSearched === 0 && coverage.revisionsExamined > 0 ? "evidence_unavailable"
      : stopped !== null ? "no_matches_stopped"
        : incompleteEvidence ? "no_matches_partial" : "no_matches_complete";
  return { outcome, revisions, matchesReturned: matches, coverage, stopped, rangeEnded, moreHistory, next };
}
