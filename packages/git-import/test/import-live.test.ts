// Live import (G1) against a real Lore 0.15 server. Skipped unless
//
//   LOREHUB_LORE_IMPORT_SERVER   a DISPOSABLE Lore server, e.g. lore://127.0.0.1:41337. The test
//                                CREATES a new repository there (g1-import-test-<random>) and
//                                pushes the demo history into it. Never point it at a real server.
//
// It builds the demo repository with scripts/git-import-demo-repo.ts (needs `git`), imports it
// in two runs with a simulated crash between them, checks that a rerun adds nothing, verifies
// every revision and content against Git, and checks that a second import into the now
// non-empty repository is refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRepository } from "../../lore-client/src/sdk.ts";
import { ImportRefused, runImport } from "../src/importer.ts";
import { verifyImport } from "../src/verify.ts";

const SERVER = process.env.LOREHUB_LORE_IMPORT_SERVER;
const skip = !SERVER && "set LOREHUB_LORE_IMPORT_SERVER to a disposable Lore server (the test creates a repository there)";
const policy = { unsupported: false, missingLfs: false };

test("live: import, crash, resume, rerun, verify byte for byte, and refuse a second import", { skip }, async t => {
  const root = mkdtempSync(join(tmpdir(), "lorehub-git-import-live-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoPath = join(root, "repo");
  execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", resolve(import.meta.dirname, "../../../scripts/git-import-demo-repo.ts"), repoPath], { stdio: "ignore" });
  const name = `g1-import-test-${randomBytes(4).toString("hex")}`;
  const createDir = join(root, "create");
  mkdirSync(createDir);
  await createRepository(SERVER!, createDir, { id: randomBytes(16).toString("hex"), name, description: "lorehub-git-import live test" }, process.env.LOREHUB_LORE_IMPORT_TOKEN ?? "");
  const targetUrl = `${SERVER}/${name}`;
  const stateDir = join(root, "state");
  const lines: string[] = [];
  const run = (limit?: number) => runImport({ repoPath, branch: "main", targetUrl, stateDir, policy, limit, log: l => lines.push(l) });

  const first = await run(3);
  assert.deepEqual([first.total, first.imported, first.done], [8, 3, false]);
  const second = await run(2);
  assert.deepEqual([second.imported, second.done], [2, false]);

  // A crash after a push but before the mapping line was synced: the last record is lost and a
  // partial line is left. The resumed run adopts the published revision instead of pushing again.
  const mappingPath = join(stateDir, "mapping.jsonl");
  const records = readFileSync(mappingPath, "utf8").trim().split("\n");
  writeFileSync(mappingPath, records.slice(0, -1).join("\n") + "\n");
  appendFileSync(mappingPath, records.at(-1)!.slice(0, 40));
  const resumed = await run();
  assert.deepEqual([resumed.imported, resumed.recovered, resumed.done], [3, 1, true], lines.join("\n"));
  assert.equal(JSON.parse(readFileSync(mappingPath, "utf8").trim().split("\n")[4]!).lore, JSON.parse(records.at(-1)!).lore);

  const rerun = await run();
  assert.deepEqual([rerun.imported, rerun.recovered, rerun.done], [0, 0, true]);

  const verified = await verifyImport({ stateDir, repoPath, content: true });
  assert.deepEqual(verified.problems, []);
  assert.equal(verified.checked, 8);
  assert.ok(verified.contentsChecked > 0);

  await assert.rejects(
    runImport({ repoPath, branch: "main", targetUrl, stateDir: join(root, "state2"), policy }),
    (e: unknown) => e instanceof ImportRefused && /already has revisions/.test(e.message),
  );
});
