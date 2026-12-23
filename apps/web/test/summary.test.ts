// UI improvement 1: generated and local files by path (lib/generated.ts) and the revision summary
// (lib/summary.ts). Pure functions over made-up paths and reports in the API's shape: no DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChangedPath, ProjectedRecord, RecordValue, ReportFile, RevisionDetail } from "@lorehub/api-types";
import { classifyChanges, classifyPaths, engineRoots, classifyPath } from "../src/lib/generated.ts";
import { listedUnderFilter, revealPlan } from "../src/lib/reveal.ts";
import { bucketOf, fileHighlights, summarize, SUMMARY_FILES, SUMMARY_NAMES, type SummaryRow } from "../src/lib/summary.ts";
import { incompleteReasons, reconcile } from "../src/lib/report.ts";
import { available, changeOf, coded, diffed, report } from "./report-data.ts";

/** The rule for `path` among a revision's paths (the path itself is evidence too, as in classifyChanges). */
const rule = (paths: string[], path: string) => classifyPath(path, engineRoots([...paths, path]))?.rule ?? null;
const rules = (paths: string[]) => classifyChanges(paths.map(path => ({ kind: "modified" as const, path }))).map(c => c?.rule ?? null);

// ---------------------------------------------------------------- classification

test("generated: an engine's folder counts only under a project of that engine", () => {
  const unity = ["ProjectSettings/ProjectVersion.txt", "Library/ArtifactDB", "Temp/x.txt", "UserSettings/EditorUserSettings.asset", "Logs/shader.log", "obj/Debug/a.dll"];
  assert.deepEqual(classifyChanges(unity.map(path => ({ kind: "modified" as const, path }))).map(c => c?.rule ?? null), [null, "unity:Library", "unity:Temp", "unity:UserSettings", "unity:Logs", "unity:obj"]);
  // The same folders without Unity evidence are source.
  assert.deepEqual(classifyChanges(unity.slice(1).map(path => ({ kind: "modified" as const, path }))).map(c => c?.rule ?? null), [null, null, null, null, null]);
  // A project in a sub-folder: its own Library only.
  assert.equal(rule(["Game/Assets/Player.prefab"], "Game/Library/ArtifactDB"), "unity:Library");
  assert.equal(rule(["Game/Assets/Player.prefab"], "Library/ArtifactDB"), null);
  assert.equal(rule(["Game/Assets/Player.prefab"], "Game/Assets/Library/notes.txt"), null, "only directly under the root");
  // Unreal, by a .uproject, a package under Content or a Default*.ini.
  for (const evidence of ["Demo.uproject", "Content/Maps/A.umap", "Config/DefaultEngine.ini", "Source/Demo/Demo.Build.cs"]) {
    assert.equal(rule([evidence], "Saved/Logs/Demo.log"), "unreal:Saved", evidence);
    assert.equal(rule([evidence], "Intermediate/CachedAssetRegistry.bin"), "unreal:Intermediate", evidence);
  }
  assert.equal(rule([], "Intermediate/CachedAssetRegistry.bin"), null, "no evidence: source");
  // Godot 3's folders need project.godot.
  assert.equal(rule(["project.godot"], ".import/icon.png-1.stex"), "godot:.import");
  assert.equal(rule([], ".import/icon.png-1.stex"), null);
});

test("generated: self-evident paths need no other evidence", () => {
  assert.equal(rule([], ".godot/imported/icon.svg-1.ctex"), "godot:.godot");
  assert.equal(rule([], "game/.godot/uid_cache.bin"), "godot:.godot");
  assert.equal(rule([], "DerivedDataCache/a.udd"), "unreal:DerivedDataCache");
  assert.equal(rule([], "MyGame/Saved/Config/WindowsEditor/EditorPerProjectUserSettings.ini"), "unreal:Saved");
  // ... and they show the project: the rest of its Saved/ follows.
  assert.equal(rule(["MyGame/Saved/Config/WindowsEditor/Input.ini"], "MyGame/Saved/Logs/MyGame.log"), "unreal:Saved");
  assert.equal(rule([], ".vs/Game/v17/.suo"), "any:.vs");
  assert.equal(rule([], "Assets/Textures/.DS_Store"), "any:os");
});

test("generated: source configuration, metadata, sidecars and look-alike folders stay source", () => {
  const all = [
    "ProjectSettings/ProjectVersion.txt", "ProjectSettings/TagManager.asset", "Packages/manifest.json", "Packages/packages-lock.json",
    "Assets/Scenes/Main.unity.meta", "Assets/Library/Shop.prefab",
    "Demo.uproject", "Config/DefaultEngine.ini", "Config/DefaultInput.ini", "Content/Maps/A.umap", "Binaries/Win64/Demo.dll", "Plugins/Tool/Tool.uplugin",
    "Saved.txt", "Build/Windows/Application.ico",
    "project.godot", "export_presets.cfg", "icon.svg.import", "icon.svg.uid", "default_bus_layout.tres",
  ];
  for (const [i, c] of classifyChanges(all.map(path => ({ kind: "modified" as const, path }))).entries()) assert.equal(c, null, all[i]);
  // A Godot game's own Library/ and Saved/ folders: no Unity or Unreal project in sight.
  const godot = ["project.godot", ".godot/uid_cache.bin", "Library/inventory.gd", "Saved/default_slot.tres", "Logs/notes.md", "Temp/x.gd"];
  assert.deepEqual(classifyChanges(godot.map(path => ({ kind: "modified" as const, path }))).map(c => c?.rule ?? null), [null, "godot:.godot", null, null, null, null]);
});

test("generated: a move counts as evidence on both sides; the class is of the new path", () => {
  const changes: ChangedPath[] = [
    { kind: "moved", path: "Archive/Main.unity", previousPath: "Assets/Main.unity", contentChanged: false },
    { kind: "modified", path: "Library/ArtifactDB", contentChanged: true },
  ];
  assert.deepEqual(classifyChanges(changes).map(c => c?.rule ?? null), [null, "unity:Library"]);
});

// ---------------------------------------------------------------- the summary

const exact = (type: RecordValue["type"], text: string): RecordValue => ({ type, text, exact: true });
const rec = (op: string, kind: string, section: Array<[string, string]>, extra: Partial<ProjectedRecord> = {}): ProjectedRecord =>
  ({ op, kind, section: section.map(([id, label]) => ({ id, label })), ...extra });

/** A Godot scene with the given rows and records (all stored). */
function scene(path: string, rows: Array<[string, ProjectedRecord]>, extra: Partial<ReportFile["semantic"] & object> = {}): ReportFile {
  return {
    ...diffed(path, {
      assetClass: "PackedScene", events: [], graphIds: [], summary: rows.map(([t]) => t), eventCount: rows.length, eventsShown: rows.length,
      records: { state: "stored", shown: rows.length, items: rows.map(([, r]) => r) }, limitations: [], ...extra,
    }),
    handler: "godot-diff",
  };
}
const position = (node: string, b: string, a: string): [string, ProjectedRecord] =>
  [`node ${node}: position ${b} → ${a}`, rec("changed", "node", [[`node:${node}`, node]], { field: ["position"], before: exact("vector", b), after: exact("vector", a) })];
const removedConn = (n: number): [string, ProjectedRecord] => [`connection ${n} removed`, rec("removed", "connection", [])];

function rowsOf(files: ReportFile[], changes = files.map(changeOf)): { rows: SummaryRow[]; detail: RevisionDetail; r: ReturnType<typeof reconcile> } {
  const detail: RevisionDetail = { revision: "a".repeat(64), number: 2, parents: ["b".repeat(64)], message: null, timestamp: null, author: null, repositoryId: "0".repeat(32), base: "b".repeat(64), changes, warnings: [], incomplete: false };
  const r = reconcile(detail, available(detail.repositoryId, detail.revision, report(detail.base, files)));
  assert.equal(r.state, "available");
  const classes = classifyChanges(changes);
  const rows = changes.map((change, i) => ({ change, id: `change-${i}`, entry: r.state === "available" ? r.entry(change) : null, generated: classes[i]!, nested: false }));
  return { rows, detail, r };
}

test("summary: the gameplay scene that sorts last leads, with its objects and values; caches and text are apart", () => {
  const files = [
    coded(".godot/uid_cache.bin", "no_handler"),
    coded(".godot/editor/filesystem_cache10", "no_handler"),
    coded("addons/tool/a.gd", "no_handler"),
    coded("project.godot", "no_handler"),
    ...["b", "c", "d", "e", "f", "g", "h", "i", "j"].map(n => coded(`scripts/${n}.gd`, "no_handler")),
    scene("zone/zz_arena.tscn", [position("Player", "(64, 32)", "(80, 32)"), removedConn(1), position("Enemy", "(200, 40)", "(220, 40)")]),
  ];
  const { rows } = rowsOf(files);
  const s = summarize(rows, true);
  assert.equal(s.changed.items[0]!.path, "zone/zz_arena.tscn");
  assert.equal(s.changed.items[0]!.found, 3);
  // Worded rows first (with their section and values), then the original text; nothing left over.
  assert.deepEqual(s.changed.items[0]!.highlights.map(h => [h.where, h.title, h.before?.text, h.after?.text, h.original]), [
    [["Player"], "position", "(64, 32)", "(80, 32)", false],
    [["Enemy"], "position", "(200, 40)", "(220, 40)", false],
    [[], "connection 1 removed", undefined, undefined, true],
  ]);
  assert.equal(s.changed.items[0]!.more, 0);
  assert.equal(s.generated.files, 2);
  assert.equal(s.source.files, files.length - 2);
  assert.equal(s.text.total, 11);
  assert.equal(s.text.items.length, SUMMARY_NAMES, "bounded");
  // Every changed path in exactly one bucket.
  assert.equal(s.buckets.length, files.length);
  // Deterministic: the same input gives the same summary.
  assert.deepEqual(summarize(rows, true), s);
});

test("summary: counts separate found, not stored and shown; a repeated change covers all its rows", () => {
  const rows: Array<[string, ProjectedRecord]> = [];
  for (const n of ["A", "B", "C", "D"]) rows.push([`node ${n}: scale 1 → 2`, rec("changed", "node", [[`node:${n}`, n]], { field: ["scale"], before: exact("float", "1"), after: exact("float", "2") })]);
  const f = scene("level.tscn", rows, { eventsNotStored: 10, status: "partial", limitations: [{ code: "changes_truncated", count: 10 }] });
  const { highlights, more } = fileHighlights(f);
  assert.equal(highlights.length, 1);
  assert.equal(highlights[0]!.objects, 4);
  assert.equal(more, 10, "14 found, 4 covered by the fold, 10 more (all of them not stored)");
  const s = summarize(rowsOf([f]).rows, true);
  assert.equal(s.source.changes, 14);
  assert.equal(s.source.notStored, 10);
  assert.deepEqual(s.gaps.items.map(g => [g.path, g.why]), [["level.tscn", "incomplete"]], "a file with changes but incomplete is still listed under coverage");
  assert.equal(s.changed.items[0]!.incomplete, true);
});

test("summary: added and removed assets are listed without semantic rows, scenes and levels first", () => {
  const files = [coded("Assets/Art/a.png", "added"), coded("Assets/Prefabs/Enemy.prefab", "added"), coded("Assets/Scripts/Enemy.cs", "added"), coded("Content/Old.uasset", "removed")];
  const s = summarize(rowsOf(files).rows, true);
  assert.deepEqual(s.added.items.map(f => f.path), ["Assets/Prefabs/Enemy.prefab", "Assets/Scripts/Enemy.cs", "Assets/Art/a.png"]);
  assert.deepEqual(s.removed.items.map(f => f.path), ["Content/Old.uasset"]);
  assert.equal(s.changed.total, 0);
});

test("summary: gaps (failed, not compared, unsupported) are listed; generated ones are counted apart", () => {
  const files = [
    coded("Assets/A.prefab", "handler_error"),
    coded("Assets/B.unity", "size_limit"),
    coded("Assets/C.asset", "handler_unsupported"),
    coded("Library/x.asset", "handler_error"),
    coded("ProjectSettings/ProjectVersion.txt", "no_handler"),
  ];
  const { rows, detail, r } = rowsOf(files);
  const s = summarize(rows, true);
  assert.deepEqual(s.gaps.items.map(g => [g.path, g.why]), [["Assets/A.prefab", "failed"], ["Assets/B.unity", "not_compared"], ["Assets/C.asset", "unsupported"]]);
  assert.deepEqual(s.buckets, ["unclear", "unclear", "unclear", "generated", "text"]);
  assert.equal(s.generated.gaps, 1);
  assert.ok(r.state === "available");
  assert.deepEqual(incompleteReasons(r, detail), [
    "2 files could not be read", "1 file was not compared (a format or type LoreHub does not support)", "1 file was not compared (limits or unreadable content)",
  ]);
});

test("summary: a response the API shortened, or details it could not classify, make it incomplete", () => {
  const files = [scene("a.tscn", [position("P", "(0, 0)", "(1, 0)")])];
  const { detail } = rowsOf(files);
  const r = reconcile({ ...detail, incomplete: true }, available(detail.repositoryId, detail.revision, report(detail.base, files, { limited: true })));
  assert.ok(r.state === "available");
  assert.deepEqual(incompleteReasons(r, { ...detail, incomplete: true }), [
    "some changed entries could not be classified", "the report was too long to send whole, so some details are left out or shortened",
  ]);
});

test("summary: without a usable report nothing inside files is summarized, and kinds still are", () => {
  const changes: ChangedPath[] = [
    { kind: "modified", path: "Assets/Main.unity", contentChanged: true },
    { kind: "added", path: "Assets/New.prefab", contentChanged: true },
    { kind: "modified", path: "Library/ArtifactDB", contentChanged: true },
  ];
  // Classes need no report: a scene under Assets shows the Unity project.
  const classes = classifyChanges(changes);
  const rows: SummaryRow[] = changes.map((change, i) => ({ change, id: `change-${i}`, entry: null, generated: classes[i]!, nested: false }));
  const s = summarize(rows, false);
  assert.equal(s.report, "none");
  assert.deepEqual(s.buckets, ["modified", "added", "generated"]);
  assert.equal(s.changed.total, 0);
  assert.equal(s.gaps.total, 0, "no report: coverage is said once, by the summary's report line, not per file");
});

test("summary: files beyond the bound keep their names; sidecars are counted with their asset", () => {
  const files = Array.from({ length: SUMMARY_FILES + 2 }, (_, i) => scene(`s${i}.tscn`, [position("P", "(0, 0)", `(${i}, 0)`)]));
  const { rows } = rowsOf(files);
  const s = summarize(rows, true);
  assert.equal(s.changed.items.length, SUMMARY_FILES);
  assert.deepEqual(s.changedRest.items.map(f => f.path), [`s${SUMMARY_FILES}.tscn`, `s${SUMMARY_FILES + 1}.tscn`]);
  const meta: SummaryRow = { change: { kind: "modified", path: "s0.tscn.uid", contentChanged: true }, id: "x", entry: null, generated: null, nested: true };
  assert.equal(bucketOf(meta, true), "sidecar");
});

// ---------------------------------------------------------------- review findings (PR #61)

test("F1: a source file moved into a generated folder stays a source change; a copy does not move it", () => {
  const move: ChangedPath = { kind: "moved", path: "Library/Main.unity", previousPath: "Assets/Main.unity", contentChanged: false };
  const [c] = classifyPaths([move]);
  assert.equal(c!.generated, null);
  assert.equal(c!.movedInto?.rule, "unity:Library");
  const rows: SummaryRow[] = [{ change: move, id: "change-0", entry: null, generated: c!.generated, movedInto: c!.movedInto, nested: false }];
  for (const withReport of [true, false]) {
    const s = summarize(rows, withReport);
    assert.equal(s.source.files, 1, "the move is counted with the source files");
    assert.equal(s.generated.files, 0);
    assert.deepEqual(s.buckets, ["moved_out"]);
    assert.deepEqual(s.movedOut.items.map(f => [f.previousPath, f.path]), [["Assets/Main.unity", "Library/Main.unity"]]);
    assert.equal(s.moved.total, 0, "listed once");
  }
  // A copy leaves Assets/Main.unity where it was: the new file is in Unity's cache folder.
  const [copy] = classifyPaths([{ ...move, kind: "copied" }]);
  assert.equal(copy!.generated?.rule, "unity:Library");
  assert.equal(copy!.movedInto, null);
  // Out of a generated folder, or within one: by the new path, as before.
  assert.deepEqual(classifyPaths([{ kind: "moved", path: "Assets/Main.unity", previousPath: "Library/Main.unity" }]), [{ generated: null, movedInto: null }]);
  const within = classifyPaths([
    { kind: "moved", path: "Library/B.asset", previousPath: "Library/A.asset" },
    { kind: "modified", path: "ProjectSettings/ProjectVersion.txt" },
  ]);
  assert.equal(within[0]!.generated?.rule, "unity:Library");
  assert.equal(within[0]!.movedInto, null);
});

test("F1: a moved file with semantic changes stays with the source changes; the report entry is used", () => {
  const g: ReportFile = { ...scene(".import/x.tscn", [position("P", "(0, 0)", "(1, 0)")]), kind: "moved", previousPath: "levels/x.tscn" };
  const files = [g, coded("project.godot", "no_handler")];
  const { r } = rowsOf(files);
  assert.ok(r.state === "available");
  const changes = files.map(changeOf);
  const cls = classifyPaths(changes);
  assert.equal(cls[0]!.movedInto?.rule, "godot:.import");
  const s = summarize(changes.map((change, i) => ({ change, id: `change-${i}`, entry: r.entry(change), generated: cls[i]!.generated, movedInto: cls[i]!.movedInto, nested: false })), true);
  assert.deepEqual(s.buckets, ["changed", "text"]);
  assert.equal(s.source.changes, 1);
  assert.equal(s.generated.files, 0);
});

test("F2: weak evidence of one engine does not override another engine's project", () => {
  // The review's case: a Godot project with an INI under Config/ and a script under Saved/.
  assert.deepEqual(rules(["project.godot", "Config/DefaultControls.ini", "Saved/Player.gd"]), [null, null, null]);
  // Weak evidence in a sub-folder of a Godot project, or around a Godot project: dropped either way.
  assert.equal(rule(["project.godot", "Game/Config/DefaultInput.ini"], "Game/Saved/Player.gd"), null);
  assert.equal(rule(["Config/DefaultInput.ini", "tools/editor/project.godot"], "Saved/Player.gd"), null);
  // Unity: a .meta file under Assets in a Godot project does not make Library/ a cache.
  assert.deepEqual(rules(["project.godot", "Assets/notes.txt.meta", "Library/books.gd"]), [null, null, null]);
  // Strong evidence of two engines at one root cancels both; the self-evident .godot/ still counts.
  assert.deepEqual(rules(["project.godot", "Demo.uproject", "Saved/Logs/Demo.log", ".godot/uid_cache.bin"]), [null, null, null, "godot:.godot"]);
  // A Saved/Config/<platform>/*.ini in a Godot project is no longer classed by itself.
  assert.deepEqual(rules(["project.godot", "Saved/Config/slots/a.ini"]), [null, null]);
});

test("F2: legitimate Unreal detection is kept", () => {
  // Weak evidence alone, or with strong evidence of the same engine.
  assert.equal(rule(["Config/DefaultEngine.ini"], "Saved/Logs/Demo.log"), "unreal:Saved");
  assert.equal(rule(["Demo.uproject", "Config/DefaultEngine.ini"], "Intermediate/a.bin"), "unreal:Intermediate");
  // Per-machine config under Saved/ shows its own project.
  assert.equal(rule([], "MyGame/Saved/Config/WindowsEditor/EditorPerProjectUserSettings.ini"), "unreal:Saved");
  // An Unreal project in a sub-folder of a Godot repository: strong evidence at its own root stands.
  assert.equal(rule(["project.godot", "Unreal/Demo.uproject"], "Unreal/Saved/Logs/Demo.log"), "unreal:Saved");
  assert.equal(rule(["project.godot", "Unreal/Demo.uproject"], "Saved/Player.gd"), null);
});

test("F3: opening a sidecar hidden by the filter switches the filter off, by the sidecar's own changes", () => {
  const rows = [
    { key: "asset", owner: -1, changes: 3, inGenerated: false },
    { key: "asset.meta", owner: 0, changes: 0, inGenerated: false },
    { key: "other", owner: -1, changes: 2, inGenerated: false },
    { key: "Library/x", owner: -1, changes: 0, inGenerated: true },
  ];
  // The page lists by the same predicate: the sidecar is hidden under the filter though its asset is not.
  assert.deepEqual(rows.map(r => listedUnderFilter(r.changes, true)), [true, false, true, false]);
  const under = (onlyChanges: boolean) => (i: number) => listedUnderFilter(rows[i]!.changes, onlyChanges);
  assert.deepEqual(revealPlan(rows, 1, under(true)), { open: ["asset.meta", "asset"], openGenerated: false, clearFilter: true });
  assert.deepEqual(revealPlan(rows, 1, under(false)), { open: ["asset.meta", "asset"], openGenerated: false, clearFilter: false });
  assert.deepEqual(revealPlan(rows, 2, under(true)), { open: ["other"], openGenerated: false, clearFilter: false });
  assert.deepEqual(revealPlan(rows, 3, under(true)), { open: ["Library/x"], openGenerated: true, clearFilter: true });
});
