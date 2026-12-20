/**
 * The changed-files tree beside a revision's diffs (after GitLab's commit and merge request
 * pages). Paths become folders and files; a folder with a single subfolder and no files is
 * shown as one "a/b/c" step, as GitLab does. Folders come first, then files, each by name.
 */

export interface TreeFolder<T> { kind: "folder"; name: string; path: string; children: TreeNode<T>[] }
export interface TreeFile<T> { kind: "file"; name: string; path: string; item: T }
export type TreeNode<T> = TreeFolder<T> | TreeFile<T>;

export function fileTree<T>(items: T[], pathOf: (item: T) => string): TreeNode<T>[] {
  const root: TreeFolder<T> = { kind: "folder", name: "", path: "", children: [] };
  for (const item of items) {
    const parts = pathOf(item).split("/");
    let folder = root;
    for (const part of parts.slice(0, -1)) {
      const path = folder.path === "" ? part : `${folder.path}/${part}`;
      let next = folder.children.find((c): c is TreeFolder<T> => c.kind === "folder" && c.name === part);
      if (!next) folder.children.push((next = { kind: "folder", name: part, path, children: [] }));
      folder = next;
    }
    folder.children.push({ kind: "file", name: parts.at(-1)!, path: pathOf(item), item });
  }
  return root.children.map(compact).sort(byKindThenName);
}

function compact<T>(node: TreeNode<T>): TreeNode<T> {
  if (node.kind === "file") return node;
  let folder = node;
  while (folder.children.length === 1 && folder.children[0]!.kind === "folder") {
    const only = folder.children[0] as TreeFolder<T>;
    folder = { ...only, name: `${folder.name}/${only.name}` };
  }
  return { ...folder, children: folder.children.map(compact).sort(byKindThenName) };
}

const byKindThenName = <T>(a: TreeNode<T>, b: TreeNode<T>) =>
  a.kind !== b.kind ? (a.kind === "folder" ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/**
 * The DOM id of a folder in the changed-files tree. Source and generated files are drawn as two
 * trees in one, and both can hold a folder of the same path (`Game/` with `Game/Saved/…` generated
 * and `Game/main.gd` source), so the id names its tree too (PR #64 review, F3).
 */
export const treeFolderId = (scope: "source" | "generated", path: string): string => `tree-${scope}-d:${path}`;
