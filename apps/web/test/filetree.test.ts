// The revision page's changed-files tree (src/lib/filetree.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileTree, type TreeNode } from "../src/lib/filetree.ts";

const shape = (nodes: TreeNode<string>[]): unknown =>
  nodes.map(n => (n.kind === "file" ? n.name : { [n.name]: shape(n.children) }));

test("paths become folders and files, single-folder chains are one step, folders first", () => {
  const paths = ["README.md", "Content/Maps/__ExternalActors__/A/1.uasset", "Content/Maps/__ExternalActors__/A/2.uasset", "Content/BP.uasset", "Config/Game.ini"];
  assert.deepEqual(shape(fileTree(paths, p => p)), [
    { Config: ["Game.ini"] },
    { Content: [{ "Maps/__ExternalActors__/A": ["1.uasset", "2.uasset"] }, "BP.uasset"] },
    "README.md",
  ]);
  const file = fileTree(["a/b/c.txt"], p => p)[0]!;
  assert.ok(file.kind === "folder" && file.path === "a/b" && file.children[0]!.kind === "file" && file.children[0]!.path === "a/b/c.txt");
  assert.deepEqual(fileTree([], p => p), []);
});
