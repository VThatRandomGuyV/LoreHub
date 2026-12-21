// What the file history page says about its list (lib/filehistory.ts, W6).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { FileHistoryEntry } from "@lorehub/api-types";
import { endOfHistory, linkedFile, mergeGap, startsOverAt } from "../src/lib/filehistory.ts";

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
  const end = (e: FileHistoryEntry, why: "added" | "search_limit" | "copied" | "unknown" | null) => endOfHistory({ entries: [entry(9, "modified"), e], end: why });
  assert.deepEqual(end(entry(1, "added"), "added"), { text: "The start of the recorded history: the file was added in #1.", gap: false });
  assert.match(end(entry(5, "added"), "added")!.text, /If it had another name before, and the rename wasn't recorded in Lore as a move/);
  assert.match(end(entry(5, "added", imported), "added")!.text, /a Git import records a rename as a removal and an addition/);
  assert.match(end(entry(900, "added"), "search_limit")!.text, /did not search the whole history/);
  assert.deepEqual([end(entry(5, "copied", {}, "b.txt"), "copied")!.gap, end(entry(5, "modified"), "unknown")!.gap], [true, true]);
  assert.match(end(entry(5, "copied", {}, "b.txt"), "copied")!.text, /copied in #5 from b\.txt/);
  assert.equal(end(entry(5, "modified"), null), null, "older changes follow");
});

test("a merge says the branch's own changes aren't listed, and leads to them only when Lore has them", () => {
  assert.equal(mergeGap(entry(5, "modified")), null);
  assert.equal(mergeGap(entry(5, "modified", { parents: [h(4), h(3)] }))!.branch, h(3));
  const git = mergeGap(entry(5, "modified", { git: { commit: C, parents: [C, C], merge: { state: "not_recorded" } } }));
  assert.equal(git!.branch, null);
  assert.match(git!.text, /aren't listed separately/);
});

test("a link opens one listed file; a missing or repeated path opens none", () => {
  assert.deepEqual(linkedFile(["a.txt", "b.txt"], "b.txt"), { index: 1 });
  assert.deepEqual(linkedFile(["a.txt"], "A.txt"), { problem: "missing" });
  assert.deepEqual(linkedFile(["a.txt", "a.txt"], "a.txt"), { problem: "ambiguous" });
});
