// PR #63: file types (lib/filetypes.ts) and the compact header's change summary (lib/headline.ts).
// Pure functions over made-up paths and reports in the API's shape: no DOM.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProjectedRecord, ReportFile } from "@lorehub/api-types";
import { CATEGORIES, classifyFile, extensionOf, type FileCategory } from "../src/lib/filetypes.ts";
import { changeCounts, semanticHeadline } from "../src/lib/headline.ts";
import { classifyChanges } from "../src/lib/generated.ts";
import { coded, diffed } from "./report-data.ts";

const cat = (path: string, evidence: Parameters<typeof classifyFile>[1] = null) => classifyFile(path, evidence).category;
const label = (path: string, evidence: Parameters<typeof classifyFile>[1] = null) => classifyFile(path, evidence).label;

// ---------------------------------------------------------------- classification

test("file types: each category from the path alone, before any report", () => {
  const cases: Array<[string, FileCategory, string]> = [
    ["Assets/Scenes/Main.unity", "scene", "Scene"],
    ["Content/Maps/Demo_Map.umap", "scene", "Level"],
    ["Game/main.tscn", "scene", "Scene"],
    ["Assets/Prefabs/Crate.prefab", "prefab", "Prefab"],
    ["Assets/Scripts/PlayerController.cs", "code", "Code"],
    ["scripts/player.gd", "code", "Code"],
    ["Source/Demo/DemoGameMode.cpp", "code", "Code"],
    ["Source/Demo/Demo.Build.cs", "code", "Code"],
    ["Assets/Animations/Run.anim", "animation", "Animation"],
    ["Assets/Animations/Player.controller", "animation", "Animator"],
    ["Assets/Animations/Enemy.overrideController", "animation", "Animator override"],
    ["Assets/Materials/Red.mat", "material", "Material"],
    ["shaders/water.gdshader", "material", "Shader"],
    ["Assets/Models/Tree.fbx", "model", "Model"],
    ["icon.svg", "image", "Image"],
    ["Assets/Textures/Grass.PNG", "image", "Image"],
    ["Audio/jump.wav", "audio", "Audio"],
    ["Config/DefaultEngine.ini", "config", "Config"],
    ["export_presets.cfg", "config", "Config"],
    [".gitignore", "config", "Config"],
    ["Demo.uproject", "config", "Project"],
    ["project.godot", "config", "Settings"],
    ["ProjectSettings/TagManager.asset", "config", "Settings"],
    ["ProjectSettings/ProjectVersion.txt", "config", "Settings"],
    ["Packages/manifest.json", "config", "Packages"],
    ["Saved/default_slot.tres", "data", "Resource"],
    ["Data/items.json", "data", "Data"],
    ["Assets/Scenes/Main.unity.meta", "metadata", "Metadata"],
    ["icon.svg.import", "metadata", "Metadata"],
    ["scripts/player.gd.uid", "metadata", "Metadata"],
    ["Assets/Settings/Weapons.asset", "unity", "Unity asset"],
    ["Content/Blueprints/BP_Enemy.uasset", "unreal", "Unreal asset"],
    ["README.md", "other", "Text"],
    ["Makefile", "other", "File"],
    ["Library/ArtifactDB", "other", "File"],
  ];
  for (const [path, category, l] of cases) assert.deepEqual([cat(path), label(path)], [category, l], path);
  // Every category has a name, in one order.
  assert.equal(new Set(CATEGORIES.map(c => c.category)).size, 14);
  assert.equal(extensionOf("a.tar.gz"), "gz");
  assert.equal(extensionOf("trailing."), "");
});

test("file types: names are never read for meaning; ambiguous containers stay generic", () => {
  // Naming prefixes and words say nothing.
  for (const path of ["Content/BP_Player.uasset", "Content/M_Rock.uasset", "Content/Maps/Level_01.uasset", "Content/Anim/Run_Anim.uasset", "Content/T_Grass.uasset"]) {
    assert.equal(cat(path), "unreal", path);
  }
  for (const path of ["Assets/PlayerAnimation.asset", "Assets/SceneData.asset", "Assets/Materials/RockMaterial.asset"]) assert.equal(cat(path), "unity", path);
  assert.equal(cat("Assets/Player.prefab.txt"), "other", "the last extension decides");
  // A Godot scene is a scene, whatever it holds.
  assert.equal(cat("ui/hud.tscn"), "scene");
});

test("file types: a matched report's exact asset class refines only Unreal packages and Godot resources", () => {
  const ue = (assetClass: string | null) => ({ handler: "uasset-diff", assetClass });
  assert.deepEqual(classifyFile("Content/BP_Enemy.uasset", ue("Blueprint")), { category: "prefab", label: "Blueprint", by: "asset-class" });
  assert.equal(label("Content/Rock.uasset", ue("MaterialInstanceConstant")), "Material instance");
  assert.equal(cat("Content/Rock.uasset", ue("StaticMesh")), "model");
  assert.equal(cat("Content/Jump.uasset", ue("SoundWave")), "audio");
  assert.equal(cat("Content/Items.uasset", ue("DataTable")), "data");
  // Unknown, generated, shortened or missing classes are no evidence.
  for (const c of ["BP_Enemy_C", "Blue…", "", null, "blueprint", "NiagaraSystem"]) assert.equal(cat("Content/BP_Enemy.uasset", ue(c)), "unreal", String(c));
  // Another handler's class, or a class on another extension, is not used.
  assert.equal(cat("Content/BP_Enemy.uasset", { handler: "godot-diff", assetClass: "Blueprint" }), "unreal");
  assert.equal(label("Content/Maps/A.umap", ue("Blueprint")), "Level", "the extension of a level is enough");
  // Unity .asset files are never refined: the class names only the first object (R60-1).
  assert.equal(cat("Assets/Walk.asset", { handler: "unity-diff", assetClass: "AnimationClip" }), "unity");
  // Godot resources by their declared type.
  const gd = (assetClass: string) => ({ handler: "godot-diff", assetClass });
  assert.equal(cat("player_frames.tres", gd("SpriteFrames")), "animation");
  assert.equal(cat("rock.tres", gd("StandardMaterial3D")), "material");
  assert.deepEqual([cat("save.tres", gd("Resource")), label("save.tres", gd("Resource"))], ["data", "Resource"]);
  // The handler names a type only when the extension says nothing.
  assert.equal(cat("Assets/Odd.thing", { handler: "unity-diff", assetClass: null }), "unity");
  assert.equal(cat("Config/Odd.thing", { handler: "unreal-config-diff", assetClass: "ConfigFile" }), "config");
  assert.equal(cat("Assets/Odd.thing", { handler: null, assetClass: null }), "other");
});

test("file types: independent of generated and local folders", () => {
  const paths = ["Demo.uproject", "Saved/Config/WindowsEditor/EditorPerProjectUserSettings.ini", "Intermediate/CachedAssetRegistry.bin", "Saved/Logs/Demo.log"];
  assert.deepEqual(classifyChanges(paths.map(path => ({ kind: "modified" as const, path }))).map(g => g?.kind ?? null), [null, "local", "generated", "local"]);
  assert.deepEqual(paths.map(p => cat(p)), ["config", "config", "other", "other"]);
});

// ---------------------------------------------------------------- header summary

const rec = (op: string, kind: string, ids: string[], field?: string[], extra: Partial<ProjectedRecord> = {}): ProjectedRecord =>
  ({ op, kind, section: ids.map(id => ({ id, label: id })), ...(field && { field }), ...extra });

/** An engine file whose every row has the given record. */
function engine(handler: string, records: ProjectedRecord[], s: Parameters<typeof diffed>[1] = {}): ReportFile {
  const summary = records.map((_, i) => `row ${i}`);
  return {
    ...diffed("f", { assetClass: null, summary, eventCount: records.length, eventsShown: records.length, records: { state: "stored", shown: records.length, items: records }, limitations: [], ...s }),
    handler,
  };
}

test("header: named counts of distinct identities, and every other row counted", () => {
  const scene = engine("godot-diff", [
    rec("added", "node", ["node:Boss"]), rec("added", "node", ["node:Boss/Hp"]), rec("added", "node", ["node:Boss/Sprite"]),
    rec("changed", "node", ["node:Player"], ["position"]), rec("changed", "node", ["node:Player"], ["scale"]),
    rec("changed", "sub_resource", ["sub:Shape_1"], ["size"]),
    rec("removed", "group", ["node:Player"], ["@groups"]), rec("changed", "connection", ["conn:x"], ["@flags"]),
  ]);
  assert.equal(semanticHeadline(scene), "3 nodes added, 3 properties changed, 2 other changes");

  // The same property changed twice counts once; the parts still account for both rows.
  const twice = engine("unity-diff", [rec("changed", "property", ["1", "2"], ["m_Size"]), rec("changed", "property", ["1", "2"], ["m_Size"]), rec("changed", "property", ["3"], ["m_Size"])]);
  assert.deepEqual(changeCounts(twice), { parts: [{ noun: "properties", op: "changed", n: 2 }], other: 0 });

  // Settings, singular and plural.
  const ini = engine("unreal-config-diff", [rec("changed", "setting", ["section:a"], ["X"]), rec("changed", "setting", ["section:a"], ["Y"]), rec("added", "setting", ["section:b"], ["Z"])]);
  assert.equal(semanticHeadline(ini), "1 setting added, 2 settings changed");

  // Unity curves; keyframe rows have no noun.
  const clip = engine("unity-diff", [rec("changed", "curve", ["7400000"], ["m_PositionCurves", "Body"]), rec("changed", "key", ["7400000"], ["m_PositionCurves", "Body", "1", "value"])]);
  assert.equal(semanticHeadline(clip), "1 curve changed, 1 other change");

  // Unreal objects need an object id chain; Blueprint rows are other changes.
  const level = engine("uasset-diff", [rec("added", "object", ["object:Map", "object:Map.Crate"]), rec("added", "variable", ["blueprint"])],
    { events: [{ op: "added", kind: "object", name: "Crate", graph: null, text: "t" }, { op: "added", kind: "variable", name: "Hp", graph: null, text: "t" }] });
  assert.equal(semanticHeadline(level), "1 object added, 1 other change");
});

test("header: an incomplete identity, a cut field or more than three kinds go to other changes", () => {
  const cut = engine("unity-diff", [
    rec("changed", "property", ["1"], ["m_A"]),
    rec("changed", "property", ["1"], ["m_B"], { fieldCut: true }),
    { op: "changed", kind: "property", section: [{ label: "no id" }], field: ["m_C"] },
    { op: "changed", kind: "property", section: [{ id: "2", label: "Cut…", cut: true }], field: ["m_D"] },
  ]);
  assert.equal(semanticHeadline(cut), "1 property changed, 3 other changes");

  const many = engine("godot-diff", [
    rec("added", "node", ["node:A"]), rec("removed", "node", ["node:B"]), rec("added", "setting", ["section:x"], ["k"]),
    rec("changed", "node", ["node:C"], ["p"]), rec("changed", "node", ["node:D"], ["p"]),
  ]);
  assert.equal(semanticHeadline(many), "1 node added, 1 node removed, 1 setting added, 2 other changes");

  // No countable row at all: the total.
  assert.equal(semanticHeadline(engine("unity-diff", [rec("removed", "override", ["1"], ["m_X"]), rec("changed", "override", ["1"], ["m_Y"])])), "2 changes");
});

test("header: missing or partial evidence falls back to the total, never to zero", () => {
  const rows = [rec("added", "node", ["node:A"]), rec("added", "node", ["node:B"])];
  // Incomplete comparison.
  const partial = engine("godot-diff", rows, { status: "partial", limitations: [{ code: "duplicate_identity", count: 1 }] });
  assert.equal(semanticHeadline(partial), "2 changes");
  // Generic only (unverified class) counts as complete.
  const generic = engine("godot-diff", rows, { status: "partial", limitations: [{ code: "unverified_class", count: 1 }] });
  assert.equal(semanticHeadline(generic), "2 nodes added");
  // Changes the stored report did not keep: the total found, never the named rows alone.
  assert.equal(semanticHeadline(engine("godot-diff", rows, { eventsNotStored: 5 })), "7 changes");
  // The response left rows out.
  assert.equal(semanticHeadline(engine("godot-diff", rows, { eventCount: 3 })), "3 changes");
  // Records missing, legacy, invalid or fewer than rows.
  for (const records of [undefined, { state: "legacy" as const, shown: 0, items: [] }, { state: "invalid" as const, shown: 0, items: [] }, { state: "stored" as const, shown: 1, items: rows.slice(0, 1) }]) {
    assert.equal(semanticHeadline(engine("godot-diff", rows, { records })), "2 changes", JSON.stringify(records?.state));
  }
  // Not compared, failed, no changes: no summary (the outcome label says it).
  assert.equal(semanticHeadline(coded("a.uasset", "size_limit")), null);
  assert.equal(semanticHeadline(coded("a.uasset", "handler_error")), null);
  assert.equal(semanticHeadline(coded("a.cs", "no_handler")), null);
  assert.equal(semanticHeadline(engine("godot-diff", [])), null);
});
