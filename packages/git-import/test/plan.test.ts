// Planning against recorded omissions (F159) and verify's checks of the mapping and its Git
// provenance (F160), on small Git repositories, without a Lore server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitObjects, openRepository, type GitRepository } from "../src/git.ts";
import { EMPTY_SHA256, readCommit, TreeReader } from "../src/history.ts";
import { chainProblems, mappingProblems, metadata, metadataProblems } from "../src/importer.ts";
import { inventory } from "../src/inventory.ts";
import { ContentResolver, planCommit, UnsupportedContentError } from "../src/plan.ts";
import { ImportState, type Manifest, type MappingRecord } from "../src/state.ts";
import { verifyImport } from "../src/verify.ts";
import { GitFixture, hasGit, lfsPointer, sha256 } from "./git-fixture.ts";

const skip = !hasGit && "git is not on PATH";
const strict = { unsupported: false, missingLfs: false };
const lenient = { unsupported: true, missingLfs: true };

/** Temporary directories and git processes of one test: the processes are closed before the directories go. */
function scope(t: { after(fn: () => Promise<void>): void }) {
  const closers: Array<() => Promise<void>> = [];
  const dirs: string[] = [];
  t.after(async () => {
    for (const c of closers.reverse()) await c();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  return {
    dir(): string {
      const d = mkdtempSync(join(tmpdir(), "lorehub-gi-plan-"));
      dirs.push(d);
      return d;
    },
    objects(repo: GitRepository): GitObjects {
      const o = new GitObjects(repo.path, repo.gitDir);
      closers.push(() => o.close());
      return o;
    },
  };
}

function planner(sc: ReturnType<typeof scope>, repo: GitRepository) {
  const objects = sc.objects(repo);
  const trees = new TreeReader(objects, repo.objectFormat);
  // A fresh resolver per call: LFS availability is looked at once per resolver.
  return async (oid: string, policy = lenient, recorded?: Array<{ path: string; reason: string }>) =>
    planCommit(await readCommit(objects, oid), trees, new ContentResolver(repo, objects), policy, recorded);
}

test("F159: an omission is fixed when recorded; a later fetch or removal of the LFS object does not change the revision's expected tree", { skip }, async t => {
  const sc = scope(t);
  const g = new GitFixture(sc.dir());
  const art = Buffer.from("the hero texture");
  g.put("a.txt", "a\n");
  g.putLfs("art/hero.bin", art, false);
  const c1 = g.commit("one");
  const repo = await openRepository(g.dir);
  const plan = planner(sc, repo);

  const live = await plan(c1);
  assert.deepEqual(live.omitted.map(o => [o.path, o.reason]), [["art/hero.bin", "lfs_missing"]]);
  await assert.rejects(plan(c1, strict), UnsupportedContentError);
  const recorded = live.omitted.map(o => ({ path: o.path, reason: o.reason }));

  g.storeLfs(art); // fetched after the revision was imported
  assert.deepEqual((await plan(c1)).omitted, [], "a new import would now include it");
  const lfsOmitted = { unsupported: false, missingLfs: true }; // the import's options
  const fixed = await plan(c1, lfsOmitted, recorded);
  assert.deepEqual([[...fixed.files.keys()], fixed.problems], [["a.txt"], []], "the imported revision keeps its omission");
  // F160: a recorded omission the import's options do not allow is a problem, also when read back.
  assert.match((await plan(c1, strict, recorded)).problems.join(), /art\/hero\.bin: recorded as omitted \(lfs_missing\), which the import's options do not allow/);
  assert.match((await plan(c1, { unsupported: true, missingLfs: false }, recorded)).problems.join(), /do not allow/);

  // Recorded with the file (nothing omitted), then the object is removed locally: still planned
  // from the pointer, so verify can compare it with Lore's copy.
  const withFile = await plan(c1, strict, []);
  g.unstoreLfs(art);
  const after = await plan(c1, strict, []);
  assert.deepEqual([...after.files.keys()].sort(), ["a.txt", "art/hero.bin"]);
  assert.equal(after.files.get("art/hero.bin")!.content.key, withFile.files.get("art/hero.bin")!.content.key);

  // A record Git does not explain, and an unsupported entry not recorded, are problems.
  assert.match((await plan(c1, lfsOmitted, [{ path: "a.txt", reason: "lfs_missing" }])).problems.join(), /a\.txt: recorded as an omitted LFS file/);
  assert.match((await plan(c1, lfsOmitted, [{ path: "art/hero.bin", reason: "lfs_missing" }, { path: "art/hero.bin", reason: "lfs_missing" }])).problems.join(), /recorded as omitted twice/);
});

test("F159: zero-byte LFS pointers must name the empty object; extension pointers are unsupported, never resolved", { skip }, async t => {
  const sc = scope(t);
  const g = new GitFixture(sc.dir());
  g.put("empty-ok.bin", lfsPointer(EMPTY_SHA256, 0));
  g.put("empty-wrong.bin", lfsPointer(sha256("not empty"), 0));
  const data = Buffer.from("stored after a transform");
  g.storeLfs(data);
  g.put("ext.bin", lfsPointer(sha256(data), data.length, [`ext-0-foo sha256:${"b".repeat(64)}`]));
  const c1 = g.commit("pointers");
  const plan = planner(sc, await openRepository(g.dir));
  const p = await plan(c1);
  assert.deepEqual([...p.files.keys()], ["empty-ok.bin"]);
  const empty = p.files.get("empty-ok.bin")!.content;
  assert.deepEqual([empty.kind, empty.key, empty.size], ["lfs", `lfs:${EMPTY_SHA256}`, 0], "an empty LFS object needs no file in the store");
  assert.deepEqual(p.omitted.map(o => [o.path, o.reason]).sort(), [["empty-wrong.bin", "lfs_invalid"], ["ext.bin", "lfs_extension"]]);
  await assert.rejects(plan(c1, { unsupported: false, missingLfs: true }), /empty-wrong\.bin \(lfs_invalid\).*ext\.bin \(lfs_extension\)|ext\.bin \(lfs_extension\).*empty-wrong\.bin \(lfs_invalid\)/);
  const inv = await inventory(g.dir, "main", strict);
  assert.match(inv.blockers.join(), /1 lfs_extension, 1 lfs_invalid/);
});

test("F160: the mapping must be a gapless prefix of the pinned chain; metadata must be exactly what the commit gives", { skip }, async t => {
  const sc = scope(t);
  const g = new GitFixture(sc.dir());
  const chain: string[] = [];
  for (const n of ["one", "two", "three"]) { g.put(`${n}.txt`, n); chain.push(g.commit(n)); }
  const repo = await openRepository(g.dir);
  const objects = sc.objects(repo);
  const trees = new TreeReader(objects, repo.objectFormat);
  const m: Manifest = {
    version: 1, importId: "f".repeat(32), createdAt: "", policy: { omitUnsupported: false, omitMissingLfs: false },
    source: { path: repo.path, branch: "main", head: chain[2]!, objectFormat: "sha1", commits: 3 },
    target: { serverUrl: "lore://127.0.0.1:9", repository: "r", repositoryId: "0".repeat(32), branchId: "0".repeat(32), branchName: "main" },
  };
  const records: MappingRecord[] = [];
  for (let i = 0; i < 3; i++) {
    const c = await readCommit(objects, chain[i]!);
    const who = { name: c.author.name, email: c.author.email, seconds: c.author.seconds, offset: c.author.offset };
    records.push({ index: i + 1, git: c.oid, lore: String(i + 1).repeat(64), loreParent: i ? String(i).repeat(64) : null, gitParents: c.parents, gitTree: c.tree, author: who, committer: who, subject: c.message.trim(), omitted: [], importedAt: "" });
  }
  assert.deepEqual(mappingProblems(m, chain, records), []);
  assert.deepEqual(mappingProblems(m, chain, records.slice(0, 2)), [], "a prefix is fine (incomplete)");
  assert.match(mappingProblems(m, chain, [records[0]!, records[2]!]).join(), /record 2 has index 3: a record is missing/);
  assert.match(mappingProblems(m, chain, [records[0]!, { ...records[1]!, loreParent: null }]).join(), /not built on the record before it/);
  assert.match(mappingProblems(m, chain, [records[0]!, { ...records[1]!, lore: records[0]!.lore, loreParent: records[0]!.lore }]).join(), /repeats Lore revision/);
  assert.match(mappingProblems({ ...m, source: { ...m.source, commits: 2 } }, chain, records).join(), /import\.json says 2/);
  // F160: commits.txt must be the pinned head's actual first-parent chain, entry by entry.
  assert.deepEqual(await chainProblems(repo, m, chain), []);
  const altered = [chain[0]!, "e".repeat(40), chain[2]!];
  assert.match((await chainProblems(repo, m, altered)).join(), /commits\.txt entry 2 is e{40}, the pinned head's first-parent history has /);
  assert.match((await chainProblems(repo, m, chain.slice(1))).join(), /holds 2 commit\(s\), the pinned head's first-parent history has 3/);
  assert.match((await chainProblems({ ...repo, shallow: true }, m, chain)).join(), /shallow/);

  const c2 = await readCommit(objects, chain[1]!);
  const planned = await planCommit(c2, trees, new ContentResolver(repo, objects), strict, []);
  const expected = metadata(c2, m, 2, planned);
  const actual = { ...expected } as Record<string, string | number>;
  assert.deepEqual(metadataProblems(actual, expected), []);
  assert.match(metadataProblems({ ...actual, [ "lorehub.import-index" ]: 3 }, expected).join(), /lorehub\.import-index/);
  assert.match(metadataProblems({ ...actual, "git.parents": "" }, expected).join(), /git\.parents/);
  assert.match(metadataProblems({ ...actual, "committed-by": "Mallory" }, expected).join(), /committed-by/);
  assert.match(metadataProblems({ ...actual, "lorehub.omitted": "[]" }, expected).join(), /lorehub\.omitted is set, expected none/);

  // verify reports a gap in the mapping as a problem, without reaching the server.
  const stateDir = join(sc.dir(), "state");
  const state = new ImportState(stateDir);
  const unlock = state.acquire(true);
  state.create(m, chain);
  for (const r of [records[0]!, records[2]!]) state.appendMapping(r);
  unlock();
  const result = await verifyImport({ stateDir, repoPath: g.dir });
  assert.equal(result.checked, 0);
  assert.equal(existsSync(join(stateDir, "verify")), false, "verify made no instance directory for a state it refused");
  assert.match(result.problems.join(), /a record is missing/);
  assert.equal(result.complete, false);
  // An altered record (another author email) fails the same way, before any revision is read.
  writeFileSync(join(stateDir, "mapping.jsonl"), [records[0]!, { ...records[1]!, index: 3 }].map(r => JSON.stringify(r)).join("\n") + "\n");
  assert.match((await verifyImport({ stateDir, repoPath: g.dir })).problems.join(), /index 3/);
  // A same-length commits.txt with an intermediate commit replaced: refused against Git, before any revision is read.
  writeFileSync(join(stateDir, "mapping.jsonl"), JSON.stringify(records[0]) + "\n");
  writeFileSync(join(stateDir, "commits.txt"), altered.join("\n") + "\n");
  const tampered = await verifyImport({ stateDir, repoPath: g.dir });
  assert.deepEqual([tampered.checked, tampered.problems.length > 0], [0, true]);
  assert.match(tampered.problems.join(), /commits\.txt entry 2/);
});
