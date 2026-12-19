// Unity animation clips and animator controllers through the report pipeline (G1.5 PR 4c,
// processor version 10): unity-diff builds a commit report from editor-saved files, the report is
// stored as the generator stores it, its records pass the store's validation and the API projects
// it; and the rule for older reports that left such a file without a handler or compared an
// animation class whole.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCommitReport, type CommitReport, type FileChange } from "@lorehub/core";
import { unityHandler } from "@lorehub/unity-diff";
import {
  MAX_STORED_BYTES, PROCESSING_MESSAGES, PROCESSOR_VERSION, UNITY_ANIMATION_CLASSES, handlerErrorSummary, keyDirSegments, servableAsCurrent, validateRecords, validateStoredReport, type StoredReport,
} from "@lorehub/report-store";
import { HANDLERS } from "../../cli/src/report/handlers.ts";
import { attachRecords } from "../../cli/src/report/records-section.ts";
import { BASE, ID, KEY, REV, available, envelope, setup } from "./report-fixtures.ts";

const fixture = (step: string, file: string) => readFileSync(fileURLToPath(new URL(`../../../packages/unity-diff/test/fixtures/unity-6000.3.19f1-anim/${step}/${file}`, import.meta.url)));

function modified(path: string, before: Uint8Array, after: Uint8Array): FileChange {
  const side = (bytes: Uint8Array) => ({ path, read: async () => bytes, size: async () => bytes.length });
  return { path, kind: "modified", contentChanged: true, before: side(before), after: side(after) };
}

/** The report as the generator stores it: fixed messages by outcome code (apps/cli sanitize.ts). */
function stored(report: CommitReport, version = PROCESSOR_VERSION): StoredReport {
  const files = report.files.map(f => {
    const p = f.processing;
    if (p.code === undefined) return f;
    const output = p.code === "handler_error" && p.output ? { ...p.output, summary: [handlerErrorSummary(p.handler)], warnings: [] } : p.output;
    return { ...f, processing: { ...p, reason: PROCESSING_MESSAGES[p.code], ...(output && { output }) } };
  });
  return envelope(files, { key: { ...KEY, processorVersion: version }, processor: { version, handlers: HANDLERS.map(h => h.id), client: "@lore-vcs/sdk 0.15.0" } });
}

const commit = (changes: FileChange[]) => buildCommitReport({
  source: { system: "lore", client: "@lore-vcs/sdk 0.15.0", access: "bare clone" },
  repository: { id: ID, name: "game" },
  revision: { id: REV, number: 2, parents: [BASE], base: BASE },
  warnings: [],
  changes,
}, HANDLERS);

// A `.asset` whose main object is a MonoBehaviour, with the fixture clip as a subasset (R60-1).
const HEADER = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";
const behaviour = (speed: number) => `--- !u!114 &11400000
MonoBehaviour:
  m_ObjectHideFlags: 0
  m_CorrespondingSourceObject: {fileID: 0}
  m_PrefabInstance: {fileID: 0}
  m_PrefabAsset: {fileID: 0}
  m_GameObject: {fileID: 0}
  m_Enabled: 1
  m_EditorHideFlags: 0
  m_Script: {fileID: 11500000, guid: 0123456789abcdef0123456789abcdef, type: 3}
  m_Name: Data
  m_EditorClassIdentifier: Game::Data
  speed: ${speed}
`;
const clipDocs = (step: string) => fixture(step, "Walk.anim").toString("utf8").replace(/\r\n/g, "\n").replace(/^%YAML[^\n]*\n%TAG[^\n]*\n/, "");
const bytes = (text: string) => new Uint8Array(Buffer.from(text));

const STEPS = ["00-created", "02-key-value", "03-keys", "04-curves-added", "05-curve-removed", "06-events", "07-settings", "08-pptr-rotation",
  "09-parameters", "10-state-edit", "11-states-added-removed", "12-transition-edit", "13-transitions", "14-default-layer", "15-blendtree-substate", "16-threshold-position"];

describe("Unity animation clips and animator controllers (processor version 10, G1.5 PR 4c)", () => {
  test("compared by unity-diff, stored as semantic files, projected, and every pair's records validate", async t => {
    const report = await commit([
      modified("Assets/Walk.anim", fixture("01-resave", "Walk.anim"), fixture("02-key-value", "Walk.anim")),
      modified("Assets/Player.controller", fixture("08-pptr-rotation", "Player.controller"), fixture("09-parameters", "Player.controller")),
    ]);
    const value = stored(report);
    assert.ok(validateStoredReport(value, KEY).ok);
    const { lookup, publish } = setup(t);
    await publish(value);
    const found = available(await lookup());
    const clip = found.files.find(f => f.path === "Assets/Walk.anim")!;
    assert.equal(clip.handler, "unity-diff");
    assert.deepEqual([clip.semantic!.status, clip.semantic!.eventCount, clip.semantic!.assetClass], ["ok", 2, "AnimationClip"]);
    assert.equal(clip.semantic!.summary[0], "AnimationClip Walk: m_FloatCurves Body/Sprite m_Color.a (classID 212) key at 0.5 value 0.5 → 0.25");
    const controller = found.files.find(f => f.path === "Assets/Player.controller")!;
    assert.deepEqual([controller.semantic!.status, controller.semantic!.eventCount, controller.semantic!.assetClass], ["ok", 3, "AnimatorController"]);

    for (const file of ["Walk.anim", "Player.controller"]) {
      for (let i = 1; i < STEPS.length; i++) {
        const out = await unityHandler.diff(fixture(STEPS[i - 1]!, file), fixture(STEPS[i]!, file), `Assets/${file}`);
        assert.ok(validateRecords(out.records, { handler: "unity-diff", output: { status: out.status, summary: out.summary, result: out.result } }), `${file} ${STEPS[i]}`);
      }
    }
  });

  test("an older report is served unless it left a clip or controller without a handler, or compared one whole", () => {
    const diffed = { path: "Content/BP.uasset", processing: {} };
    const file = (path: string, code: string) => ({ path, processing: { code } });
    const unity = (cls: string, documents = 1, path = "Assets/A.asset", after: object | null = { class: cls, documents }) =>
      ({ path, processing: { handler: "unity-diff", output: { status: "ok", summary: [], warnings: [], result: { identical: false, changes: [], before: { class: cls, documents }, after } } } });
    for (const version of ["9", "8", "7", "6", "5", "4", "3", "2"]) {
      assert.equal(servableAsCurrent({ files: [diffed] }, version), true, version);
      for (const path of ["Assets/Walk.anim", "Assets/Player.CONTROLLER"]) assert.equal(servableAsCurrent({ files: [diffed, file(path, "no_handler")] }, version), false, `${version} ${path}`);
      // Added, removed, or a format version 10 does not take: the report is what version 10 says.
      assert.equal(servableAsCurrent({ files: [diffed, file("Assets/Walk.anim", "added")] }, version), true, version);
      assert.equal(servableAsCurrent({ files: [diffed, file("Assets/P.overrideController", "no_handler")] }, version), true, version);
      for (const cls of UNITY_ANIMATION_CLASSES) assert.equal(servableAsCurrent({ files: [diffed, unity(cls)] }, version), false, `${version} ${cls}`);
      // Served only when the stored fields exclude an animation object on both sides (R60-1): one
      // document of a recorded class, none, or a side not read (nothing compared).
      assert.equal(servableAsCurrent({ files: [diffed, unity("MonoBehaviour LoreHubY1Data")] }, version), true, version);
      assert.equal(servableAsCurrent({ files: [diffed, unity("MonoBehaviour LoreHubY1Data", 0)] }, version), true, version);
      assert.equal(servableAsCurrent({ files: [diffed, unity("MonoBehaviour LoreHubY1Data", 1, "Assets/A.asset", null)] }, version), true, version);
      assert.equal(servableAsCurrent({ files: [diffed, unity("MonoBehaviour LoreHubY1Data", 2)] }, version), false, version);
      assert.equal(servableAsCurrent({ files: [diffed, unity("MonoBehaviour LoreHubY1Data", 1, "Assets/A.asset", { class: "MonoBehaviour LoreHubY1Data", documents: 2 })] }, version), false, version);
      // The class of a scene, prefab or material names the file, not its one document.
      for (const [cls, path] of [["Scene", "a.unity"], ["Prefab", "a.prefab"], ["Material", "a.mat"]]) assert.equal(servableAsCurrent({ files: [diffed, unity(cls!, 1, path)] }, version), false, `${version} ${path}`);
      // No result, or no document count: nothing excludes it.
      assert.equal(servableAsCurrent({ files: [diffed, { path: "Assets/A.asset", processing: { handler: "unity-diff", code: "handler_error" } }] }, version), false, version);
      assert.equal(servableAsCurrent({ files: [diffed, { ...unity("X"), processing: { handler: "unity-diff", output: { status: "ok", result: { before: { class: "X" }, after: { class: "X" } } } } }] }, version), false, version);
    }
    // Version 9 compared config files and project.godot already.
    assert.equal(servableAsCurrent({ files: [file("Config/DefaultGame.ini", "no_handler"), file("project.godot", "no_handler")] }, "9"), true);
    assert.equal(servableAsCurrent({ files: [file("Config/DefaultGame.ini", "no_handler")] }, "8"), false);
  });

  test("R60-1: an older report of a .asset holding a clip as a subasset is not served and stays on disk; a one-object .asset is", async t => {
    const mixed = (step: string) => bytes(`${HEADER}${behaviour(1)}${clipDocs(step)}`);
    const report = await commit([modified("Assets/Data.asset", mixed("01-resave"), mixed("02-key-value"))]);
    const out = report.files[0]!.processing.output!;
    const result = out.result as { before: { class: string; documents: number }; changes: { text: string }[] };
    // Version 10 compares the subasset by curve and key: the change it shows is the actual one.
    assert.deepEqual([out.status, result.before.class, result.before.documents], ["ok", "MonoBehaviour Data", 2]);
    assert.deepEqual(result.changes.map(c => c.text), ["AnimationClip Walk: m_FloatCurves Body/Sprite m_Color.a (classID 212) key at 0.5 value 0.5 → 0.25", "AnimationClip Walk: m_EditorCurves Body/Sprite m_Color.a (classID 212) key at 0.5 value 0.5 → 0.25"]);

    // The same stored fields under version 9 (whose own rows were whole lists): not served as
    // current; the page sees another version; the old report is left where it was.
    const { lookup, publish, store } = setup(t);
    const old = { ...KEY, processorVersion: "9" };
    await publish(stored(report, "9"), old);
    assert.deepEqual(await lookup(), { state: "missing", repositoryId: ID, revision: REV, otherProcessorVersions: ["9"] });
    assert.ok(existsSync(join(store.root, ...keyDirSegments(old), "9.json")));

    // Control: one MonoBehaviour, no subasset: version 9 said what version 10 says, so it is served.
    const plain = await commit([modified("Assets/Data.asset", bytes(`${HEADER}${behaviour(1)}`), bytes(`${HEADER}${behaviour(2)}`))]);
    const control = setup(t);
    await control.publish(stored(plain, "9"), old);
    const served = available(await control.lookup());
    assert.deepEqual([served.files[0]!.semantic!.status, served.files[0]!.semantic!.summary[0]], ["ok", "MonoBehaviour Data Data: speed 1 → 2"]);
  });

  test("R60-4: an event string past the record text bound is cut within it, so the file keeps every record", async () => {
    const base = fixture("06-events", "Walk.anim").toString("utf8");
    for (const n of [199, 200, 201, 240]) {
      // Two key edits (the runtime and editor alpha curves) and the Footstep event's data.
      let after = base.replace("    data: left\n", `    data: ${"x".repeat(n)}\n`);
      for (let i = 0; i < 2; i++) after = after.replace("        value: 0.25\n", "        value: 0.3\n");
      const report = await commit([modified("Assets/Walk.anim", bytes(base), bytes(after))]);
      const out = attachRecords(stored(report), report, MAX_STORED_BYTES, []);
      assert.equal(out.kind, "records", `${n}`);
      const records = (out.kind === "records" ? out.envelope.report.files[0] as unknown as { records: { field: string[]; after?: { text: string; cut?: true; exact?: true } }[] } : undefined)!.records;
      assert.equal(records.length, 3, `${n}`);
      const data = records.find(r => r.field.at(-1) === "data")!.after!;
      assert.ok(data.text.length <= 200, `${n}`);
      assert.deepEqual([data.cut === true, data.exact === true], n > 200 ? [true, false] : [false, true], `${n}`);
      if (n > 200) assert.equal(data.text, `${"x".repeat(199)}…`);
    }
  });
});
