// Read-only MCP search (docs/mcp.md, "Search"): searchChanges over small synthetic projected
// reports, for the exact cases of review findings F1–F4 on PR #67 (filter semantics, undecidable
// evidence, pagination progress, range endpoints) and of issue #82 (what a report doesn't list, and
// whether older history exists). The end-to-end tool tests are in mcp.test.ts; what each handler's
// rows leave out is in mcp-unlisted.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProjectedRecord, ReportFile, RevisionReport, RevisionSummary } from "@lorehub/api-types";
import { godotHandler } from "@lorehub/godot-diff";
import { classify, classifyRootDelta } from "../../../packages/lore-client/src/classify.ts";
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

// ---------------------------------------------------------------- issue #82

/** A file entry with the rows the Godot handler really writes for two versions of a scene. */
async function godotFile(path: string, before: string, after: string): Promise<ReportFile> {
  const out = await godotHandler.diff(new TextEncoder().encode(before), new TextEncoder().encode(after), path);
  assert.equal(out.status, "ok");
  return file(path, (out.records as ProjectedRecord[]).map((record, i) => ({ text: out.summary[i]!, record })));
}
const godotScene = (...nodes: string[]) => `[gd_scene format=3]\n\n${['[node name="Main" type="Node2D"]\n', ...nodes].join("\n")}`;
const MUSIC = (db: string) => `[node name="Music" type="AudioStreamPlayer" parent="."]\nvolume_db = ${db}\n`;
/** A file the report did not compare: added, removed, moved, copied or modified without a change of content. */
const skipped = (path: string, kind: ReportFile["kind"]): ReportFile => ({
  path, kind, contentChanged: kind === "added" || kind === "removed", processing: "skipped", code: kind === "added" || kind === "removed" ? kind : "unchanged", handler: null, semantic: null,
});
const one = (files: ReportFile[], filters: Filters) => searchChanges(source([{ number: 1, report: report(files) }]), filters, from(1, 1), NO_END, LIMITS);

test("#82: a whole added or removed node can't rule out a property, and still rules out everything else", async () => {
  const added = await godotFile("scenes/main.tscn", godotScene(), godotScene(MUSIC("-30.0")));
  const removed = await godotFile("scenes/main.tscn", godotScene(MUSIC("-30.0")), godotScene());
  for (const f of [added, removed]) {
    assert.equal(f.semantic!.eventCount, 1, "one row for the node, none for its properties");
    const volume = await one([f], { path: "main.tscn", property: "volume_db" });
    assert.deepEqual([volume.outcome, volume.matchesReturned, volume.coverage.rowsUndetermined, volume.coverage.reportsIncomplete], ["no_matches_partial", 0, 1, 1]);
    assert.deepEqual(volume.coverage.partlySearched, [{ revision: hash(1), number: 1, files: [{ path: "scenes/main.tscn", coverage: "complete", rowsUndetermined: { not_itemized: 1 } }] }]);
    assert.equal((await one([f], { query: "volume_db" })).outcome, "no_matches_partial", "nor a text its properties may hold");
    assert.equal((await one([f], { kind: "group" })).outcome, "no_matches_partial", "nor its groups, which are rows of their own on a changed node");

    // What the row does say decides: the object, the operation, the kind and the file.
    for (const filters of [
      { property: "volume_db", object: "player" }, { object: "enemy" }, { property: "volume_db", operation: "changed" },
      { operation: "renamed" }, { property: "volume_db", kind: "connection" }, { property: "volume_db", path: "level.tscn" },
    ] as Filters[]) {
      const none = await one([f], filters);
      assert.deepEqual([none.outcome, none.coverage.rowsUndetermined, none.coverage.partlySearched], ["no_matches_complete", 0, []], JSON.stringify(filters));
    }
    assert.deepEqual(matched([await one([f], { object: "music" })]), ["1:0:rows:0"]);
  }
  // Changed on a node both versions have, the property is a row and a match.
  const changed = await godotFile("scenes/main.tscn", godotScene(MUSIC("-30.0")), godotScene(MUSIC("-12.0")));
  assert.deepEqual(matched([await one([changed], { property: "volume_db" })]), ["1:0:rows:0"]);
  // A row beside it that matches is returned, and the whole node still reported as undecided.
  const both = await godotFile("scenes/main.tscn", godotScene(MUSIC("-30.0")), godotScene(MUSIC("-12.0"), MUSIC("0.5").replace("Music", "Rain")));
  const mixed = await one([both], { property: "volume_db" });
  assert.deepEqual([mixed.outcome, mixed.matchesReturned, mixed.coverage.rowsUndetermined], ["matches", 1, 1]);
});

test("#82: a value with parts of its own can't rule out a property inside it", async () => {
  const valued = (type: "map" | "vector" | "float" | "ref", text: string, extra: object = {}) => file("a.tscn", [sizeRow("Player", { field: ["data"], before: { type, text: "" }, after: { type, text, ...extra } })]);
  const outcome = async (f: ReportFile, property: string) => { const a = await one([f], { property }); return a.outcome === "no_matches_partial" ? Object.keys(a.coverage.partlySearched[0]!.files[0]!.rowsUndetermined!)[0] : a.outcome; };
  const map = valued("map", '{"volume_db": -30.0}');
  assert.equal(await outcome(map, "volume_db"), "not_itemized");
  assert.equal(await outcome(map, "data.pitch"), "not_itemized", "below the row's own property");
  assert.equal(await outcome(map, "pitch"), "no_matches_complete", "shown whole, without it");
  assert.equal(await outcome(valued("map", '{"volu…', { cut: true }), "volume_db"), "cut");
  // A vector's components are not listed either, but only a path that names the property asks for one.
  assert.equal(await outcome(valued("vector", "Vector2(1, 2)"), "data.x"), "not_itemized");
  assert.equal(await outcome(valued("vector", "Vector2(1, 2)"), "volume_db"), "no_matches_complete");
  assert.equal(await outcome(valued("float", "1.5"), "data.x"), "no_matches_complete", "a plain value has no parts");
});

test("#82: a renamed object is found by both names", async () => {
  const renamed = await godotFile("scenes/main.tscn", godotScene(`[node name="Foe" type="Node2D" parent="." unique_id=7]\n`), godotScene(`[node name="Enemy" type="Node2D" parent="." unique_id=7]\n`));
  assert.deepEqual(matched([await one([renamed], { object: "foe", operation: "renamed" })]), ["1:0:rows:0"]);
  assert.deepEqual(matched([await one([renamed], { object: "enemy", operation: "renamed" })]), ["1:0:rows:0"]);
  assert.equal((await one([renamed], { object: "player" })).outcome, "no_matches_complete");
});

test("#82: a shortened name makes a search partial, and a whole one keeps its complete no", async () => {
  const actions = async (name: string): Promise<ReportFile> => {
    const project = (body: string) => new TextEncoder().encode(`config_version=5\n\n[input]\n\n${body}`);
    const out = await godotHandler.diff(project(""), project(`${name}={\n"deadzone": 0.5,\n"events": []\n}\n`), "project.godot");
    return file("project.godot", (out.records as ProjectedRecord[]).map((record, i) => ({ text: out.summary[i]!, record })));
  };
  const renamed = (name: string) => godotFile("a.tscn", godotScene(`[node name="${name}" type="Node2D" parent="." unique_id=7]\n`), godotScene(`[node name="Enemy" type="Node2D" parent="." unique_id=7]\n`));
  const long = `Jump${"x".repeat(250)}End`;
  for (const [whole, shortened] of [[await actions("Jump"), await actions(long)], [await renamed("Jump"), await renamed(long)]] as const) {
    assert.equal((await one([whole], { object: "end" })).outcome, "no_matches_complete");
    const unsure = await one([shortened], { object: "end" });
    assert.deepEqual([unsure.outcome, unsure.coverage.rowsUndetermined, unsure.coverage.partlySearched[0]!.files[0]!.rowsUndetermined], ["no_matches_partial", 1, { cut: 1 }]);
    assert.deepEqual(matched([await one([shortened], { object: "jump" })]), ["1:0:rows:0"], "what is left of the name still matches");
    assert.equal((await one([shortened], { object: "end", operation: "moved" })).outcome, "no_matches_complete");
  }
});

test("#82: files that were not compared are a gap exactly when they may hold a match", async () => {
  const none = async (f: ReportFile, filters: Filters) => (await one([f], filters)).outcome;
  // Added or removed as a whole: nothing in it is listed. All of it came or went with the file.
  for (const kind of ["added", "removed"] as const) {
    assert.equal(await none(skipped("scenes/new.tscn", kind), { property: "volume_db" }), "no_matches_partial");
    assert.equal(await none(skipped("scenes/new.tscn", kind), { property: "volume_db", operation: kind }), "no_matches_partial");
    assert.equal(await none(skipped("scenes/new.tscn", kind), { property: "volume_db", operation: "changed" }), "no_matches_complete");
    assert.equal(await none(skipped("scenes/new.tscn", kind), { property: "volume_db", path: "level.tscn" }), "no_matches_complete");
  }
  // A copy's content is new at its path. A file that only moved has no change to miss.
  assert.equal(await none({ ...skipped("scenes/copy.tscn", "copied"), previousPath: "scenes/main.tscn" }, { property: "volume_db" }), "no_matches_partial");
  const moved = await one([{ ...skipped("Scenes/main.tscn", "moved"), previousPath: "scenes/main.tscn" }], { property: "volume_db" });
  assert.deepEqual([moved.outcome, moved.coverage.filesWithoutSemanticRows.not_compared, moved.coverage.partlySearched], ["no_matches_complete", 1, []]);
});

test("#82: the engine filter keeps files no handler was recorded for", async () => {
  const added = skipped("scenes/new.tscn", "added");
  const godot = await one([added], { engine: "godot", property: "volume_db" });
  assert.deepEqual([godot.outcome, godot.coverage.filesSearched], ["no_matches_partial", 1]);
  assert.deepEqual(matched([await one([added], { engine: "godot" })]), ["1:0:file:-"]);
  const unity = await one([added], { engine: "unity", property: "volume_db" });
  assert.deepEqual([unity.outcome, unity.coverage.filesSearched], ["no_matches_complete", 0]);
});

test("#82: a report whose list of changed files is incomplete is never complete evidence", async () => {
  const partial: RevisionReport = { ...report([file("scenes/Player.tscn", [sizeRow()])]), status: "partial" };
  const answer = await searchChanges(source([{ number: 1, report: partial }]), { path: "level.tscn", property: "size" }, from(1, 1), NO_END, LIMITS);
  assert.deepEqual([answer.outcome, answer.coverage.reportsIncomplete, answer.coverage.partlySearched], ["no_matches_partial", 1, [{ revision: hash(1), number: 1, changedFilesIncomplete: true, files: [] }]]);
  // Partial because of a file the search doesn't select: the list is complete, and so is the answer.
  const other: RevisionReport = { ...report([file("scenes/Player.tscn", [sizeRow()]), file("scenes/Dupes.tscn", [], { partial: true })]), status: "partial" };
  const search = (r: RevisionReport) => searchChanges(source([{ number: 1, report: r }]), { path: "player.tscn", property: "volume_db" }, from(1, 1), NO_END, LIMITS);
  assert.equal((await search(other)).outcome, "no_matches_complete");
  // Unless a warning names an entry that LoreHub could not classify, in the words lore-client gives it.
  const entry = { path: "scenes/new.tscn", action: 0, oldIsFile: true, newIsFile: false, oldAddress: { hash: "0", context: "" }, newAddress: { hash: "0", context: "" }, fromPath: "" };
  const notes = [
    classifyRootDelta({ path: entry.path, action: 9, isFile: true, modified: false, size: 0, fromPath: "" }), classify(entry), classify({ ...entry, action: 9 }), classify({ ...entry, action: 3, newIsFile: true }),
    classify({ ...entry, oldIsFile: false }), classify({ ...entry, action: 1 }), classify({ ...entry, action: 3, fromPath: "levels" }),
  ].map(c => { assert.ok(c.type === "other"); return c; });
  assert.deepEqual(notes.map(n => n.unaccounted), [true, true, true, true, false, false, false]);
  for (const note of notes) {
    const answer = await search({ ...other, warnings: ["scenes/Dupes.tscn: something else", `${note.path}: ${note.note}`] });
    assert.deepEqual([answer.outcome, answer.coverage.partlySearched.map(p => p.changedFilesIncomplete)], note.unaccounted ? ["no_matches_partial", [true]] : ["no_matches_complete", []], note.note);
  }
});

test("#82: moreHistory says whether older revisions exist beyond the ones searched, also at exact page and history ends", async () => {
  const complete = report([file("scenes/Player.tscn", [sizeRow()])]);
  const src = source([5, 4, 3, 2, 1].map(number => ({ number, report: complete })));
  const run = async (start: number, remaining: number, end: RangeEnd = NO_END, limits: Partial<SearchLimits> = {}) => {
    const pages = await allPages(src, { query: "no such text" }, from(start, remaining), end, { ...LIMITS, ...limits });
    return pages.map(p => [p.moreHistory, p.next !== null, p.rangeEnded]);
  };
  assert.deepEqual(await run(5, 4), [[true, false, "revision_count"]], "one older revision is left");
  assert.deepEqual(await run(5, 5), [[false, false, "first_revision"]], "the count ends exactly at the first revision");
  assert.deepEqual(await run(5, 9), [[false, false, "first_revision"]]);
  assert.deepEqual(await run(1, 1), [[false, false, "first_revision"]], "the first revision alone");
  assert.deepEqual(await run(2, 1), [[true, false, "revision_count"]]);
  // from_revision, the range limit, and a from_revision this history doesn't have.
  assert.deepEqual(await run(5, 9, { hash: hash(3), number: 3, countIsLimit: true }), [[true, false, "from_revision"]]);
  assert.deepEqual(await run(5, 9, { hash: hash(1), number: 1, countIsLimit: true }), [[false, false, "from_revision"]]);
  assert.deepEqual(await run(5, 3, { hash: null, number: 1, countIsLimit: true }), [[true, false, "range_limit"]]);
  assert.deepEqual(await run(5, 9, { hash: "f".repeat(64), number: 3, countIsLimit: true }), [[true, false, "from_revision_not_reached"]]);
  // Paging: true while pages remain, then what the end of the range says.
  assert.deepEqual(await run(5, 4, NO_END, { maxRevisions: 2 }), [[true, true, null], [true, false, "revision_count"]]);
  assert.deepEqual(await run(4, 4, NO_END, { maxRevisions: 2 }), [[true, true, null], [false, false, "first_revision"]]);
});
