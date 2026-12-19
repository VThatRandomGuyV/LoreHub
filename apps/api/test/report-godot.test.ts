// godot-diff through the report pipeline: the registered handler builds a commit report from
// editor-saved fixtures, the report is stored as the generator stores it, and the API projects
// it. Also the version 4 rule for older reports, kept by version 5 (docs/operations.md).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildCommitReport, type CommitReport, type FileChange } from "@lorehub/core";
import { godotHandler, acceptsPath, MAX_CHANGES } from "@lorehub/godot-diff";
import { uassetHandler } from "@lorehub/uasset-diff";
import {
  HANDLED_SINCE_COMPATIBLE, PROCESSING_MESSAGES, PROCESSOR_VERSION, handlerErrorSummary, servableAsCurrent, validateRecords, validateStoredReport, type StoredReport,
} from "@lorehub/report-store";
import { HANDLERS } from "../../cli/src/report/handlers.ts";
import { BASE, ID, KEY, REV, available, envelope, outcome, setup } from "./report-fixtures.ts";

const fixture = (name: string) => readFileSync(fileURLToPath(new URL(`../../../packages/godot-diff/test/fixtures/${name}`, import.meta.url)));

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

describe("godot-diff in commit reports", () => {
  test("the handler is registered, and reports show changed, identical, partial, unsupported and failed files truthfully", async t => {
    assert.deepEqual(HANDLERS.map(h => h.id), ["uasset-diff", "godot-diff", "unity-diff", "unreal-config-diff"]);
    const scene = fixture("godot-4.6.3/main-01.tscn");
    const report = await buildCommitReport({
      source: { system: "lore", client: "@lore-vcs/sdk 0.15.0", access: "bare clone" },
      repository: { id: ID, name: "game" },
      revision: { id: REV, number: 2, parents: [BASE], base: BASE },
      warnings: [],
      changes: [
        modified("levels/changed.tscn", fixture("godot-4.6.3/main-04-reorder.tscn"), fixture("godot-4.6.3/main-05-props-signal.tscn")),
        modified("levels/duplicate.tscn", scene, fixture("derived/main-duplicate-ids.tscn")),
        modified("levels/migrated.tscn", fixture("godot-4.5.2/main-01.tscn"), fixture("migration/main-01-first-resave-4.6.3.tscn")),
        modified("levels/same.tscn", scene, scene),
        modified("levels/binary.tscn", fixture("godot-4.6.3/enemy.tscn"), fixture("godot-4.6.3/enemy.scn")),
        modified("levels/broken.tscn", fixture("godot-4.6.3/main-05-props-signal.tscn"), fixture("derived/main-malformed.tscn")),
        modified("data/stats.tres", fixture("godot-4.6.3/stats-01.tres"), fixture("godot-4.6.3/stats-02-edit.tres")),
        modified("levels/enemy.scn", fixture("godot-4.6.3/enemy.scn"), fixture("godot-4.6.3/enemy.scn").subarray(0, 100)),
        modified("scripts/main.gd", new TextEncoder().encode("extends Node\n"), new TextEncoder().encode("extends Node2D\n")),
      ],
    }, HANDLERS);
    const envelopeValue = stored(report);
    const checked = validateStoredReport(envelopeValue, KEY); // what the generator requires before publishing
    assert.ok(checked.ok, JSON.stringify(checked));

    const { lookup, publish } = setup(t);
    await publish(envelopeValue);
    const found = available(await lookup());
    const byPath = new Map(found.files.map(f => [f.path, f]));
    const semantic = (path: string) => byPath.get(path)!.semantic!;

    const changed = semantic("levels/changed.tscn");
    assert.deepEqual([changed.status, changed.eventCount, changed.eventsShown, changed.identical, changed.assetClass, changed.events], ["ok", 6, 6, false, "PackedScene", []]);
    assert.equal(changed.summary[3], "sub-resource RectangleShape2D (Player/Shape.shape): size Vector2(16, 24) → Vector2(20, 24)");

    const duplicate = semantic("levels/duplicate.tscn");
    assert.deepEqual([duplicate.status, duplicate.eventCount, duplicate.identical], ["partial", 0, false]);
    assert.match(duplicate.summary.at(-1)!, /^Partial comparison: current version: 2 nodes share a unique_id/);

    const migrated = semantic("levels/migrated.tscn");
    assert.deepEqual([migrated.status, migrated.eventCount, migrated.identical, migrated.warnings], ["ok", 0, false, ["6 nodes matched by path: unique ids added in this revision"]]);

    assert.deepEqual([semantic("levels/same.tscn").eventCount, semantic("levels/same.tscn").identical], [0, true]);
    assert.deepEqual([semantic("data/stats.tres").eventCount, semantic("data/stats.tres").assetClass], [3, "Resource"]);

    const outcomeOf = (path: string) => [byPath.get(path)!.processing, byPath.get(path)!.code];
    assert.deepEqual(outcomeOf("levels/binary.tscn"), ["unsupported", "handler_unsupported"]);
    assert.deepEqual(outcomeOf("levels/broken.tscn"), ["error", "handler_error"]);
    assert.deepEqual(semantic("levels/broken.tscn").summary, [handlerErrorSummary("godot-diff")], "the parser's text is not stored");
    assert.deepEqual(outcomeOf("levels/enemy.scn"), ["unsupported", "no_handler"], "binary .scn: no handler, as before");
    assert.deepEqual(outcomeOf("scripts/main.gd"), ["unsupported", "no_handler"], "scripts keep their text diff");

    assert.equal(found.status, "partial");
    assert.deepEqual(found.coverage, { diffed: 4, partial: 1, skipped: 0, unsupported: 3, error: 1, limited: 0 });
  });

  test("F125: changes the differ found beyond its limit reach the page as eventsNotStored", async t => {
    const head = "[gd_scene format=3]\n\n[node name=\"Root\" type=\"Node\" unique_id=1]\n\n";
    const nodes = Array.from({ length: MAX_CHANGES + 7 }, (_, i) => `[node name="N${i}" type="Node" parent="." unique_id=${i + 2}]\n`).join("\n");
    const report = await buildCommitReport({
      source: { system: "lore", client: "@lore-vcs/sdk 0.15.0", access: "bare clone" },
      repository: { id: ID, name: "game" },
      revision: { id: REV, number: 2, parents: [BASE], base: BASE },
      warnings: [],
      changes: [modified("levels/big.tscn", new TextEncoder().encode(head), new TextEncoder().encode(head + nodes))],
    }, HANDLERS);
    const envelopeValue = stored(report);
    assert.ok(validateStoredReport(envelopeValue, KEY).ok);
    const { lookup, publish } = setup(t);
    await publish(envelopeValue);
    const semantic = available(await lookup()).files[0]!.semantic!;
    assert.deepEqual([semantic.status, semantic.eventCount, semantic.eventsNotStored], ["partial", MAX_CHANGES, 7]);
  });

  test("the store's list of newly handled paths includes godot-diff's", () => {
    for (const path of ["a.tscn", "b/c.TRES", "a.scn", "a.res", "a.gd", "project.godot", "demo/project.godot", "myproject.godot", "project.godot.bak", "override.cfg", "a.tscn.import", "a.uasset"]) {
      assert.equal(HANDLED_SINCE_COMPATIBLE.test(path), acceptsPath(path), path); // none of these is a Unity path
      assert.equal(godotHandler.accepts(path), acceptsPath(path), path);
    }
    assert.equal(uassetHandler.accepts("a.tscn"), false);
  });
});

describe("Godot files in older reports (the version 4 rule, kept by version 5)", () => {
  test("an older report is served unless it left a file godot-diff now compares; then the page says another version exists", async t => {
    const { lookup, publish } = setup(t);
    const v3 = { ...KEY, processorVersion: "3" };
    const unreal = [outcome("Content/BP.uasset", "unchanged"), outcome("scripts/main.gd", "no_handler")];
    const sorted = (files: ReturnType<typeof outcome>[]) => files.sort((a, b) => (a.path < b.path ? -1 : 1)); // stored reports list files in path order
    await publish(envelope(unreal, { key: v3 }), v3);
    assert.equal(available(await lookup()).files.length, 2, "an Unreal-only version 3 report is still served");

    await publish(envelope(sorted([...unreal, outcome("levels/main.tscn", "no_handler")]), { key: v3, generation: "2".repeat(32) }), v3);
    assert.deepEqual(await lookup(), { state: "missing", repositoryId: ID, revision: REV, otherProcessorVersions: ["3"] });

    // An added scene was never compared by any version: the report is still what the current version says.
    await publish(envelope(sorted([...unreal, outcome("levels/new.tscn", "added")]), { key: v3, generation: "3".repeat(32) }), v3);
    assert.equal(available(await lookup()).files.length, 3);
  });
});

describe("project.godot (processor version 8, G1.5 PR 4a)", () => {
  const project = (name: string) => fixture(`project/godot-4.6.3/project-${name}.godot`);

  test("routed to godot-diff and stored as a semantic file whose records validate", async t => {
    const report = await buildCommitReport({
      source: { system: "lore", client: "@lore-vcs/sdk 0.15.0", access: "bare clone" },
      repository: { id: ID, name: "game" },
      revision: { id: REV, number: 2, parents: [BASE], base: BASE },
      warnings: [],
      changes: [
        modified("project.godot", project("43-input"), project("44-input-edit")),
        modified("tools/demo/project.godot", project("46-autoload"), project("47-autoload-edit")),
      ],
    }, HANDLERS);
    const envelopeValue = stored(report);
    assert.ok(validateStoredReport(envelopeValue, KEY).ok);
    const { lookup, publish } = setup(t);
    await publish(envelopeValue);
    const found = available(await lookup());
    const root = found.files.find(f => f.path === "project.godot")!;
    assert.equal(root.handler, "godot-diff");
    assert.deepEqual([root.semantic!.status, root.semantic!.eventCount, root.semantic!.assetClass], ["ok", 5, "ProjectSettings"]);
    assert.equal(root.semantic!.summary[0], "[input] move_left: deadzone 0.5 → 0.2");
    const demo = found.files.find(f => f.path === "tools/demo/project.godot")!;
    assert.equal(demo.semantic!.summary.at(-1), "[autoload] load order: Game, Hud → Hud, Game");

    // The records the handler offers pass the store's validation, new section ids included.
    for (const [a, b] of [["43-input", "44-input-edit"], ["46-autoload", "47-autoload-edit"], ["47-autoload-edit", "48-settings"], ["48-settings", "49-settings-reset"]]) {
      const out = await godotHandler.diff(project(a), project(b), "project.godot");
      assert.ok(validateRecords(out.records, { handler: "godot-diff", output: { status: out.status, summary: out.summary, result: out.result } }), `${a} → ${b}`);
    }
  });

  test("a version-7 or version-6 report is served unless it left a changed project.godot without a handler", () => {
    const diffed = { path: "levels/main.tscn", processing: {} };
    for (const version of ["7", "6"]) {
      assert.equal(servableAsCurrent({ files: [diffed] }, version), true, version);
      assert.equal(servableAsCurrent({ files: [diffed, { path: "project.godot", processing: { code: "no_handler" } }] }, version), false, version);
      assert.equal(servableAsCurrent({ files: [diffed, { path: "game/project.godot", processing: { code: "no_handler" } }] }, version), false, version);
      // Added or removed: no version compared it, so the report is what version 8 says.
      assert.equal(servableAsCurrent({ files: [diffed, { path: "project.godot", processing: { code: "added" } }] }, version), true, version);
      assert.equal(servableAsCurrent({ files: [diffed, { path: "myproject.godot", processing: { code: "no_handler" } }] }, version), true, version);
    }
    assert.equal(servableAsCurrent({ files: [{ path: "project.godot", processing: { code: "no_handler" } }] }, "5"), false);
  });
});
