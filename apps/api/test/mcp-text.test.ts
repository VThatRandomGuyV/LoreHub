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
  assert.deepEqual(r4.files[0].origin, { origin: "merged_branch", versionFrom: { commit: BEA_COMMITS[0]!.slice(0, 12), author: "Bea Example" }, changedOnBranchBy: [{ commit: BEA_COMMITS[0]!.slice(0, 12), author: "Bea Example" }] });

  const overview = await callTool(app, "get_revision", { repository: "game", revision: "4" });
  assert.deepEqual(overview.data.merge.commits.map((c: any) => [c.commit, c.author, c.subject]), [[BEA_COMMITS[0], "Bea Example", "Faster player"], [BEA_COMMITS[1], "Bea Example", "Rebalance jump"]]);
  assert.deepEqual([overview.data.merge.filesMadeInMerge, overview.data.merge.filesFromMergedBranch], [1, 1]);
  const origins = Object.fromEntries(overview.data.files.map((f: any) => [f.path, f.origin.origin]));
  assert.deepEqual(origins, { "scenes/main.tscn": "made_in_merge", "scripts/player.gd": "merged_branch" });
  const fileDiff = await callTool(app, "get_file_diff", { repository: "game", revision: "4", path: "scenes/main.tscn" });
  assert.equal(fileDiff.data.file.origin.origin, "made_in_merge");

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
  const first = await searchText(source, filters, { revision: hashOf(2), file: 0, row: 0, remaining: 1 }, end, limits);
  assert.equal(first.stopped, "time_limit");
  assert.deepEqual(first.revisions[0]!.files.map(f => f.path), ["a.cs"]);
  clock = 0;
  const rest = await searchText(source, filters, first.next!, end, { ...limits, maxMs: 1000 });
  assert.deepEqual(rest.revisions[0]!.files.map(f => f.path), ["b.cs", "c.cs"]);
  assert.deepEqual([rest.outcome, rest.rangeEnded, rest.next], ["matches", "first_revision", null]);
});
