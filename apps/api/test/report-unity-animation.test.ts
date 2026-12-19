// Unity animation clips and animator controllers through the report pipeline (G1.5 PR 4c,
// processor version 10): unity-diff builds a commit report from editor-saved files, the report is
// stored as the generator stores it, its records pass the store's validation and the API projects
// it; and the rule for older reports that left such a file without a handler or compared an
// animation class whole.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildCommitReport, type CommitReport, type FileChange } from "@lorehub/core";
import { unityHandler } from "@lorehub/unity-diff";
import {
  PROCESSING_MESSAGES, PROCESSOR_VERSION, UNITY_ANIMATION_CLASSES, handlerErrorSummary, servableAsCurrent, validateRecords, validateStoredReport, type StoredReport,
} from "@lorehub/report-store";
import { HANDLERS } from "../../cli/src/report/handlers.ts";
import { BASE, ID, KEY, REV, available, envelope, setup } from "./report-fixtures.ts";

const fixture = (step: string, file: string) => readFileSync(fileURLToPath(new URL(`../../../packages/unity-diff/test/fixtures/unity-6000.3.19f1-anim/${step}/${file}`, import.meta.url)));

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

const STEPS = ["00-created", "02-key-value", "03-keys", "04-curves-added", "05-curve-removed", "06-events", "07-settings", "08-pptr-rotation",
  "09-parameters", "10-state-edit", "11-states-added-removed", "12-transition-edit", "13-transitions", "14-default-layer", "15-blendtree-substate", "16-threshold-position"];

describe("Unity animation clips and animator controllers (processor version 10, G1.5 PR 4c)", () => {
  test("compared by unity-diff, stored as semantic files, projected, and every pair's records validate", async t => {
    const report = await buildCommitReport({
      source: { system: "lore", client: "@lore-vcs/sdk 0.15.0", access: "bare clone" },
      repository: { id: ID, name: "game" },
      revision: { id: REV, number: 2, parents: [BASE], base: BASE },
      warnings: [],
      changes: [
        modified("Assets/Walk.anim", fixture("01-resave", "Walk.anim"), fixture("02-key-value", "Walk.anim")),
        modified("Assets/Player.controller", fixture("08-pptr-rotation", "Player.controller"), fixture("09-parameters", "Player.controller")),
      ],
    }, HANDLERS);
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
    const unity = (cls: string) => ({ path: "Assets/A.asset", processing: { handler: "unity-diff", output: { status: "ok", summary: [], warnings: [], result: { identical: false, changes: [], before: { class: cls }, after: { class: cls } } } } });
    for (const version of ["9", "8", "7", "6", "5", "4", "3", "2"]) {
      assert.equal(servableAsCurrent({ files: [diffed] }, version), true, version);
      for (const path of ["Assets/Walk.anim", "Assets/Player.CONTROLLER"]) assert.equal(servableAsCurrent({ files: [diffed, file(path, "no_handler")] }, version), false, `${version} ${path}`);
      // Added, removed, or a format version 10 does not take: the report is what version 10 says.
      assert.equal(servableAsCurrent({ files: [diffed, file("Assets/Walk.anim", "added")] }, version), true, version);
      assert.equal(servableAsCurrent({ files: [diffed, file("Assets/P.overrideController", "no_handler")] }, version), true, version);
      for (const cls of UNITY_ANIMATION_CLASSES) assert.equal(servableAsCurrent({ files: [diffed, unity(cls)] }, version), false, `${version} ${cls}`);
      assert.equal(servableAsCurrent({ files: [diffed, unity("MonoBehaviour LoreHubY1Data")] }, version), true, version);
    }
    // Version 9 compared config files and project.godot already.
    assert.equal(servableAsCurrent({ files: [file("Config/DefaultGame.ini", "no_handler"), file("project.godot", "no_handler")] }, "9"), true);
    assert.equal(servableAsCurrent({ files: [file("Config/DefaultGame.ini", "no_handler")] }, "8"), false);
  });
});
