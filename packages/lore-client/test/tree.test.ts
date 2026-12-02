import { test } from "node:test";
import assert from "node:assert/strict";
import { withRevisionTree, type TreeSession } from "../src/tree.ts";
import { LoreCallError } from "../src/sdk.ts";

const T = { serverUrl: "lore://h:1", repositoryId: "repo", revision: "rev" };

/** Records the handle calls; closes can be made to fail. */
function fakeSession(fail: { treeClose?: boolean; storageClose?: boolean; treeLoad?: boolean } = {}) {
  const calls: string[] = [];
  const session: TreeSession = {
    async storageOpen(remote) { calls.push(`storage open ${remote}`); return 7; },
    async treeLoad(store, repo, rev) {
      calls.push(`tree load ${store} ${repo} ${rev}`);
      if (fail.treeLoad) throw new LoreCallError("revision tree load", 79, "Not found");
      return 3;
    },
    async treeClose(tree) { calls.push(`tree close ${tree}`); if (fail.treeClose) throw new LoreCallError("revision tree close", 3, ""); },
    async storageClose(store) { calls.push(`storage close ${store}`); if (fail.storageClose) throw new LoreCallError("storage close", 3, ""); },
  };
  return { session, calls };
}

test("opens storage and the tree, runs the operation, then closes the tree and the storage handle", async () => {
  const { session, calls } = fakeSession();
  const failures: string[] = [];
  const result = await withRevisionTree(session, T, async tree => { calls.push(`use ${tree}`); return "listing"; }, d => failures.push(d));
  assert.equal(result, "listing");
  assert.deepEqual(calls, ["storage open lore://h:1", "tree load 7 repo rev", "use 3", "tree close 3", "storage close 7"]);
  assert.deepEqual(failures, []);
});

test("releases both handles when the operation throws, and rethrows its error", async () => {
  const { session, calls } = fakeSession();
  await assert.rejects(withRevisionTree(session, T, async () => { throw new Error("path not found"); }, () => {}), /path not found/);
  assert.deepEqual(calls.slice(-2), ["tree close 3", "storage close 7"]);
});

test("closes the storage handle when the tree fails to load", async () => {
  const { session, calls } = fakeSession({ treeLoad: true });
  await assert.rejects(withRevisionTree(session, T, async () => "never", () => {}), (e: unknown) => e instanceof LoreCallError && e.code === 79);
  assert.deepEqual(calls, ["storage open lore://h:1", "tree load 7 repo rev", "storage close 7"]);
});

test("a failed close is reported, the other handle is still closed, and the operation's result stands", async () => {
  const { session, calls } = fakeSession({ treeClose: true });
  const failures: string[] = [];
  assert.equal(await withRevisionTree(session, T, async () => "ok", d => failures.push(d)), "ok");
  assert.deepEqual(calls.slice(-2), ["tree close 3", "storage close 7"]);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /tree close: lore revision tree close failed \(code 3\)/);

  const both = fakeSession({ treeClose: true, storageClose: true });
  const reported: string[] = [];
  await assert.rejects(withRevisionTree(both.session, T, async () => { throw new Error("op failed"); }, d => reported.push(d)), /op failed/);
  assert.match(reported[0], /tree close: .*; storage close: /);
});
