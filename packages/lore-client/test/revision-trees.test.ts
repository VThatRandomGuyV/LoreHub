/**
 * Stage P (docs/design/report-processing-pipeline.md, section 18): openRevision's size()
 * reuses one storage handle and revision tree per side (revisionTrees) instead of opening
 * them for every file, and releases each handle once on every path. No Lore server: a fake
 * session records the handle calls.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCommitReport, type FileHandler } from "@lorehub/core";
import { revisionTrees, type NodeSession } from "../src/tree.ts";
import { treeSize } from "../src/revision.ts";
import { LoreCallError, type TreeNode } from "../src/sdk.ts";

const SOURCE = { serverUrl: "lore://h:1", repositoryId: "repo" };
const HASH = "ab".repeat(32);

type Fail = Partial<Record<"storageOpen" | "treeLoad" | "treeResolve" | "treeNodeInfo" | "treeClose" | "storageClose", (arg: string | number) => boolean>>;

/**
 * Handles are numbered per kind (storage 1, 2, …; tree 101, 102, …). `nodes` maps a path to
 * its node (any revision); a path not in it resolves to null. `gate`, when set, holds every
 * resolve until it is released.
 */
function fakeSession(fail: Fail = {}, nodes: Record<string, Partial<TreeNode>> = { "a.uasset": {}, "b.uasset": {} }) {
  const calls: string[] = [];
  let stores = 0;
  let trees = 0;
  const open = { stores: new Set<number>(), trees: new Set<number>() };
  const ids = Object.keys(nodes);
  let gate: Promise<void> | null = null;
  const session: NodeSession = {
    async storageOpen(remote) {
      calls.push(`storage open ${remote}`);
      if (fail.storageOpen?.(remote ?? "")) throw new LoreCallError("storage open", 28, "disconnected");
      const id = ++stores;
      open.stores.add(id);
      return id;
    },
    async treeLoad(store, repo, rev) {
      calls.push(`tree load ${store} ${repo} ${rev}`);
      assert.ok(open.stores.has(store), "a tree is loaded on an open storage handle");
      if (fail.treeLoad?.(rev)) throw new LoreCallError("revision tree load", 79, "Not found");
      const id = 100 + ++trees;
      open.trees.add(id);
      return id;
    },
    async treeResolve(tree, path) {
      calls.push(`resolve ${tree} ${path}`);
      assert.ok(open.trees.has(tree), `tree ${tree} is open while it is used`);
      if (gate) await gate;
      if (fail.treeResolve?.(path)) throw new LoreCallError("revision tree resolve path", 28, "disconnected");
      const i = ids.indexOf(path);
      return i < 0 ? null : i + 1;
    },
    async treeNodeInfo(tree, nodeId) {
      calls.push(`node info ${tree} ${nodeId}`);
      assert.ok(open.trees.has(tree), `tree ${tree} is open while it is used`);
      if (fail.treeNodeInfo?.(nodeId)) throw new LoreCallError("revision tree node info", 28, "disconnected");
      const path = ids[nodeId - 1];
      return { nodeId, name: path, kind: 1, size: 100 + nodeId, address: { hash: HASH, context: "c" }, ...nodes[path] } as TreeNode;
    },
    async treeClose(tree) {
      calls.push(`tree close ${tree}`);
      assert.ok(open.trees.delete(tree), `tree ${tree} is closed once, while open`);
      if (fail.treeClose?.(tree)) throw new LoreCallError("revision tree close", 3, "");
    },
    async storageClose(store) {
      calls.push(`storage close ${store}`);
      assert.ok(open.stores.delete(store), `storage ${store} is closed once, while open`);
      if (fail.storageClose?.(store)) throw new LoreCallError("storage close", 3, "");
    },
  };
  return {
    session, calls, open,
    count: (prefix: string) => calls.filter(c => c.startsWith(prefix)).length,
    hold() {
      let release!: () => void;
      gate = new Promise(r => { release = r; });
      return () => { gate = null; release(); };
    },
  };
}

function trees(f: ReturnType<typeof fakeSession>, failures: string[] = []) {
  return revisionTrees(f.session, SOURCE, (revision, detail) => failures.push(`${revision}: ${detail}`));
}

test("one storage handle and tree per revision, reused by every lookup, released once by close", async () => {
  const f = fakeSession();
  const t = trees(f);
  for (const path of ["a.uasset", "b.uasset", "a.uasset"]) {
    assert.equal((await t.node("base", path))?.name, path);
    assert.equal((await t.node("head", path))?.name, path);
  }
  assert.equal(f.count("storage open"), 2);
  assert.equal(f.count("tree load"), 2);
  assert.equal(f.count("resolve"), 6);
  assert.equal(f.count("tree close") + f.count("storage close"), 0, "nothing is released before close");
  await t.close();
  assert.deepEqual(f.calls.slice(-4), ["tree close 101", "storage close 1", "tree close 102", "storage close 2"], "the tree first, then its storage");
  assert.equal(f.open.stores.size + f.open.trees.size, 0);
});

test("concurrent first lookups of one revision open it once", async () => {
  const f = fakeSession();
  const t = trees(f);
  const nodes = await Promise.all([t.node("head", "a.uasset"), t.node("head", "b.uasset"), t.node("head", "missing")]);
  assert.deepEqual(nodes.map(n => n?.name ?? null), ["a.uasset", "b.uasset", null]);
  assert.equal(f.count("storage open"), 1);
  assert.equal(f.count("tree load"), 1);
  await t.close();
  assert.equal(f.open.stores.size + f.open.trees.size, 0);
});

test("a path with no node is null and keeps the tree", async () => {
  const f = fakeSession();
  const t = trees(f);
  assert.equal(await t.node("head", "missing"), null);
  assert.equal((await t.node("head", "a.uasset"))?.name, "a.uasset");
  assert.equal(f.count("tree load"), 1);
  await t.close();
  assert.equal(f.count("tree close"), 1);
});

test("partial initialization: a tree that fails to load closes its storage handle at once and is not kept", async () => {
  let failLoad = true;
  const f = fakeSession({ treeLoad: () => failLoad });
  const t = trees(f);
  await assert.rejects(t.node("head", "a.uasset"), (e: unknown) => e instanceof LoreCallError && e.operation === "revision tree load");
  assert.deepEqual(f.calls, ["storage open lore://h:1", "tree load 1 repo head", "storage close 1"]);
  failLoad = false;
  assert.equal((await t.node("head", "a.uasset"))?.name, "a.uasset", "the next lookup tries again");
  assert.equal(f.count("storage open"), 2);
  await t.close();
  assert.equal(f.open.stores.size + f.open.trees.size, 0);
  assert.equal(f.count("storage close"), 2);
});

test("a storage handle that fails to open leaves nothing to release, and the next lookup tries again", async () => {
  let failOpen = true;
  const f = fakeSession({ storageOpen: () => failOpen });
  const t = trees(f);
  await assert.rejects(t.node("head", "a.uasset"), /storage open failed \(code 28\)/);
  failOpen = false;
  assert.ok(await t.node("head", "a.uasset"));
  await t.close();
  assert.equal(f.count("tree close"), 1);
  assert.equal(f.count("storage close"), 1);
  assert.equal(f.open.stores.size + f.open.trees.size, 0);
});

test("a Lore failure during a lookup retires that tree: it is released, and the next lookup opens a new one", async () => {
  for (const which of ["treeResolve", "treeNodeInfo"] as const) {
    let failing = false;
    const f = fakeSession({ [which]: () => failing });
    const t = trees(f);
    assert.ok(await t.node("base", "b.uasset"), "the other revision's tree is unaffected");
    failing = true;
    await assert.rejects(t.node("head", "a.uasset"), (e: unknown) => e instanceof LoreCallError && e.code === 28);
    assert.equal(f.open.trees.size, 1, `${which}: the failed tree is released at once, the other kept`);
    failing = false;
    assert.ok(await t.node("head", "a.uasset"));
    assert.equal(f.count("tree load"), 3, `${which}: base once, head twice`);
    await t.close();
    assert.equal(f.open.stores.size + f.open.trees.size, 0, which);
    assert.equal(f.count("tree close"), 3, `${which}: every tree is closed exactly once`);
  }
});

test("a tree retired while another lookup uses it is released only after that lookup", async () => {
  let failA = false;
  const f = fakeSession({ treeResolve: p => failA && p === "a.uasset" });
  const t = trees(f);
  await t.node("head", "b.uasset");
  failA = true;
  const release = f.hold();
  const a = t.node("head", "a.uasset");
  const b = t.node("head", "b.uasset");
  await new Promise(r => setImmediate(r));
  release();
  await assert.rejects(a);
  assert.equal((await b)?.name, "b.uasset", "the concurrent lookup completed on the open tree");
  assert.equal(f.open.trees.size, 0, "released once both lookups finished");
  await t.close();
  assert.equal(f.count("tree close"), 1);
});

test("close waits for a lookup in progress before releasing, and later lookups are refused", async () => {
  const f = fakeSession();
  const t = trees(f);
  await t.node("head", "a.uasset");
  const release = f.hold();
  const pending = t.node("head", "b.uasset");
  await new Promise(r => setImmediate(r));
  let closed = false;
  const closing = t.close().then(() => { closed = true; });
  await new Promise(r => setImmediate(r));
  assert.equal(closed, false);
  assert.equal(f.count("tree close"), 0, "no release while the tree is in use");
  release();
  assert.equal((await pending)?.name, "b.uasset");
  await closing;
  assert.equal(f.open.stores.size + f.open.trees.size, 0);
  const before = f.calls.length;
  await assert.rejects(t.node("head", "a.uasset"), /closed/);
  assert.equal(f.calls.length, before, "a lookup after close opens nothing");
  await t.close();
  assert.equal(f.calls.length, before, "a second close releases nothing again");
});

test("close with nothing opened makes no Lore call", async () => {
  const f = fakeSession();
  await trees(f).close();
  assert.deepEqual(f.calls, []);
});

test("release failures are reported, the other handles are still released, and close never rejects", async () => {
  const f = fakeSession({ treeClose: () => true, storageClose: s => s === 2 });
  const failures: string[] = [];
  const t = trees(f, failures);
  await t.node("base", "a.uasset");
  await t.node("head", "a.uasset");
  await t.close();
  assert.equal(f.count("tree close"), 2);
  assert.equal(f.count("storage close"), 2, "a storage handle is closed even when its tree's close failed");
  assert.equal(failures.length, 2);
  assert.match(failures[0], /^base: tree close: lore revision tree close failed \(code 3\)$/);
  assert.match(failures[1], /^head: tree close: .*; storage close: lore storage close failed \(code 3\)$/);

  const throwing = fakeSession({ treeClose: () => true });
  const t2 = revisionTrees(throwing.session, SOURCE, () => { throw new Error("the log failed"); });
  await t2.node("head", "a.uasset");
  await t2.close();
  assert.equal(throwing.count("storage close"), 1, "a throwing report doesn't stop the storage close");
});

test("treeSize: size from the tree; a missing path, a non-file and a different content hash fail without retiring the tree", async () => {
  const f = fakeSession({}, { "a.uasset": {}, dir: { kind: 2 }, "other.uasset": { address: { hash: "cd".repeat(32), context: "c" } } });
  const t = trees(f);
  assert.equal(await treeSize(t, "head", "a.uasset", HASH), 101);
  assert.equal(await treeSize(t, "head", "a.uasset"), 101, "a first revision's file has no hash to check");
  await assert.rejects(treeSize(t, "head", "missing", HASH), /^Error: the path is not in the revision tree$/);
  await assert.rejects(treeSize(t, "head", "dir"), /^Error: the path is not a file in the revision tree$/);
  await assert.rejects(treeSize(t, "head", "other.uasset", HASH), /^Error: the revision tree's content hash differs from the change's$/);
  assert.equal(f.count("tree load"), 1, "none of these is a Lore failure: the tree is kept");
  await t.close();
  assert.equal(f.open.stores.size + f.open.trees.size, 0);
});

test("through core: size outcomes and reasons are the per-file ones, with one tree per side", async () => {
  const f = fakeSession({ treeResolve: p => p === "flaky.uasset" }, {
    "ok.uasset": { size: 10 }, "big.uasset": { size: 5000 }, "moved.uasset": { address: { hash: "cd".repeat(32), context: "c" } }, "flaky.uasset": {}, "ok2.uasset": {},
  });
  const t = trees(f);
  const side = (revision: string, path: string) => ({ path, contentId: `${HASH}-c`, read: async () => new Uint8Array(1), size: () => treeSize(t, revision, path, HASH) });
  const change = (path: string) => ({ path, kind: "modified" as const, contentChanged: true, before: side("base", path), after: side("head", path) });
  const handler: FileHandler = { id: "h", accepts: () => true, diff: () => ({ status: "ok", summary: [], warnings: [], result: null }) };
  const report = await buildCommitReport({
    source: { system: "fake" }, repository: {}, revision: { id: "head", parents: ["base"], base: "base" }, warnings: [],
    changes: ["ok.uasset", "big.uasset", "missing.uasset", "moved.uasset", "flaky.uasset", "ok2.uasset"].map(change),
  }, [handler], { maxFileBytes: 1000 });
  await t.close();
  const outcome = Object.fromEntries(report.files.map(x => [x.path, `${x.processing.code ?? x.processing.status}: ${x.processing.reason ?? ""}`]));
  assert.equal(outcome["ok.uasset"], "diffed: ");
  assert.equal(outcome["big.uasset"], "size_limit: not compared: the previous version is 5000 bytes, more than the limit of 1000");
  assert.equal(outcome["missing.uasset"], "size_unknown: not compared: the previous version's size is unknown: could not get the size: the path is not in the revision tree");
  assert.equal(outcome["moved.uasset"], "size_unknown: not compared: the previous version's size is unknown: could not get the size: the revision tree's content hash differs from the change's");
  assert.match(outcome["flaky.uasset"], /^size_unknown: .*lore revision tree resolve path failed \(code 28\)/);
  assert.equal(outcome["ok2.uasset"], "diffed: ", "after the retired tree, a new one serves the side");
  // Paths in sorted order: base is opened (big), retired (flaky) and opened again (missing); head is opened once (ok).
  assert.equal(f.count("tree load"), 3);
  assert.equal(f.open.stores.size + f.open.trees.size, 0);
});
