// Classification of Lore revision-diff entries. The fixtures are entries Lore 0.14.0
// returned for the seeded test repository (see scripts/seed-lore-test-repo.ts), hashes shortened.
import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, classifyRootDelta, LoreFileAction } from "../src/classify.ts";
import type { DiffEntry } from "../src/sdk.ts";

const ZERO = { hash: "0".repeat(64), context: "0".repeat(32) };
const at = (hash: string, context = "01a22a41") => ({ hash: hash.padEnd(64, "0"), context });
const entry = (over: Partial<DiffEntry>): DiffEntry =>
  ({ path: "p", action: 0, oldIsFile: true, newIsFile: true, oldAddress: ZERO, newAddress: ZERO, fromPath: "", ...over });

test("KEEP with a different content hash is a modified file (Lore has no MODIFY action)", () => {
  const c = classify(entry({ path: "Content/Blueprints/BP_Exp.uasset", oldAddress: at("09630e186a"), newAddress: at("3f84fb65e4") }));
  assert.deepEqual(c, {
    type: "file", kind: "modified", path: "Content/Blueprints/BP_Exp.uasset", contentChanged: true,
    before: { path: "Content/Blueprints/BP_Exp.uasset", address: `${"09630e186a".padEnd(64, "0")}-01a22a41` },
    after: { path: "Content/Blueprints/BP_Exp.uasset", address: `${"3f84fb65e4".padEnd(64, "0")}-01a22a41` },
  });
});

test("content change is decided by hash only: the address context is per path", () => {
  const c = classify(entry({ oldAddress: at("aa", "ctx-1"), newAddress: at("aa", "ctx-2") }));
  assert.equal(c.type === "file" && c.contentChanged, false);
});

test("ADD and DELETE of files are added and removed; of directories, notes", () => {
  assert.deepEqual(classify(entry({ path: "a.uasset", action: LoreFileAction.ADD, oldIsFile: false, newAddress: at("71") })),
    { type: "file", kind: "added", path: "a.uasset", contentChanged: true, after: { path: "a.uasset", address: `${"71".padEnd(64, "0")}-01a22a41` } });
  assert.deepEqual(classify(entry({ path: "b.uasset", action: LoreFileAction.DELETE, newIsFile: false, oldAddress: at("fa") })),
    { type: "file", kind: "removed", path: "b.uasset", contentChanged: true, before: { path: "b.uasset", address: `${"fa".padEnd(64, "0")}-01a22a41` } });
  assert.deepEqual(classify(entry({ path: "Content/AI/Blackboards", action: LoreFileAction.ADD, oldIsFile: false, newIsFile: false })),
    { type: "other", path: "Content/AI/Blackboards", note: "directory added", unaccounted: false });
});

test("a removed and an added file with the same content are not taken for a move", () => {
  // Lore reported this disk move as DELETE + ADD; equal hashes alone do not make a move
  // (in the same revision, BP_New.uasset has the same bytes as the old BP_Exp.uasset).
  const removed = classify(entry({ path: "Content/AI/BB_AI_Base.uasset", action: LoreFileAction.DELETE, newIsFile: false, oldAddress: at("7106ff3f69") }));
  const added = classify(entry({ path: "Content/AI/Blackboards/BB_AI_Base.uasset", action: LoreFileAction.ADD, oldIsFile: false, newAddress: at("7106ff3f69") }));
  assert.deepEqual([removed.type === "file" && removed.kind, added.type === "file" && added.kind], ["removed", "added"]);
});

test("MOVE and COPY reported by Lore keep the source path; content change is still by hash", () => {
  const moved = classify(entry({ path: "new/a.uasset", action: LoreFileAction.MOVE, fromPath: "old/a.uasset", oldAddress: at("11"), newAddress: at("11") }));
  assert.deepEqual(moved.type === "file" && [moved.kind, moved.previousPath, moved.contentChanged, moved.before?.path, moved.after?.path],
    ["moved", "old/a.uasset", false, "old/a.uasset", "new/a.uasset"]);
  const copied = classify(entry({ path: "b2.uasset", action: LoreFileAction.COPY, fromPath: "b.uasset", oldAddress: at("11"), newAddress: at("22") }));
  assert.deepEqual(copied.type === "file" && [copied.kind, copied.contentChanged], ["copied", true]);
  const noSource = classify(entry({ action: LoreFileAction.MOVE }));
  assert.deepEqual(noSource, { type: "other", path: "p", note: "moved without a source path; not processed", unaccounted: true });
});

test("entries that are not files on either side are never read as content (directories, linked repositories)", () => {
  // A linked repository's pin change: KEEP, neither side a file, addresses are revisions of another repository.
  const link = classify(entry({ path: "Plugins/Shared", oldIsFile: false, newIsFile: false, oldAddress: at("aa"), newAddress: at("bb") }));
  assert.deepEqual(link, { type: "other", path: "Plugins/Shared", note: "not a file (a directory or a linked repository); not processed", unaccounted: false });
});

test("a file replaced by a directory is the file removed; an unknown action is unaccounted", () => {
  const replaced = classify(entry({ oldIsFile: true, newIsFile: false, oldAddress: at("cc"), newAddress: at("dd") }));
  assert.equal(replaced.type === "file" && replaced.kind, "removed");
  assert.deepEqual(classify(entry({ action: 5 })), { type: "other", path: "p", note: "unknown Lore file action 5; not processed", unaccounted: true });
});

test("a first revision's delta: files are added, directories are notes, anything else is unaccounted", () => {
  const d = (over: object) => ({ path: "p", action: 1, isFile: true, modified: false, size: 1, fromPath: "", ...over });
  assert.deepEqual(classifyRootDelta(d({ path: "Docs/notes.txt" })), { type: "file", path: "Docs/notes.txt" });
  assert.deepEqual(classifyRootDelta(d({ path: "Docs", isFile: false })), { type: "other", path: "Docs", note: "directory added", unaccounted: false });
  assert.equal(classifyRootDelta(d({ action: 0 })).type === "other" && (classifyRootDelta(d({ action: 0 })) as { unaccounted: boolean }).unaccounted, true);
});
