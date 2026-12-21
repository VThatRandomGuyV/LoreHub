// Read-only MCP search (docs/mcp.md, "Search"): searchChanges over small synthetic projected
// reports, for the exact cases of review findings F1–F4 on PR #67 (filter semantics, undecidable
// evidence, pagination progress, range endpoints). The end-to-end tool tests are in mcp.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProjectedRecord, ReportFile, RevisionReport, RevisionSummary } from "@lorehub/api-types";
import { searchChanges, type RangeEnd, type SearchAnswer, type SearchLimits, type SearchPosition } from "../src/mcp/search.ts";
import type { Filters } from "../src/mcp/evidence.ts";

const hash = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const GENERATION = "a".repeat(32);

interface RowSpec { text: string; record?: ProjectedRecord }

/** A diffed Godot file; records are a prefix of the rows, as in a projected report. */
function file(path: string, rows: RowSpec[], options: { partial?: boolean } = {}): ReportFile {
  const items: ProjectedRecord[] = [];
  for (const r of rows) {
    if (!r.record) break;
    items.push(r.record);
  }
  return {
    path, kind: "modified", contentChanged: true, processing: "diffed", code: null, handler: "godot-diff",
    semantic: {
      status: options.partial ? "partial" : "ok", assetClass: null, summary: rows.map(r => r.text), warnings: [], events: [],
      eventCount: rows.length, eventsShown: rows.length, eventsNotStored: 0, graphIds: [], identical: false,
      limitations: options.partial ? [{ code: "duplicate_identity", count: 1 }] : [],
      records: { state: "stored", shown: items.length, items },
    },
  };
}

const sizeRecord = (node: string, extra: Partial<ProjectedRecord> = {}): ProjectedRecord => ({
  op: "changed", kind: "property", section: [{ label: node, id: `node:${node}` }], field: ["shape", "size"],
  before: { type: "vector", text: "Vector2(16, 24)" }, after: { type: "vector", text: "Vector2(20, 24)" }, ...extra,
});
const sizeRow = (node = "Player", extra: Partial<ProjectedRecord> = {}): RowSpec => ({ text: `${node}: shape.size changed`, record: sizeRecord(node, extra) });

function report(files: ReportFile[]): RevisionReport {
  return {
    generation: GENERATION, base: null, processor: { version: "10", handlers: ["godot-diff"], generatedAt: 0, durationMs: 0 },
    limits: { maxHandledFiles: 1000, maxFileBytes: 1 << 20 }, status: "ok", warnings: [],
    coverage: { diffed: files.length, partial: 0, skipped: 0, unsupported: 0, error: 0, limited: 0 }, files, limited: false,
  };
}

/** A linear history: `numbers` newest first (hash = hash(number)), each with a report or none (missing). */
function source(revisions: { number: number; report: RevisionReport | null }[]) {
  const summaries: RevisionSummary[] = revisions.map((r, i) => ({
    revision: hash(r.number), number: r.number, parents: revisions[i + 1] ? [hash(revisions[i + 1]!.number)] : [], message: `r${r.number}`, timestamp: 0, author: null,
  }));
  return {
    history: async (start: string, limit: number) => {
      const i = summaries.findIndex(s => s.revision === start);
      const page = summaries.slice(i, i + limit);
      return { repositoryId: "0".repeat(32), anchor: summaries[0]!.revision, revisions: page, nextCursor: summaries[i + limit]?.revision ?? null };
    },
    report: async (revision: string) => {
      const r = revisions.find(x => hash(x.number) === revision)!;
      const lookup = r.report === null
        ? { state: "missing" as const, repositoryId: "0".repeat(32), revision, otherProcessorVersions: [] }
        : { state: "available" as const, repositoryId: "0".repeat(32), revision, report: r.report };
      return { lookup, bytes: JSON.stringify(lookup).length };
    },
    link: (revision: string) => `http://127.0.0.1:4300/local/game/revision/${revision}`,
  };
}

const LIMITS: SearchLimits = { maxMatches: 25, maxRevisions: 50, maxRows: 1_000_000, maxReportBytes: 1 << 30, maxAnswerBytes: 64 * 1024 };
const NO_END: RangeEnd = { hash: null, number: null, countIsLimit: false };
const from = (n: number, remaining: number): SearchPosition => ({ revision: hash(n), entry: 0, row: -1, generation: null, remaining });

/** Every page of a search, following `next` (fails rather than loop when a page doesn't advance). */
async function allPages(src: ReturnType<typeof source>, filters: Filters, start: SearchPosition, end: RangeEnd, limits: SearchLimits): Promise<SearchAnswer[]> {
  const pages: SearchAnswer[] = [];
  let position: SearchPosition | null = start;
  for (let i = 0; position !== null; i++) {
    assert.ok(i < 50, "the search keeps returning cursors");
    const page = await searchChanges(src, filters, position, end, limits);
    if (page.next !== null) assert.notDeepEqual(page.next, position, "a cursor that does not advance");
    pages.push(page);
    position = page.next;
  }
  return pages;
}
const matched = (pages: SearchAnswer[]) => pages.flatMap(p => p.revisions.flatMap(r => r.files.flatMap(f => (f.rows_matched ?? [null]).map(row => `${r.number}:${f.entry}:${f.match}:${row?.row ?? "-"}`))));

test("F1: filters combine with AND; a query naming the path satisfies the query, never the other filters", async () => {
  const src = source([{ number: 1, report: report([file("scenes/Player.tscn", [sizeRow()])]) }]);
  const run = (filters: Filters) => searchChanges(src, filters, from(1, 1), NO_END, LIMITS);

  const none = await run({ query: "player.tscn", property: "nonexistent" });
  assert.deepEqual([none.outcome, none.matchesReturned], ["no_matches_complete", 0]); // the typed row has no such property: a definite no
  assert.deepEqual(matched([await run({ query: "player.tscn", property: "size" })]), ["1:0:rows:0"]);
  assert.deepEqual(matched([await run({ query: "player.tscn", operation: "removed" })]), []);
  assert.deepEqual(matched([await run({ query: "vector2(20", object: "player" })]), ["1:0:rows:0"]);
  assert.deepEqual(matched([await run({ query: "vector2(20", object: "enemy" })]), []);
  assert.deepEqual(matched([await run({ path: "enemy", property: "size" })]), []);
  // Alone, a query naming the path is one file-level `path` match, distinct from row matches.
  const pathOnly = await run({ query: "player.tscn" });
  assert.deepEqual(matched([pathOnly]), ["1:0:path:-"]);
  assert.equal(pathOnly.revisions[0]!.files[0]!.rows_matched, undefined);

  // The same combination over pages of one match each gives the same rows as one call.
  const many = source([{ number: 1, report: report([file("scenes/Player.tscn", [sizeRow("A"), { text: "B: moved", record: { ...sizeRecord("B"), field: ["position"] } }, sizeRow("C"), sizeRow("D")])]) }]);
  const filters: Filters = { query: "player.tscn", property: "size" };
  const whole = await searchChanges(many, filters, from(1, 1), NO_END, LIMITS);
  const paged = await allPages(many, filters, from(1, 1), NO_END, { ...LIMITS, maxMatches: 1 });
  assert.deepEqual(matched([whole]), ["1:0:rows:0", "1:0:rows:2", "1:0:rows:3"]);
  assert.deepEqual(matched(paged), matched([whole]));
});

test("F2: rows whose evidence can't decide a filter are undetermined, never a complete negative; gaps survive pagination", async () => {
  const textOnly: RowSpec = { text: "Player: shape.size changed" };
  // A complete report whose only row has no record: property=size can't be decided.
  const bare = await searchChanges(source([{ number: 1, report: report([file("scenes/Player.tscn", [textOnly])]) }]), { property: "size" }, from(1, 1), NO_END, LIMITS);
  assert.equal(bare.outcome, "no_matches_partial");
  assert.equal(bare.coverage.rowsUndetermined, 1);
  assert.deepEqual(bare.coverage.partlySearched, [{ revision: hash(1), number: 1, files: [{ path: "scenes/Player.tscn", coverage: "complete", rowsUndetermined: { no_record: 1 } }] }]);
  // The text alone does answer a query.
  assert.deepEqual(matched([await searchChanges(source([{ number: 1, report: report([file("scenes/Player.tscn", [textOnly])]) }]), { query: "shape.size" }, from(1, 1), NO_END, LIMITS)]), ["1:0:rows:0"]);

  // A typed match and a text-only row: the match is returned, the other row reported undetermined.
  const mixed = await searchChanges(source([{ number: 1, report: report([file("scenes/Player.tscn", [sizeRow(), textOnly])]) }]), { property: "size" }, from(1, 1), NO_END, LIMITS);
  assert.deepEqual([matched([mixed]), mixed.coverage.rowsUndetermined], [["1:0:rows:0"], 1]);

  // A shortened field: undetermined (cut), unless another filter already rules the row out.
  const cutRow: RowSpec = { text: "Player: sha… changed", record: { ...sizeRecord("Player"), field: ["sha"], fieldCut: true } };
  const cutSrc = source([{ number: 1, report: report([file("scenes/Player.tscn", [cutRow])]) }]);
  const cutAnswer = await searchChanges(cutSrc, { property: "size" }, from(1, 1), NO_END, LIMITS);
  assert.deepEqual([cutAnswer.outcome, cutAnswer.coverage.partlySearched[0]!.files[0]!.rowsUndetermined], ["no_matches_partial", { cut: 1 }]);
  const ruledOut = await searchChanges(cutSrc, { property: "size", operation: "removed" }, from(1, 1), NO_END, LIMITS);
  assert.deepEqual([ruledOut.outcome, ruledOut.coverage.rowsUndetermined], ["no_matches_complete", 0]);

  // A partly compared file continued across pages: every page that examines it lists its gap.
  const partial = source([{ number: 1, report: report([file("scenes/Dupes.tscn", [sizeRow("A"), sizeRow("B"), sizeRow("C")], { partial: true })]) }]);
  const pages = await allPages(partial, { property: "size" }, from(1, 1), NO_END, { ...LIMITS, maxMatches: 1 });
  assert.equal(pages.length, 3);
  for (const page of pages) {
    assert.equal(page.coverage.filesPartial, 1);
    assert.deepEqual(page.coverage.partlySearched.map(p => p.files.map(f => [f.path, f.coverage])), [[["scenes/Dupes.tscn", "partial"]]]);
  }
  assert.deepEqual(matched(pages), ["1:0:rows:0", "1:0:rows:1", "1:0:rows:2"]);
});

test("F3: an oversized match is returned compact, so the cursor always advances; ordinary pages are unchanged", async () => {
  const long = (n: number) => `${"deep/".repeat(818)}scene${n}.tscn`; // over 4096 characters
  const big = source([{ number: 1, report: report([file(long(0), [sizeRow()]), file(long(1), [sizeRow()])]) }]);
  const tight = { ...LIMITS, maxAnswerBytes: 4096 };
  for (const filters of [{ path: "tscn" }, { query: "scene", property: "size" }] as Filters[]) {
    const pages = await allPages(big, filters, from(1, 1), NO_END, tight);
    assert.equal(pages.length, 2, JSON.stringify(filters));
    for (const page of pages) {
      assert.equal(page.matchesReturned, 1);
      const f = page.revisions[0]!.files[0]!;
      assert.deepEqual(f.cut, ["path"]);
      assert.ok(f.path.length <= 120 && long(f.entry).startsWith(f.path.slice(0, -1)));
    }
    assert.deepEqual(pages.map(p => p.stopped), ["answer_size", null]);
  }

  // Ordinary files: several full pages, nothing compacted, nothing repeated or skipped.
  const many = source([{ number: 1, report: report(Array.from({ length: 60 }, (_, i) => file(`scenes/s${String(i).padStart(2, "0")}.tscn`, [sizeRow()]))) }]);
  const pages = await allPages(many, { path: "scenes/" }, from(1, 1), NO_END, { ...tight, maxMatches: 100 });
  assert.ok(pages.length > 1);
  const entries = pages.flatMap(p => p.revisions.flatMap(r => r.files.map(f => { assert.equal(f.cut, undefined); return f.entry; })));
  assert.deepEqual(entries, Array.from({ length: 60 }, (_, i) => i));
});

test("F4: range endpoints: reached, not on this history, or cut short by the range limit, each said explicitly", async () => {
  const complete = report([file("scenes/Player.tscn", [sizeRow()])]);
  const src = source([5, 4, 3, 2, 1].map(number => ({ number, report: complete })));
  const nothing: Filters = { query: "no such text" };
  const run = (end: RangeEnd, remaining: number) => searchChanges(src, nothing, from(5, remaining), end, LIMITS);

  const reached = await run({ hash: hash(3), number: 3, countIsLimit: true }, 1000);
  assert.deepEqual([reached.rangeEnded, reached.rangeComplete, reached.outcome, reached.coverage.revisionsExamined], ["from_revision", true, "no_matches_complete", 3]);

  // A hash that is not on this history (its number is 3, but revision 3 here is another revision).
  const missed = await run({ hash: "f".repeat(64), number: 3, countIsLimit: true }, 1000);
  assert.deepEqual([missed.rangeEnded, missed.rangeComplete, missed.outcome, missed.coverage.revisionsExamined], ["from_revision_not_reached", false, "no_matches_partial", 3]);

  // A number skipped by this history, and one below its first revision.
  const gaps = source([10, 8, 6].map(number => ({ number, report: complete })));
  const skipped = await searchChanges(gaps, nothing, from(10, 1000), { hash: null, number: 7, countIsLimit: true }, LIMITS);
  assert.deepEqual([skipped.rangeEnded, skipped.rangeComplete, skipped.coverage.revisionsExamined], ["from_revision_not_reached", false, 2]);
  const below = await run({ hash: null, number: 0, countIsLimit: true }, 1000);
  assert.deepEqual([below.rangeEnded, below.rangeComplete, below.outcome], ["from_revision_not_reached", false, "no_matches_partial"]);

  // The configured range limit (3 revisions) ends before from_revision 1: cut short, not complete.
  const limited = await run({ hash: null, number: 1, countIsLimit: true }, 3);
  assert.deepEqual([limited.rangeEnded, limited.rangeComplete, limited.outcome], ["range_limit", false, "no_matches_partial"]);

  // An intentional last_revisions bound, and the whole history, are complete.
  const counted = await run(NO_END, 2);
  assert.deepEqual([counted.rangeEnded, counted.rangeComplete, counted.outcome], ["revision_count", true, "no_matches_complete"]);
  const all = await run(NO_END, 1000);
  assert.deepEqual([all.rangeEnded, all.rangeComplete, all.coverage.revisionsExamined], ["first_revision", true, 5]);
  // #67 follow-up: the whole history ending exactly at the configured range limit cut nothing short.
  const exact = await run({ hash: null, number: null, countIsLimit: true }, 5);
  assert.deepEqual([exact.rangeEnded, exact.rangeComplete, exact.outcome], ["first_revision", true, "no_matches_complete"]);

  // Across pages the range result is given once, at the end.
  const pages = await allPages(src, nothing, from(5, 1000), { hash: hash(2), number: 2, countIsLimit: true }, { ...LIMITS, maxRevisions: 2 });
  assert.deepEqual(pages.map(p => [p.rangeEnded, p.rangeComplete]), [[null, null], ["from_revision", true]]);
});

test("#67 follow-up: a match-limit stop inside a partly compared report still counts the report as incomplete", async () => {
  const partial = report([file("scenes/Player.tscn", [sizeRow(), sizeRow("Enemy")], { partial: true })]);
  const src = source([1].map(number => ({ number, report: partial })));
  const page = await searchChanges(src, { property: "size" }, from(1, 1), NO_END, { ...LIMITS, maxMatches: 1 });
  assert.equal(page.stopped, "match_limit");
  assert.deepEqual([page.coverage.filesPartial, page.coverage.partlySearched.length, page.coverage.reportsIncomplete], [1, 1, 1]);
});
