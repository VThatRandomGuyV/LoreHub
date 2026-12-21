// Imported Git merges in plain language (lib/merge.ts; owner walkthrough W1): the merger and the
// authors of the merged commits are kept apart, and an import without the record says so.
import { test } from "node:test";
import assert from "node:assert/strict";
import { authorList, mergeLead, mergeNote } from "../src/lib/merge.ts";

const C = "c".repeat(40);
const recorded = (authors: { name: string | null; commits: number }[], commits = 3, commitsListed = commits) =>
  ({ parents: ["a".repeat(64), "b".repeat(64)], git: { commit: C, parents: [C, C], merge: { state: "recorded" as const, commits, commitsListed, authors } } });

test("a recorded merge names the authors of its merged commits, not only the merger", () => {
  assert.equal(mergeNote(recorded([{ name: "Bea Example", commits: 2 }, { name: "Cy Example", commits: 1 }])), "merge of 3 commits by Bea Example and Cy Example");
  assert.equal(mergeNote(recorded([{ name: "Bea Example", commits: 150 }], 160, 150)), "merge of 160 commits by Bea Example (authors of 10 more commits not recorded)");
  assert.equal(authorList([{ name: "A", commits: 4 }, { name: "B", commits: 3 }, { name: "C", commits: 2 }, { name: "D", commits: 1 }, { name: null, commits: 1 }]), "A, B, C and 2 others");
  assert.equal(authorList([{ name: "a@b.example", commits: 1 }]), "unrecorded authors", "an email address is never shown");
  const lead = mergeLead(recorded([{ name: "Bea Example", commits: 3 }]).git.merge, "Alex Example", 2);
  assert.match(lead, /written by Bea Example\. Alex Example made the merge, not necessarily its changes\./);
});

test("an older import's merge says the merged commits were not recorded; other revisions get no note", () => {
  const old = { parents: ["a".repeat(64), "b".repeat(64)], git: { commit: C, parents: [C, C], merge: { state: "not_recorded" as const } } };
  assert.equal(mergeNote(old), "merge · merged commits not recorded");
  assert.match(mergeLead(old.git.merge, "Alex Example", 2), /did not record the merged commits.*Alex Example made the merge, not necessarily its changes/);
  assert.equal(mergeNote({ parents: ["a".repeat(64)], git: { commit: C, parents: [C], merge: null } }), null);
  assert.equal(mergeNote({ parents: ["a".repeat(64), "b".repeat(64)] }), "merge", "a native Lore merge keeps its plain note");
  assert.equal(mergeNote({ parents: [] }), null);
});
