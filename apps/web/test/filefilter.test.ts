// PR #64: finding files in a large revision (lib/filefilter.ts) and the header label of a text
// diff that changed no line's text (R63-1, lib/sidecars.ts formattingOnly). Pure: no DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyFile } from "../src/lib/filetypes.ts";
import { coverageGroup, filterCounts, filtersActive, gapLine, hiddenBy, isListed, matchesQuery, NO_FILTERS, parseQuery, tally, toggled, without, type FilterRow, type Filters } from "../src/lib/filefilter.ts";
import { fileTree, treeFolderId, type TreeNode } from "../src/lib/filetree.ts";
import { navigationReady } from "../src/lib/reveal.ts";
import { formattingOnly } from "../src/lib/sidecars.ts";
import { diffText } from "../src/lib/textdiff.ts";

const row = (path: string, extra: Partial<FilterRow> = {}): FilterRow => ({ path, category: classifyFile(path).category, coverage: null, changes: 0, ...extra });
const f = (over: Partial<Filters>): Filters => ({ ...NO_FILTERS, ...over });
const shown = (rows: FilterRow[], filters: Filters) => rows.filter(r => isListed(r, filters)).map(r => r.path);

test("search: case-insensitive words over the path and the previous path", () => {
  const rows = [
    row("scripts/Player.gd"), row("scripts/player.gd.uid"), row("shaders/water.gdshader"),
    row("levels/arena.tscn", { previousPath: "levels/old/PlayerArena.tscn" }), row("README.md"),
  ];
  assert.deepEqual(shown(rows, f({ query: "PLAYER" })), ["scripts/Player.gd", "scripts/player.gd.uid", "levels/arena.tscn"]);
  // Every word must match, each in the path or the previous path.
  assert.deepEqual(shown(rows, f({ query: "player arena" })), ["levels/arena.tscn"]);
  assert.deepEqual(shown(rows, f({ query: "scripts uid" })), ["scripts/player.gd.uid"]);
  // Folders are part of the path.
  assert.deepEqual(shown(rows, f({ query: "shaders/" })), ["shaders/water.gdshader"]);
  // Blank searches list everything and are not an active filter.
  assert.equal(shown(rows, f({ query: "   " })).length, rows.length);
  assert.equal(filtersActive(f({ query: "  " })), false);
});

test("search: a word written as an extension matches the extension exactly", () => {
  const rows = [row("scripts/player.gd"), row("scripts/player.gd.uid"), row("shaders/water.gdshader"), row("Main.TSCN"), row("notes.gd/readme.txt")];
  assert.deepEqual(parseQuery("*.gd .TSCN gd"), [{ ext: "gd" }, { ext: "tscn" }, { text: "gd" }]);
  assert.deepEqual(shown(rows, f({ query: ".gd" })), ["scripts/player.gd"]);
  assert.deepEqual(shown(rows, f({ query: "*.gd" })), ["scripts/player.gd"]);
  assert.deepEqual(shown(rows, f({ query: ".tscn" })), ["Main.TSCN"]);
  assert.deepEqual(shown(rows, f({ query: ".uid" })), ["scripts/player.gd.uid"]);
  // Without the dot it is an ordinary word.
  assert.deepEqual(shown(rows, f({ query: "gd" })), ["scripts/player.gd", "scripts/player.gd.uid", "shaders/water.gdshader", "notes.gd/readme.txt"]);
  // A moved file matches by its previous extension too.
  assert.equal(matchesQuery({ path: "a/new.txt", previousPath: "a/old.gd" }, parseQuery(".gd")), true);
});

test("types, coverage and semantic changes combine with the search; each says what hides a file", () => {
  const rows = [
    row("scripts/enemy_ai.gd", { changes: 0 }),
    row("levels/arena.tscn", { changes: 12, coverage: "incomplete" }),
    row("levels/boss.tscn", { changes: 0, coverage: "failed" }),
    row("project.godot", { changes: 2 }),
    row("Content/Big.uasset", { changes: 0, coverage: "not_compared" }),
  ];
  assert.deepEqual(shown(rows, f({ types: new Set(["code", "scene"]) })), ["scripts/enemy_ai.gd", "levels/arena.tscn", "levels/boss.tscn"]);
  assert.deepEqual(shown(rows, f({ types: new Set(["scene"]), query: "arena" })), ["levels/arena.tscn"]);
  assert.deepEqual(shown(rows, f({ coverage: new Set(["incomplete", "failed"]) })), ["levels/arena.tscn", "levels/boss.tscn"]);
  assert.deepEqual(shown(rows, f({ coverage: new Set(["not_compared"]), types: new Set(["unreal"]) })), ["Content/Big.uasset"]);
  assert.deepEqual(shown(rows, f({ onlyChanges: true, types: new Set(["scene"]) })), ["levels/arena.tscn"]);
  // Every filter that hides it, in order; switching exactly those off lists it and keeps the rest.
  const filters = f({ query: "arena", types: new Set(["code"]), coverage: new Set(["failed"]), onlyChanges: true });
  assert.deepEqual(hiddenBy(rows[0]!, filters), ["query", "coverage", "onlyChanges"]);
  const relaxed = without(filters, hiddenBy(rows[0]!, filters));
  assert.equal(isListed(rows[0]!, relaxed), true);
  assert.deepEqual([...relaxed.types], ["code"]);
  assert.deepEqual(toggled(new Set(["code"]), "code").size, 0);
});

test("counts: per type and coverage group, keeping the other filters; selected filters stay listed at zero", () => {
  const rows = [
    row("scripts/player.gd"), row("scripts/enemy.gd"), row("scripts/enemy.gd.uid"),
    row("levels/enemy_room.tscn", { coverage: "incomplete", changes: 3 }), row("levels/arena.tscn", { changes: 1 }),
  ];
  const all = filterCounts(rows, NO_FILTERS);
  assert.equal(all.shown, 5);
  assert.deepEqual(all.types, [{ category: "scene", count: 2 }, { category: "code", count: 2 }, { category: "metadata", count: 1 }]);
  assert.deepEqual(all.coverage, [{ group: "incomplete", count: 1 }]);

  // With a search, each count is what that type would show under the same search.
  const enemy = filterCounts(rows, f({ query: "enemy", types: new Set(["code"]) }));
  assert.deepEqual(enemy.listed, [false, true, false, false, false]);
  assert.deepEqual(enemy.types, [{ category: "scene", count: 1 }, { category: "code", count: 1 }, { category: "metadata", count: 1 }]);
  // A selected type with no file in the revision stays, at zero, so it can be switched off.
  const none = filterCounts(rows, f({ types: new Set(["audio"]) }));
  assert.equal(none.shown, 0);
  assert.deepEqual(none.types.find(t => t.category === "audio"), { category: "audio", count: 0 });
  // No report: no coverage group at all.
  assert.deepEqual(filterCounts(rows.map(r => ({ ...r, coverage: null })), NO_FILTERS).coverage, []);
});

test("coverage groups come from the summary's gap reasons", () => {
  assert.equal(coverageGroup(null), null);
  assert.equal(coverageGroup("incomplete"), "incomplete");
  assert.equal(coverageGroup("failed"), "failed");
  assert.equal(coverageGroup("unsupported"), "unsupported");
  assert.equal(coverageGroup("cut"), "cut");
  for (const gap of ["not_compared", "not_in_report", "contradicts"] as const) assert.equal(coverageGroup(gap), "not_compared");
});

test("the line above the files counts the files whose changes may be missing, in plain words", () => {
  assert.equal(gapLine([null, "incomplete", "incomplete"]), "2 files are only partly supported, so some changes may be missing below.");
  assert.equal(
    gapLine(["incomplete", "unsupported", "cut", "failed", "not_compared", null]),
    "1 file is only partly supported, 1 file is not supported, 1 file has more changes than LoreHub lists and 2 files could not be compared, so some changes may be missing below.",
  );
  assert.equal(gapLine([null]), "Some changes may be missing below.", "a reason that belongs to no file");
});

test("a script among hundreds of noisy Godot changes: by name, by extension, or by type", () => {
  const rows: FilterRow[] = [];
  for (let i = 0; i < 300; i++) rows.push(row(`levels/room_${String(i).padStart(3, "0")}.tscn`, { changes: 4 }));
  for (let i = 0; i < 150; i++) rows.push(row(`levels/room_${String(i).padStart(3, "0")}.tscn.uid`));
  for (let i = 0; i < 40; i++) rows.push(row(`.godot/imported/tex_${i}.ctex`));
  rows.push(row("scripts/enemy_ai.gd"), row("scripts/enemy_ai.gd.uid"));
  assert.deepEqual(shown(rows, f({ query: "enemy_ai" })), ["scripts/enemy_ai.gd", "scripts/enemy_ai.gd.uid"]);
  assert.deepEqual(shown(rows, f({ query: ".gd" })), ["scripts/enemy_ai.gd"]);
  const byType = filterCounts(rows, f({ types: new Set(["code"]) }));
  assert.equal(byType.shown, 1);
  assert.deepEqual(byType.types.find(t => t.category === "scene"), { category: "scene", count: 300 });
});

test("R63-1: a diff of line endings or a byte order mark alone names what changed, not +0 −0", () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const crlf = diffText(bytes("a\r\nb\r\n"), bytes("a\nb\n"));
  assert.equal(crlf.kind, "diff");
  if (crlf.kind !== "diff") return;
  assert.equal(crlf.addedLines + crlf.removedLines, 0);
  assert.equal(formattingOnly(crlf), "Line endings only");

  const bom = diffText(bytes("a\nb\n"), new Uint8Array([0xef, 0xbb, 0xbf, ...bytes("a\nb\n")]));
  assert.equal(bom.kind === "diff" && formattingOnly(bom), "Byte order mark only");

  const both = diffText(bytes("a\r\nb"), new Uint8Array([0xef, 0xbb, 0xbf, ...bytes("a\nb\n")]));
  assert.equal(both.kind === "diff" && formattingOnly(both), "Line endings, final newline, and byte order mark only");

  // A real text change keeps its line totals.
  const text = diffText(bytes("a\nb\n"), bytes("a\nc\n"));
  assert.equal(text.kind === "diff" && formattingOnly(text), null);
});

test("F1: a navigation waits for the list to show the filters and the destination, then runs once", () => {
  const target = { id: "change-200", n: 3 };
  // Asked for while the deferred list still shows the old filters, or before the box is on the page.
  assert.equal(navigationReady(target, 2, false, false), false);
  assert.equal(navigationReady(target, 2, false, true), false);
  assert.equal(navigationReady(target, 2, true, false), false);
  // The first commit with both.
  assert.equal(navigationReady(target, 2, true, true), true);
  // Never again for the same request; a new request (the same file clicked again) goes again.
  assert.equal(navigationReady(target, 3, true, true), false);
  assert.equal(navigationReady({ id: "change-200", n: 4 }, 3, true, true), true);
  assert.equal(navigationReady(null, 0, true, true), false);
});

test("F2: the generated group counts only the generated files the filters list", () => {
  const rows = [
    row(".godot/a.ctex", { coverage: "failed" }), row(".godot/b.ctex", { coverage: "not_compared" }),
    row(".godot/c.cfg", { changes: 4 }), row("Saved/x.ini", { changes: 2, coverage: "incomplete" }),
  ];
  assert.deepEqual(tally(rows), { changes: 6, gaps: 3 });
  const listed = filterCounts(rows, f({ query: ".ctex" })).listed;
  assert.deepEqual(tally(rows.filter((_, i) => listed[i])), { changes: 0, gaps: 2 });
  assert.deepEqual(tally([]), { changes: 0, gaps: 0 });
});

test("F3: a folder in both the source and the generated tree has two ids", () => {
  const folders = (nodes: TreeNode<string>[], scope: "source" | "generated"): string[] =>
    nodes.flatMap(n => (n.kind === "folder" ? [treeFolderId(scope, n.path), ...folders(n.children, scope)] : []));
  const source = folders(fileTree(["Game/main.gd", "Game/ui/hud.gd"], p => p), "source");
  const generated = folders(fileTree(["Game/Saved/Logs/a.log", "Game/ui/cache.bin"], p => p), "generated");
  const all = [...source, ...generated];
  assert.equal(new Set(all).size, all.length);
  assert.ok(source.includes("tree-source-d:Game") && generated.includes("tree-generated-d:Game"));
});
