// Read-only MCP (docs/mcp.md): the six tools through the real /api/mcp route, over reports the
// registered Godot handler built from committed fixtures (mcp-fixtures.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "@lorehub/jobs";
import { SqliteJobStore } from "@lorehub/jobs-sqlite";
import { serverKey } from "@lorehub/lore-client";
import { BrowseError } from "@lorehub/lore-client";
import type { MergedRevisions, ReportLookup, RevisionSummary } from "@lorehub/api-types";
import { Access } from "../src/access.ts";
import { ReportService } from "../src/reports.ts";
import { buildServer, type RepositoryBrowser } from "../src/server.ts";
import type { McpLimits } from "../src/mcp/limits.ts";
import { AUDIENCE, DEV_ACCESS, TEAM_DOMAIN, testIssuer } from "./access-fixtures.ts";
import { callTool, rpc } from "./mcp-call.ts";
import { GAME_ID, MCP_SERVERS, MISSING_REPORT, SECRET_ID, hashOf, mcpWorld } from "./mcp-fixtures.ts";

const HOST = { host: "127.0.0.1:4300" };

async function setup(t: { after(fn: () => unknown): void }, options: { mcp?: boolean; limits?: Partial<McpLimits>; access?: Access; browser?: (base: RepositoryBrowser) => RepositoryBrowser } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-mcp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = await mcpWorld(dir);
  const reports = new ReportService({ repositories: s => world.browser.repositories(s), servers: MCP_SERVERS, reportsDir: world.reportsDir, log: () => {} });
  const app = buildServer({
    browser: options.browser?.(world.browser) ?? world.browser, servers: MCP_SERVERS, access: options.access ?? DEV_ACCESS, port: 4300, reports,
    ...(options.mcp !== false && { mcp: { ...(options.limits && { limits: options.limits }) } }),
  });
  t.after(() => app.close());
  return { app, world, dir };
}

const numbers = (answer: { revisions: { number: number }[] }) => answer.revisions.map(r => r.number);

test("disabled by default: no /api/mcp route, and the browser API is unchanged", async t => {
  const { app } = await setup(t, { mcp: false });
  for (const method of ["POST", "GET"] as const) {
    const res = await app.inject({ method, url: "/api/mcp", headers: { ...HOST, "content-type": "application/json" }, ...(method === "POST" && { payload: "{}" }) });
    assert.equal(res.statusCode, 404, method);
  }
  assert.equal((await app.inject({ method: "GET", url: `/api/repos/local/game/revisions/${hashOf(5)}`, headers: HOST })).statusCode, 200);
});

test("tools/list: the six read-only tools with strict input schemas", async t => {
  const { app } = await setup(t);
  const list = await rpc(app, "tools/list", {});
  const tools = list.body!.result!.tools!;
  assert.deepEqual(tools.map(x => x.name).sort(), ["get_file_diff", "get_revision", "get_semantic_diff", "list_revisions", "search_changes", "search_text"]);
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
    assert.equal((tool.inputSchema as { additionalProperties?: unknown }).additionalProperties, false, tool.name);
  }
});

test("known answer: the Player group removal and the collision shape size change agree with the web report", async t => {
  const { app } = await setup(t);
  const web = (await app.inject({ method: "GET", url: `/api/repos/local/game/revisions/${hashOf(5)}/report`, headers: HOST })).json() as ReportLookup;
  assert.equal(web.state, "available");
  const webFile = web.state === "available" ? web.report.files.find(f => f.path === "scenes/main.tscn")! : null;

  const diff = await callTool(app, "get_semantic_diff", { repository: "game", revision: "5", path: "scenes/main.tscn" });
  assert.equal(diff.isError, false);
  const rows = diff.data.files[0].rows_returned;
  assert.equal(rows.length, webFile!.semantic!.eventCount);
  rows.forEach((row: { row: number; text: string; op: string; property: string }, i: number) => {
    const record = webFile!.semantic!.records!.items[i]!;
    assert.equal(row.text, webFile!.semantic!.summary[i]);
    assert.equal(row.op, record.op);
    assert.equal(row.property, record.field?.join("."));
  });
  const group = rows.find((r: { kind: string }) => r.kind === "group");
  assert.deepEqual({ op: group.op, object: group.object, ids: group.ids, before: group.before?.text, after: group.after }, { op: "removed", object: "Player", ids: ["node:Player"], before: '"savable"', after: undefined });
  const size = rows.find((r: { property: string }) => r.property === "size");
  assert.deepEqual([size.op, size.ids, size.before.text, size.after.text], ["changed", ["sub:RectangleShape2D_7mycd"], "Vector2(16, 24)", "Vector2(20, 24)"]);

  // search_changes finds each without the whole diff.
  const found = await callTool(app, "search_changes", { repository: "game", revision: hashOf(5), query: "savable" });
  assert.equal(found.data.outcome, "matches");
  assert.deepEqual(found.data.revisions[0].files[0].rows_matched.map((r: { row: number }) => r.row), [group.row]);
  const shape = await callTool(app, "search_changes", { repository: "game", revision: "5", object: "Player/Shape", property: "size" });
  assert.deepEqual(shape.data.revisions[0].files[0].rows_matched.map((r: { row: number }) => r.row), [size.row]);
  assert.equal(shape.data.coverage.revisionsExamined, 1);
  assert.ok(shape.bytes < diff.bytes, `${shape.bytes} < ${diff.bytes}`);
});

test("across revisions: newest first, exact values, the revision without a report listed as unsearched", async t => {
  const { app } = await setup(t);
  const sizes = await callTool(app, "search_changes", { repository: "game", property: "size", operation: "changed", last_revisions: 8 });
  assert.equal(sizes.data.outcome, "matches");
  assert.deepEqual(numbers(sizes.data), [8, 5]);
  assert.deepEqual(sizes.data.revisions.map((r: any) => [r.base, r.files[0].rows_matched[0].before.text, r.files[0].rows_matched[0].after.text]), [
    [hashOf(7), "Vector2(20, 24)", "Vector2(24, 24)"], [hashOf(4), "Vector2(16, 24)", "Vector2(20, 24)"],
  ]);
  assert.match(sizes.data.revisions[0].link, new RegExp(`/local/game/revision/${hashOf(8)}$`));
  assert.deepEqual(sizes.data.coverage.unsearched, [{ revision: hashOf(MISSING_REPORT), number: MISSING_REPORT, reason: "report missing" }]);
  assert.equal(sizes.data.coverage.reportsMissing, 1);
  assert.equal(sizes.data.rangeEnded, "first_revision", "last_revisions 8 covers the whole history: it ends at the first revision");

  // A range by numbers, and a file tracked by path alone (one file-level match per revision, supported or not).
  const range = await callTool(app, "search_changes", { repository: "game", path: "scenes/main.tscn", from_revision: "3", to_revision: "7" });
  assert.deepEqual(numbers(range.data), [7, 5, 4, 3]);
  assert.deepEqual([range.data.rangeEnded, range.data.rangeComplete], ["from_revision", true]);
  const byHash = await callTool(app, "search_changes", { repository: "game", path: "scenes/main.tscn", from_revision: hashOf(3), to_revision: "7" });
  assert.deepEqual([numbers(byHash.data), byHash.data.rangeEnded, byHash.data.rangeComplete], [[7, 5, 4, 3], "from_revision", true]);
  // Review F4: a reversed range, or a from_revision that doesn't exist, is refused, not searched as empty.
  const reversed = await callTool(app, "search_changes", { repository: "game", path: "scenes/main.tscn", from_revision: "7", to_revision: "3" });
  assert.equal(reversed.data.error.code, "bad_request");
  const unknown = await callTool(app, "search_changes", { repository: "game", path: "scenes/main.tscn", from_revision: "ab".repeat(32) });
  assert.equal(unknown.data.error.code, "revision_not_found");

  // Review F1: a query naming the path satisfies the query only; the other filters still apply to each row.
  const none = await callTool(app, "search_changes", { repository: "game", query: "main.tscn", property: "nonexistent", last_revisions: 8 });
  assert.deepEqual([none.data.matchesReturned, none.data.revisions], [0, []]);
  const pathAndProperty = await callTool(app, "search_changes", { repository: "game", query: "main.tscn", property: "size", operation: "changed", last_revisions: 8 });
  assert.deepEqual(numbers(pathAndProperty.data), [8, 5]);
  assert.ok(pathAndProperty.data.revisions.every((r: any) => r.files.every((f: any) => f.match === "rows")));
  const script = await callTool(app, "search_changes", { repository: "game", path: "player.gd", last_revisions: 8 });
  assert.deepEqual(script.data.revisions.map((r: any) => [r.number, r.files[0].change, r.files[0].coverage]), [[4, "modified", "unsupported"], [1, "added", "not_compared"]]);
});

test("pagination: pinned history, exact resume, bound to its arguments and repository", async t => {
  const { app, world } = await setup(t);
  const first = await callTool(app, "search_changes", { repository: "game", path: "scenes/", limit: 1, last_revisions: 8 });
  assert.equal(first.data.stopped, "match_limit");
  assert.equal(first.data.moreHistory, true);
  // Revision 8 holds two matching files: the first page ends inside it, the next resumes at its second file.
  assert.deepEqual(first.data.revisions.map((r: any) => [r.number, r.files.map((f: any) => f.path)]), [[8, ["scenes/dupes.tscn"]]]);
  const seen: string[] = [];
  let page = first;
  for (let i = 0; i < 20 && page.data.next_cursor; i++) {
    page = await callTool(app, "search_changes", { repository: "game", path: "scenes/", limit: 1, last_revisions: 8, cursor: page.data.next_cursor });
    seen.push(...page.data.revisions.flatMap((r: any) => r.files.map((f: any) => `${r.number}:${f.path}`)));
  }
  assert.deepEqual(seen, ["8:scenes/main.tscn", "7:scenes/main.tscn", "5:scenes/main.tscn", "4:scenes/main.tscn", "3:scenes/main.tscn", "2:scenes/main.tscn", "1:scenes/main.tscn"]);

  const again = await callTool(app, "list_revisions", { repository: "game", limit: 2 });
  assert.deepEqual(numbers(again.data), [8, 7]);
  // A changed argument, a tampered cursor, and a cursor for another tool are refused.
  const other = await callTool(app, "list_revisions", { repository: "game", limit: 3, cursor: again.data.next_cursor });
  assert.equal(other.data.error.code, "bad_request");
  const tampered = again.data.next_cursor.replace(/^./, (c: string) => (c === "e" ? "f" : "e"));
  assert.equal((await callTool(app, "list_revisions", { repository: "game", limit: 2, cursor: tampered })).data.error.code, "bad_request");
  assert.equal((await callTool(app, "get_revision", { repository: "game", revision: "8", cursor: again.data.next_cursor })).data.error.code, "bad_request");
  // The repository replaced under the same name: its cursor no longer applies.
  world.names.set("game", SECRET_ID);
  assert.match((await callTool(app, "list_revisions", { repository: "game", limit: 2, cursor: again.data.next_cursor })).data.error.message, /another repository|replaced/);
  world.names.set("game", GAME_ID);
  const next = await callTool(app, "list_revisions", { repository: "game", limit: 2, cursor: again.data.next_cursor });
  assert.deepEqual(numbers(next.data), [6, 5]);
});

test("processing limits stop between revisions with a cursor; outcomes tell no match from missing evidence", async t => {
  const { app } = await setup(t, { limits: { searchRevisionsPerCall: 2 } });
  const first = await callTool(app, "search_changes", { repository: "game", query: "savable", last_revisions: 8 });
  assert.deepEqual([first.data.outcome, first.data.stopped, first.data.coverage.revisionsExamined, first.data.moreHistory], ["no_matches_stopped", "revision_limit", 2, true]);
  let page = first, found: number[] = [];
  for (let i = 0; i < 10 && page.data.next_cursor; i++) {
    page = await callTool(app, "search_changes", { repository: "game", query: "savable", last_revisions: 8, cursor: page.data.next_cursor });
    found.push(...numbers(page.data));
  }
  assert.deepEqual(found, [5]);

  // Issue #82: beyond the revisions asked for, older ones exist or don't, in both searches.
  for (const [tool, args] of [["search_changes", { query: "savable" }], ["search_text", { query: "savable", path: ".gd" }]] as const) {
    const ended = async (range: Record<string, unknown>) => { const { data } = await callTool(app, tool, { repository: "game", ...args, ...range }); return [data.rangeEnded, data.next_cursor, data.moreHistory]; };
    assert.deepEqual(await ended({ last_revisions: 2 }), ["revision_count", null, true], tool);
    assert.deepEqual(await ended({ to_revision: "2", last_revisions: 2 }), ["first_revision", null, false], tool);
    assert.deepEqual(await ended({ revision: "2" }), ["revision_count", null, true], tool);
    assert.deepEqual(await ended({ revision: "1" }), ["first_revision", null, false], tool);
  }

  const none = async (args: Record<string, unknown>) => (await callTool(app, "search_changes", { repository: "game", query: "no such thing", ...args })).data.outcome;
  assert.equal(await none({ revision: "2" }), "no_matches_complete");
  assert.equal(await none({ revision: "8" }), "no_matches_partial"); // scenes/dupes.tscn was compared partly
  const partly = await callTool(app, "search_changes", { repository: "game", query: "no such thing", revision: "8" });
  assert.deepEqual(partly.data.coverage.partlySearched, [{ revision: hashOf(8), number: 8, files: [{ path: "scenes/dupes.tscn", coverage: "partial" }] }]);
  assert.equal(await none({ revision: String(MISSING_REPORT) }), "evidence_unavailable");
});

test("a merge made in Lore: the list counts what it brought in, get_revision lists it, and what isn't known is said (issue #79)", async t => {
  // Revision 8 of the game, as `lore sync` would have made it: two parents and no message.
  const commit = (n: number, author: string | null, message: string, parents = 1): RevisionSummary =>
    ({ revision: n.toString(16).repeat(64).slice(0, 64), number: n, parents: ["d", "e"].slice(0, parents).map(c => c.repeat(64)), message, timestamp: Date.UTC(2026, 11, 5), author });
  const listed = [commit(12, "Bea Example", "", 2), commit(11, "Cy Example", "Faster moths\nand quieter")];
  let answer: Partial<MergedRevisions> | Error = {};
  const asked: unknown[] = [];
  let same = false;
  const asMerge = <T extends RevisionSummary>(s: T): T => (s.number === 8 ? { ...s, parents: [...s.parents, listed[0]!.revision], message: "", ...(same && { sameAsBase: true }) } : s);
  const { app } = await setup(t, {
    browser: base => ({
      ...base,
      history: async (...args) => { const page = await base.history(...args); return { ...page, revisions: page.revisions.map(asMerge) }; },
      revision: async (...args) => asMerge(await base.revision(...args)),
      merges: async (_server, _name, revision, options, guard) => {
        guard?.(GAME_ID);
        asked.push([revision, options]);
        if (answer instanceof Error) throw answer;
        const merge = { revision: hashOf(8), commits: 3, complete: true, authors: [{ name: "Bea Example", commits: 2 }, { name: "Cy Example", commits: 1 }], listed: listed.slice(0, options.commits), ...answer };
        return { repositoryId: GAME_ID, revision, merges: [merge] };
      },
    }),
  });
  const list = async () => (await callTool(app, "list_revisions", { repository: "game", limit: 4 })).data.revisions;
  const [r8, r7, r6] = await list();
  assert.deepEqual([r7.merge.mergedCommits, r6.merge], ["not_recorded", undefined], "imported Git merges, and other revisions, are as before");
  assert.deepEqual([r8.number, r8.message, r8.merge.mergedCommits, r8.merge.authorsOfMergedCommits], [8, "", 3, [{ name: "Bea Example", commits: 2 }, { name: "Cy Example", commits: 1 }]]);
  assert.match(r8.merge.note, /follow first parents.*get_revision on the merge lists them/);
  assert.deepEqual(asked, [[hashOf(8), { limit: 4, commits: 0 }]], "one lookup for the page");

  const revision = async () => (await callTool(app, "get_revision", { repository: "game", revision: hashOf(8) })).data.merge;
  const merge = await revision();
  assert.deepEqual(merge.commits.map((c: any) => [c.revision, c.number, c.author, c.message, c.mergeOnBranch]), [[listed[0]!.revision, 12, "Bea Example", "", true], [listed[1]!.revision, 11, "Cy Example", "Faster moths", undefined]]);
  assert.match(merge.commits[1].link, new RegExp(`/local/game/revision/${listed[1]!.revision}$`));
  assert.deepEqual([merge.mergedCommits, merge.commitsNotShown, merge.leftFilesAsTheyWere], [3, 1, undefined]);
  assert.match(merge.note, /The changes come from the merged commits below/);
  same = true;
  assert.deepEqual([(await revision()).leftFilesAsTheyWere, (await revision()).mergedCommits], [true, 3]);
  assert.match((await revision()).note, /^This merge left the files as they were/, "no changes to attribute");

  same = false;
  answer = { commits: 950, complete: false };
  assert.deepEqual([(await list())[0].merge.mergedCommitsAtLeast, (await list())[0].merge.mergedCommits, (await revision()).mergedCommitsAtLeast], [950, undefined, 950]);
  for (const unknown of [{ commits: 0, complete: false, authors: [], listed: [] }, new BrowseError("timeout", "the operation timed out")]) {
    answer = unknown;
    assert.deepEqual([(await list())[0].merge.mergedCommits, (await revision()).mergedCommits, (await revision()).commits], ["not_counted", "not_counted", undefined]);
    assert.match((await revision()).note, /who wrote the changes is unknown here/);
  }
  // The searches don't look merges up; they say that this is one.
  const before = asked.length;
  for (const [tool, args] of [["search_changes", { property: "size" }], ["search_text", { query: "Vector2(24, 24)" }]] as const) {
    const found = await callTool(app, tool, { repository: "game", revision: hashOf(8), ...args });
    assert.deepEqual(found.data.revisions.map((r: any) => [r.number, r.merge.mergedCommits]), [[8, "not_counted"]], tool);
  }
  assert.equal(asked.length, before);
});

test("get_file_diff: text for an unhandled script, binary skipped, partial semantic evidence labelled", async t => {
  const { app } = await setup(t);
  const script = await callTool(app, "get_file_diff", { repository: "game", revision: "4", path: "scripts/player.gd" });
  assert.equal(script.data.semantic.state, "unsupported");
  assert.deepEqual(script.data.text.hunks[0].lines, [" extends CharacterBody2D", "-var speed = 80", "+var speed = 120", " var jump = 300"]);
  const png = await callTool(app, "get_file_diff", { repository: "game", revision: "5", path: "art/player.png" });
  assert.equal(png.data.text.state, "skipped");
  const forced = await callTool(app, "get_file_diff", { repository: "game", revision: "5", path: "art/player.png", representation: "text" });
  assert.equal(forced.data.text.state, "binary");
  const dupes = await callTool(app, "get_file_diff", { repository: "game", revision: "8", path: "scenes/dupes.tscn" });
  assert.equal(dupes.data.semantic.state, "incomplete");
  assert.ok(dupes.data.semantic.limitations.some((l: { code: string }) => l.code === "duplicate_identity"));
  assert.equal((await callTool(app, "get_file_diff", { repository: "game", revision: "4", path: "scenes/nope.tscn" })).data.error.code, "path_not_found");
  const noReport = await callTool(app, "get_revision", { repository: "game", revision: String(MISSING_REPORT) });
  assert.deepEqual([noReport.data.report.state, noReport.data.files.map((f: { path: string }) => f.path)], ["missing", ["scenes/main.tscn"]]);
  // Review F3: files_limit 0 is the overview alone, with no cursor to repeat.
  const overview = await callTool(app, "get_revision", { repository: "game", revision: "5", files_limit: 0 });
  assert.deepEqual([overview.data.files, overview.data.next_cursor, overview.data.filesTotal > 1], [[], null, true]);
});

test("invalid arguments are refused before anything is read", async t => {
  const { app, world } = await setup(t);
  const before = world.reads.length;
  for (const args of [
    { repository: "game", query: "x", unknown: 1 }, { repository: "game", query: "" }, { repository: "game", revision: "abc", query: "x" },
    { repository: "game", query: "x", operation: "Changed" }, { repository: "game", query: "x", limit: 101 }, { repository: "game", query: "x", last_revisions: 0 },
    { repository: "game", query: "x".repeat(201) },
  ]) {
    const r = await callTool(app, "search_changes", args);
    assert.equal(r.isError, true, JSON.stringify(args));
  }
  const mixed = await callTool(app, "search_changes", { repository: "game", query: "x", revision: "5", last_revisions: 3 });
  assert.equal(mixed.data.error.code, "bad_request");
  assert.equal(world.reads.length, before);
});

test("access: only granted repositories, checked on every call and page; cross-site requests refused", async t => {
  const issuer = await testIssuer();
  const SERVER = serverKey(MCP_SERVERS[0]!.url);
  const holder: { store?: SqliteJobStore } = {};
  const access = new Access({ mode: "cloudflare-access", teamDomain: TEAM_DOMAIN, audience: AUDIENCE, community: false, publicOrigin: "https://lorehub.example.com" }, {
    serverKeys: new Map([["local", SERVER]]), store: () => holder.store!, keys: issuer.keys,
  });
  const { app, world } = await setup(t, { access });
  // Its own folder, closed before it is removed (t.after hooks run first in, first out; Windows refuses to delete an open database).
  const storeDir = mkdtempSync(join(tmpdir(), "lorehub-mcp-grants-"));
  const store = new SqliteJobStore({ path: join(storeDir, "jobs.db"), clock: new FakeClock(Date.now()) });
  holder.store = store;
  t.after(() => { store.close(); rmSync(storeDir, { recursive: true, force: true }); });
  const ALICE = { issuer: TEAM_DOMAIN, subject: "alice" };
  store.grantRepository(ALICE, { server: SERVER, repositoryId: GAME_ID, repositoryName: "game" });
  const alice = { "cf-access-jwt-assertion": await issuer.token("alice") };

  // No token: 401 before the MCP handler.
  assert.equal((await rpc(app, "tools/list", {})).status, 401);
  const ok = await callTool(app, "search_changes", { repository: "game", query: "savable", last_revisions: 8 }, alice);
  assert.deepEqual(numbers(ok.data), [5]);
  assert.match(ok.data.revisions[0].link, /^https:\/\/lorehub\.example\.com\/local\/game\/revision\//);

  // The ungranted repository answers like a missing one, names only readable repositories, and nothing of it is read.
  const readsBefore = world.reads.filter(r => r.endsWith(" secret")).length;
  for (const [tool, args] of [
    ["search_changes", { repository: "secret", query: "savable" }], ["get_revision", { repository: "secret", revision: "1" }],
    ["list_revisions", { repository: "secret" }], ["get_semantic_diff", { repository: "secret", revision: "1" }],
    ["get_file_diff", { repository: "secret", revision: "1", path: "vault/TOPSECRET.tscn" }], ["search_text", { repository: "secret", query: "savable" }],
  ] as const) {
    const r = await callTool(app, tool, args, alice);
    assert.equal(r.data.error.code, "repository_not_found", tool);
    assert.doesNotMatch(JSON.stringify(r.data), /secret|TOPSECRET|vault/i, tool);
  }
  assert.equal(world.reads.filter(r => r.endsWith(" secret")).length, readsBefore);

  // A revoked grant refuses the next page of a search already under way.
  const first = await callTool(app, "list_revisions", { repository: "game", limit: 2 }, alice);
  store.revokeRepository(ALICE, { server: SERVER, repositoryId: GAME_ID });
  const after = await callTool(app, "list_revisions", { repository: "game", limit: 2, cursor: first.data.next_cursor }, alice);
  assert.equal(after.data.error.code, "unknown_server"); // nothing readable left on the server: concealed like an unknown one

  // Cross-site: another page's Origin, or not JSON, refused before authentication.
  for (const headers of [{ origin: "https://evil.example" }, { "content-type": "text/plain" }]) {
    const res = await app.inject({ method: "POST", url: "/api/mcp", headers: { ...HOST, "content-type": "application/json", ...alice, ...headers }, payload: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
    assert.equal(res.statusCode, 403, JSON.stringify(headers));
  }
});
