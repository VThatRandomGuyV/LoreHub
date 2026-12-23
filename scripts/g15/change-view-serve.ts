/**
 * Development-only rig for the change view (G1.5 PR 3; docs/web-app.md, "Change view"). Not
 * imported by any package and not part of the test suite.
 *
 *   npm run web:build
 *   node --experimental-strip-types --no-warnings scripts/g15/change-view-serve.ts [--port 4318]
 *
 * Runs the real LoreHub API (buildServer, development access, loopback only) serving the built web
 * app under its real Content-Security-Policy, over a temporary report store holding reports of the
 * current processor version, built by the real handlers and the report generator's own steps
 * (storedCommitReport, attachRecords). Its inputs are only committed test fixtures and synthetic
 * edits of them, plus a synthetic Unreal level package (as in packages/uasset-diff/test/generic.test.ts).
 *
 * Revisions 2 to 4 (UI improvement 1: the revision summary and generated files) are a noisy Unreal
 * revision (Saved/, Intermediate/, DerivedDataCache/ beside a level, a config edit, code and an added
 * and a removed asset), an incomplete Unity revision (a duplicate identity, a file that fails to
 * parse, one over the size limit; Library/ and UserSettings/ beside ProjectSettings/ and Packages/)
 * and a Godot revision whose scene sorts last (behind .godot/, scripts and the game's own Library/
 * and Saved/ folders, which stay source). Revision 5 (PR #61 review) has a changed .meta sidecar
 * that the report has no entry for, beside its changed asset. Revision 1, the mixed one, holds:
 * - Unity: a scene with property changes and the same scale change on several GameObjects (a fold),
 *   a Material colour, a prefab override removal (original text), a changed .meta sidecar, and one
 *   file whose records are left out (flat, with its reason);
 * - Unity animation (G1.5 PR 4c): an engine-saved clip pair (keys added, removed and changed) and a
 *   controller pair (states renamed, added and removed, a transition edited and inserted first);
 * - Godot: a scene with property, signal and instance changes, and a project.godot (G1.5 PR 4a):
 *   settings set and changed, an action key, an input event reorder, an autoload inserted between
 *   two others, an autoload path and flag change and a load-order change;
 * - Unreal config files (G1.5 PR 4b): an engine-saved DefaultEditor.ini pair (an array element
 *   changed) and a synthetic DefaultEngine.ini (a setting changed, one changed only in its spacing,
 *   one no longer set, one set, an array element added);
 * - Unreal: a level with actors and components, compared generically (unverified classes);
 * - a small C# text file (opened by default) and a larger one (closed).
 * Revision 6 (PR #64: search, type filters and synchronized navigation) is a noisy Godot revision of
 * about 400 files: 240 level scenes that each lose their signal connections, 120 texture .import
 * sidecars, an editor cache under .godot/, a scene moved to a new folder (content unchanged), a scene
 * that no longer parses and one over the size limit, a line-endings-only and a byte-order-mark-only
 * text file (R63-1), and one edited script to find among them.
 * Lore is faked: repository "smoke" on server "local", six revisions with recorded names and Git times.
 * Its file tree at a revision holds only the files the rig made for it (the Code tab browses those).
 * Prints the history, Code tab and each revision page's URL, then serves until killed.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommitReport, FileReport, HandlerOutput } from "../../packages/core/src/index.ts";
import { PROCESSOR_VERSION, ReportStore, STORED_REPORT_SCHEMA, publishReport, type StoredReport } from "../../packages/report-store/src/index.ts";
import { BrowseError, serverKey, type TreeListing } from "../../packages/lore-client/src/index.ts";
import { unityHandler } from "../../packages/unity-diff/src/index.ts";
import { godotHandler } from "../../packages/godot-diff/src/index.ts";
import { configHandler } from "../../packages/unreal-config-diff/src/index.ts";
import { compareSnapshots, formatText } from "../../packages/uasset-diff/src/files.ts";
import { buildSnapshot } from "../../packages/uasset-diff/src/snapshot.ts";
import { eventRecord } from "../../packages/uasset-diff/src/records.ts";
import type { Package, UObject } from "../../packages/uasset-diff/src/uasset/package.ts";
import type { Props } from "../../packages/uasset-diff/src/uasset/props.ts";
import { storedCommitReport } from "../../apps/cli/src/report/sanitize.ts";
import { attachRecords } from "../../apps/cli/src/report/records-section.ts";
import { Access } from "../../apps/api/src/access.ts";
import { ReportService } from "../../apps/api/src/reports.ts";
import { buildServer, type RepositoryBrowser } from "../../apps/api/src/server.ts";
import { loadWebApp } from "../../apps/api/src/web.ts";

const arg = (name: string, fallback: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1]! : fallback; };
const PORT = Number(arg("--port", "4318"));
const SERVERS = [{ id: "local", label: "Smoke", url: "lore://smoke.invalid:1" }];
const ID = "c4a9e0c4a9e0c4a9e0c4a9e0c4a9e0c4";
const REV = "c".repeat(64), BASE = "d".repeat(64);
const GENERATION = "fedcba9876543210fedcba9876543210";

const fixture = (pkg: string, rel: string) => readFileSync(fileURLToPath(new URL(`../../packages/${pkg}/test/fixtures/${rel}`, import.meta.url)));
const unity = (step: string, file: string) => fixture("unity-diff", `unity-6000.3.19f1/${step}/${file}`);
const godot = (file: string) => fixture("godot-diff", `godot-4.6.3/${file}`);
const text = (s: string) => Buffer.from(s, "utf8");
const edit = (bytes: Uint8Array, from: RegExp | string, to: string) => {
  const s = Buffer.from(bytes).toString("utf8");
  const out = typeof from === "string" ? s.replace(from, to) : s.replace(from, to);
  if (out === s) throw new Error(`synthetic edit did not apply: ${from}`);
  return text(out);
};

// ── synthetic Unreal level (generic comparison), built as generic.test.ts builds packages ──

interface Spec { path: string; className: string; props?: Props }
function pkg(specs: Spec[]): Package {
  const parts: number[] = new Array(32).fill(7);
  const objects: UObject[] = [];
  specs.forEach((s, i) => {
    const start = parts.length;
    parts.push(...new Array(8).fill(i + 1));
    const scriptEnd = parts.length;
    parts.push(0, 0, 0, 0);
    const outerPath = s.path.includes(".") ? s.path.slice(0, s.path.lastIndexOf(".")) : null;
    objects.push({
      index: i + 1, name: s.path.split(".").pop()!, className: s.className, classPath: `/Script/Engine.${s.className}`, path: s.path,
      outer: outerPath === null ? null : objects.find(o => o.path === outerPath) ?? null,
      props: s.props ?? {}, range: { start, scriptStart: start, scriptEnd, end: parts.length }, propsEnd: scriptEnd,
    });
  });
  parts.push(0xc1, 0x83, 0x2a, 0x9e);
  const toc = parts.length;
  parts.push(1, 2, 3, 4, 5, 6);
  return {
    packageName: `/Game/${specs[0]!.path}`, engineVersion: "5.8.4", fileVersionUE5: 1018, objects,
    byPath: new Map(objects.map(o => [o.path, o])), bytes: Uint8Array.from(parts),
    offsets: { exportOffset: 16, bulkDataStartOffset: toc - 4, payloadTocOffset: toc, totalHeaderSize: 32 },
  };
}
function level(after: boolean): Package {
  const L = "Demo_Map.PersistentLevel";
  const lamp = (n: number, z: number, intensity: number): Spec[] => [
    { path: `${L}.Lamp_${n}`, className: "PointLight" },
    { path: `${L}.Lamp_${n}.LightComponent0`, className: "PointLightComponent", props: { Intensity: intensity, LightColor: { R: 255, G: after ? 200 : 255, B: 160, A: 255 }, RelativeLocation: { X: n * 100, Y: 0, Z: z } } },
  ];
  return pkg([
    { path: "Demo_Map", className: "World" },
    { path: L, className: "Level" },
    { path: `${L}.Floor`, className: "StaticMeshActor" },
    { path: `${L}.Floor.StaticMeshComponent0`, className: "StaticMeshComponent", props: { RelativeScale3D: { X: after ? 4 : 2, Y: after ? 4 : 2, Z: 1 } } },
    ...lamp(1, after ? 320 : 300, 5000), ...lamp(2, 300, after ? 8000 : 5000), ...lamp(3, 300, 5000),
    ...(after ? [{ path: `${L}.Crate_4`, className: "StaticMeshActor" }] : []),
  ]);
}
function uassetOutput(): HandlerOutput {
  const a = level(false), b = level(true);
  const { limitations, ...result } = compareSnapshots(buildSnapshot(a), buildSnapshot(b), false);
  const output: HandlerOutput = { status: result.status, summary: formatText({ ...result, limitations }), warnings: result.warnings, result };
  if (limitations?.length) output.limitations = limitations;
  output.records = result.changes.map(eventRecord);
  return output;
}

// ── files ──────────────────────────────────────────────────────────────────

const blobs = new Map<string, Buffer>();
interface Scenario { rev: string; base: string; number: number; message: string; files: FileReport[]; detailsOnly?: string[] }
const scenarios: Scenario[] = [];
let files: FileReport[] = [];
let REV_NOW = REV, BASE_NOW = BASE;
type Handler = "unity-diff" | "godot-diff" | "uasset-diff" | "unreal-config-diff" | null;
async function add(path: string, handler: Handler, before: Uint8Array, after: Uint8Array, output?: HandlerOutput) {
  blobs.set(`${BASE_NOW}:${path}`, Buffer.from(before));
  blobs.set(`${REV_NOW}:${path}`, Buffer.from(after));
  const sides = { before: { path, contentId: `b-${files.length}` }, after: { path, contentId: `a-${files.length}` } };
  if (handler === null) { files.push({ path, kind: "modified", contentChanged: true, ...sides, processing: { status: "unsupported", code: "no_handler" } } as FileReport); return; }
  const out = output
    ?? (handler === "unity-diff" ? await unityHandler.diff(before, after, path)
      : handler === "unreal-config-diff" ? await configHandler.diff(before, after, path)
      : await godotHandler.diff(before, after, path)) as HandlerOutput;
  // As core's processChange: a handler's error or unsupported result is not a comparison.
  const processing = out.status === "error" ? { status: "error", code: "handler_error", handler, reason: out.summary[0] ?? "handler reported error", output: out }
    : out.status === "unsupported" ? { status: "unsupported", code: "handler_unsupported", handler, reason: out.summary[0] ?? "handler reported unsupported", output: out }
    : { status: "diffed", handler, output: out };
  files.push({ path, kind: "modified", contentChanged: true, ...sides, processing } as FileReport);
}
/** An added or removed file: nothing to compare. */
function addSide(path: string, kind: "added" | "removed", bytes: Uint8Array) {
  blobs.set(`${kind === "added" ? REV_NOW : BASE_NOW}:${path}`, Buffer.from(bytes));
  const side = { path, contentId: `${kind}-${files.length}` };
  files.push({ path, kind, contentChanged: true, ...(kind === "added" ? { after: side } : { before: side }), processing: { status: "skipped", code: kind } } as FileReport);
}
/** A modified file the report did not compare, with the given code. */
function addCoded(path: string, status: "error" | "unsupported", code: "size_limit" | "no_handler", before: Uint8Array, after: Uint8Array, handler = "unity-diff") {
  blobs.set(`${BASE_NOW}:${path}`, Buffer.from(before));
  blobs.set(`${REV_NOW}:${path}`, Buffer.from(after));
  files.push({ path, kind: "modified", contentChanged: true, before: { path }, after: { path }, processing: { status, code, ...(code !== "no_handler" && { handler }) } } as FileReport);
}
/** A file moved or copied with its content unchanged: nothing to compare (as core's processChange). */
function addRelocated(path: string, previousPath: string, kind: "moved" | "copied", bytes: Uint8Array) {
  blobs.set(`${BASE_NOW}:${previousPath}`, Buffer.from(bytes));
  blobs.set(`${REV_NOW}:${path}`, Buffer.from(bytes));
  files.push({ path, previousPath, kind, contentChanged: false, before: { path: previousPath }, after: { path }, processing: { status: "skipped", code: "unchanged", reason: "content unchanged" } } as FileReport);
}
function begin(rev: string, base: string, number: number, message: string) { REV_NOW = rev; BASE_NOW = base; files = []; scenarios.push({ rev, base, number, message, files }); }
function finish() { files.sort((x, y) => (x.path < y.path ? -1 : 1)); scenarios[scenarios.length - 1]!.files = files; }

// ── scenario 1: the mixed revision (unchanged since G1.5 PR 4c) ──
begin(REV, BASE, 7, "Synthetic change view revision");
const SCALE = /m_LocalScale: \{x: 1, y: 1, z: 1\}/g;
await add("Assets/Scenes/Main.unity", "unity-diff", unity("03-reparent", "Main.unity"), edit(unity("04-props", "Main.unity"), SCALE, "m_LocalScale: {x: 2, y: 2, z: 2}"));
const meta = unity("04-props", "Main.unity.meta");
await add("Assets/Scenes/Main.unity.meta", null, meta, edit(meta, /\n$/, "\n  userData: synthetic\n"));
await add("Assets/Materials/Red.mat", "unity-diff", unity("03-reparent", "Red.mat"), unity("04-props", "Red.mat"));
await add("Assets/Prefabs/Crate.prefab", "unity-diff", unity("12-reorder", "Main.unity"), unity("13-revert-rename-instance", "Main.unity"));
await add("Assets/Scenes/Level2.unity", "unity-diff", unity("05-components", "Main.unity"), unity("06-instances", "Main.unity"));
// Animation clips and controllers (processor version 10).
const anim = (step: string, file: string) => fixture("unity-diff", `unity-6000.3.19f1-anim/${step}/${file}`);
await add("Assets/Animations/Walk.anim", "unity-diff", anim("02-key-value", "Walk.anim"), anim("03-keys", "Walk.anim"));
await add("Assets/Animations/Player.controller", "unity-diff", anim("10-state-edit", "Player.controller"), anim("13-transitions", "Player.controller"));
await add("Game/main.tscn", "godot-diff", godot("main-04-reorder.tscn"), godot("main-05-props-signal.tscn"));
await add("Game/main-instances.tscn", "godot-diff", godot("main-05-props-signal.tscn"), godot("main-07-boss-override.tscn"));
const project = (step: string) => fixture("godot-diff", `project/godot-4.6.3/project-${step}.godot`);
let projectAfter = edit(project("48-settings"), /(Hud="\*res:\/\/hud\.gd"\r?\n)/, "$1Audio=\"res://audio.gd\"\n");
projectAfter = edit(projectAfter, 'run/main_scene="res://level.tscn"', 'run/main_scene="res://menu.tscn"');
projectAfter = edit(projectAfter, '"deadzone": 0.5', '"deadzone": 0.3');
// The previous version keeps move_left's events in their earlier order (step 44), so the view shows a reorder.
const MOVE_LEFT = /move_left=\{[\s\S]*?\n\}\r?\n/;
const projectBefore = edit(project("46-autoload"), MOVE_LEFT, MOVE_LEFT.exec(Buffer.from(project("44-input-edit")).toString("utf8"))![0]);
await add("Game/project.godot", "godot-diff", projectBefore, projectAfter);
const config = (step: string) => fixture("unreal-config-diff", `ue-5.8/default-editor-${step}.ini`);
await add("Config/DefaultEditor.ini", "unreal-config-diff", config("02-add"), config("03-recolor"));
const engineIni = (map: string, startup: boolean, rhi: boolean, redirects: number, gap: string) => text([
  "[/Script/EngineSettings.GameMapsSettings]",
  `GameDefaultMap=/Game/Maps/${map}.${map}`,
  `LocalMapOptions="?Name=Lobby${gap}Hall"`,
  ...(startup ? ["EditorStartupMap=/Game/Maps/Menu.Menu"] : []),
  "",
  "[/Script/Engine.Engine]",
  ...["Old", "Older"].slice(0, redirects).map(n => `+ActiveGameNameRedirects=(OldGameName=\"/Script/${n}Game\",NewGameName=\"/Script/Game\")`),
  "",
  "[/Script/WindowsTargetPlatform.WindowsTargetSettings]",
  ...(rhi ? ["DefaultGraphicsRHI=DefaultGraphicsRHI_DX12"] : []),
  "",
].join("\r\n"));
await add("Config/DefaultEngine.ini", "unreal-config-diff", engineIni("Menu", true, false, 1, " "), engineIni("Arena", false, true, 2, "  "));
const uasset = uassetOutput();
await add("Content/Maps/Demo_Map.umap", "uasset-diff", Buffer.from(level(false).bytes), Buffer.from(level(true).bytes), uasset);
const cs = (n: number, changed: boolean) => Array.from({ length: n }, (_, i) => `    // line ${i + 1}${changed && i % 3 === 0 ? " (edited)" : ""}`).join("\n");
await add("Assets/Scripts/Player.cs", null, text(`class Player {\n${cs(6, false)}\n    float speed = 4f;\n}\n`), text(`class Player {\n${cs(6, false)}\n    float speed = 6f;\n    float jump = 2f;\n}\n`));
await add("Assets/Scripts/Spawner.cs", null, text(`class Spawner {\n${cs(80, false)}\n}\n`), text(`class Spawner {\n${cs(80, true)}\n}\n`));
finish();
// One file whose records are left out: the change view keeps the original rows and says why.
const withoutRecords = files.find(f => f.path === "Assets/Scenes/Level2.unity")!;
delete (withoutRecords.processing as { output?: HandlerOutput }).output!.records;

// ── scenario 2: a noisy Unreal revision (UI improvement 1) ──
// Unreal's per-machine Saved/ and cache folders change beside one level edit, a project config
// edit (source), code, and an added and a removed asset.
begin("e".repeat(64), "1".repeat(64), 8, "Synthetic noisy Unreal revision");
await add("Content/Maps/Demo_Map.umap", "uasset-diff", Buffer.from(level(false).bytes), Buffer.from(level(true).bytes), uassetOutput());
await add("Config/DefaultEngine.ini", "unreal-config-diff", engineIni("Menu", true, false, 1, " "), engineIni("Arena", true, false, 1, " "));
addSide("Content/Blueprints/BP_Enemy.uasset", "added", text("synthetic package bytes"));
addSide("Content/Legacy/OldCrate.uasset", "removed", text("synthetic package bytes"));
const perUser = (v: boolean) => text(["[/Script/UnrealEd.EditorPerProjectUserSettings]", ...Array.from({ length: 1200 }, (_, i) => `bSetting${i}=${v ? "True" : "False"}`), ""].join("\r\n"));
await add("Saved/Config/WindowsEditor/EditorPerProjectUserSettings.ini", "unreal-config-diff", perUser(false), perUser(true));
await add("Saved/Logs/Demo.log", null, text("LogInit: started\n"), text("LogInit: started\nLogInit: synthetic line\n"));
await add("Intermediate/CachedAssetRegistry.bin", null, text("\u0000cache 1"), text("\u0000cache 2"));
await add("DerivedDataCache/Synthetic.udd", null, text("\u0000ddc 1"), text("\u0000ddc 2"));
await add("Source/Demo/DemoGameMode.cpp", null, text("int Lives = 3;\n"), text("int Lives = 5;\n"));
finish();

// ── scenario 3: an incomplete Unity revision with project settings (UI improvement 1) ──
// A scene whose new version repeats one document (a bad merge: duplicate identity), a prefab that
// no longer parses, a scene over the size limit; Unity's Library and UserSettings change beside
// ProjectSettings and Packages, which are source.
begin("b".repeat(64), "2".repeat(64), 9, "Synthetic incomplete Unity revision");
const mainAfter = Buffer.from(unity("04-props", "Main.unity")).toString("utf8");
const dupDoc = mainAfter.slice(mainAfter.indexOf("--- !u!65 &240908507"), mainAfter.indexOf("--- !u!4 &240908508"));
await add("Assets/Scenes/Main.unity", "unity-diff", unity("03-reparent", "Main.unity"), text(mainAfter + dupDoc));
await add("Assets/Prefabs/Crate.prefab", "unity-diff", unity("04-props", "Crate.prefab"), text("%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!1 &1\nGameObject:\n  m_Name: [\n"));
addCoded("Assets/Scenes/Huge.unity", "error", "size_limit", text("synthetic"), text("synthetic, larger"));
await add("Assets/Materials/Red.mat", "unity-diff", unity("03-reparent", "Red.mat"), unity("04-props", "Red.mat"));
await add("ProjectSettings/ProjectVersion.txt", null, text("m_EditorVersion: 6000.3.18f1\n"), text("m_EditorVersion: 6000.3.19f1\n"));
await add("Packages/manifest.json", null, text('{ "dependencies": { "com.unity.inputsystem": "1.11.0" } }\n'), text('{ "dependencies": { "com.unity.inputsystem": "1.12.0" } }\n'));
await add("Library/ArtifactDB", null, text("\u0000artifacts 1"), text("\u0000artifacts 2"));
await add("UserSettings/EditorUserSettings.asset", null, text("RecentlyUsedSceneGuid-0: a\n"), text("RecentlyUsedSceneGuid-0: b\n"));
finish();

// ── scenario 4: a Godot revision whose gameplay scene sorts last (UI improvement 1) ──
// The editor cache (.godot/), scripts, project settings, an export preset and an icon with its
// .import sidecar change first in path order. Library/ and Saved/ here are the game's own folders
// (no Unity or Unreal project in sight), so they stay source.
begin("a".repeat(64), "3".repeat(64), 10, "Synthetic Godot revision with the scene last");
await add(".godot/uid_cache.bin", null, text("\u0000uids 1"), text("\u0000uids 2"));
await add(".godot/editor/filesystem_cache10", null, text("res://a 1\n"), text("res://a 2\n"));
await add(".godot/imported/icon.svg-1234.ctex", null, text("\u0000tex 1"), text("\u0000tex 2"));
await add("Library/inventory.gd", null, text("var slots = 8\n"), text("var slots = 10\n"));
const slot = (n: number) => text(`[gd_resource type="Resource" format=3]\n\n[resource]\nscore = ${n}\n`);
await add("Saved/default_slot.tres", "godot-diff", slot(1), slot(2));
await add("export_presets.cfg", null, text('[preset.0]\nname="Linux"\n'), text('[preset.0]\nname="Linux/X11"\n'));
await add("icon.svg", null, text("<svg/>\n"), text("<svg></svg>\n"));
await add("icon.svg.import", null, text("[remap]\nimporter=\"texture\"\n"), text("[remap]\nimporter=\"texture\"\n[params]\ncompress/mode=0\n"));
await add("project.godot", "godot-diff", project("46-autoload"), edit(project("46-autoload"), 'config/description="Fixture project"', 'config/description="Synthetic arena build"'));
for (const name of ["camera", "enemy", "hud", "menu", "music", "pickup", "player", "save"]) await add(`scripts/${name}.gd`, null, text(`# ${name}\nvar v = 1\n`), text(`# ${name}\nvar v = 2\n`));
await add("zone/zz_arena.tscn", "godot-diff", godot("main-04-reorder.tscn"), godot("main-05-props-signal.tscn"));
finish();

// -- scenario 5: a sidecar outside the report (PR #61 review, F3) --
// Red.mat has a change; its .meta sidecar is a changed path the report has no entry for, so the
// summary lists it under coverage. With "With semantic changes" on, following that link must show it.
begin("9".repeat(64), "4".repeat(64), 11, "Synthetic sidecar outside the report");
await add("Assets/Materials/Red.mat", "unity-diff", unity("03-reparent", "Red.mat"), unity("04-props", "Red.mat"));
const redMeta = unity("04-props", "Red.mat.meta");
blobs.set(`${BASE_NOW}:Assets/Materials/Red.mat.meta`, Buffer.from(redMeta));
blobs.set(`${REV_NOW}:Assets/Materials/Red.mat.meta`, Buffer.from(edit(redMeta, /\n$/, "\n  userData: synthetic\n")));
await add("Assets/Scripts/Player.cs", null, text("class Player { float speed = 4f; }\n"), text("class Player { float speed = 6f; }\n"));
finish();
scenarios[scenarios.length - 1]!.detailsOnly = ["Assets/Materials/Red.mat.meta"];

// -- scenario 6: a noisy Godot revision of about 400 files (PR #64) --
// Hundreds of scenes lose their signal connections (the churn replay finding 4.3 describes), texture
// .import sidecars and the editor cache change with them, and one script is the edit to find.
begin("8".repeat(64), "5".repeat(64), 12, "Synthetic noisy Godot revision");
const room = (i: number, connected: boolean) => text([
  `[gd_scene format=3 uid="uid://room${i}"]`, "",
  '[node name="Room" type="Node2D"]', "",
  '[node name="Door" type="Area2D" parent="."]', "",
  '[node name="Lever" type="Area2D" parent="."]', "",
  ...(connected ? [
    '[connection signal="body_entered" from="Door" to="." method="_on_door_body_entered"]',
    '[connection signal="body_exited" from="Door" to="." method="_on_door_body_exited"]',
    '[connection signal="input_event" from="Lever" to="." method="_on_lever_input_event"]', "",
  ] : []),
].join("\n"));
for (let i = 0; i < 240; i++) await add(`levels/room_${String(i).padStart(3, "0")}.tscn`, "godot-diff", room(i, true), room(i, false));
for (let i = 0; i < 120; i++) {
  const imp = (mode: number) => text(`[remap]\nimporter="texture"\ntype="CompressedTexture2D"\n\n[params]\ncompress/mode=${mode}\n`);
  await add(`art/tiles/tile_${String(i).padStart(3, "0")}.png.import`, null, imp(0), imp(2));
}
for (let i = 0; i < 30; i++) await add(`.godot/imported/tile_${String(i).padStart(3, "0")}.png-${i}.ctex`, null, text(`\u0000tex ${i} 1`), text(`\u0000tex ${i} 2`));
await add(".godot/editor/filesystem_cache10", null, text("res://a 1\n"), text("res://a 2\n"));
addRelocated("ui/menu.tscn", "scenes/old/menu.tscn", "moved", godot("main-01.tscn"));
await add("levels/broken_room.tscn", "godot-diff", room(900, true), text('[gd_scene format=3]\n\n[node name="Room" type="Node2D"\n'));
addCoded("levels/huge_world.tscn", "error", "size_limit", text("synthetic"), text("synthetic, larger"), "godot-diff");
// R63-1: no line's text changes in these two.
await add("addons/dialogue/parser.gd", null, text("extends Node\r\nvar lines = []\r\n"), text("extends Node\nvar lines = []\n"));
await add("addons/dialogue/strings.csv", null, text("key,en\nhello,Hello\n"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), text("key,en\nhello,Hello\n")]));
await add("scripts/enemy_ai.gd", null, text("extends CharacterBody2D\nvar speed = 80\nvar sight = 200\n"), text("extends CharacterBody2D\nvar speed = 120\nvar sight = 200\nvar chase = true\n"));
finish();

const reportFor = (sc: Scenario) => {
  const worker: CommitReport = {
    schema: "lorehub.commit-report/v1",
    source: { system: "lore", client: "smoke", access: "bare clone", server: SERVERS[0]!.url },
    repository: { id: ID, name: "smoke", defaultBranch: "main", url: `${SERVERS[0]!.url}/smoke` },
    revision: { id: sc.rev, number: sc.number, parents: [sc.base], base: sc.base },
    status: sc.files.some(f => f.processing.status !== "skipped" && !(f.processing.status === "diffed" && f.processing.output?.status === "ok") && f.processing.code !== "no_handler") ? "partial" : "ok",
    files: sc.files, warnings: [],
  } as CommitReport;
  const key = { server: serverKey(SERVERS[0]!.url), repositoryId: ID, revision: sc.rev, processorVersion: PROCESSOR_VERSION };
  const e1: StoredReport = {
    schema: STORED_REPORT_SCHEMA, key, generation: GENERATION,
    processor: { version: PROCESSOR_VERSION, handlers: ["unity-diff", "godot-diff", "uasset-diff", "unreal-config-diff"], client: "smoke" },
    limits: { maxHandledFiles: 500, maxFileBytes: 67108864, timeoutMs: 600000, heapMiB: 1024 },
    generatedAt: Date.now(), durationMs: 0,
    report: storedCommitReport(worker),
  } as StoredReport;
  const outcome = attachRecords(e1, worker, 16 * 1024 * 1024, []);
  if (outcome.kind !== "records") throw new Error(`no records stored: ${outcome.reason}`);
  return { key, outcome };
};
const built = scenarios.map(sc => ({ sc, ...reportFor(sc) }));

const dir = mkdtempSync(join(tmpdir(), "lorehub-change-view-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));
const reportsDir = join(dir, "store");
const store = ReportStore.open(reportsDir, { create: true });
for (const b of built) publishReport(store, b.key, GENERATION, b.outcome.bytes, { replace: true });

// ── fake Lore browser ──────────────────────────────────────────────────────

const authored = Math.floor(Date.UTC(2026, 10, 3, 13, 5) / 1000);
const details = new Map(scenarios.map((sc, i) => [sc.rev, {
  revision: sc.rev, number: sc.number, parents: [sc.base], message: sc.message, timestamp: Date.now() - i * 60_000,
  author: "Sam Example", committer: "Release Bot",
  gitDates: { authored: { seconds: authored, offset: "+0100" }, committed: { seconds: authored + 3600, offset: "+0000" } },
  repositoryId: ID, base: sc.base, changes: [...sc.files.map(f => f.path), ...(sc.detailsOnly ?? [])].sort().map(path => {
    const f = sc.files.find(x => x.path === path);
    return { path, kind: f?.kind ?? "modified" as const, contentChanged: f?.contentChanged ?? true, ...(f?.previousPath !== undefined && { previousPath: f.previousPath }) };
  }), warnings: [], incomplete: false,
}]));
// The API maps only BrowseError codes to statuses; any other error is an unexpected 500 (PR #62:
// the Code tab failed that way). The real browser's own errors, nothing looser.
const notFound = () => new BrowseError("path_not_found", "path not found in this revision");

/**
 * A folder of the fake repository: the files the rig holds at that revision (each scenario's
 * sides), never a full project. Same answers as the real browser: a missing path is
 * path_not_found, a file is not_a_directory.
 */
function fakeTree(rev: string, path: string): TreeListing {
  const prefix = path === "" ? "" : `${path}/`;
  const files = [...blobs.keys()].filter(k => k.startsWith(`${rev}:`)).map(k => k.slice(rev.length + 1));
  if (path !== "" && files.includes(path)) throw new BrowseError("not_a_directory", "path is not a directory");
  const entries = new Map<string, TreeListing["entries"][number]>();
  for (const f of files) {
    if (!f.startsWith(prefix)) continue;
    const rest = f.slice(prefix.length);
    const slash = rest.indexOf("/");
    const name = slash < 0 ? rest : rest.slice(0, slash);
    const full = prefix + name;
    if (slash < 0) entries.set(name, { name, path: full, kind: "file", size: blobs.get(`${rev}:${f}`)!.length, contentId: createHash("sha256").update(blobs.get(`${rev}:${f}`)!).digest("hex") });
    else if (!entries.has(name)) entries.set(name, { name, path: full, kind: "directory", size: 0, contentId: createHash("sha256").update(full).digest("hex") });
  }
  if (path !== "" && entries.size === 0) throw notFound();
  return { repositoryId: ID, revision: rev, path, entries: [...entries.values()].sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1)) };
}
const browser = {
  stats: () => ({ running: 0, queued: 0, timedOutStillRunning: 0 }),
  repositories: async (server: string) => [{ server, name: "smoke", id: ID }],
  repository: async (server: string) => ({ server, name: "smoke", id: ID, description: "", defaultBranch: "main", createdAt: null }),
  branches: async () => ({ repositoryId: ID, branches: [{ name: "main", id: "1", latestRevision: REV, createdAt: null, isDefault: true }] }),
  resolveBranch: async () => ({ repositoryId: ID, branch: "main", revision: REV }),
  history: async () => ({ repositoryId: ID, anchor: REV, revisions: [...details.values()], nextCursor: null }),
  // The rig's revisions are separate examples, not one history: every one that changed the path.
  fileHistory: async (_s: string, _n: string, rev: string, path: string) => {
    const entries = [...details.values()].flatMap(d => d.changes.filter(c => c.path === path).map(c => ({ revision: d, path: c.path, kind: c.kind })));
    if (entries.length === 0) throw notFound();
    return { repositoryId: ID, revision: rev, path, pathKind: "file" as const, entries, next: null, end: "unknown" as const };
  },
  revision: async (_s: string, _n: string, rev: string) => { const d = details.get(rev); if (!d) throw notFound(); return d; },
  tree: async (_s: string, _n: string, rev: string, path: string) => fakeTree(rev, path),
  blob: async (_s: string, _n: string, rev: string, path: string) => {
    const bytes = blobs.get(`${rev}:${path}`);
    if (!bytes) throw notFound();
    return { repositoryId: ID, size: bytes.length, bytes: new Uint8Array(bytes) };
  },
} as unknown as RepositoryBrowser;

const access = new Access({ mode: "development" }, { serverKeys: new Map(), store: () => { throw new Error("development access reads no store"); } });
const reports = new ReportService({ repositories: s => browser.repositories(s), servers: SERVERS, reportsDir, log: () => {} });
const web = loadWebApp(resolve("apps/web/dist"));
const app = buildServer({ access, browser, servers: SERVERS, port: PORT, reports, web });
await app.listen({ host: "127.0.0.1", port: PORT });
const origin = `http://127.0.0.1:${PORT}`;
// /history follows the default branch; /history/<rev> takes a full revision hash, never a branch name.
console.log(JSON.stringify({ origin, history: `${origin}/local/smoke/history`, code: `${origin}/local/smoke`, revisions: built.map(b => ({ message: b.sc.message, url: `${origin}/local/smoke/revision/${b.sc.rev}`, files: b.outcome.files })) }));
