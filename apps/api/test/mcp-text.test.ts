// Read-only MCP, owner walkthrough W1 and W4 (docs/mcp.md, "Text search" and "Merges"): search_text
// over the line diffs of changed files, and Git merge provenance in the answers, through the real
// /api/mcp route over the synthetic history of mcp-fixtures.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReportService } from "../src/reports.ts";
import { buildServer } from "../src/server.ts";
import type { McpLimits } from "../src/mcp/limits.ts";
import { DEV_ACCESS } from "./access-fixtures.ts";
import { callTool } from "./mcp-call.ts";
import { BEA_COMMITS, MCP_SERVERS, hashOf, mcpWorld } from "./mcp-fixtures.ts";

async function setup(t: { after(fn: () => unknown): void }, limits?: Partial<McpLimits>) {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-mcp-text-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = await mcpWorld(dir);
  const reports = new ReportService({ repositories: s => world.browser.repositories(s), servers: MCP_SERVERS, reportsDir: world.reportsDir, log: () => {} });
  const app = buildServer({ browser: world.browser, servers: MCP_SERVERS, access: DEV_ACCESS, port: 4300, reports, mcp: { ...(limits && { limits }) } });
  t.after(() => app.close());
  return { app, world };
}

const matches = (data: any) => data.revisions.flatMap((r: any) => r.files.flatMap((f: any) => f.matches.map((m: any) => [r.number, f.path, m.direction, m.line, m.text])));

test("search_text: when a line was added and removed, with line numbers, context, authors and links", async t => {
  const { app } = await setup(t);
  const added = await callTool(app, "search_text", { repository: "game", query: "SPEED = 120", direction: "added", last_revisions: 8 });
  assert.equal(added.isError, false, JSON.stringify(added.data));
  assert.equal(added.data.evidence, "text");
  assert.deepEqual(matches(added.data), [[4, "scripts/player.gd", "added", 2, "var speed = 120"]]);
  const m = added.data.revisions[0].files[0].matches[0];
  assert.deepEqual([m.before, m.after], [["extends CharacterBody2D"], ["var jump = 300"]]);
  assert.equal(added.data.revisions[0].author, "Sam Example");
  assert.match(added.data.revisions[0].link, new RegExp(`/local/game/revision/${hashOf(4)}$`));

  // Removed lines, and both directions over the whole history: the root revision adds the whole file.
  const removed = await callTool(app, "search_text", { repository: "game", query: "speed = 80", direction: "removed", path: "player.gd", last_revisions: 8 });
  assert.deepEqual(matches(removed.data), [[4, "scripts/player.gd", "removed", 2, "var speed = 80"]]);
  const both = await callTool(app, "search_text", { repository: "game", query: "var speed", path: ".gd", last_revisions: 8, context: 0 });
  assert.deepEqual(matches(both.data), [[4, "scripts/player.gd", "removed", 2, "var speed = 80"], [4, "scripts/player.gd", "added", 2, "var speed = 120"], [1, "scripts/player.gd", "added", 2, "var speed = 80"]]);
  assert.equal(both.data.revisions[0].files[0].matches[0].before, undefined, "context 0 returns no context");
  assert.deepEqual([both.data.outcome, both.data.rangeEnded, both.data.rangeComplete], ["matches", "first_revision", true]);

  // Case is matched exactly only when asked.
  const exact = await callTool(app, "search_text", { repository: "game", query: "SPEED = 120", match_case: true, path: ".gd", last_revisions: 8 });
  assert.equal(exact.data.outcome, "no_matches_complete");
});

test("search_text: coverage says what was not searched; no_matches is complete only when everything was", async t => {
  const { app } = await setup(t);
  const none = await callTool(app, "search_text", { repository: "game", query: "no such text", revision: "5" });
  assert.equal(none.data.outcome, "no_matches_partial", "art/player.png (binary) was not searched");
  assert.deepEqual(none.data.coverage.filesNotSearched, { binary_type: 1 });
  assert.deepEqual(none.data.coverage.partlySearched, [{ revision: hashOf(5), number: 5, files: [{ path: "art/player.png", reason: "binary_type" }] }]);
  const scripts = await callTool(app, "search_text", { repository: "game", query: "no such text", revision: "5", path: ".tscn" });
  assert.equal(scripts.data.outcome, "no_matches_complete");
  assert.deepEqual([scripts.data.coverage.filesSelected, scripts.data.coverage.filesSearched], [1, 1]);
});

test("search_text: pagination continues exactly where the previous answer stopped, within the per-call limits", async t => {
  const { app } = await setup(t, { textSearchFilesPerCall: 1 });
  const seen: unknown[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const page = await callTool(app, "search_text", { repository: "game", query: "var speed", path: ".gd", last_revisions: 8, limit: 1, ...(cursor && { cursor }) });
    assert.equal(page.isError, false, JSON.stringify(page.data));
    seen.push(...matches(page.data));
    cursor = page.data.next_cursor ?? undefined;
    if (!cursor) break;
    assert.ok(page.data.stopped === "match_limit" || page.data.stopped === "file_limit", page.data.stopped);
  }
  assert.equal(cursor, undefined);
  assert.deepEqual(seen.map((m: any) => [m[0], m[2]]), [[4, "removed"], [4, "added"], [1, "added"]]);
  const other = await callTool(app, "search_text", { repository: "game", query: "other", path: ".gd", last_revisions: 8, limit: 1, cursor: (await callTool(app, "search_text", { repository: "game", query: "var speed", path: ".gd", last_revisions: 8, limit: 1 })).data.next_cursor });
  assert.equal(other.data.error.code, "bad_request", "a cursor is bound to its arguments");
});

test("W1: a merge names the authors of its merged commits apart from the merger, per revision and per file", async t => {
  const { app } = await setup(t);
  // The text match in the merge: the line is Bea's, not the merger's.
  const added = await callTool(app, "search_text", { repository: "game", query: "speed = 120", direction: "added", last_revisions: 8 });
  const r4 = added.data.revisions[0];
  assert.equal(r4.author, "Sam Example");
  assert.deepEqual([r4.merge.mergedCommits, r4.merge.authorsOfMergedCommits], [2, [{ name: "Bea Example", commits: 2 }]]);
  assert.doesNotMatch(r4.merge.note, /wrote its changes\./, "the merge's author is not said to have written its changes");
  const bea = { commit: BEA_COMMITS[0]!.slice(0, 12), author: "Bea Example" };
  assert.deepEqual(r4.files[0].origin, { origin: "merged_branch", fileVersion: { producedBy: bea, note: r4.files[0].origin.fileVersion.note }, changedOnBranchBy: [bea] });
  assert.match(r4.files[0].origin.fileVersion.note, /whole file version, not each line/);

  const overview = await callTool(app, "get_revision", { repository: "game", revision: "4" });
  assert.deepEqual(overview.data.merge.commits.map((c: any) => [c.commit, c.author, c.subject]), [[BEA_COMMITS[0], "Bea Example", "Faster player"], [BEA_COMMITS[1], "Bea Example", "Rebalance jump"]]);
  assert.deepEqual([overview.data.merge.filesCombinedInMerge, overview.data.merge.filesFromMergedBranch], [1, 1]);
  assert.match(overview.data.merge.note, /does not show that they wrote its changes/);
  const origins = Object.fromEntries(overview.data.files.map((f: any) => [f.path, f.origin.origin]));
  assert.deepEqual(origins, { "scenes/main.tscn": "combined_in_merge", "scripts/player.gd": "merged_branch" });
  // Review F1: a version none of the parents had (Git may have combined both sides on its own) is attributed to no one.
  const fileDiff = await callTool(app, "get_file_diff", { repository: "game", revision: "4", path: "scenes/main.tscn" });
  const combined = fileDiff.data.file.origin;
  assert.equal(combined.origin, "combined_in_merge");
  assert.match(combined.note, /combined both sides' edits automatically/);
  assert.match(combined.note, /not evidence that the merge's author did/);
  assert.equal(JSON.stringify(combined).includes("Sam Example"), false, "the merger is not named as its author");

  // An older import's merge: acknowledged, never attributed.
  const list = await callTool(app, "list_revisions", { repository: "game", limit: 8 });
  const byNumber = Object.fromEntries(list.data.revisions.map((r: any) => [r.number, r.merge]));
  assert.equal(byNumber[7].mergedCommits, "not_recorded");
  assert.match(byNumber[7].note, /who wrote the merged changes is unknown/);
  assert.equal(byNumber[4].mergedCommits, 2);
  assert.equal(byNumber[5], undefined, "an ordinary revision has no merge field");
  const old = await callTool(app, "get_revision", { repository: "game", revision: "7", files_limit: 5 });
  assert.equal(old.data.merge.mergedCommits, "not_recorded");
  assert.deepEqual(old.data.files.map((f: any) => f.origin), [{ origin: "not_recorded" }]);
});

test("search_text: the time budget stops between files with a cursor that continues exactly", async () => {
  const { searchText } = await import("../src/mcp/textsearch.ts");
  const enc = (s: string) => new TextEncoder().encode(s);
  const files = ["a.cs", "b.cs", "c.cs"];
  const summary = { revision: hashOf(2), number: 2, parents: [hashOf(1)], message: "m", timestamp: 0, author: "Sam Example" };
  const source = {
    history: async () => ({ repositoryId: "0".repeat(32), anchor: hashOf(2), revisions: [summary], nextCursor: null }),
    revision: async () => ({ ...summary, repositoryId: "0".repeat(32), base: hashOf(1), changes: files.map(path => ({ path, kind: "modified" as const, contentChanged: true })), warnings: [], incomplete: false }),
    blob: async (revision: string) => enc(revision === hashOf(2) ? "using X;\n" : "\n"),
    link: (r: string) => r,
  };
  let clock = 0;
  const limits = { maxMatches: 25, maxRevisions: 50, maxFiles: 100, maxReadBytes: 1 << 30, maxMs: 10, maxAnswerBytes: 65536, now: () => (clock += 11) };
  const filters = { query: "using X", matchCase: false, direction: "both" as const, context: 0 };
  const end = { hash: null, number: null, countIsLimit: false };
  const first = await searchText(source, filters, { revision: hashOf(2), file: 0, row: 0, remaining: 1, matchesBefore: 0, gapsBefore: 0 }, end, limits);
  assert.equal(first.stopped, "time_limit");
  assert.deepEqual(first.revisions[0]!.files.map(f => f.path), ["a.cs"]);
  clock = 0;
  const rest = await searchText(source, filters, first.next!, end, { ...limits, maxMs: 1000 });
  assert.deepEqual(rest.revisions[0]!.files.map(f => f.path), ["b.cs", "c.cs"]);
  assert.deepEqual([rest.outcome, rest.rangeEnded, rest.next], ["matches", "first_revision", null]);
});

/** A synthetic history for the search core: revisions newest first, each with its changed files and their new content. */
function textHistory(revisions: { number: number; files: Record<string, string> }[], onRevision: () => void = () => {}) {
  const enc = (s: string) => new TextEncoder().encode(s);
  const summaries = revisions.map(r => ({ revision: hashOf(r.number), number: r.number, parents: r.number > 1 ? [hashOf(r.number - 1)] : [], message: "m", timestamp: 0, author: "Bea Example" }));
  return {
    history: async (from: string, limit: number) => {
      const i = summaries.findIndex(s => s.revision === from);
      return { repositoryId: "0".repeat(32), anchor: summaries[0]!.revision, revisions: summaries.slice(i, i + limit), nextCursor: summaries[i + limit]?.revision ?? null };
    },
    revision: async (revision: string) => {
      onRevision();
      const r = revisions.find(x => hashOf(x.number) === revision)!;
      const changes = Object.keys(r.files).sort().map(path => ({ path, kind: "modified" as const, contentChanged: true }));
      return { ...summaries.find(s => s.revision === revision)!, repositoryId: "0".repeat(32), base: r.number > 1 ? hashOf(r.number - 1) : null, changes, warnings: [], incomplete: false };
    },
    blob: async (revision: string, path: string) => enc(revisions.find(x => hashOf(x.number) === revision)?.files[path] ?? ""),
    link: (r: string) => r,
  };
}

const LIMITS = { maxMatches: 25, maxRevisions: 50, maxFiles: 100, maxReadBytes: 1 << 30, maxMs: 60_000, maxAnswerBytes: 65536 };
const NO_END = { hash: null, number: null, countIsLimit: false };
const FIRST = (number: number, remaining = 1) => ({ revision: hashOf(number), file: 0, row: 0, remaining, matchesBefore: 0, gapsBefore: 0 });
const textFilters = (query: string) => ({ query, matchCase: false, direction: "both" as const, context: 0 });

test("F2: a later page never claims a complete negative after an earlier page skipped a file or found a match", async () => {
  const { searchText } = await import("../src/mcp/textsearch.ts");
  const src = textHistory([{ number: 2, files: { "a.png": "PNG", "b.cs": "using X;\n", "c.cs": "class C {}\n" } }]);
  const oneFile = { ...LIMITS, maxFiles: 1 };

  // The review's case: a.png is skipped as binary, b.cs searched, the file limit stops before c.cs.
  const p1 = await searchText(src, textFilters("absent"), FIRST(2), NO_END, oneFile);
  assert.deepEqual([p1.outcome, p1.stopped, p1.next], ["no_matches_stopped", "file_limit", { ...FIRST(2), file: 2, gapsBefore: 1 }]);
  const p2 = await searchText(src, textFilters("absent"), p1.next!, NO_END, oneFile);
  assert.deepEqual([p2.outcome, p2.rangeComplete, p2.search], ["no_matches_partial", true, { matches: 0, gaps: 1, complete: false }]);
  assert.deepEqual(p2.coverage.filesNotSearched, {}, "coverage counts this page only");

  // An earlier page found the text: the last page has none, but the search did.
  const m1 = await searchText(src, textFilters("using X"), FIRST(2), NO_END, oneFile);
  assert.equal(m1.matchesReturned, 1);
  const m2 = await searchText(src, textFilters("using X"), m1.next!, NO_END, oneFile);
  assert.deepEqual([m2.outcome, m2.search], ["no_more_matches", { matches: 1, gaps: 1, complete: false }]);
});

test("F2: a file split by the match limit is counted once, by the page that finishes it, and continues at its exact row", async () => {
  const { searchText } = await import("../src/mcp/textsearch.ts");
  const src = textHistory([{ number: 1, files: { "a.cs": "x1\nx2\nx3\n", "b.cs": "y\n" } }]);
  const two = { ...LIMITS, maxMatches: 2 };
  const p1 = await searchText(src, textFilters("x"), FIRST(1), NO_END, two);
  assert.deepEqual([p1.stopped, p1.next?.file, p1.next?.row, p1.next?.matchesBefore], ["match_limit", 0, 2, 2]);
  assert.deepEqual([p1.coverage.filesSelected, p1.coverage.filesSearched], [0, 0], "a.cs is not searched whole yet");
  const p2 = await searchText(src, textFilters("x"), p1.next!, NO_END, two);
  assert.deepEqual(matches(p2), [[1, "a.cs", "added", 3, "x3"]]);
  assert.deepEqual([p2.coverage.filesSelected, p2.coverage.filesSearched, p2.outcome, p2.search], [2, 2, "matches", { matches: 3, gaps: 0, complete: true }]);
});

test("#82: moreHistory says whether older revisions exist beyond the ones searched, also at exact page and history ends", async () => {
  const { searchText } = await import("../src/mcp/textsearch.ts");
  const src = textHistory([5, 4, 3, 2, 1].map(number => ({ number, files: { "a.cs": "class A {}\n" } })));
  const run = async (from: number, remaining: number, end: { hash: string | null; number: number | null; countIsLimit: boolean } = NO_END, limits = LIMITS) => {
    const pages: [boolean, boolean, string | null][] = [];
    for (let position: ReturnType<typeof FIRST> | null = FIRST(from, remaining); position !== null && pages.length < 10;) {
      const page: Awaited<ReturnType<typeof searchText>> = await searchText(src, textFilters("absent"), position, end, limits);
      pages.push([page.moreHistory, page.next !== null, page.rangeEnded]);
      position = page.next;
    }
    return pages;
  };
  assert.deepEqual(await run(5, 4), [[true, false, "revision_count"]], "one older revision is left");
  assert.deepEqual(await run(5, 5), [[false, false, "first_revision"]], "the count ends exactly at the first revision");
  assert.deepEqual(await run(5, 9), [[false, false, "first_revision"]]);
  assert.deepEqual(await run(5, 9, { hash: hashOf(3), number: 3, countIsLimit: true }), [[true, false, "from_revision"]]);
  assert.deepEqual(await run(5, 9, { hash: hashOf(1), number: 1, countIsLimit: true }), [[false, false, "from_revision"]]);
  assert.deepEqual(await run(5, 9, { hash: "ff".repeat(32), number: 3, countIsLimit: true }), [[true, false, "from_revision_not_reached"]]);
  assert.deepEqual(await run(5, 4, NO_END, { ...LIMITS, maxRevisions: 2 }), [[true, true, null], [true, false, "revision_count"]]);
  assert.deepEqual(await run(4, 4, NO_END, { ...LIMITS, maxRevisions: 2 }), [[true, true, null], [false, false, "first_revision"]]);
});

test("F3: the time budget also stops between revisions whose files are all filtered out, and resumes exactly", async () => {
  const { searchText } = await import("../src/mcp/textsearch.ts");
  let clock = 0, reads = 0;
  const src = textHistory([5, 4, 3, 2, 1].map(number => ({ number, files: { "a.png": "PNG" } })), () => { clock += 21_000; reads++; });
  const limits = { ...LIMITS, maxMs: 20_000, now: () => clock };
  const filters = { ...textFilters("absent"), path: ".cs" };
  let position = FIRST(5, 5);
  const calls: [number, string | null, number][] = [];
  for (let i = 0; i < 10; i++) {
    const before = reads;
    const page = await searchText(src, filters, position, NO_END, limits);
    calls.push([reads - before, page.stopped, page.coverage.revisionsExamined]);
    if (page.next === null) { assert.deepEqual([page.outcome, page.rangeEnded, page.search.complete], ["no_matches_complete", "first_revision", true]); break; }
    assert.deepEqual(page.next, { ...FIRST(4 - i, 4 - i) }, "the next revision, from its first file");
    position = page.next;
  }
  assert.deepEqual(calls, [[1, "time_limit", 1], [1, "time_limit", 1], [1, "time_limit", 1], [1, "time_limit", 1], [1, null, 1]]);
});
