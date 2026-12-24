// Live import (G1) against a real Lore 0.15 server. Skipped unless
//
//   LOREHUB_LORE_IMPORT_SERVER   a DISPOSABLE Lore server, e.g. lore://127.0.0.1:41337. The tests
//                                CREATE new repositories there (g1-import-test-<random>) and push
//                                synthetic histories into them. Never point it at a real server.
//
// 1. The demo repository (scripts/git-import-demo-repo.ts, needs `git`): import in two runs, a
//    crash that leaves a complete mapping record without its newline (F158), resume with
//    adoption, an idempotent rerun, verify byte for byte, a refused second import.
// 2. Omitted LFS (F159, F160): an object missing when its commit is imported, fetched before
//    the next run; verify while incomplete, when complete, after the object is removed again, and
//    with a mapping record removed.
// 3. Changes in letter case (issue #80; needs Lore 0.16): names of files and folders, alone and
//    with other changes, in two runs; verify byte for byte; Lore follows a file through them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRepository, LoreSession } from "../../lore-client/src/sdk.ts";
import { ImportRefused, runImport } from "../src/importer.ts";
import { verifyImport } from "../src/verify.ts";
import { CASE_HISTORY, commitCaseHistory } from "./case-history.ts";
import { GitFixture } from "./git-fixture.ts";

const SERVER = process.env.LOREHUB_LORE_IMPORT_SERVER;
const skip = !SERVER && "set LOREHUB_LORE_IMPORT_SERVER to a disposable Lore server (the tests create repositories there)";
const strict = { unsupported: false, missingLfs: false };

async function newTarget(root: string): Promise<string> {
  const name = `g1-import-test-${randomBytes(4).toString("hex")}`;
  const dir = join(root, `create-${name}`);
  mkdirSync(dir);
  await createRepository(SERVER!, dir, { id: randomBytes(16).toString("hex"), name, description: "lorehub-git-import live test" }, process.env.LOREHUB_LORE_IMPORT_TOKEN ?? "");
  return `${SERVER}/${name}`;
}

test("live: import, crash, resume, rerun, verify byte for byte, and refuse a second import", { skip }, async t => {
  const root = mkdtempSync(join(tmpdir(), "lorehub-git-import-live-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoPath = join(root, "repo");
  execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", resolve(import.meta.dirname, "../../../scripts/git-import-demo-repo.ts"), repoPath], { stdio: "ignore" });
  const targetUrl = await newTarget(root);
  const stateDir = join(root, "state");
  const lines: string[] = [];
  const run = (limit?: number) => runImport({ repoPath, branch: "main", targetUrl, stateDir, policy: strict, limit, log: l => lines.push(l) });

  const first = await run(3);
  assert.deepEqual([first.total, first.imported, first.done], [8, 3, false]);
  const partial = await verifyImport({ stateDir, repoPath });
  assert.deepEqual([partial.complete, partial.checked, partial.problems], [false, 3, []]);
  assert.match(partial.notes.join(), /incomplete: 3 of 8/);
  const second = await run(2);
  assert.deepEqual([second.imported, second.done], [2, false]);

  // F158: a crash after the push, with the last record written but not its newline. The record
  // does not count; the resumed run cuts it off and adopts the published revision instead of
  // pushing again, and the next record is not joined to it.
  const mappingPath = join(stateDir, "mapping.jsonl");
  const records = readFileSync(mappingPath, "utf8").trim().split("\n");
  writeFileSync(mappingPath, records.slice(0, -1).join("\n") + "\n" + records.at(-1)!);
  const resumed = await run();
  assert.deepEqual([resumed.imported, resumed.recovered, resumed.done], [3, 1, true], lines.join("\n"));
  assert.ok(lines.some(l => /removed an unterminated last record/.test(l)));
  const after = readFileSync(mappingPath, "utf8").trim().split("\n").map(l => JSON.parse(l) as { index: number; lore: string });
  assert.deepEqual(after.map(r => r.index), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(after[4]!.lore, JSON.parse(records.at(-1)!).lore);

  const rerun = await run();
  assert.deepEqual([rerun.imported, rerun.recovered, rerun.done], [0, 0, true]);

  const verified = await verifyImport({ stateDir, repoPath, content: true });
  assert.deepEqual(verified.problems, []);
  assert.deepEqual([verified.complete, verified.checked], [true, 8]);
  assert.ok(verified.contentsChecked > 0);

  await assert.rejects(
    runImport({ repoPath, branch: "main", targetUrl, stateDir: join(root, "state2"), policy: strict }),
    (e: unknown) => e instanceof ImportRefused && /already has revisions/.test(e.message),
  );
});

test("live: names whose case changed match Git, over two runs, and a file's history follows them", { skip }, async t => {
  const root = mkdtempSync(join(tmpdir(), "lorehub-git-import-live-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const g = new GitFixture(root);
  commitCaseHistory(g);
  const targetUrl = await newTarget(root);
  const stateDir = join(root, "state");
  const run = (limit?: number) => runImport({ repoPath: g.dir, branch: "main", targetUrl, stateDir, policy: strict, limit });
  assert.equal((await run(4)).imported, 4);
  const rest = await run();
  assert.deepEqual([rest.imported, rest.done], [CASE_HISTORY.length - 4, true]);
  const verified = await verifyImport({ stateDir, repoPath: g.dir, content: true });
  assert.deepEqual([verified.problems, verified.checked, verified.complete], [[], CASE_HISTORY.length, true]);

  const dir = join(root, "clone");
  mkdirSync(dir);
  const session = await LoreSession.clone(targetUrl, dir, true, { ownStore: true });
  const history = await session.fileHistory("tiles/tile7.tres", rest.last!.lore, 10, 10);
  assert.deepEqual(history.map(h => [h.revisionNumber, h.path, h.fromPath]), [[8, "tiles/tile7.tres", "Tiles/tile7.tres"], [4, "Tiles/tile7.tres", "tiles/tile7.tres"], [1, "tiles/tile7.tres", ""]]);
});

test("live: an LFS object omitted when missing stays omitted after it is fetched; verify follows the record; a removed record fails verify", { skip }, async t => {
  const root = mkdtempSync(join(tmpdir(), "lorehub-git-import-live-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const g = new GitFixture(root);
  const art = Buffer.from("hero texture, version one");
  g.put("readme.txt", "one\n");
  g.putLfs("art/hero.bin", art, false); // not fetched yet
  g.put("empty.bin", "");
  g.commit("one");
  g.put("readme.txt", "two\n");
  g.commit("two");
  g.put("readme.txt", "three\n");
  g.commit("three");
  const targetUrl = await newTarget(root);
  const stateDir = join(root, "state");
  const policy = { unsupported: false, missingLfs: true };
  const run = (limit?: number) => runImport({ repoPath: g.dir, branch: "main", targetUrl, stateDir, policy, limit });

  assert.equal((await run(1)).imported, 1);
  const first = JSON.parse(readFileSync(join(stateDir, "mapping.jsonl"), "utf8").trim()) as { omitted: Array<{ path: string; reason: string }> };
  assert.deepEqual(first.omitted.map(o => [o.path, o.reason]), [["art/hero.bin", "lfs_missing"]]);

  g.storeLfs(art); // fetched between runs: commit 1 keeps its omission, commits 2 and 3 get the file
  const rest = await run();
  assert.deepEqual([rest.imported, rest.done], [2, true]);
  const mapping = readFileSync(join(stateDir, "mapping.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l) as { omitted: unknown[] });
  assert.deepEqual(mapping.map(r => r.omitted.length), [1, 0, 0]);
  const verified = await verifyImport({ stateDir, repoPath: g.dir, content: true });
  assert.deepEqual(verified.problems, []);
  assert.equal(verified.checked, 3);

  g.unstoreLfs(art); // removed again: verify checks the pointer against Lore's bytes, not the store
  assert.deepEqual((await verifyImport({ stateDir, repoPath: g.dir, content: true })).problems, []);

  // F160: a mapping with its middle record removed is a problem, never "all match".
  const lines = readFileSync(join(stateDir, "mapping.jsonl"), "utf8").trim().split("\n");
  writeFileSync(join(stateDir, "mapping.jsonl"), [lines[0], lines[2]].join("\n") + "\n");
  const gap = await verifyImport({ stateDir, repoPath: g.dir });
  assert.match(gap.problems.join(), /a record is missing/);
  await assert.rejects(run(), (e: unknown) => e instanceof ImportRefused && /a record is missing/.test(e.message));
});
