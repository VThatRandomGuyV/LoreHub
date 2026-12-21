// Merge provenance (docs/git-import.md, "Merges"): a merge's merged commits, their authors, and
// for each file the merge changed whether it kept the merged branch's version or has a combined
// version none of its parents had. A synthetic repository with made-up names; no Lore server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitObjects, openRepository } from "../src/git.ts";
import { readCommit, TreeReader } from "../src/history.ts";
import { mergedFor, metadata, metadataProblems } from "../src/importer.ts";
import { ContentResolver, planCommit } from "../src/plan.ts";
import { fit, mergeRecord, SOURCE_NONE, SOURCE_SEVERAL, type MergedRecord } from "../src/provenance.ts";
import type { Manifest } from "../src/state.ts";
import { GitFixture, hasGit } from "./git-fixture.ts";

const skip = !hasGit && "git is not on PATH";

/**
 * main:    c1 (Alex: player, build settings) ── c2 (Alex: player) ──────────── M (Alex, conflict on the player resolved by hand)
 * feature:   └─ b1 (Bea: build settings fix) ── b2 (Bea: player) ─────────────┘
 */
function build(root: string) {
  const g = new GitFixture(root);
  g.put("Assets/Scripts/Player.cs", "class Player { int speed = 5; }\n");
  g.put("ProjectSettings/EditorBuildSettings.asset", "scenes: [Menu, Level1]\n");
  g.put("README.md", "jam\n");
  const c1 = g.commit("Start");
  g.git("checkout", "-q", "-b", "feature");
  g.author = "Bea Example";
  g.put("ProjectSettings/EditorBuildSettings.asset", "scenes: [Level1, Menu]\n");
  const b1 = g.commit("Fix the build: start in Level1\n\nLonger body.");
  g.put("Assets/Scripts/Player.cs", "class Player { int speed = 7; }\n");
  const b2 = g.commit("Faster player");
  g.git("checkout", "-q", "main");
  g.author = "Alex Example";
  g.put("Assets/Scripts/Player.cs", "class Player { int speed = 6; }\n");
  const c2 = g.commit("Tune player");
  try { g.git("-c", "user.name=Alex Example", "-c", "user.email=alex@example.test", "merge", "-q", "--no-ff", "--no-commit", "feature"); } catch { /* the conflict on Player.cs stops the merge, as expected */ }
  assert.ok(g.git("rev-parse", "-q", "--verify", "MERGE_HEAD"), "the merge is in progress");
  writeFileSync(join(g.dir, "Assets/Scripts/Player.cs"), "class Player { int speed = 6; } // resolved\n");
  g.git("add", "--", "Assets/Scripts/Player.cs");
  const merge = g.commit("Merge feature");
  return { g, c1, c2, b1, b2, merge };
}

test("a merge records its merged commits, their authors, and where each changed file came from", { skip }, async t => {
  const root = mkdtempSync(join(tmpdir(), "lorehub-gi-prov-"));
  const { g, c2, b1, b2, merge } = build(root);
  const repo = await openRepository(g.dir);
  const objects = new GitObjects(repo.path, repo.gitDir);
  t.after(async () => { await objects.close(); rmSync(root, { recursive: true, force: true }); });
  const trees = new TreeReader(objects, repo.objectFormat);
  const m = await readCommit(objects, merge);
  assert.deepEqual(m.parents, [c2, b2]);

  const record = (await mergeRecord(repo, objects, trees, m))!;
  assert.equal(record.v, 1);
  assert.equal(record.total, 2);
  assert.deepEqual(record.commits.map(c => [c[0], c[1], c[4], c[5]]), [[b1, "Bea Example", "Fix the build: start in Level1", 1], [b2, "Bea Example", "Faster player", 1]]);
  assert.equal(JSON.stringify(record).includes("@"), false, "no email address is recorded");
  assert.equal(record.pathsTotal, 2);
  assert.deepEqual(record.paths, [
    ["Assets/Scripts/Player.cs", "m", [1], -1], // none of the parents' versions (here a hand resolution, which the record does not tell apart)
    ["ProjectSettings/EditorBuildSettings.asset", "b", [0], 0], // the merged branch's version, made by b1
  ]);

  // A commit that is not a merge has no record.
  assert.equal(await mergeRecord(repo, objects, trees, await readCommit(objects, c2)), null);

  // Only imports that record provenance write it; older imports keep exactly their metadata.
  const manifest: Manifest = {
    version: 1, importId: "f".repeat(32), createdAt: "", policy: { omitUnsupported: false, omitMissingLfs: false },
    source: { path: repo.path, branch: "main", head: merge, objectFormat: "sha1", commits: 3 },
    target: { serverUrl: "lore://127.0.0.1:9", repository: "r", repositoryId: "0".repeat(32), branchId: "0".repeat(32), branchName: "main" },
  };
  const planned = await planCommit(m, trees, new ContentResolver(repo, objects), { unsupported: false, missingLfs: false });
  assert.equal(await mergedFor(manifest, repo, objects, trees, m), null, "an import started before provenance was recorded");
  const merged = await mergedFor({ ...manifest, provenance: 1 }, repo, objects, trees, m);
  assert.deepEqual(JSON.parse(merged!), record);
  const withProvenance = metadata(m, manifest, 3, planned, merged);
  assert.equal(withProvenance["git.merged"], merged);
  assert.equal(withProvenance["created-by"], "Alex Example", "the revision's author stays the merger");
  const without = metadata(m, manifest, 3, planned);
  assert.deepEqual(metadataProblems(withProvenance as Record<string, string>, withProvenance), []);
  assert.match(metadataProblems(withProvenance as Record<string, string>, without).join(), /git\.merged is set, expected none/);
  assert.match(metadataProblems(without as Record<string, string>, withProvenance).join(), /git\.merged is missing/);
});

/**
 * Review F1. main:  c1 (Alex) ── c2 (Alex: speed) ───────────────────────────────────── M (Sam, automatic: no conflict)
 *            feature: └─ b1 (Bea: health) ── b2 (Bea: mode=b) ── b3 (Bea: mode=c) ── b4 (Bea: mode=b again) ─┘
 */
test("F1: an automatic same-file merge is a combined version, not the merger's; a reintroduced or partly listed version names no single source", { skip }, async t => {
  const root = mkdtempSync(join(tmpdir(), "lorehub-gi-prov-f1-"));
  const g = new GitFixture(root);
  const player = (speed: number, health: number) => `class Player {\n  int speed = ${speed};\n  // a\n  // b\n  // c\n  // d\n  int health = ${health};\n}\n`;
  g.put("Assets/Scripts/Player.cs", player(5, 10));
  g.put("Assets/Config.txt", "mode=a\n");
  g.commit("Start");
  g.git("checkout", "-q", "-b", "feature");
  g.author = "Bea Example";
  g.put("Assets/Scripts/Player.cs", player(5, 20));
  const b1 = g.commit("More health");
  g.put("Assets/Config.txt", "mode=b\n");
  const b2 = g.commit("Mode b");
  g.put("Assets/Config.txt", "mode=c\n");
  const b3 = g.commit("Mode c");
  g.put("Assets/Config.txt", "mode=b\n");
  const b4 = g.commit("Back to mode b");
  g.git("checkout", "-q", "main");
  g.author = "Alex Example";
  g.put("Assets/Scripts/Player.cs", player(6, 10));
  g.commit("Faster player");
  g.git("-c", "user.name=Sam Example", "-c", "user.email=sam@example.test", "merge", "-q", "--no-ff", "--no-commit", "feature"); // no conflict
  g.author = "Sam Example";
  const merge = g.commit("Merge feature");
  const repo = await openRepository(g.dir);
  const objects = new GitObjects(repo.path, repo.gitDir);
  t.after(async () => { await objects.close(); rmSync(root, { recursive: true, force: true }); });
  const trees = new TreeReader(objects, repo.objectFormat);
  const m = await readCommit(objects, merge);
  assert.equal(g.git("show", `${merge}:Assets/Scripts/Player.cs`), player(6, 20).trim(), "Git combined both edits on its own");

  const record = (await mergeRecord(repo, objects, trees, m))!;
  assert.deepEqual(record.commits.map(c => c[0]), [b1, b2, b3, b4]);
  assert.deepEqual(record.paths, [
    ["Assets/Config.txt", "b", [1, 2, 3], SOURCE_SEVERAL], // b2 and b4 both produced "mode=b": no single source
    ["Assets/Scripts/Player.cs", "m", [0], SOURCE_NONE], // combined by Git: recorded as none of the parents', with no author
  ]);

  // Listing only the first two merged commits: b2 is the only one seen, but b4 is not listed, so no source is claimed.
  const capped = (await mergeRecord(repo, objects, trees, m, 2))!;
  assert.deepEqual([capped.total, capped.commits.length], [4, 2]);
  assert.deepEqual(capped.paths, [["Assets/Config.txt", "b", [1], SOURCE_NONE], ["Assets/Scripts/Player.cs", "m", [0], SOURCE_NONE]]);
});

test("the record stays within its byte budget: files go first, then commits, and the totals stay", () => {
  const commits = Array.from({ length: 40 }, (_, i): MergedRecord["commits"][number] => [String(i).padStart(40, "0"), "Bea Example", 1712944800, "+0200", "x".repeat(90), 1]);
  const paths = Array.from({ length: 400 }, (_, i): MergedRecord["paths"][number] => [`Assets/Scenes/Level${i}.unity`, "b", [i % 40], i % 40]);
  const record: MergedRecord = { v: 1, total: 60, commits, pathsTotal: 400, paths };
  const small = fit(record, 16 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(small)) <= 16 * 1024);
  assert.equal(small.commits.length, 40);
  assert.ok(small.paths.length > 0 && small.paths.length < 400);
  assert.deepEqual([small.total, small.pathsTotal], [60, 400]);
  const tiny = fit(record, 2 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(tiny)) <= 2 * 1024);
  assert.deepEqual(tiny.paths, [], "files are dropped before commits, and with them");
  assert.ok(tiny.commits.length > 0 && tiny.commits.length < 40);
});
