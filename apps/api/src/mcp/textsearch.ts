/**
 * Read-only MCP `search_text` (docs/mcp.md, "Text search"; owner walkthrough W4): a bounded,
 * deterministic scan of the line diffs of changed text files along one pinned history, newest
 * revision first, files in path order, lines in diff order. Finds a literal text in added and/or
 * removed lines, to trace when a line of source code appeared or went.
 *
 * No index, no parser, no model: each revision's changed paths come from Lore, both sides of each
 * text file are read through the browser's bounded blob read, one at a time, and compared with the
 * web app's own line diff (apps/web/src/lib/textdiff.ts) under its limits. Binary types are not
 * read. Every file that could not be searched whole is counted and listed, so "no matches" is
 * only ever complete when everything in the range was searched.
 *
 * Every call stops at the first limit it reaches and says which, with a cursor at the exact
 * position (revision, file, diff row) to continue from. The time limit is checked between files and
 * before each history page and revision, once the call has diffed a file or finished a revision,
 * so every call moves forward. `coverage` counts this call only; a file split between calls is
 * counted by the call that finishes it. `search` adds up the earlier calls of the same search,
 * whose matches and gaps the cursor carries, so a later page never claims a complete negative
 * after an earlier one skipped a file or found a match.
 */
import type { HistoryPage, RevisionDetail, RevisionSummary } from "@lorehub/api-types";
import { BrowseError } from "@lorehub/lore-client";
import { diffText, TEXT_DIFF_LIMITS, type DiffRow, type TextDiffLimits } from "../../../web/src/lib/textdiff.ts";
import { hasBidiControls } from "../../../web/src/lib/text.ts";
import { cut } from "./evidence.ts";
import { fileOrigin, mergeBrief } from "./provenance.ts";
import type { RangeEnd, RangeEnded } from "./search.ts";

export interface TextSearchSource {
  /** A page of the pinned history starting at `start` (included), newest first. */
  history(start: string, limit: number): Promise<HistoryPage>;
  /** One revision's changed paths against its first parent. */
  revision(revision: string): Promise<RevisionDetail>;
  /** A file's bytes at a revision, or why it can't be read (`too_large`, `path_not_found`, `not_a_file`). Throws BrowseError `busy`. */
  blob(revision: string, path: string): Promise<Uint8Array | { error: string }>;
  link(revision: string): string;
}

export interface TextFilters {
  /** The literal text to find (no patterns). */
  query: string;
  matchCase: boolean;
  /** Lower-case substring of the path or previous path. */
  path?: string;
  direction: "added" | "removed" | "both";
  /** Lines of context returned around each match, 0–3. */
  context: number;
}

export interface TextSearchLimits {
  maxMatches: number;
  maxRevisions: number;
  /** Files diffed in one call; checked between files. */
  maxFiles: number;
  /** Bytes of file content read in one call; checked between files. */
  maxReadBytes: number;
  /** Milliseconds one call may spend; checked between files and before each history page and revision, once the call has made progress. */
  maxMs: number;
  maxAnswerBytes: number;
  /** Tests only: the clock, in milliseconds. */
  now?: () => number;
}

/**
 * Where to continue: the revision, the file (index in its path-sorted changes) and the diff row in
 * it; and what the earlier calls of the same search returned (matches) and could not search whole
 * (gaps: files and revisions).
 */
export interface TextPosition { revision: string; file: number; row: number; remaining: number; matchesBefore: number; gapsBefore: number }

export type TextStopReason = "match_limit" | "answer_size" | "revision_limit" | "file_limit" | "read_bytes" | "time_limit" | "busy";

/** Why a selected file was not searched, or not searched whole. */
export type NotSearchedReason = "binary_type" | "binary_content" | "too_large" | "too_complex" | "unreadable" | "lines_cut";

export interface TextMatch {
  direction: "added" | "removed";
  /** Line number in the new version (added) or the old one (removed). */
  line: number;
  text: string;
  /** Characters of the line not returned. */
  cutChars?: number;
  before?: string[];
  after?: string[];
}

export interface TextFileMatch {
  path: string;
  previousPath?: string;
  change: string;
  /** For a merge imported from Git: where this file's new version came from (who wrote it). */
  origin?: ReturnType<typeof fileOrigin>;
  matches: TextMatch[];
}

export interface TextRevisionMatch {
  revision: string;
  number: number;
  base: string | null;
  timestamp: string | null;
  author: string | null;
  message: string | null;
  link: string;
  merge?: ReturnType<typeof mergeBrief>;
  files: TextFileMatch[];
}

export interface TextCoverage {
  revisionsExamined: number;
  /** Files that passed the path filter and whose content changed. */
  filesSelected: number;
  /** Selected files whose line diff was searched whole. */
  filesSearched: number;
  /** Selected files not searched, or not whole, by why (`lines_cut`: some very long lines were searched only in part). */
  filesNotSearched: Partial<Record<NotSearchedReason, number>>;
  bytesRead: number;
  /** Revisions whose changed paths could not be read (first 20). */
  unsearched: { revision: string; number: number; reason: string }[];
  /** Revisions with selected files not searched whole (first 20; first 5 files each). */
  partlySearched: { revision: string; number: number; files: { path: string; reason: NotSearchedReason }[]; filesNotListed?: number }[];
}

/**
 * `matches`: this call returned some. `no_matches_stopped`: none in this call, which stopped at a
 * limit (continue with the cursor). Once the range ends: `no_more_matches` (earlier calls of this
 * search found some), `no_matches_complete` (every file and revision of the whole range was
 * searched whole, in this call and the earlier ones) or `no_matches_partial`.
 */
export type TextOutcome = "matches" | "no_matches_complete" | "no_matches_partial" | "no_matches_stopped" | "no_more_matches";

/** The whole search so far: this call and the earlier ones its cursor continues. */
export interface TextSearchTotals {
  matches: number;
  /** Files and revisions not searched whole. */
  gaps: number;
  /** Whether the whole requested range was searched whole; null until the range ends. */
  complete: boolean | null;
}

export interface TextSearchAnswer {
  outcome: TextOutcome;
  evidence: "text";
  revisions: TextRevisionMatch[];
  matchesReturned: number;
  coverage: TextCoverage;
  search: TextSearchTotals;
  stopped: TextStopReason | null;
  rangeEnded: RangeEnded | null;
  rangeComplete: boolean | null;
  /** Whether the history has revisions older than the ones searched, in the range or beyond it. */
  moreHistory: boolean;
  next: TextPosition | null;
}

/** Extensions never read: their content is binary. */
export const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  "uasset", "umap", "uexp", "ubulk", "upk", "pak", "png", "jpg", "jpeg", "tga", "bmp", "psd", "exr", "hdr", "dds", "ktx", "webp", "gif", "tif", "tiff",
  "wav", "ogg", "mp3", "flac", "aif", "aiff", "fbx", "blend", "glb", "dll", "exe", "so", "dylib", "pdb", "lib", "a", "zip", "7z", "rar", "gz", "bin",
  "ttf", "otf", "mp4", "mov", "webm", "scn", "res", "ctex", "stex", "pck", "assetbundle",
]);
export const extension = (path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

const MAX_LISTED = 20;
const MAX_FILES_LISTED = 5;
const MAX_HISTORY_PAGE = 100;
const MATCH_CHARS = 500;
const CONTEXT_CHARS = 200;
/** Characters of a line kept for searching: longer lines are searched in part and counted. */
const SEARCH_ROW_CHARS = 20_000;
const COMPLETE_ENDS: ReadonlySet<RangeEnded> = new Set(["from_revision", "revision_count", "first_revision"]);

const jsonBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");

/** The search's own diff limits: every row (no output cut), a larger time budget, and whole-file additions or removals up to the line limit. */
function diffLimits(oneSided: boolean): Partial<TextDiffLimits> {
  return {
    contextLines: 0, maxRows: 1_000_000, maxRowChars: SEARCH_ROW_CHARS, maxOutputChars: 64 * 1024 * 1024, maxMs: 1000,
    ...(oneSided && { maxEdits: TEXT_DIFF_LIMITS.maxLines }),
  };
}

function header(summary: RevisionSummary, base: string | null, link: string): Omit<TextRevisionMatch, "files"> {
  const firstLine = summary.message === null ? null : summary.message.split(/\r\n|\r|\n/, 1)[0]!;
  const merge = mergeBrief(summary);
  return {
    revision: summary.revision, number: summary.number, base,
    timestamp: summary.timestamp === null ? null : new Date(summary.timestamp).toISOString(),
    author: summary.author === null ? null : cut(summary.author, 100),
    message: firstLine === null ? null : cut(firstLine, 160),
    link, ...(merge && { merge }),
  };
}

/** The rows of a whole file's diff with the lines that changed: every added and removed line, in order, with their neighbours for context. */
interface Searched { rows: DiffRow[]; cut: boolean }

/**
 * Diffs one changed file for the search: its rows, or why it can't be searched. The diff is the
 * web app's, with no context and no output cut; context lines are read from the two versions.
 */
async function diffFile(source: TextSearchSource, d: RevisionDetail, c: RevisionDetail["changes"][number]):
  Promise<{ rows: DiffRow[]; oldLines: string[]; newLines: string[]; bytes: number; cut: boolean } | { reason: NotSearchedReason; bytes: number }> {
  const before = c.kind === "added" ? new Uint8Array(0) : d.base === null ? new Uint8Array(0) : await source.blob(d.base, c.previousPath ?? c.path);
  const after = c.kind === "removed" ? new Uint8Array(0) : await source.blob(d.revision, c.path);
  const bytes = ("error" in before ? 0 : before.length) + ("error" in after ? 0 : after.length);
  if ("error" in before || "error" in after) {
    const code = ("error" in before ? before : after as { error: string }).error;
    return { reason: code === "too_large" ? "too_large" : "unreadable", bytes };
  }
  const diff = diffText(before, after, { hasBidi: hasBidiControls, limits: diffLimits(before.length === 0 || after.length === 0) });
  if (diff.kind === "identical") return { rows: [], oldLines: [], newLines: [], bytes, cut: false };
  if (diff.kind === "binary") return { reason: "binary_content", bytes };
  if (diff.kind === "too-large") return { reason: "too_large", bytes };
  if (diff.kind === "too-complex") return { reason: "too_complex", bytes };
  const rows = diff.hunks.flatMap(h => h.rows);
  const lines = (b: Uint8Array) => new TextDecoder().decode(b).split(/\r\n|\r|\n/);
  return { rows, oldLines: lines(before), newLines: lines(after), bytes, cut: rows.some(r => r.cutChars > 0) || diff.shownRows < diff.totalRows };
}

/** Runs one call of the text search from `start`. */
export async function searchText(source: TextSearchSource, filters: TextFilters, start: TextPosition, end: RangeEnd, limits: TextSearchLimits): Promise<TextSearchAnswer> {
  const needle = filters.matchCase ? filters.query : filters.query.toLowerCase();
  const found = (text: string) => (filters.matchCase ? text : text.toLowerCase()).includes(needle);
  const wanted = (r: DiffRow) => r.type !== "context" && (filters.direction === "both" || r.type === filters.direction);
  const coverage: TextCoverage = { revisionsExamined: 0, filesSelected: 0, filesSearched: 0, filesNotSearched: {}, bytesRead: 0, unsearched: [], partlySearched: [] };
  const revisions: TextRevisionMatch[] = [];
  let matches = 0, answerBytes = 0, filesDiffed = 0, gaps = 0, revisionsDone = 0;
  let stopped: TextStopReason | null = null;
  let rangeEnded: RangeEnded | null = null;
  let next: TextPosition | null = null;
  // Whether the history goes on past the revisions examined so far.
  let older = false;
  const fromGiven = end.hash !== null || end.number !== null;
  const now = limits.now ?? (() => performance.now());
  const deadline = now() + limits.maxMs;
  // Out of time, once this call has moved forward (a file diffed or a revision finished).
  const outOfTime = () => (filesDiffed > 0 || revisionsDone > 0) && now() > deadline;
  const at = (revision: string, file: number, row: number, left: number): TextPosition =>
    ({ revision, file, row, remaining: left, matchesBefore: start.matchesBefore + matches, gapsBefore: start.gapsBefore + gaps });

  let cursor: string | null = start.revision;
  let remaining = start.remaining;
  let resume: TextPosition | null = start;

  scan: while (cursor !== null && remaining > 0) {
    if (coverage.revisionsExamined >= limits.maxRevisions) { stopped = "revision_limit"; next = at(cursor, 0, 0, remaining); break; }
    if (outOfTime()) { stopped = "time_limit"; next = at(cursor, 0, 0, remaining); break; }
    const page = await source.history(cursor, Math.min(remaining, limits.maxRevisions - coverage.revisionsExamined, MAX_HISTORY_PAGE));
    for (let p = 0; p < page.revisions.length; p++) {
      const summary = page.revisions[p]!;
      const following = page.revisions[p + 1]?.revision ?? page.nextCursor;
      const here = (file: number, row: number): TextPosition => at(summary.revision, file, row, remaining);
      older = true; // this revision, until it is examined
      if (end.number !== null && summary.number < end.number) { rangeEnded = "from_revision_not_reached"; remaining = 0; break scan; }
      if (coverage.revisionsExamined >= limits.maxRevisions) { stopped = "revision_limit"; next = here(0, 0); break scan; }
      if (outOfTime()) { stopped = "time_limit"; next = here(0, 0); break scan; }
      const resumed = resume !== null && resume.revision === summary.revision ? resume : null;
      resume = null;

      let detail: RevisionDetail | null = null;
      try {
        detail = await source.revision(summary.revision);
      } catch (e) {
        if (e instanceof BrowseError && e.code === "busy") { stopped = "busy"; next = here(resumed?.file ?? 0, resumed?.row ?? 0); break scan; }
        if (!(e instanceof BrowseError)) throw e;
        coverage.revisionsExamined++;
        gaps++;
        if (coverage.unsearched.length < MAX_LISTED) coverage.unsearched.push({ revision: summary.revision, number: summary.number, reason: `changed paths unavailable (${e.code})` });
      }
      if (detail !== null) {
        coverage.revisionsExamined++;
        let holder: TextRevisionMatch | null = null;
        let partly: TextCoverage["partlySearched"][number] | null = null;
        const notSearched = (path: string, reason: NotSearchedReason) => {
          coverage.filesSelected++;
          coverage.filesNotSearched[reason] = (coverage.filesNotSearched[reason] ?? 0) + 1;
          gaps++;
          if (partly === null) {
            partly = { revision: summary.revision, number: summary.number, files: [] };
            if (coverage.partlySearched.length < MAX_LISTED) coverage.partlySearched.push(partly);
          }
          if (partly.files.length < MAX_FILES_LISTED) partly.files.push({ path: cut(path, 300), reason });
          else partly.filesNotListed = (partly.filesNotListed ?? 0) + 1;
        };
        if (detail.incomplete) {
          gaps++;
          if (coverage.unsearched.length < MAX_LISTED) coverage.unsearched.push({ revision: summary.revision, number: summary.number, reason: "some changed entries could not be classified" });
        }

        for (let f = resumed?.file ?? 0; f < detail.changes.length; f++) {
          const c = detail.changes[f]!;
          if (!c.contentChanged) continue;
          if (filters.path !== undefined && !c.path.toLowerCase().includes(filters.path) && !(c.previousPath?.toLowerCase().includes(filters.path) ?? false)) continue;
          const startRow = resumed !== null && f === resumed.file ? resumed.row : 0;
          // Limits between files only, so a file is never split by them.
          if (startRow === 0) {
            if (filesDiffed >= limits.maxFiles) { stopped = "file_limit"; next = here(f, 0); break scan; }
            if (coverage.bytesRead >= limits.maxReadBytes) { stopped = "read_bytes"; next = here(f, 0); break scan; }
            if (outOfTime()) { stopped = "time_limit"; next = here(f, 0); break scan; }
          }
          // A file is counted (selected, searched or not) by the call that finishes it.
          if (BINARY_EXTENSIONS.has(extension(c.path))) { notSearched(c.path, "binary_type"); continue; }
          let diffed: Awaited<ReturnType<typeof diffFile>>;
          try {
            diffed = await diffFile(source, detail, c);
          } catch (e) {
            if (e instanceof BrowseError && e.code === "busy") { stopped = "busy"; next = here(f, startRow); break scan; }
            throw e;
          }
          filesDiffed++;
          coverage.bytesRead += diffed.bytes;
          if ("reason" in diffed) { notSearched(c.path, diffed.reason); continue; }

          let file: TextFileMatch | null = null;
          for (let i = startRow; i < diffed.rows.length; i++) {
            const row = diffed.rows[i]!;
            if (!wanted(row) || !found(row.text)) continue;
            const direction = row.type as "added" | "removed";
            const line = (direction === "added" ? row.newLine : row.oldLine)!;
            const lines = direction === "added" ? diffed.newLines : diffed.oldLines;
            const around = (from: number, to: number) => lines.slice(Math.max(0, from), Math.max(0, to)).map(l => cut(l, CONTEXT_CHARS));
            const m: TextMatch = {
              direction, line, text: cut(row.text, MATCH_CHARS),
              ...(row.cutChars > 0 || row.text.length > MATCH_CHARS ? { cutChars: row.cutChars + Math.max(0, row.text.length - MATCH_CHARS) } : {}),
              ...(filters.context > 0 && { before: around(line - 1 - filters.context, line - 1), after: around(line, line + filters.context) }),
            };
            const freshRevision: TextRevisionMatch | null = holder === null ? { ...header(summary, detail.base, source.link(summary.revision)), files: [] as TextFileMatch[] } : null;
            const origin = fileOrigin(detail, c.path);
            const freshFile: TextFileMatch | null = file === null ? { path: cut(c.path, 1000), ...(c.previousPath !== undefined && { previousPath: cut(c.previousPath, 1000) }), change: c.kind, ...(origin && { origin }), matches: [] as TextMatch[] } : null;
            const cost = jsonBytes(m) + 1 + (freshFile ? jsonBytes(freshFile) + 1 : 0) + (freshRevision ? jsonBytes(freshRevision) + 1 : 0);
            if (matches >= limits.maxMatches || (answerBytes + cost > limits.maxAnswerBytes && matches > 0)) {
              stopped = matches >= limits.maxMatches ? "match_limit" : "answer_size"; next = here(f, i); break scan;
            }
            answerBytes += cost;
            matches++;
            if (freshRevision) { holder = freshRevision; revisions.push(freshRevision); }
            if (freshFile) { file = freshFile; holder!.files.push(freshFile); }
            file!.matches.push(m);
          }
          // Every row examined: only now is the file searched (or, with lines cut, searched in part).
          if (diffed.cut) notSearched(c.path, "lines_cut"); else { coverage.filesSelected++; coverage.filesSearched++; }
        }
      }

      remaining--;
      revisionsDone++;
      older = following !== null;
      const reachedFrom = end.hash !== null ? summary.revision === end.hash : end.number !== null && summary.number === end.number;
      if (reachedFrom) { rangeEnded = "from_revision"; remaining = 0; break scan; }
      if (following === null) { rangeEnded = fromGiven ? "from_revision_not_reached" : "first_revision"; remaining = 0; break scan; }
      if (remaining === 0) { rangeEnded = end.countIsLimit ? "range_limit" : "revision_count"; break scan; }
      cursor = following;
    }
    if (page.revisions.length === 0) { rangeEnded = fromGiven ? "from_revision_not_reached" : "first_revision"; remaining = 0; older = false; break; }
  }

  const rangeComplete = rangeEnded === null ? null : COMPLETE_ENDS.has(rangeEnded);
  const search: TextSearchTotals = {
    matches: start.matchesBefore + matches, gaps: start.gapsBefore + gaps,
    complete: next !== null || rangeEnded === null ? null : start.gapsBefore + gaps === 0 && rangeComplete === true,
  };
  const outcome: TextOutcome = matches > 0 ? "matches"
    : stopped !== null ? "no_matches_stopped"
      : search.matches > 0 ? "no_more_matches"
        : search.complete === true ? "no_matches_complete" : "no_matches_partial";
  return { outcome, evidence: "text", revisions, matchesReturned: matches, coverage, search, stopped, rangeEnded, rangeComplete, moreHistory: next !== null || older, next };
}
