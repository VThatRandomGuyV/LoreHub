// The Unity build scene list through the report pipeline (W5, processor version 11): unity-diff
// builds a commit report from editor-saved files, the report is stored, its records pass the
// store's validation and the API projects them; and the rule for older reports with such a file.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildCommitReport } from "@lorehub/core";
import { COMPATIBLE_PROCESSOR_VERSIONS, MAX_STORED_BYTES, servableAsCurrent, validateStoredReport } from "@lorehub/report-store";
import { HANDLERS } from "../../cli/src/report/handlers.ts";
import { attachRecords } from "../../cli/src/report/records-section.ts";
import { BASE, ID, KEY, REV, available, envelope, setup } from "./report-fixtures.ts";

const PATH = "ProjectSettings/EditorBuildSettings.asset";
const fixture = (step: string) => readFileSync(fileURLToPath(new URL(`../../../packages/unity-diff/test/fixtures/unity-6000.3.19f1-build-scenes/${step}/EditorBuildSettings.asset`, import.meta.url)));

describe("Unity build scene list (processor version 11, W5)", () => {
  test("stored, validated and projected with typed records; a version-10 report of it is not served", async t => {
    const side = (step: string) => ({ path: PATH, read: async () => fixture(step), size: async () => fixture(step).length });
    const report = await buildCommitReport({
      source: { system: "lore", client: "@lore-vcs/sdk 0.15.0", access: "bare clone" },
      repository: { id: ID, name: "game" }, revision: { id: REV, number: 2, parents: [BASE], base: BASE }, warnings: [],
      changes: [{ path: PATH, kind: "modified", contentChanged: true, before: side("07-remove"), after: side("08-combined") }],
    }, HANDLERS);
    const make = (version: string) => envelope(report.files, { key: { ...KEY, processorVersion: version }, processor: { version, handlers: HANDLERS.map(h => h.id), client: "@lore-vcs/sdk 0.15.0" } });
    assert.ok(validateStoredReport(make(KEY.processorVersion), KEY).ok);
    const { lookup, publish } = setup(t);
    const old = { ...KEY, processorVersion: "10" };
    await publish(make("10"), old);
    assert.deepEqual(await lookup(), { state: "missing", repositoryId: ID, revision: REV, otherProcessorVersions: ["10"] });
    const attached = attachRecords(make(KEY.processorVersion), report, MAX_STORED_BYTES, []);
    assert.ok(attached.kind === "records" && attached.leftOut.invalid === 0);
    await publish(attached.envelope);
    const file = available(await lookup()).files[0]!;
    assert.deepEqual([file.handler, file.semantic!.status, file.semantic!.eventCount, file.semantic!.assetClass], ["unity-diff", "ok", 3, "EditorBuildSettings"]);
    assert.equal(file.semantic!.summary[0], "EditorBuildSettings: scene disabled: Assets/LoreHubScenes/Out/Boss.unity (enabled 1 → 0)");
    assert.deepEqual(file.semantic!.records!.items.map(r => [r?.op, r?.kind, r?.field?.at(-1), r?.after?.text]), [
      ["changed", "scene", "enabled", "0"],
      ["added", "scene", "0d5afea78e1da42438b1d72742aaed5b", "Assets/LoreHubScenes/Out/Secret.unity (enabled, position 6 of 6)"],
      ["reordered", "scene", "21bdf80480240c543aefa7c68938691d", "position 2 of 6, after Assets/LoreHubScenes/Out/Credits.unity"],
    ]);
  });

  test("a report older than version 11 is served unless it compared a build scene list", () => {
    const unity = (path: string, cls: string) => {
      const info = { class: cls, documents: 1 };
      return { path, processing: { handler: "unity-diff", output: { status: "ok", summary: [], warnings: [], result: { identical: false, changes: [], before: info, after: info } } } };
    };
    for (const version of COMPATIBLE_PROCESSOR_VERSIONS) {
      const same = Number(version) >= 11; // it compares a build scene list as the current version does
      assert.equal(servableAsCurrent({ files: [unity("Assets/Data.asset", "MonoBehaviour Data")] }, version), true, version);
      assert.equal(servableAsCurrent({ files: [unity("Assets/Data.asset", "MonoBehaviour Data"), unity(PATH, "EditorBuildSettings")] }, version), same, version);
      assert.equal(servableAsCurrent({ files: [unity("Backup/Copy.asset", "EditorBuildSettings")] }, version), same, version);
      // Added, removed or unchanged: not compared, so nothing differs.
      assert.equal(servableAsCurrent({ files: [{ path: PATH, processing: { code: "added" } }] }, version), true, version);
    }
    assert.equal(servableAsCurrent({ files: [unity(PATH, "EditorBuildSettings")] }, "11"), true, "version 11 compared it scene by scene");
    // What version 10 compared as version 11 does stays servable, animation included.
    assert.equal(servableAsCurrent({ files: [unity("Assets/Walk.anim", "AnimationClip"), unity("Assets/Main.unity", "Scene")] }, "10"), true);
    assert.equal(servableAsCurrent({ files: [unity(PATH, "EditorBuildSettings")] }, "11"), true, "version 11 compared it scene by scene");
  });
});
