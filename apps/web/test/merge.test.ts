// Merges in plain language (lib/merge.ts; owner walkthrough W1, issue #79): the merger and the
// authors of the merged commits are kept apart, and what isn't known is said, not guessed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { authorList, isLoreMerge, isMergeNote, loreMergeLead, mergedCount, mergeLead, mergeNote, mergeTitle, type Merged } from "../src/lib/merge.ts";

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

// ---------------------------------------------------------------- merges made in Lore (issue #79)

const A = "a".repeat(64), B = "b".repeat(64);
const lore = (message: string | null) => ({ message, parents: [A, B], git: null });
const brought = (commits: number, complete = true, authors: NonNullable<Merged>["authors"] = [{ name: "Ben Example", commits }]): NonNullable<Merged> =>
  ({ revision: A, commits, complete, authors: commits ? authors : [], listed: [] });

test("a merge without a message gets a title that says what it is; a real message is never replaced", () => {
  assert.equal(mergeTitle(lore(""), brought(1)), "Merge of 1 commit");
  assert.equal(mergeTitle(lore(null), brought(12)), "Merge of 12 commits");
  assert.equal(mergeTitle(lore(" \n"), brought(950, false)), "Merge of at least 950 commits");
  assert.equal(mergeTitle(lore(""), brought(0)), "Merge without new commits");
  for (const unknown of [undefined, null, brought(0, false)]) assert.equal(mergeTitle(lore(""), unknown), "Merge", "no number unless it is known");
  assert.equal(mergeTitle(lore("Merge main into main"), brought(1)), null);
  assert.equal(mergeTitle(lore("x"), brought(1)), null);
  assert.equal(mergeTitle({ message: "", parents: [A], git: null }), null, "an ordinary revision without a message stays one");
  // An imported Git merge has its own record.
  const git = (merge: Parameters<typeof mergeLead>[0]) => ({ message: "", parents: [A], git: { commit: C, parents: [C, C], merge } });
  assert.equal(mergeTitle(git({ state: "recorded", commits: 3, commitsListed: 3, authors: [] })), "Merge of 3 commits");
  assert.equal(mergeTitle(git({ state: "not_recorded" })), "Merge");
  assert.deepEqual([isLoreMerge(lore("")), isLoreMerge(git({ state: "not_recorded" })), isLoreMerge({ parents: [A], git: null })], [true, false, false]);
});

test("the panel of a merge made in Lore: how many commits, whose, and who merged them", () => {
  const lead = (m: Merged, merger: string | null = "Ann Example", same?: true) => loreMergeLead(m, same ? { sameAsBase: true } : {}, merger);
  assert.equal(lead(brought(3, true, [{ name: "Cy Example", commits: 2 }, { name: "Ben Example", commits: 1 }])),
    "This merge brings in 3 commits, written by Cy Example and Ben Example. Ann Example made the merge, not necessarily its changes. This revision shows the merge's whole change against its first parent.");
  assert.equal(lead(brought(1), "Ben Example"), "This merge brings in 1 commit, written by Ben Example, who also made the merge. This revision shows the merge's whole change against its first parent.");
  assert.match(lead(brought(950, false), "Ben Example"), /at least 950 commits, written by Ben Example, as far as LoreHub counted\. Ben Example made the merge, not/);
  assert.match(lead(brought(2, true, [{ name: null, commits: 2 }]), null), /written by unrecorded authors\. Whoever made the merge did not necessarily make its changes\./);
  // What isn't known is said so.
  assert.match(lead(brought(0, false)), /^How many commits this merge brings in is not known/);
  assert.match(lead(null), /^LoreHub could not look up/);
  assert.match(lead(undefined), /^Looking up/);
  assert.deepEqual([brought(1), brought(2, false), brought(0), brought(0, false)].map(mergedCount), ["1 commit", "at least 2 commits", "no new commits", null]);
});

test("a merge is said to have left the files as they were only when the API says so", () => {
  const same = "This merge left the files as they were: they are the same as in its first parent.", dropped = " What the merged commits changed was there already or was not kept.";
  const kept = loreMergeLead(brought(1), { sameAsBase: true }, "Ann Example");
  assert.ok(kept.endsWith(same + dropped) && !kept.includes("whole change"));
  assert.equal(loreMergeLead(brought(0), { sameAsBase: true }, "Ann Example"), `This merge brings in no new commits: its second parent was already part of the first one's history. ${same}`);
  assert.ok(!loreMergeLead(brought(1), {}, "Ann Example").includes("left the files"));
  // The same for an imported Git merge, whatever is known of its commits.
  const git = recorded([{ name: "Bea Example", commits: 1 }], 1).git.merge;
  assert.ok(mergeLead(git, "Alex Example", 2, true).endsWith(same + dropped));
  assert.ok(!mergeLead(git, "Alex Example", 2, true).includes("whole change"));
  for (const state of ["not_recorded", "unreadable"] as const) assert.ok(mergeLead({ state }, null, 2, true).endsWith(same + dropped), state);
  assert.ok(!mergeLead(git, "Alex Example", 2).includes("left the files"));
});

test("only the revision's own note about its first parent is replaced by the panel", () => {
  assert.ok(isMergeNote(`merge revision: changes are listed against the first parent ${A}`));
  for (const other of ["merge revision: changes are listed against the first parent ", `Assets/merge revision: changes are listed against the first parent ${A}`, "Props: directory added"]) assert.ok(!isMergeNote(other), other);
});
