// Outcome, completeness and confidence as separate signals (design section 6), authors and times
// (section 9), and sidecar grouping (G1.5 PR 3). Pure functions: no DOM, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Limitation, RevisionDetail } from "@lorehub/api-types";
import { AUTHOR_UNKNOWN, gitTime, offsetMinutes, peopleOf, recordedName, timesOf } from "../src/lib/authors.ts";
import { commitIncomplete, commitSignals, fileSignals, incompleteText, outcome, reconcile } from "../src/lib/report.ts";
import { opensByDefault, sidecarAsset, sidecarOwners, textHeadline } from "../src/lib/sidecars.ts";
import { available, changeOf, coded, diffed, event, report } from "./report-data.ts";

const lim = (...codes: Limitation["code"][]): Limitation[] => codes.map(code => ({ code, count: 1 }));

test("signals come from typed limitations only: verification-only is generic, not incomplete", () => {
  const generic = diffed("a", { status: "partial", events: [event(1)], limitations: lim("unverified_class") });
  assert.deepEqual(fileSignals(generic), { completeness: { state: "complete" }, generic: true });
  assert.deepEqual(outcome(generic), { tone: "changes", text: "1 change" }, "the outcome says what was found, nothing else");

  const mixed = diffed("b", { status: "partial", limitations: lim("unverified_class", "undecoded_properties") });
  assert.deepEqual(fileSignals(mixed), { completeness: { state: "incomplete", codes: ["unverified_class", "undecoded_properties"] }, generic: false });
  assert.equal(incompleteText(fileSignals(mixed).completeness as never), "Incomplete: some properties could not be decoded");

  // Older reports (no list), an invalid list (null) and an empty list on a partial file: never generic.
  for (const limitations of [undefined, null, []]) {
    const f = diffed("c", { status: "partial", ...(limitations !== undefined && { limitations }) });
    assert.deepEqual(fileSignals(f), { completeness: { state: "incomplete", codes: null }, generic: false }, String(limitations));
  }
  // Changes found but not stored are an omission, whatever the list says.
  const dropped = diffed("d", { status: "partial", eventsNotStored: 5, limitations: lim("unverified_class") });
  assert.equal(fileSignals(dropped).completeness?.state, "incomplete");
  assert.deepEqual(fileSignals(diffed("e")), { completeness: { state: "complete" }, generic: false });
  assert.deepEqual(fileSignals(coded("f", "no_handler")), { completeness: null, generic: false });
});

test("commit signals: generic files are counted apart; files without a semantic diff don't make a commit incomplete", () => {
  const files = [
    diffed("a", { status: "partial", limitations: lim("unverified_class") }),
    diffed("b", { status: "partial", limitations: lim("unverified_class") }),
    coded("c.cs", "no_handler"),
  ];
  const changes = files.map(changeOf);
  const detail: RevisionDetail = { revision: "a".repeat(64), number: 2, parents: ["b".repeat(64)], message: null, timestamp: null, author: null, repositoryId: "0".repeat(32), base: "b".repeat(64), changes, warnings: [], incomplete: false };
  const r = reconcile(detail, available(detail.repositoryId, detail.revision, report(detail.base, files)));
  assert.equal(r.state, "available");
  const s = commitSignals(r as Extract<typeof r, { state: "available" }>, changes);
  assert.deepEqual(s, { incomplete: 0, generic: 2, failed: 0, notCompared: 0, unsupported: 0, noHandler: 1 });
  assert.equal(commitIncomplete(s), false);
  assert.equal(commitIncomplete({ ...s, incomplete: 1 }), true);
  assert.equal(commitIncomplete({ ...s, failed: 1 }), true);
});

test("recorded names: email-shaped, control or bidi characters, empty or over-long names read as unknown", () => {
  assert.equal(recordedName("  Ada Lovelace "), "Ada Lovelace");
  const bidi = `Eve${String.fromCharCode(0x202e)}x`;
  for (const bad of ["", "   ", "ada@example.com", "Ada <ada@example.com>", "a\nb", bidi, "x".repeat(257), 42, null, undefined]) {
    assert.equal(recordedName(bad), null, JSON.stringify(bad));
  }
  assert.deepEqual(peopleOf({ author: "Ada", committer: "Ada" }), { author: "Ada", committer: null }, "the committer only when different");
  assert.deepEqual(peopleOf({ author: null, committer: "Bob" }), { author: null, committer: "Bob" });
  assert.equal(AUTHOR_UNKNOWN, "Author unknown");
});

test("times: valid Git times in their offset, committed only when different; otherwise Lore's timestamp", () => {
  const authored = { seconds: 1_765_000_000, offset: "+0100" };
  const t = timesOf({ timestamp: 5, gitDates: { authored, committed: authored } });
  assert.equal(t.kind, "git");
  if (t.kind === "git") {
    assert.equal(t.committed, null);
    assert.match(t.authored.original, /\+0100$/);
    assert.equal(t.authored.ms, 1_765_000_000_000);
  }
  assert.equal(gitTime({ seconds: 0, offset: "-0530" }).original, "31 Dec 1969, 18:30 -0530");
  const later = timesOf({ timestamp: 5, gitDates: { authored, committed: { seconds: authored.seconds + 60, offset: "+0000" } } });
  assert.ok(later.kind === "git" && later.committed !== null);
  for (const offset of ["+1500", "+0160", "0100", "+01:00"]) assert.equal(offsetMinutes(offset), null, offset);
  assert.deepEqual(timesOf({ timestamp: 5, gitDates: { authored: { seconds: 1, offset: "bad" }, committed: authored } }), { kind: "lore", dated: 5 });
  assert.deepEqual(timesOf({ timestamp: null, gitDates: null }), { kind: "lore", dated: null });
  assert.deepEqual(timesOf({ timestamp: 7 }), { kind: "lore", dated: 7 }, "an older server sends no Git times");
});

test("sidecars sit under their exact asset when it changed too, and stay listed either way", () => {
  assert.equal(sidecarAsset("Assets/Door.prefab.meta"), "Assets/Door.prefab");
  assert.equal(sidecarAsset("icon.png.import"), "icon.png");
  assert.equal(sidecarAsset("player.gd.uid"), "player.gd");
  assert.equal(sidecarAsset("Assets/.meta"), null);
  assert.equal(sidecarAsset("Assets/Door.prefab"), null);
  const paths = ["Assets/Door.prefab", "Assets/Door.prefab.meta", "Assets/Folder.meta", "a.meta", "a.meta.meta", "x.gd", "x.gd.uid", "x.gd.uid"].map(path => ({ path }));
  // Door.prefab.meta → Door.prefab; Folder.meta has no changed asset; a.meta.meta's asset is itself a sidecar
  // of nothing changed, so it nests one level; a name listed twice is not chosen between.
  assert.deepEqual(sidecarOwners(paths), [-1, 0, -1, -1, 3, -1, 5, 5]);
  assert.deepEqual(sidecarOwners([{ path: "b" }, { path: "b.meta" }, { path: "b.meta.meta" }]), [-1, 0, -1], "nesting is one level");
  assert.equal(textHeadline(5, 1), "text diff +5 −1");
  assert.deepEqual([opensByDefault(25, 25), opensByDefault(40, 11)], [true, false]);
});
