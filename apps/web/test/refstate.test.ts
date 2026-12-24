// Branch-following versus pinned ref state, the historical banner, the Commits tab and
// history pagination (roadmap item 3a). Pure functions: no DOM, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { shortHash } from "../src/lib/format.ts";
import { behindMessage, commitsTab, historyPager, latestLink, needsHeadLookup, pinnedLabel, refState } from "../src/lib/refstate.ts";
import { routes } from "../src/lib/routes.ts";

const r3 = "3a".repeat(32);
const r5 = "5b".repeat(32);
const cursor = "c0".repeat(32);
const next = "d1".repeat(32);
const last = "e2".repeat(32);

test("a branch route follows its branch: the head it just resolved, no second lookup", () => {
  assert.deepEqual(refState(r5, "main", {}, true), { kind: "branch", branch: "main", revision: r5 });
  assert.equal(needsHeadLookup("main", true), false);
});

test("a hash-pinned route never follows a branch: at the known head it stays pinned, without a banner (F080)", () => {
  assert.equal(needsHeadLookup("main", false), true);
  // Its hash is the head resolved on this visit: still the pinned identity, no historical claim.
  assert.deepEqual(refState(r5, "main", { resolved: { branch: "main", revision: r5 } }), { kind: "pinned", revision: r5, branch: "main", atHead: true });
  // A known non-head revision: the banner's state, with the branch's own spelling and the head.
  assert.deepEqual(refState(r3, "MAIN", { resolved: { branch: "main", revision: r5 } }), { kind: "behind", branch: "main", revision: r3, head: r5 });
  // Only a branch route follows, and a branch route needs a branch.
  assert.equal(refState(r5, "main", { resolved: { branch: "main", revision: r5 } }, false).kind, "pinned");
  assert.equal(refState(r5, null, {}, true).kind, "pinned");
});

test("nothing is guessed: no branch context, or a head not (yet) known, is pinned without a banner", () => {
  assert.equal(needsHeadLookup(null, false), false);
  assert.deepEqual(refState(r3, null, {}), { kind: "pinned", revision: r3, branch: null, atHead: false });
  // Even a resolved head of some branch doesn't make a context-free page "behind" or "at head".
  assert.deepEqual(refState(r3, null, { resolved: { branch: "main", revision: r5 } }), { kind: "pinned", revision: r3, branch: null, atHead: false });
  assert.deepEqual(refState(r5, null, { resolved: { branch: "main", revision: r5 } }), { kind: "pinned", revision: r5, branch: null, atHead: false });
  // Still resolving, or the lookup failed (branch_not_found, network): pinned, branch kept as context.
  assert.deepEqual(refState(r3, "main", {}), { kind: "pinned", revision: r3, branch: "main", atHead: false });
  assert.deepEqual(refState(r3, "main", { resolved: undefined }), { kind: "pinned", revision: r3, branch: "main", atHead: false });
});

test("pinned label and banner text show the revision number when known, the short hash always", () => {
  assert.equal(pinnedLabel(r3, 3), `${shortHash(r3)} · r3`);
  assert.equal(pinnedLabel(r3, undefined), shortHash(r3));
  const behind = { kind: "behind" as const, branch: "main", revision: r3, head: r5 };
  assert.equal(behindMessage(behind, 3), `You're viewing r3 (${shortHash(r3)}), not the latest on main.`);
  assert.equal(behindMessage(behind, null), `You're viewing ${shortHash(r3)}, not the latest on main.`);
});

test("View latest and the branch picker open the branch routes, which resolve the head on arrival", () => {
  assert.equal(latestLink("local", "g", "code", "main"), routes.files("local", "g", "main"));
  assert.equal(latestLink("local", "g", "commits", "feature/x"), "/local/g/history?branch=feature%2Fx");
});

test("the Commits tab follows branch context, even from an older snapshot; otherwise it stays pinned", () => {
  // Code pinned to r3, reached from main: Commits shows main's current head, not r3's history.
  assert.equal(commitsTab("local", "g", r3, "main"), "/local/g/history?branch=main");
  // A branch route with the default branch (no name in the address yet).
  assert.equal(commitsTab("local", "g", undefined, null, true), "/local/g/history");
  // A deliberate pinned link without branch context keeps the pinned history.
  assert.equal(commitsTab("local", "g", r3, null), routes.history("local", "g", r3));
  assert.equal(commitsTab("local", "g", undefined, null), null);
});

test("history pages stay anchored to the resolved head and cursor, so a push can't shift them", () => {
  // First page of the branch route: anchored to the head resolved on this visit (r5).
  const first = historyPager("local", "g", r5, null, { nextCursor: cursor }, "main");
  assert.deepEqual(first, { newer: null, older: `/local/g/history/${r5}?cursor=${cursor}&branch=main` });
  // Older from there: same anchor, the API's next cursor. Newer is the page before, here the anchor's first one.
  assert.deepEqual(historyPager("local", "g", r5, cursor, { nextCursor: next, previousCursor: r5 }, "main"), {
    newer: { to: `/local/g/history/${r5}?branch=main`, label: "Newer" },
    older: `/local/g/history/${r5}?cursor=${next}&branch=main`,
  });
  // The last page: no Older, and Newer goes back one page, not to the first (#83).
  assert.deepEqual(historyPager("local", "g", r5, last, { nextCursor: null, previousCursor: next }, "main"),
    { newer: { to: `/local/g/history/${r5}?cursor=${next}&branch=main`, label: "Newer" }, older: null });
  // A deliberate pinned history keeps its own anchor (r3), whatever the branch's head is now.
  assert.equal(historyPager("local", "g", r3, null, { nextCursor: cursor }, null).older, `/local/g/history/${r3}?cursor=${cursor}`);
});

test("where the page before isn't known, the way back is the first page and is called that", () => {
  const newest = { to: `/local/g/history/${r5}?branch=main`, label: "Newest" };
  assert.deepEqual(historyPager("local", "g", r5, cursor, { nextCursor: next, previousCursor: null }, "main").newer, newest);
  assert.deepEqual(historyPager("local", "g", r5, cursor, undefined, "main"), { newer: newest, older: null }, "a page that couldn't be read");
  assert.equal(historyPager("local", "g", r5, r5, { nextCursor: next, previousCursor: null }, "main").newer, null, "a cursor at the anchor is the first page");
});
