// Outcome, completeness and confidence as separate signals (design section 6), authors and times
// (section 9), and sidecar grouping (G1.5 PR 3). Pure functions: no DOM, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Limitation, RevisionDetail } from "@lorehub/api-types";
import { AUTHOR_UNKNOWN, gitTime, offsetMinutes, peopleOf, recordedName, timesOf, validGitDate } from "../src/lib/authors.ts";
import { commitIncomplete, commitSignals, fileSignals, incompleteText, LIMITATION_CODES, outcome, reconcile, validLimitations } from "../src/lib/report.ts";
import { createApi } from "../src/lib/api.ts";
import { RepositoryIdentities } from "../src/lib/identity.ts";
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
  assert.equal(gitTime({ seconds: 0, offset: "-0530" })!.original, "31 Dec 1969, 18:30 -0530");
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

// ---------------------------------------------------------------- review round 1 (F176, F177)

test("F176: a Git time shifted by its offset past the Date range falls back to Lore's timestamp, at both ends", () => {
  const MAX = 8_640_000_000_000; // seconds: the edge of JavaScript's Date range
  const ok = { seconds: 1_765_000_000, offset: "+0000" };
  for (const bad of [{ seconds: MAX, offset: "+0100" }, { seconds: -MAX, offset: "-0100" }, { seconds: MAX + 1, offset: "+0000" }, { seconds: 1.5, offset: "+0000" }]) {
    assert.equal(validGitDate(bad), false, JSON.stringify(bad));
    assert.equal(gitTime(bad), null, "never throws");
    for (const gitDates of [{ authored: bad, committed: ok }, { authored: ok, committed: bad }]) {
      assert.deepEqual(timesOf({ timestamp: 5, gitDates }), { kind: "lore", dated: 5 }, JSON.stringify(gitDates));
    }
  }
  // The edges themselves, shifted inward or not at all, are shown.
  for (const edge of [{ seconds: MAX, offset: "+0000" }, { seconds: MAX, offset: "-0100" }, { seconds: -MAX, offset: "+0100" }]) {
    assert.equal(validGitDate(edge), true, JSON.stringify(edge));
    assert.equal(typeof gitTime(edge)!.original, "string");
  }
});

test("F177: limitations are valid whole or not at all, by the server's rules", () => {
  const one = (code: string, count: unknown = 1) => ({ code, count });
  assert.deepEqual(validLimitations([one("unverified_class", 3)], "partial"), [{ code: "unverified_class", count: 3 }]);
  assert.deepEqual(validLimitations([], "ok"), []);
  const bad: Array<[string, unknown, string]> = [
    ["duplicate code", [one("unverified_class"), one("unverified_class")], "partial"],
    ["zero count", [one("unverified_class", 0)], "partial"],
    ["negative count", [one("unverified_class", -1)], "partial"],
    ["count over 1,000,000", [one("unverified_class", 1_000_001)], "partial"],
    ["fractional count", [one("unverified_class", 1.5)], "partial"],
    ["count as text", [one("unverified_class", "1")], "partial"],
    ["unknown code", [one("made_up")], "partial"],
    ["extra key", [{ code: "unverified_class", count: 1, note: "x" }], "partial"],
    ["not an object", ["unverified_class"], "partial"],
    ["more than 16 entries", Array.from({ length: 17 }, () => one("unverified_class")), "partial"],
    ["empty on a partial result", [], "partial"],
    ["entries on a result that is not partial", [one("unverified_class")], "ok"],
    ["not a list", { code: "unverified_class", count: 1 }, "partial"],
  ];
  for (const [what, value, status] of bad) assert.equal(validLimitations(value, status), null, what);
  // Every code once is a valid list.
  assert.equal(LIMITATION_CODES.length, 13);
  assert.equal(validLimitations(LIMITATION_CODES.map(c => one(c)), "partial")!.length, 13);
});

test("F177: a malformed verification-only list never makes a partial file generic", () => {
  const malformed = [
    [{ code: "unverified_class", count: 1 }, { code: "unverified_class", count: 1 }],
    [{ code: "unverified_class", count: 0 }],
    [{ code: "unverified_class", count: 2_000_000 }],
  ] as unknown as Limitation[][];
  for (const limitations of malformed) {
    const f = diffed("a", { status: "partial", events: [event(1)], limitations });
    assert.deepEqual(fileSignals(f), { completeness: { state: "incomplete", codes: null }, generic: false }, JSON.stringify(limitations));
  }
});

test("F177: the API client reads a malformed limitation list as none, whole, and keeps the rest of the report", async () => {
  const ID = "a".repeat(32), REV = "1".repeat(64), BASE = "2".repeat(64);
  const read = async (limitations: unknown) => {
    const file = { ...diffed("Content/M.umap", { status: "partial", events: [event(1)] }), semantic: { ...diffed("x", { status: "partial", events: [event(1)] }).semantic!, limitations } };
    const body = available(ID, REV, report(BASE, [file as never]));
    const api = createApi(async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } }), new RepositoryIdentities());
    const got = await api.report("s", "g", REV);
    assert.equal(got.state, "available");
    return got.state === "available" ? got.report.files[0]!.semantic!.limitations : undefined;
  };
  assert.deepEqual(await read([{ code: "unverified_class", count: 1 }]), [{ code: "unverified_class", count: 1 }]);
  assert.equal(await read([{ code: "unverified_class", count: 1 }, { code: "unverified_class", count: 1 }]), null, "duplicates");
  assert.equal(await read([{ code: "unverified_class", count: 1 }, { code: "undecoded_properties", count: 0 }]), null, "one bad entry voids the list");
  assert.equal(await read(Array.from({ length: 17 }, (_, i) => ({ code: LIMITATION_CODES[i % 13], count: 1 }))), null, "overlong");
});
