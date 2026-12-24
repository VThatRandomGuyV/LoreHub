// Folders renamed only in letter case (issue #80, processor version 12): an older report of such a
// revision misses files, so it is not served as current. Every other version-11 report is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, LoreFileAction } from "@lorehub/lore-client";
import { COMPATIBLE_PROCESSOR_VERSIONS, servableAsCurrent } from "@lorehub/report-store";
import { ID, KEY, REV, available, diffed, envelope, report, setup } from "./report-fixtures.ts";

const NONE = { hash: "0".repeat(64), context: "0".repeat(32) };

/** A folder's entry in a report's warnings, in the words of the code that lists a revision's changes. */
function folderEntry(action: number, path: string, fromPath = ""): string {
  const c = classify({ path, action, fromPath, oldIsFile: false, newIsFile: false, oldAddress: NONE, newAddress: NONE });
  assert.ok(c.type === "other");
  return `${c.path}: ${c.note}`;
}

test("an older report is served unless one of its revision's folders changed only its letter case", async t => {
  const caseRename = folderEntry(LoreFileAction.MOVE, "game/Props", "game/props");
  assert.equal(caseRename, "game/Props: directory moved from game/props");
  // What an ordinary folder rename leaves in the warnings, and a merge.
  const others = [folderEntry(LoreFileAction.ADD, "game/new"), folderEntry(LoreFileAction.DELETE, "game/old"), "merge revision: changes are listed against the first parent"];
  for (const version of COMPATIBLE_PROCESSOR_VERSIONS.filter(v => Number(v) < 12)) {
    assert.equal(servableAsCurrent({ files: [], warnings: others }, version), true, version);
    assert.equal(servableAsCurrent({ files: [], warnings: [...others, caseRename] }, version), false, version);
  }

  const { lookup, publish } = setup(t);
  const key = { ...KEY, processorVersion: "11" };
  const files = [diffed("game/Props/crate.uasset", [])];
  await publish(envelope(files, { key, report: report(files, { warnings: others }) }), key);
  assert.equal(available(await lookup()).processor.version, "11");
  await publish(envelope(files, { key, generation: "2".repeat(32), report: report(files, { warnings: [caseRename] }) }), key);
  assert.deepEqual(await lookup(), { state: "missing", repositoryId: ID, revision: REV, otherProcessorVersions: ["11"] });
});
