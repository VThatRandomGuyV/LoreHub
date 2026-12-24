/**
 * Read-only MCP `search_changes` (docs/mcp.md, "Search"): a bounded, deterministic scan of stored
 * reports along one pinned history, newest revision first, then files in report order, then rows
 * in order. No index: each revision's projected report comes from the report service (its cache,
 * read queue and checks), one revision at a time, never in parallel.
 *
 * Every call stops at the first limit it reaches and says which, with a cursor at the exact
 * position (revision, file entry, row) to continue from. Counts describe this call only.
 */
import type { HistoryPage, ReportFile, ReportLookup, RevisionSummary } from "@lorehub/api-types";
import { BrowseError } from "@lorehub/lore-client";
import {
  compactFileOut, compactRowOut, cut, fileCoverage, fileOut, fileSelected, hasFieldFilters, mayHoldMatch, pathNamesQuery, rowOut, rowsOf, rowVerdict,
  type FileCoverage, type FileOut, type Filters, type RowOut, type UndeterminedReason,
} from "./evidence.ts";
import { mergeBrief } from "./provenance.ts";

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

/**
 * Where the range ends besides `remaining`: `from_revision`, as a hash and/or its number. With a
 * hash, `number` is that revision's own number, so the scan knows when it has gone past it.
 */
export interface RangeEnd {
  hash: string | null;
  number: number | null;
  /** Running out of `remaining` cuts the request short (the configured range limit), rather than ending it as asked. */
  countIsLimit: boolean;
}

/**
 * How the range ended:
 * - `from_revision`: from_revision was reached and examined;
 * - `revision_count`: the requested (or default) number of revisions was examined;
 * - `first_revision`: the history's first revision was examined (no from_revision was given);
 * - `from_revision_not_reached`: the scan went past where from_revision would be, or reached the
 *   first revision, without meeting it (it is not on this history): the request was not completed;
 * - `range_limit`: the configured range limit ended the scan before from_revision (or before the
 *   requested count): the request was cut short.
 */
export type RangeEnded = "from_revision" | "revision_count" | "first_revision" | "from_revision_not_reached" | "range_limit";
const COMPLETE_ENDS: ReadonlySet<RangeEnded> = new Set(["from_revision", "revision_count", "first_revision"]);

export type StopReason = "match_limit" | "answer_size" | "revision_limit" | "row_limit" | "report_bytes" | "busy";

export interface FileMatch extends FileOut {
  /**
   * `file`: only `path`/`engine` were given and the file passed them. `path`: `query` (with no
   * object, property, operation or kind filter) names the file's path; its rows are not listed.
   * `rows`: these rows matched every filter.
   */
  match: "file" | "path" | "rows";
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
  /** For a merge imported from Git: who wrote the merged commits, apart from `author`, who made the merge. */
  merge?: ReturnType<typeof mergeBrief>;
  files: FileMatch[];
}

export interface Unsearched { revision: string; number: number; reason: string }

/** A searched revision with selected files whose rows are not complete evidence (first 5 files listed). */
export interface PartlySearched {
  revision: string;
  number: number;
  /** Some of the revision's changed entries could not be classified, so files may be missing from its report. */
  changedFilesIncomplete?: true;
  files: {
    path: string; coverage: FileCoverage; code?: string; rowsNotSearched?: number; changesNotStored?: number;
    /** Rows the filters could not decide, by why (see Verdict): neither matches nor non-matches. */
    rowsUndetermined?: Partial<Record<UndeterminedReason, number>>;
  }[];
  filesNotListed?: number;
}

/**
 * What this call examined. A file continued from the previous call (a cursor inside its rows) is
 * counted, and its gaps listed, again in this call.
 */
export interface SearchCoverage {
  revisionsExamined: number;
  /** Revisions whose report was available and searched. */
  reportsSearched: number;
  reportsMissing: number;
  reportsInvalid: number;
  /** Searched reports that may miss a match: a selected file compared only partly or not at all, undecided rows, or something left out of the report or the response. */
  reportsIncomplete: number;
  filesSearched: number;
  /** Files that passed the path and engine filters but have no semantic rows to search, by why. */
  filesWithoutSemanticRows: { not_compared: number; unsupported: number; limited: number; error: number; partial_empty: number };
  /** Files compared partly (some changes may be missing from their rows). */
  filesPartial: number;
  rowsExamined: number;
  /** Rows sent without a structured record (only their text and event fields are known). */
  rowsWithoutRecords: number;
  /**
   * Rows the filters could not decide: a filter needs a field the row's evidence doesn't have
   * (no record) or has only shortened, or the row stands for more than it lists (a whole added
   * node: its properties are not rows). They are not matches and not evidence of no change.
   */
  rowsUndetermined: number;
  /** Rows stored for the selected files but not in the projected report (its response limit): not searched. */
  rowsNotSearched: number;
  /** Changes the handlers found but did not store (their per-file limits): not searchable. */
  changesNotStored: number;
  /** Revisions examined without a usable report (first 20). */
  unsearched: Unsearched[];
  unsearchedNotListed?: number;
  /** Searched revisions where some selected file was not compared completely, its rows were not all searchable, or some rows were undetermined (first 20). */
  partlySearched: PartlySearched[];
  partlySearchedNotListed?: number;
}

export type Outcome =
  /** Matches were found (more may exist: see `stopped` and `moreHistory`). */
  | "matches"
  /** No matches; every examined revision had a report, every selected file was compared completely, every row was decided, and the range ended as asked. */
  | "no_matches_complete"
  /** No matches in what could be searched, but some evidence was missing, partial, unsupported or undetermined, or the range was not completed (`rangeEnded`). */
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
  /** How the range ended, when it did (null while `next` remains). */
  rangeEnded: RangeEnded | null;
  /** Whether the range ended as asked: true, false (from_revision not reached, or cut by the range limit), or null while `next` remains. */
  rangeComplete: boolean | null;
  /** Whether the history has revisions older than the ones searched: in the range (continue with `next`) or beyond it. */
  moreHistory: boolean;
  /** Where to continue (null: nothing left). */
  next: SearchPosition | null;
}

const MAX_UNSEARCHED_LISTED = 20;
const MAX_PARTLY_FILES_LISTED = 5;
const MAX_HISTORY_PAGE = 100;
/**
 * The report's warning for a changed entry that LoreHub could not classify (lore-client's classify.ts): the
 * list of changed files lacks it. A linked repository's entry has no file to miss.
 */
const UNCLASSIFIED = /: (?!not a file ).*; not processed$/;

const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");

function revisionHeader(summary: RevisionSummary, base: string | null, link: string): Omit<RevisionMatch, "files"> {
  const firstLine = summary.message === null ? null : summary.message.split(/\r\n|\r|\n/, 1)[0]!;
  return {
    revision: summary.revision, number: summary.number, base,
    timestamp: summary.timestamp === null ? null : new Date(summary.timestamp).toISOString(),
    author: summary.author === null ? null : cut(summary.author, 100),
    message: firstLine === null ? null : cut(firstLine, 160),
    link,
    ...(mergeBrief(summary) && { merge: mergeBrief(summary) }),
  };
}

/**
 * Runs one call of the search from `start`.
 *
 * Filters (all AND): `path` and `engine` select files. Without object, property, operation or kind,
 * a `query` that names a selected file's path makes the file one `path` match; otherwise each row
 * must pass every row filter, and `query` is satisfied by the row's fields or by its file's path.
 *
 * Oversized matches: the first match of an answer is always returned, shortened to a bounded
 * compact form when it alone exceeds the answer budget, so every call that stops for the answer's
 * size has returned at least one match and its cursor is past it.
 */
export async function searchChanges(source: SearchSource, filters: Filters, start: SearchPosition, end: RangeEnd, limits: SearchLimits): Promise<SearchAnswer> {
  const fieldFilters = hasFieldFilters(filters);
  const coverage: SearchCoverage = {
    revisionsExamined: 0, reportsSearched: 0, reportsMissing: 0, reportsInvalid: 0, reportsIncomplete: 0, filesSearched: 0,
    filesWithoutSemanticRows: { not_compared: 0, unsupported: 0, limited: 0, error: 0, partial_empty: 0 }, filesPartial: 0,
    rowsExamined: 0, rowsWithoutRecords: 0, rowsUndetermined: 0, rowsNotSearched: 0, changesNotStored: 0, unsearched: [], partlySearched: [],
  };
  const revisions: RevisionMatch[] = [];
  let matches = 0, answerBytes = 0, reportBytes = 0;
  let stopped: StopReason | null = null;
  let rangeEnded: RangeEnded | null = null;
  let next: SearchPosition | null = null;
  // Whether the history goes on past the revisions examined so far.
  let older = false;
  const unsearched = (summary: RevisionSummary, reason: string) => {
    if (coverage.unsearched.length < MAX_UNSEARCHED_LISTED) coverage.unsearched.push({ revision: summary.revision, number: summary.number, reason });
    else coverage.unsearchedNotListed = (coverage.unsearchedNotListed ?? 0) + 1;
  };
  const fromGiven = end.hash !== null || end.number !== null;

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
      older = true; // this revision, until it is examined
      // Past where from_revision would be without having met it: it is not on this history.
      if (end.number !== null && summary.number < end.number) { rangeEnded = "from_revision_not_reached"; remaining = 0; break scan; }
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
        let partly: PartlySearched | null = null;
        let header: RevisionMatch | null = null;
        const partlySearched = (): PartlySearched => {
          if (partly === null) {
            partly = { revision: summary.revision, number: summary.number, files: [] };
            if (coverage.partlySearched.length < MAX_UNSEARCHED_LISTED) coverage.partlySearched.push(partly);
            else coverage.partlySearchedNotListed = (coverage.partlySearchedNotListed ?? 0) + 1;
          }
          return partly;
        };
        // Partial, yet no file in it is, or a warning names an entry left out: the list of changed files itself is not complete.
        const filesMissing = report.status === "partial"
          && (report.warnings.some(w => UNCLASSIFIED.test(w)) || !report.files.some(f => f.processing === "error" || f.semantic?.status === "partial"));
        if (filesMissing) partlySearched().changedFilesIncomplete = true;
        let incomplete = report.limited || filesMissing;

        /** Adds a file-level match (`row` null) or a row match; false when the answer is full. */
        const add = (meta: FileOut, row: RowOut | null, match: FileMatch["match"]): boolean => {
          if (matches >= limits.maxMatches) return false;
          const fresh = header === null ? { ...revisionHeader(summary, report.base, source.link(summary.revision)), files: [] as FileMatch[] } : null;
          const last = header?.files[header.files.length - 1];
          const target = last !== undefined && last.entry === meta.entry ? last : null;
          const costOf = (m: FileOut, r: RowOut | null) => (r ? jsonBytes(r) + 1 : 0) + (target ? 0 : jsonBytes(m) + 24) + (fresh ? jsonBytes(fresh) + 1 : 0);
          let cost = costOf(meta, row);
          if (answerBytes + cost > limits.maxAnswerBytes) {
            if (matches > 0) return false;
            // The answer's first match: returned compact rather than never (bounded by its cuts).
            meta = compactFileOut(meta);
            row = row && compactRowOut(row);
            cost = costOf(meta, row);
          }
          answerBytes += cost;
          matches++;
          if (fresh) { header = fresh; revisions.push(fresh); }
          let holder = target;
          if (!holder) { holder = { ...meta, match }; header!.files.push(holder); }
          if (row) (holder.rows_matched ??= []).push(row);
          return true;
        };

        /** Records a selected file's evidence gaps on this revision's `partlySearched` entry. */
        const noteGaps = (file: ReportFile, cov: FileCoverage, meta: FileOut, undetermined: Partial<Record<UndeterminedReason, number>>) => {
          const undecided = Object.values(undetermined).reduce((a, b) => a + b, 0);
          if ((cov === "complete" || !mayHoldMatch(file, filters)) && !meta.rowsNotSent && !meta.changesNotStored && undecided === 0) return;
          incomplete = true;
          const gaps = partlySearched();
          if (gaps.files.length >= MAX_PARTLY_FILES_LISTED) { gaps.filesNotListed = (gaps.filesNotListed ?? 0) + 1; return; }
          gaps.files.push({
            path: cut(file.path, 300), coverage: cov, ...(meta.code !== undefined && { code: meta.code }),
            ...(meta.rowsNotSent && { rowsNotSearched: meta.rowsNotSent }), ...(meta.changesNotStored && { changesNotStored: meta.changesNotStored }),
            ...(undecided > 0 && { rowsUndetermined: undetermined }),
          });
        };

        for (let e = from.entry; e < report.files.length; e++) {
          const file = report.files[e]!;
          if (!fileSelected(file, filters)) continue;
          const startRow = e === from.entry ? from.row : -1;
          const meta = fileOut(file, e);
          const cov = fileCoverage(file);
          const undetermined: Partial<Record<UndeterminedReason, number>> = {};
          // Counted in every call that examines the file, so a continued file keeps its gaps.
          coverage.filesSearched++;
          if (cov === "partial") coverage.filesPartial++;
          const rows = rowsOf(file);
          if (cov !== "complete" && cov !== "partial") coverage.filesWithoutSemanticRows[cov]++;
          else if (cov === "partial" && rows.length === 0) coverage.filesWithoutSemanticRows.partial_empty++;
          coverage.rowsNotSearched += meta.rowsNotSent ?? 0;
          coverage.changesNotStored += meta.changesNotStored ?? 0;

          const queryOnPath = pathNamesQuery(file, filters);
          if (!fieldFilters && (filters.query === undefined || queryOnPath)) {
            // A file-level match: path/engine only, or a query that names the path.
            if (startRow === -1 && !add(meta, null, filters.query === undefined ? "file" : "path")) {
              noteGaps(file, cov, meta, undetermined);
              if (incomplete) coverage.reportsIncomplete++;
              stopped = matches >= limits.maxMatches ? "match_limit" : "answer_size"; next = here(e, -1, report.generation); break scan;
            }
            noteGaps(file, cov, meta, undetermined);
            continue;
          }
          for (let i = Math.max(startRow, 0); i < rows.length; i++) {
            const row = rows[i]!;
            const verdict = rowVerdict(row, filters, queryOnPath);
            if (verdict.verdict === "match" && !add(meta, rowOut(row), "rows")) {
              noteGaps(file, cov, meta, undetermined);
              if (incomplete) coverage.reportsIncomplete++;
              stopped = matches >= limits.maxMatches ? "match_limit" : "answer_size"; next = here(e, i, report.generation); break scan;
            }
            coverage.rowsExamined++;
            if (!row.record) coverage.rowsWithoutRecords++;
            if (verdict.verdict === "undetermined") {
              undetermined[verdict.reason] = (undetermined[verdict.reason] ?? 0) + 1;
              coverage.rowsUndetermined++;
            }
          }
          noteGaps(file, cov, meta, undetermined);
        }
        if (incomplete) coverage.reportsIncomplete++;
      }

      remaining--;
      older = following !== null;
      const reachedFrom = end.hash !== null ? summary.revision === end.hash : end.number !== null && summary.number === end.number;
      if (reachedFrom) { rangeEnded = "from_revision"; remaining = 0; break scan; }
      // The history's first revision ends the range before the count does: a range limit reached
      // exactly there cut nothing short.
      if (following === null) { rangeEnded = fromGiven ? "from_revision_not_reached" : "first_revision"; remaining = 0; break scan; }
      if (remaining === 0) { rangeEnded = end.countIsLimit ? "range_limit" : "revision_count"; break scan; }
      cursor = following;
    }
    if (page.revisions.length === 0) { rangeEnded = fromGiven ? "from_revision_not_reached" : "first_revision"; remaining = 0; older = false; break; }
  }

  const rangeComplete = rangeEnded === null ? null : COMPLETE_ENDS.has(rangeEnded);
  const incompleteEvidence = coverage.reportsMissing + coverage.reportsInvalid > 0 || coverage.reportsIncomplete > 0;
  const outcome: Outcome = matches > 0 ? "matches"
    : coverage.reportsSearched === 0 && coverage.revisionsExamined > 0 ? "evidence_unavailable"
      : stopped !== null ? "no_matches_stopped"
        : incompleteEvidence || rangeComplete === false ? "no_matches_partial" : "no_matches_complete";
  return { outcome, revisions, matchesReturned: matches, coverage, stopped, rangeEnded, rangeComplete, moreHistory: next !== null || older, next };
}
