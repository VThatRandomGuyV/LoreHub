// Changes in letter case (issue #80) against a fake of Lore's revision tree: its names compare
// without their case, two such names can't share a directory, and a node deleted and added again in
// one revision comes back under the name it had. All of it as seen with Lore 0.16.0 (docs/git-import.md,
// "Letter case"); import-live.test.ts runs the same history against a real server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoreCallError, type LoreSession } from "@lorehub/lore-client";
import { GitObjects, openRepository } from "../src/git.ts";
import { readCommit, TreeReader } from "../src/history.ts";
import { applyCommit, ImportRefused, runImport } from "../src/importer.ts";
import { inventory } from "../src/inventory.ts";
import { compareTree, loreName, walkTree, type TreeMaps } from "../src/lore-tree.ts";
import { caseClashes, ContentResolver, planCommit } from "../src/plan.ts";
import type { ContentRecord, ImportState } from "../src/state.ts";
import { CASE_HISTORY, commitCaseHistory } from "./case-history.ts";
import { GitFixture, hasGit } from "./git-fixture.ts";

const skip = !hasGit && "git is not on PATH";
const strict = { unsupported: false, missingLfs: false };
const lenient = { unsupported: true, missingLfs: true };

interface Node { nodeId: number; parent: number; name: string; kind: number; mode: number; size: number; address: { hash: string; context: string }; deleted: boolean }

/** The part of LoreSession the importer edits a tree with, over one in-memory tree. */
class FakeTree {
  nodes = new Map<number, Node>([[0, { nodeId: 0, parent: -1, name: "", kind: 0, mode: 0, size: 0, address: { hash: "", context: "" }, deleted: false }]]);
  uploads = 0;
  #refuse(what: string): never { throw new LoreCallError(what, 3, "a child with this name already exists"); }
  #named(parent: number, name: string, deleted: boolean): Node | undefined {
    return [...this.nodes.values()].find(n => n.parent === parent && n.deleted === deleted && loreName(n.name) === loreName(name));
  }
  async treeResolve() { return 0; }
  async treeEntries(_tree: number, parent: number) { return [...this.nodes.values()].filter(n => n.parent === parent && !n.deleted).map(n => ({ ...n })); }
  async put(_store: number, _partition: string, items: Array<{ context: string; data: Uint8Array }>) {
    this.uploads += items.length;
    return items.map(i => ({ hash: createHash("sha256").update(i.data).digest("hex"), context: i.context }));
  }
  async treeAdd(_tree: number, entries: Array<Omit<Node, "nodeId" | "deleted">>) {
    return entries.map(e => {
      if (this.#named(e.parent, e.name, false)) this.#refuse("revision tree add");
      const gone = this.#named(e.parent, e.name, true);
      const back = gone?.kind === e.kind ? gone : undefined;
      const node = { ...e, nodeId: back?.nodeId ?? this.nodes.size, name: back?.name ?? e.name, deleted: false };
      this.nodes.set(node.nodeId, node);
      return node.nodeId;
    });
  }
  async treeModify(_tree: number, entries: Array<Pick<Node, "nodeId" | "mode" | "size" | "address">>) { for (const e of entries) Object.assign(this.nodes.get(e.nodeId)!, e); }
  async treeMove(_tree: number, entries: Array<{ nodeId: number; parent: number; name: string }>) {
    for (const e of entries) {
      const other = this.#named(e.parent, e.name, false);
      if (other && other.nodeId !== e.nodeId) this.#refuse("revision tree move");
      Object.assign(this.nodes.get(e.nodeId)!, e);
    }
  }
  async treeDelete(_tree: number, nodeIds: number[]) {
    for (const id of nodeIds) {
      this.nodes.get(id)!.deleted = true;
      await this.treeDelete(_tree, [...this.nodes.values()].filter(n => n.parent === id && !n.deleted).map(n => n.nodeId));
    }
  }
  /** The next revision starts without what this one deleted. */
  commit() { for (const n of this.nodes.values()) if (n.deleted) Object.assign(n, { parent: -2, name: "" }); }
}

test("a name whose case changed is renamed in place: every tree matches Git, and files keep their ids", { skip }, async t => {
  const root = mkdtempSync(join(tmpdir(), "lorehub-gi-case-"));
  const git = new GitFixture(root);
  const commits = commitCaseHistory(git);
  const repo = await openRepository(git.dir);
  const objects = new GitObjects(repo.path, repo.gitDir);
  t.after(async () => { await objects.close(); rmSync(root, { recursive: true, force: true }); });
  const trees = new TreeReader(objects, repo.objectFormat), resolver = new ContentResolver(repo, objects);
  const fake = new FakeTree(), session = fake as unknown as LoreSession;
  const contents = new Map<string, ContentRecord>(), keys = new Map<string, string>();
  const state = { appendContents() {} } as unknown as ImportState;
  let maps: TreeMaps = await walkTree(session, 1);
  for (const [i, { message, kept }] of CASE_HISTORY.entries()) {
    const planned = await planCommit(await readCommit(objects, commits[i]!), trees, resolver, strict);
    const before = new Map([...maps.files].map(([p, f]) => [p, f.context]));
    fake.uploads = 0;
    await applyCommit(session, 1, 1, "partition", repo, objects, planned, maps, keys, contents, state);
    maps = await walkTree(session, 1);
    assert.deepEqual(compareTree(maps, planned, contents), [], message);
    assert.deepEqual([...keys].sort(), [...planned.files].map(([p, f]) => [p, f.content.key]).sort(), message);
    for (const [now, was] of Object.entries(kept ?? {})) assert.equal(maps.files.get(now)!.context, before.get(was), `${message}: ${now}`);
    if (i === 3) assert.equal(fake.uploads, 0, "a renamed folder's files are not sent again");
    fake.commit();
  }
});

test("two paths of one commit that differ only in case are refused, by the dry run and by an import", { skip }, async t => {
  const root = mkdtempSync(join(tmpdir(), "lorehub-gi-case-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = new GitFixture(root);
  git.stage({ "art/Hero.png": "1\n", "maps/cave.tscn": "c\n" });
  git.commit("fine");
  git.stage({ "art/Hero.png": "1\n", "art/hero.png": "2\n", "maps/cave.tscn": "c\n", "Maps/cave.tscn": "d\n", "Maps/lake.tscn": "l\n" });
  const first = git.commit("both spellings");
  git.stage({ "art/Hero.png": "1\n", "art/hero.png": "3\n", "maps/cave.tscn": "c\n" });
  git.commit("one pair left");
  git.stage({ "art/hero.png": "3\n", "maps/cave.tscn": "c\n" });
  git.commit("fine again: only the case of a name changed");

  for (const policy of [strict, lenient]) {
    const inv = await inventory(git.dir, "main", policy);
    // Below the two folders, only the folders are named.
    assert.deepEqual(inv.caseClashes.map(c => [[...c.paths].sort(), c.firstCommit, c.commits]), [[["Maps", "maps"], first, 1], [["art/Hero.png", "art/hero.png"], first, 2]]);
    assert.equal(inv.blockers.length, 1);
    assert.match(inv.blockers[0]!, /2 pair\(s\) of paths in one commit differ only in letter case/);
  }
  // Refused before the target is contacted: this address does not exist.
  await assert.rejects(
    runImport({ repoPath: git.dir, branch: "main", targetUrl: `lore://127.0.0.1:1/${randomBytes(4).toString("hex")}`, stateDir: join(root, "state"), policy: strict }),
    (e: unknown) => e instanceof ImportRefused && /differ only in letter case/.test(e.message),
  );
});

test("caseClashes compares names as Lore does, a file with a folder too", () => {
  assert.deepEqual(caseClashes(["a/x.txt", "A.txt", "b/a.txt", "a.txt.import"]), []);
  assert.deepEqual(caseClashes(["Notes", "notes/one.txt"]), [["notes", "Notes"]]);
  assert.deepEqual(caseClashes(["ÉTÉ.txt", "été.txt"]), [["ÉTÉ.txt", "été.txt"]]);
  assert.deepEqual(caseClashes(["straße.txt", "STRASSE.txt", "ı.txt", "I.txt"]), [], "these are different names in Lore");
  assert.deepEqual(caseClashes(["x/A/1", "x/a/1", "x/a/2"]), [["x/A", "x/a"]]);
});
