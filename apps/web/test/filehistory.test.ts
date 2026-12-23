// What the file history page says about its list (lib/filehistory.ts, W6).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { FileHistoryEntry } from "@lorehub/api-types";
import { aboutMerges, endOfHistory, fileAt, kindAt, linkedFile, mergeGap, nounOf, startsOverAt } from "../src/lib/filehistory.ts";

const h = (n: number) => n.toString(16).padStart(64, "a");
const C = "c".repeat(40);
const entry = (n: number, kind: FileHistoryEntry["kind"], over: Partial<FileHistoryEntry["revision"]> = {}, previousPath?: string): FileHistoryEntry => ({
  revision: { revision: h(n), number: n, parents: n > 1 ? [h(n - 1)] : [], message: null, timestamp: null, author: null, committer: null, gitDates: null, git: null, ...over },
  path: "a.txt", kind, ...(previousPath !== undefined && { previousPath }),
});
const imported = { git: { commit: C, parents: [C], merge: null } };

test("an earlier file at the same path begins after an addition that isn't the last entry, on this page or the next", () => {
  const entries = [entry(7, "modified"), entry(6, "added"), entry(4, "removed"), entry(1, "added")];
  assert.deepEqual(entries.map((_, i) => startsOverAt({ entries, next: null }, i)), [false, true, false, false]);
  assert.equal(startsOverAt({ entries: entries.slice(0, 2), next: { revision: h(4), path: "a.txt" } }, 1), true);
});

test("the end of the list says what may be missing", () => {
  const end = (e: FileHistoryEntry, why: "added" | "search_limit" | "copied" | "unknown" | null) => endOfHistory({ entries: [entry(9, "modified"), e], end: why }, "file");
  assert.deepEqual(end(entry(1, "added"), "added"), { text: "The start of the recorded history: the file was added in #1.", gap: false });
  assert.match(end(entry(5, "added"), "added")!.text, /If it had another name before, and the rename wasn't recorded in Lore as a move/);
  assert.match(end(entry(5, "added", imported), "added")!.text, /a Git import records a rename as a removal and an addition/);
  assert.match(end(entry(900, "added"), "search_limit")!.text, /did not search the whole history/);
  assert.deepEqual([end(entry(5, "copied", {}, "b.txt"), "copied")!.gap, end(entry(5, "modified"), "unknown")!.gap], [true, true]);
  assert.match(end(entry(5, "copied", {}, "b.txt"), "copied")!.text, /copied in #5 from b\.txt/);
  assert.equal(end(entry(5, "modified"), null), null, "older changes follow");
});

test("the newest entry says whether the opened path is a file at the opened revision", () => {
  assert.deepEqual(fileAt(entry(9, "modified"), "a.txt"), { state: "present" });
  assert.deepEqual(fileAt(entry(9, "moved", {}, "old.txt"), "a.txt"), { state: "present" }, "moved to this path");
  assert.deepEqual(fileAt(entry(9, "removed"), "a.txt"), { state: "removed", number: 9 });
  assert.deepEqual(fileAt(entry(9, "moved", {}, "old.txt"), "old.txt"), { state: "moved", number: 9, to: "a.txt" }, "moved away from this path");
  assert.equal(fileAt(entry(9, "modified"), "other.txt"), null);
  assert.equal(fileAt(undefined, "a.txt"), null, "not read yet, or failed");
});

test("a file added by a merged branch: native Lore lists the branch, a Git import lists the merge", () => {
  // As read from Lore 0.15 for the same branch, made in Lore and imported from Git.
  const native = [entry(42, "modified"), entry(41, "added")];
  const merge = entry(3, "added", { git: { commit: C, parents: [C, C], merge: { state: "recorded", commits: 2, commitsListed: 2, authors: [] } } });
  const git = [entry(4, "modified", imported), merge];
  assert.deepEqual(native.map(e => mergeGap(e, "file")), [null, null]);
  assert.equal(aboutMerges(native, "file").length, 1);
  assert.match(aboutMerges(native, "file")[0]!, /branch's revisions are listed and the merge isn't/);
  assert.match(mergeGap(merge, "file")!.text, /own commits weren't imported/);
  assert.equal(aboutMerges(git, "file").length, 1);
  assert.match(aboutMerges(git, "file")[0]!, /^Imported from Git: a merge is listed as one revision, also when it added the file/);
  const both = aboutMerges([...native, ...git], "file");
  assert.deepEqual([both.length, /^For revisions made in Lore/.test(both[0]!), /^For revisions imported from Git/.test(both[1]!)], [2, true, true]);
});

test("a merge says the branch's own changes aren't listed, and leads to them only when Lore has them", () => {
  assert.equal(mergeGap(entry(5, "modified"), "file"), null);
  assert.equal(mergeGap(entry(5, "modified", { parents: [h(4), h(3)] }), "file")!.branch, h(3));
  const git = mergeGap(entry(5, "modified", { git: { commit: C, parents: [C, C], merge: { state: "not_recorded" } } }), "file");
  assert.equal(git!.branch, null);
  assert.match(git!.text, /weren't imported, so its separate changes can't be listed/);
});

test("a folder's history speaks of the folder, and lists a merge that added it instead of the branch's revisions", () => {
  assert.deepEqual([nounOf("directory"), nounOf("file"), nounOf("link"), nounOf(null), nounOf(undefined)], ["folder", "file", "file", "file or folder", "file"]);
  // As read from Lore 0.16: a branch added the folder in #16 and changed it in #17, and #18 merged it.
  const merge = entry(18, "added", { parents: [h(15), h(17)] });
  assert.deepEqual(mergeGap(merge, "folder"), { text: "This is the merge's whole change to the folder; the merged branch's own changes to it aren't listed separately.", branch: h(17) });
  assert.deepEqual(aboutMerges([merge], "folder"), [], "the rule for files would be false here");
  assert.match(endOfHistory({ entries: [merge], end: "added" }, "folder")!.text, /^The start of the recorded history: the folder was added in #18\./);
  assert.match(endOfHistory({ entries: [entry(5, "modified")], end: "unknown" }, "folder")!.text, /history of this folder stops here/);
});

test("what had the path before may have been the other kind: neither is claimed", () => {
  // A folder now, added in #4; the list goes on with what was removed in #3 and added in #1.
  const entries = [entry(5, "modified"), entry(4, "added"), entry(3, "removed"), entry(1, "added")];
  const page = { entries, next: null, pathKind: "directory" } as const;
  assert.deepEqual([0, 1, 2, 3, 4].map(i => kindAt(page, i)), ["directory", "directory", null, null, null]);
  assert.equal(endOfHistory({ entries, end: "added" }, nounOf(kindAt(page, 3)))!.text, "The start of the recorded history: the file or folder was added in #1.");
  assert.equal(aboutMerges(entries, nounOf(kindAt(page, 3))).length, 1, "the rule for files may be true again");
  assert.equal(kindAt({ entries: entries.slice(0, 2), next: { revision: h(3), path: "a.txt" }, pathKind: "directory" }, 2), null, "also for what the next page lists");
  assert.equal(kindAt({ entries: entries.slice(2), next: null, pathKind: "file" }, 2), "file", "a list that starts there knows it");
});

test("a link opens one listed file; a missing or repeated path opens none", () => {
  assert.deepEqual(linkedFile(["a.txt", "b.txt"], "b.txt"), { index: 1 });
  assert.deepEqual(linkedFile(["a.txt"], "A.txt"), { problem: "missing" });
  assert.deepEqual(linkedFile(["a.txt", "a.txt"], "a.txt"), { problem: "ambiguous" });
});
