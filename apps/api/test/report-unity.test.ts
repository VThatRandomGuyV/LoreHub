// unity-diff through the report pipeline: the registered handler builds a commit report from
// editor-saved fixtures (Unity 6000.3.19f1), the report is stored as the generator stores it, and
// the API projects it. Also the processor version 6 rule for older reports (docs/operations.md).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildCommitReport, type CommitReport, type FileChange, type FileHandler } from "@lorehub/core";
import { godotHandler, acceptsPath as godotAccepts } from "@lorehub/godot-diff";
import { uassetHandler } from "@lorehub/uasset-diff";
import { acceptsPath, MAX_CHANGES, unityHandler } from "@lorehub/unity-diff";
import {
  COMPATIBLE_PROCESSOR_VERSIONS, HANDLED_SINCE_COMPATIBLE, PROCESSING_MESSAGES, PROCESSOR_VERSION, UNITY_ANIMATION_PATH, handlerErrorSummary, servableAsCurrent,
  validateStoredReport, type StoredReport,
} from "@lorehub/report-store";
import { HANDLERS, reportHandlers } from "../../cli/src/report/handlers.ts";
import { BASE, ID, KEY, REV, available, envelope, outcome, setup } from "./report-fixtures.ts";

const unity = (name: string) => readFileSync(fileURLToPath(new URL(`../../../packages/unity-diff/test/fixtures/unity-6000.3.19f1/${name}`, import.meta.url)));
const godot = (name: string) => readFileSync(fileURLToPath(new URL(`../../../packages/godot-diff/test/fixtures/${name}`, import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);
const latin1 = (b: Uint8Array) => Buffer.from(b).toString("latin1");

/** A modified file whose two sides are the given bytes. */
function modified(path: string, before: Uint8Array, after: Uint8Array): FileChange {
  const side = (bytes: Uint8Array) => ({ path, read: async () => bytes, size: async () => bytes.length });
  return { path, kind: "modified", contentChanged: true, before: side(before), after: side(after) };
}

/** The report as the generator stores it: fixed messages by outcome code (apps/cli sanitize.ts). */
function stored(report: CommitReport): StoredReport {
  const files = report.files.map(f => {
    const p = f.processing;
    if (p.code === undefined) return f;
    const output = p.code === "handler_error" && p.output ? { ...p.output, summary: [handlerErrorSummary(p.handler)], warnings: [] } : p.output;
    return { ...f, processing: { ...p, reason: PROCESSING_MESSAGES[p.code], ...(output && { output }) } };
  });
  return envelope(files, { processor: { version: PROCESSOR_VERSION, handlers: HANDLERS.map(h => h.id), client: "@lore-vcs/sdk 0.15.0" } });
}

const build = (changes: FileChange[], handlers: FileHandler[] = HANDLERS) => buildCommitReport({
  source: { system: "lore", client: "@lore-vcs/sdk 0.15.0", access: "bare clone" },
  repository: { id: ID, name: "game" },
  revision: { id: REV, number: 2, parents: [BASE], base: BASE },
  warnings: [],
  changes,
}, handlers);

/** The mixed revision of the first test: every Unity outcome beside Unreal and Godot files. */
function changes(): FileChange[] {
  const scene = unity("04-props/Main.unity");
  // Two documents share one fileID (the after side): a derived copy of an editor scene.
  const duplicate = text(latin1(scene).replace("--- !u!1 &1382683141", "--- !u!1 &240908505"));
  // A flow mapping with a repeated colon: the reader stops with a fixed message.
  const malformed = text(latin1(scene).replace("m_LocalScale: {x: 1, y: 1, z: 1}", "m_LocalScale: {x: 1,, y: 1}"));
  const legacy = text("%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!1001 &100100000\nPrefab:\n  m_ObjectHideFlags: 1\n");
  return [
    modified("Assets/Data.asset", unity("03-reparent/Data.asset"), unity("04-props/Data.asset")),
    modified("Assets/Duplicate.unity", scene, duplicate),
    modified("Assets/Legacy.prefab", legacy, legacy.subarray(0, legacy.length - 1)),
    modified("Assets/Main.unity", unity("03-reparent/Main.unity"), scene),
    modified("Assets/Main.unity.meta", unity("03-reparent/Main.unity.meta"), text("fileFormatVersion: 2\nguid: 0\n")),
    modified("Assets/Malformed.unity", scene, malformed),
    modified("Assets/Red.mat", unity("03-reparent/Red.mat"), unity("04-props/Red.mat")),
    modified("Assets/Same.prefab", unity("04-props/Crate.prefab"), unity("04-props/Crate.prefab")),
    modified("Assets/Texture.asset", text("\x00\x01binary"), text("\x00\x02binary")),
    modified("Assets/Variant.prefab", unity("09-variant/CrateVariant.prefab"), unity("10-variant-edit/CrateVariant.prefab")),
    modified("Assets/Walk.overrideController", text("%YAML 1.1\n"), text("%YAML 1.1\n\n")),
    modified("levels/main.tscn", godot("godot-4.6.3/main-04-reorder.tscn"), godot("godot-4.6.3/main-05-props-signal.tscn")),
  ];
}

describe("unity-diff in commit reports", () => {
  test("the handler is registered, and reports show changed, identical, partial, unsupported and failed files truthfully", async t => {
    assert.deepEqual(HANDLERS.map(h => h.id), ["uasset-diff", "godot-diff", "unity-diff", "unreal-config-diff"]);
    const report = await build(changes());
    const envelopeValue = stored(report);
    const checked = validateStoredReport(envelopeValue, KEY); // what the generator requires before publishing
    assert.ok(checked.ok, JSON.stringify(checked));

    const { lookup, publish } = setup(t);
    await publish(envelopeValue);
    const found = available(await lookup());
    const byPath = new Map(found.files.map(f => [f.path, f]));
    const semantic = (path: string) => byPath.get(path)!.semantic!;
    const outcomeOf = (path: string) => [byPath.get(path)!.processing, byPath.get(path)!.code];

    const scene = semantic("Assets/Main.unity");
    assert.deepEqual([scene.status, scene.eventCount, scene.eventsShown, scene.identical, scene.assetClass, scene.events], ["ok", 2, 2, false, "Scene", []]);
    assert.deepEqual(scene.summary, [
      "Player/BoxCollider: m_Size {x: 1, y: 1, z: 1} → {x: 2, y: 1, z: 1}",
      "Player/Transform: m_LocalPosition {x: 0, y: 0, z: 0} → {x: 1, y: 2, z: 3}",
    ]);

    const variant = semantic("Assets/Variant.prefab");
    assert.deepEqual([variant.status, variant.eventCount, variant.assetClass], ["ok", 10, "Prefab variant"]);
    assert.ok(variant.summary.includes("&4971807602309760853[549410728460453990]/Rigidbody: added (Rigidbody)"), variant.summary.join("\n"));

    const material = semantic("Assets/Red.mat");
    assert.deepEqual([material.eventCount, material.assetClass, material.summary[0]], [1, "Material", "Material Red: m_SavedProperties.m_Colors._Color {r: 1, g: 0, b: 0, a: 1} → {r: 0, g: 1, b: 0, a: 1}"]);
    assert.deepEqual([semantic("Assets/Data.asset").eventCount, semantic("Assets/Data.asset").assetClass], [2, "MonoBehaviour LoreHubY1Data"]);
    assert.deepEqual([semantic("Assets/Same.prefab").eventCount, semantic("Assets/Same.prefab").identical, semantic("Assets/Same.prefab").status], [0, true, "ok"]);

    const duplicate = semantic("Assets/Duplicate.unity");
    assert.deepEqual([duplicate.status, duplicate.identical], ["partial", false]);
    assert.match(duplicate.summary.at(-1)!, /^Partial comparison: .*fileID/);

    assert.deepEqual(outcomeOf("Assets/Malformed.unity"), ["error", "handler_error"]);
    assert.deepEqual(semantic("Assets/Malformed.unity").summary, [handlerErrorSummary("unity-diff")], "the reader's text is not stored");
    assert.deepEqual(outcomeOf("Assets/Texture.asset"), ["unsupported", "handler_unsupported"], "binary serialization");
    assert.deepEqual(outcomeOf("Assets/Legacy.prefab"), ["unsupported", "handler_unsupported"], "the pre-2018.3 prefab format");
    assert.deepEqual(outcomeOf("Assets/Main.unity.meta"), ["unsupported", "no_handler"], ".meta files keep their text diff");
    assert.deepEqual(outcomeOf("Assets/Walk.overrideController"), ["unsupported", "no_handler"], "override controllers are out of scope (clips and controllers: report-unity-animation.test.ts)");

    const godotScene = semantic("levels/main.tscn");
    assert.deepEqual([godotScene.status, godotScene.eventCount, godotScene.assetClass], ["ok", 6, "PackedScene"], "Godot files are unchanged");

    assert.equal(found.status, "partial");
    assert.deepEqual(found.coverage, { diffed: 6, partial: 1, skipped: 0, unsupported: 4, error: 1, limited: 0 });
  });

  test("the worker's handlers without graph views compare Unity files the same way", async () => {
    const off = reportHandlers(false);
    assert.deepEqual(off.map(h => h.id), HANDLERS.map(h => h.id));
    assert.ok(off.includes(unityHandler));
    assert.deepEqual(stored(await build(changes(), off)).report, stored(await build(changes())).report);
  });

  test("changes the differ found beyond its limit reach the page as eventsNotStored", async t => {
    const head = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";
    const docs = (v: number) => head + Array.from({ length: MAX_CHANGES + 7 }, (_, i) => `--- !u!114 &${i + 1}\nMonoBehaviour:\n  m_Name: D${i}\n  v: ${v}\n`).join("");
    const envelopeValue = stored(await build([modified("Assets/Big.asset", text(docs(0)), text(docs(1)))]));
    assert.ok(validateStoredReport(envelopeValue, KEY).ok);
    const { lookup, publish } = setup(t);
    await publish(envelopeValue);
    const semantic = available(await lookup()).files[0]!.semantic!;
    assert.deepEqual([semantic.status, semantic.eventCount, semantic.eventsNotStored], ["partial", MAX_CHANGES, 7]);
  });

  test("the store's list of newly handled paths matches the Godot and Unity handlers", () => {
    const paths = ["a.unity", "b/c.PREFAB", "d.asset", "e.mat", "a.tscn", "b.TRES", "project.godot", "g/project.godot", "a.unity.meta", "a.anim", "a.controller", "a.overrideController", "a.uasset", "a.umap", "a.scn", "a.cs", "a.assets"];
    for (const path of paths) {
      // .anim / .controller since version 10 (UNITY_ANIMATION_PATH); the rest since versions 4, 5 and 8.
      assert.equal(HANDLED_SINCE_COMPATIBLE.test(path) || UNITY_ANIMATION_PATH.test(path), acceptsPath(path) || godotAccepts(path), path);
      assert.equal(unityHandler.accepts(path), acceptsPath(path), path);
    }
    // No two handlers take one path, so registering unity-diff changed no other file's handler.
    for (const path of paths) assert.ok([uassetHandler, godotHandler, unityHandler].filter(h => h.accepts(path)).length <= 1, path);
  });
});

describe("processor versions 6, 7 and 8: older reports", () => {
  test("versions 5, 4, 3 and 2 are served unless they left a file a newer handler now compares", async t => {
    assert.equal(PROCESSOR_VERSION, "15");
    assert.deepEqual(COMPATIBLE_PROCESSOR_VERSIONS, ["14", "13", "12", "11", "10", "9", "8", "7", "6", "5", "4", "3", "2"]);
    const sorted = (files: ReturnType<typeof outcome>[]) => files.sort((a, b) => (a.path < b.path ? -1 : 1)); // stored reports list files in path order
    const unreal = [outcome("Content/BP.uasset", "unchanged"), outcome("scripts/main.gd", "no_handler")];

    for (const version of ["5", "4", "3", "2"]) {
      const { lookup, publish } = setup(t);
      const key = { ...KEY, processorVersion: version };
      await publish(envelope(unreal, { key }), key);
      assert.equal(available(await lookup()).files.length, 2, `an Unreal-only version ${version} report is still served`);

      await publish(envelope(sorted([...unreal, outcome("Assets/Main.unity", "no_handler")]), { key, generation: "2".repeat(32) }), key);
      assert.deepEqual(await lookup(), { state: "missing", repositoryId: ID, revision: REV, otherProcessorVersions: [version] }, `version ${version}: a Unity file it did not compare`);

      // A Unity file that no version compared (added) leaves the report what version 6 says.
      await publish(envelope(sorted([...unreal, outcome("Assets/Red.mat", "added"), outcome("Assets/Main.unity.meta", "no_handler")]), { key, generation: "3".repeat(32) }), key);
      assert.equal(available(await lookup()).files.length, 4, `version ${version}: added Unity files and .meta files`);
    }
  });

  test("a version-4 report with compared Godot files is served; one with an uncompared Unity file is not", () => {
    const godotFile = { path: "levels/main.tscn", processing: {} }; // diffed: no outcome code
    assert.equal(servableAsCurrent({ files: [godotFile] }, "4"), true);
    for (const path of ["a.unity", "a.prefab", "a.asset", "a.mat"]) {
      assert.equal(servableAsCurrent({ files: [godotFile, { path, processing: { code: "no_handler" } }] }, "4"), false, path);
    }
    assert.equal(servableAsCurrent({ files: [{ path: "a.prefab.meta", processing: { code: "no_handler" } }] }, "4"), true);
  });

  test("a version-5 report is not served where version 6 compares differently (G1.5 PR 1), from stored fields only", () => {
    // One MonoBehaviour document on each side: version 10 excludes an animation object (R60-1), so
    // these exercise the version-6 rules alone.
    const one = { class: "MonoBehaviour Data", documents: 1 };
    const out = (status: string, changes: object[]) => ({ status, summary: [], warnings: [], result: { identical: false, changes, before: one, after: one } });
    const unityError = { path: "a.asset", processing: { code: "handler_error", handler: "unity-diff" } };
    const unityPartialNone = { path: "b.asset", processing: { handler: "unity-diff", output: out("partial", []) } };
    const unityPartial = { path: "c.asset", processing: { handler: "unity-diff", output: out("partial", [{ text: "x" }]) } };
    const unityOk = { path: "d.asset", processing: { handler: "unity-diff", output: out("ok", []) } };
    const tiles = { path: "l.tscn", processing: { handler: "godot-diff", output: out("ok", [{ field: "position", text: "x" }, { field: "tile_map_data", text: "y" }]) } };
    const godotOk = { path: "l.tscn", processing: { handler: "godot-diff", output: out("ok", [{ field: "position", text: "x" }]) } };
    const godotOmitted = { path: "l.tscn", processing: { handler: "godot-diff", output: { ...out("partial", [{ field: "position", text: "x" }]), result: { identical: false, changes: [{ field: "position", text: "x" }], omittedChanges: 3 } } } };
    const uasset = { path: "a.uasset", processing: { code: "handler_error", handler: "uasset-diff" } };
    for (const f of [unityError, unityPartialNone, tiles, godotOmitted]) assert.equal(servableAsCurrent({ files: [godotOk, f] }, "5"), false, f.path);
    // F167: a version-5 file with a flow or indented nested sequence compared whole is still what
    // version 6 gives (packages/unity-diff/test/g15-parser.test.ts, "F167"), so it stays servable;
    // a file with the compact form failed in version 5 and is excluded above as handler_error.
    const unityNestedWhole = { path: "a.asset", processing: { handler: "unity-diff", output: out("ok", [{ op: "changed", kind: "property", field: "v", text: "x" }]) } };
    for (const f of [unityOk, unityNestedWhole, godotOk, uasset]) assert.equal(servableAsCurrent({ files: [f] }, "5"), true, f.path);
    // Version 7 only adds limitations and records: a version-6 report with those same files is
    // what version 7 says (its records state is legacy), so it is served.
    for (const f of [tiles, godotOmitted]) assert.equal(servableAsCurrent({ files: [godotOk, f] }, "6"), true, f.path);
    // A partial Unity file without version 7's typed limitations does not say whether a stripped
    // MonoBehaviour made it partial, which version 13 compares (#78): not served.
    for (const version of ["5", "6"]) for (const f of [unityPartial, unityPartialNone]) assert.equal(servableAsCurrent({ files: [godotOk, f] }, version), false, `${f.path} ${version}`);
    // A failed unity-diff file stores no result, so nothing excludes an animation object that
    // version 10 compares differently (R60-1): not served, at any older version.
    assert.equal(servableAsCurrent({ files: [godotOk, unityError] }, "6"), false);
  });
});
