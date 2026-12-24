import { test } from "node:test";
import assert from "node:assert/strict";
import { filesBelow, sameFiles, withRevisionTree, type TreeSession } from "../src/tree.ts";
import { LoreCallError, type ModeTreeNode, type TreeNode } from "../src/sdk.ts";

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

test("filesBelow: every file below the given folders, with its address; a linked repository holds none", async () => {
  const names: Record<number, string> = { 1: "Props", 2: "sub", 3: "a.tres", 4: "b.tres", 5: "Shared", 6: "deep", 7: "c.tres", 8: "Link" };
  const kinds: Record<number, number> = { 1: 0, 2: 0, 3: 1, 4: 1, 5: 2, 6: 0, 7: 1, 8: 2 };
  const below: Record<number, number[]> = { 1: [2, 3, 5], 2: [4, 6], 6: [7] };
  const node = (nodeId: number): TreeNode => ({ nodeId, name: names[nodeId]!, kind: kinds[nodeId]!, size: 1, address: { hash: `h${nodeId}`, context: `c${nodeId}` } });
  const session = {
    treeResolve: async (_tree: number, path: string) => ({ Props: 1, Link: 8 })[path] ?? null,
    treeNodeInfo: async (_tree: number, id: number) => node(id),
    treeChildren: async (_tree: number, id: number) => (below[id] ?? assert.fail(`node ${id} is not a folder of this repository`)).map(node),
  };
  const files = await filesBelow(session, 3, ["Props", "Link"]);
  assert.deepEqual(files.map(f => `${f.path} ${f.address.hash}-${f.address.context}`).sort(), ["Props/a.tres h3-c3", "Props/sub/b.tres h4-c4", "Props/sub/deep/c.tres h7-c7"]);
  await assert.rejects(filesBelow(session, 3, ["Gone"]), /not in its tree/);
});

/** Two trees by folder path: `name` → [kind, hash, context, mode]. Counts the folders listed. */
type Folder = Record<string, [kind: number, hash: string, context?: string, mode?: number]>;
function twoTrees(first: Record<string, Folder>, second: Record<string, Folder>) {
  const trees = [first, second], paths: string[] = [], listed: string[] = [];
  const idOf = (path: string) => paths.includes(path) ? paths.indexOf(path) : paths.push(path) - 1;
  const session = {
    treeResolve: async (_tree: number, path: string) => idOf(path),
    treeEntries: async (tree: number, id: number): Promise<ModeTreeNode[]> => {
      const at = paths[id]!;
      listed.push(`${tree}:${at}`);
      return Object.entries(trees[tree]![at]!).map(([name, [kind, hash, context = "id", mode = 0]]) =>
        ({ nodeId: idOf(at ? `${at}/${name}` : name), name, kind, size: 1, mode, address: { hash, context } }));
    },
  };
  return { listed, same: (limits?: { folders: number; timeMs: number }, now?: () => number) => sameFiles(session, 0, 1, limits, now) };
}

test("sameFiles: equal names, contents and modes in every folder; a folder with one address on both sides isn't opened", async () => {
  const props: Folder = { "a.tres": [1, "h1"], "b.tres": [1, "h2"] };
  const same = twoTrees({ "": { Props: [0, "f1"], "c.gd": [1, "h3"] }, Props: props }, { "": { "c.gd": [1, "h3"], Props: [0, "f1"] }, Props: props });
  assert.deepEqual([await same.same(), same.listed], [true, ["0:", "1:"]]);
  // A file removed and added again is a new file to Lore: other ids, other folder address, the same content.
  const again = twoTrees({ "": { Props: [0, "f1"] }, Props: props }, { "": { Props: [0, "f2"] }, Props: { "b.tres": [1, "h2"], "a.tres": [1, "h1", "another id"] } });
  assert.deepEqual([await again.same(), again.listed.length], [true, 4]);
  // A folder without an address of its own says nothing: it is opened.
  const zero = "0".repeat(64);
  assert.equal(await twoTrees({ "": { Props: [0, zero] }, Props: props }, { "": { Props: [0, zero] }, Props: { ...props, "a.tres": [1, "h9"] } }).same(), false);
});

test("sameFiles: any difference counts, and what isn't established isn't claimed", async () => {
  const base: Folder = { "a.gd": [1, "h1"], Props: [0, "f1"], Shared: [2, "l1"] };
  const differs = (root: Folder, below: Folder = {}) => twoTrees({ "": base, Props: {} }, { "": root, Props: below }).same();
  assert.equal(await differs(base), true);
  for (const [what, root, below] of [
    ["content", { ...base, "a.gd": [1, "h2"] }], ["the executable bit", { ...base, "a.gd": [1, "h1", "id", 1] }], ["a letter's case", { "A.gd": [1, "h1"], Props: [0, "f1"], Shared: [2, "l1"] }],
    ["one more file", { ...base, "b.gd": [1, "h2"] }], ["one file less", { Props: [0, "f1"], Shared: [2, "l1"] }], ["a file that is a folder now", { ...base, "a.gd": [0, "h1"] }],
    ["another version of a linked repository", { ...base, Shared: [2, "l1", "other"] }], ["a file in a folder", { ...base, Props: [0, "f2"] }, { "x.gd": [1, "h1"] }],
  ] as Array<[string, Folder, Folder?]>) assert.equal(await differs(root, below), false, what);
  const deep = () => twoTrees({ "": { Props: [0, "f1"] }, Props: {} }, { "": { Props: [0, "f2"] }, Props: {} });
  assert.equal(await deep().same({ folders: 2, timeMs: 1000 }), true);
  assert.equal(await deep().same({ folders: 1, timeMs: 1000 }), null, "more folders than the limit");
  let clock = 0;
  assert.equal(await deep().same({ folders: 9, timeMs: 1000 }, () => (clock += 600)), null, "more time than the limit");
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
