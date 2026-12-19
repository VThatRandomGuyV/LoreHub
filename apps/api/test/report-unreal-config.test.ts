// unreal-config-diff through the report pipeline (G1.5 PR 4b, processor version 9): the registered
// handler builds a commit report from engine-saved config files, the report is stored as the
// generator stores it, its records pass the store's validation and the API projects it; and the
// rule for older reports that left a config file without a handler.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildCommitReport, type CommitReport, type FileChange } from "@lorehub/core";
import { acceptsPath, configHandler } from "@lorehub/unreal-config-diff";
import {
  CONFIG_INI_PATH, HANDLED_SINCE_COMPATIBLE, PROCESSING_MESSAGES, PROCESSOR_VERSION, handlerErrorSummary, servableAsCurrent, validateRecords, validateStoredReport, type StoredReport,
} from "@lorehub/report-store";
import { HANDLERS } from "../../cli/src/report/handlers.ts";
import { BASE, ID, KEY, REV, available, envelope, setup } from "./report-fixtures.ts";

const fixture = (step: string) => readFileSync(fileURLToPath(new URL(`../../../packages/unreal-config-diff/test/fixtures/ue-5.8/default-editor-${step}.ini`, import.meta.url)));
const enc = (s: string) => new TextEncoder().encode(s);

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

describe("Unreal config files (processor version 9, G1.5 PR 4b)", () => {
  test("routed to unreal-config-diff, stored as a semantic file, projected, and its records validate", async t => {
    const report = await buildCommitReport({
      source: { system: "lore", client: "@lore-vcs/sdk 0.15.0", access: "bare clone" },
      repository: { id: ID, name: "game" },
      revision: { id: REV, number: 2, parents: [BASE], base: BASE },
      warnings: [],
      changes: [
        modified("Game/Config/DefaultEditor.ini", fixture("02-add"), fixture("03-recolor")),
        modified("Game/Config/DefaultGame.ini", enc("[/Script/EngineSettings.GeneralProjectSettings]\nProjectName=A\n"), enc("[/Script/EngineSettings.GeneralProjectSettings]\nProjectName=B\n")),
        modified("Game/Config/Broken.ini", enc("[S]\nA=1\n"), new Uint8Array([0x5b, 0x53, 0x5d, 0x0a, 0xff])),
      ],
    }, HANDLERS);
    const value = stored(report);
    assert.ok(validateStoredReport(value, KEY).ok);
    const { lookup, publish } = setup(t);
    await publish(value);
    const found = available(await lookup());
    const editor = found.files.find(f => f.path === "Game/Config/DefaultEditor.ini")!;
    assert.equal(editor.handler, "unreal-config-diff");
    assert.deepEqual([editor.semantic!.status, editor.semantic!.eventCount, editor.semantic!.assetClass], ["ok", 2, "ConfigFile"]);
    assert.match(editor.semantic!.summary[0]!, /^\[\/Script\/WorldBookmark\.WorldBookmarkEditorSettings\] removed \+Categories=\(Name="Puzzle"/);
    const game = found.files.find(f => f.path === "Game/Config/DefaultGame.ini")!;
    assert.deepEqual(game.semantic!.summary, ["[/Script/EngineSettings.GeneralProjectSettings] ProjectName: A → B"]);
    // Unreadable text is a failed file with the store's fixed summary, never the parser's text.
    const broken = found.files.find(f => f.path === "Game/Config/Broken.ini")!;
    assert.equal(broken.semantic!.status, "error");

    for (const [a, b] of [["01-two", "02-add"], ["02-add", "03-recolor"], ["04-remove", "05-rename"], ["05-rename", "06-empty"]]) {
      const out = await configHandler.diff(fixture(a), fixture(b), "Config/DefaultEditor.ini");
      assert.ok(validateRecords(out.records, { handler: "unreal-config-diff", output: { status: out.status, summary: out.summary, result: out.result } }), `${a} → ${b}`);
    }
  });

  test("an older report is served unless it left a changed config file without a handler", () => {
    const diffed = { path: "Content/BP.uasset", processing: {} };
    const ini = (path: string, code: string) => ({ path, processing: { code } });
    for (const version of ["8", "7", "6", "5", "4", "3", "2"]) {
      assert.equal(servableAsCurrent({ files: [diffed] }, version), true, version);
      assert.equal(servableAsCurrent({ files: [diffed, ini("Game/Config/DefaultEngine.ini", "no_handler")] }, version), false, version);
      assert.equal(servableAsCurrent({ files: [diffed, ini("Config/Windows/WindowsEngine.ini", "no_handler")] }, version), false, version);
      // Added, or a path version 9 does not take either: the report is what version 9 says.
      assert.equal(servableAsCurrent({ files: [diffed, ini("Game/Config/DefaultEngine.ini", "added")] }, version), true, version);
      assert.equal(servableAsCurrent({ files: [diffed, ini("Content/Lvl.ini", "no_handler")] }, version), true, version);
      assert.equal(servableAsCurrent({ files: [diffed, ini("tools/config/a.ini", "no_handler")] }, version), true, version);
    }
    // Version 8 already compared project.godot.
    assert.equal(servableAsCurrent({ files: [ini("project.godot", "no_handler")] }, "8"), true);
    assert.equal(servableAsCurrent({ files: [ini("project.godot", "no_handler")] }, "7"), false);
  });

  test("the store's config path is the handler's, and no other handler takes those paths", () => {
    const paths = ["Config/DefaultEngine.ini", "G/Config/Windows/WindowsGame.INI", "G/Saved/Config/WindowsEditor/Editor.ini", "Content/Lvl.ini", "config/a.ini", "Config/a.txt", "Config.ini", "a.uasset", "project.godot"];
    for (const path of paths) {
      assert.equal(CONFIG_INI_PATH.test(path), acceptsPath(path), path);
      assert.ok(HANDLERS.filter(h => h.accepts(path)).length <= 1, path);
      if (acceptsPath(path)) assert.equal(HANDLED_SINCE_COMPATIBLE.test(path), false, `${path}: kept apart from the case-insensitive list`);
    }
  });
});
