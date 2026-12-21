// Git merge provenance read from revision metadata (docs/git-import.md, "Merges"): the importer's
// `git.merged` record is checked field by field; a merge without it says so rather than guessing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { gitOrigin } from "../src/browse.ts";

const C = (n: number) => String(n).repeat(40).slice(0, 40);
const merge = { "git.commit": C(9), "git.parents": `${C(1)} ${C(2)}` };
const record = {
  v: 1, total: 3,
  commits: [[C(3), "Bea Example", 1712948400, "+0200", "Fix the build", 1], [C(4), "Bea Example", 1712952000, "+0200", "Faster \u202Eplayer", 1], [C(5), "cy@example.test", 0, "+0000", "Merge main into feature", 2]],
  pathsTotal: 3,
  paths: [["Assets/Scripts/Player.cs", "m", [1], -1], ["ProjectSettings/EditorBuildSettings.asset", "b", [0], 0]],
};

test("a recorded merge: merged commits with their authors, and each file's origin", () => {
  const { origin, detail } = gitOrigin({ ...merge, "git.merged": JSON.stringify(record) });
  assert.deepEqual(origin, {
    commit: C(9), parents: [C(1), C(2)],
    merge: { state: "recorded", commits: 3, commitsListed: 3, authors: [{ name: "Bea Example", commits: 2 }, { name: null, commits: 1 }] },
  });
  assert.equal(detail!.commits[1]!.subject, "Faster \uFFFDplayer", "a bidi override is never shown");
  assert.equal(detail!.commits[2]!.author, null, "an email address is never shown as a name");
  assert.deepEqual([detail!.commits[0]!.authored, detail!.commits[2]!.authored, detail!.commits[2]!.merge], [{ seconds: 1712948400, offset: "+0200" }, null, true]);
  assert.deepEqual(detail!.paths, [
    { path: "Assets/Scripts/Player.cs", origin: "combined_in_merge", commits: [1], source: null, version: "not_established" },
    { path: "ProjectSettings/EditorBuildSettings.asset", origin: "merged_branch", commits: [0], source: 0, version: "one_commit" },
  ]);
  assert.equal(detail!.pathsTotal, 3, "more files than listed are counted");
});

test("F1: a file version's source is claimed only when one listed commit produced it and every merged commit is listed", () => {
  const paths = [["a.cs", "b", [0, 1], -2], ["b.cs", "b", [], -1], ["c.cs", "b", [0], -1], ["d.cs", "b", [1], 1]];
  const versions = (r: object) => gitOrigin({ ...merge, "git.merged": JSON.stringify(r) }).detail!.paths.map(p => [p.path, p.version, p.source]);
  assert.deepEqual(versions({ ...record, pathsTotal: 4, paths }), [
    ["a.cs", "several_commits", null], ["b.cs", "branch_did_not_change", null], ["c.cs", "not_established", null], ["d.cs", "one_commit", 1],
  ]);
  // Two of three merged commits listed: an unlisted one may have produced the same version, or changed the file.
  const partial = { ...record, total: 3, commits: record.commits.slice(0, 2), pathsTotal: 4, paths };
  assert.deepEqual(versions(partial).map(v => v.slice(1)), [["several_commits", null], ["not_established", null], ["not_established", null], ["not_established", null]]);
  // A combined version never carries a source.
  assert.deepEqual(gitOrigin({ ...merge, "git.merged": JSON.stringify({ ...record, paths: [["x.cs", "m", [0], 0]] }) }).origin?.merge, { state: "unreadable" });
});

test("an older import's merge is acknowledged as not recorded; a bad record is unreadable; other revisions have no merge", () => {
  assert.deepEqual(gitOrigin(merge), { origin: { commit: C(9), parents: [C(1), C(2)], merge: { state: "not_recorded" } }, detail: null });
  for (const bad of ["{", "[]", JSON.stringify({ ...record, v: 2 }), JSON.stringify({ ...record, total: 1 }),
    JSON.stringify({ ...record, paths: [["a", "b", [7], -1]] }), JSON.stringify({ ...record, commits: [["zz", "x", 0, "+0000", "s", 1]] }), 7, "x".repeat(300_000)]) {
    assert.deepEqual(gitOrigin({ ...merge, "git.merged": bad }).origin?.merge, { state: "unreadable" }, String(bad).slice(0, 40));
  }
  assert.deepEqual(gitOrigin({ "git.commit": C(9), "git.parents": C(1) }), { origin: { commit: C(9), parents: [C(1)], merge: null }, detail: null });
  assert.deepEqual(gitOrigin({ message: "native Lore revision" }), { origin: null, detail: null });
  assert.deepEqual(gitOrigin({ "git.commit": C(9), "git.parents": "nope" }), { origin: null, detail: null });
});
