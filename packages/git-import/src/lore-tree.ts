/**
 * A loaded Lore revision tree as path maps, and its comparison with a planned Git commit.
 */
import type { LoreSession, ModeTreeNode } from "@lorehub/lore-client";
import type { ContentRecord } from "./state.ts";
import type { PlannedCommit } from "./plan.ts";

export const ZERO_HASH = "0".repeat(64);
export const ZERO_CONTEXT = "0".repeat(32);

export interface FileNode { nodeId: number; size: number; mode: number; hash: string; context: string }

export interface TreeMaps {
  /** Directory path ("" is the root) → node id. */
  dirs: Map<string, number>;
  files: Map<string, FileNode>;
  /** Nodes that are neither files nor directories (links), by path. */
  others: string[];
}

/**
 * A name or path as Lore compares it: without letter case, in Unicode's lower-case mapping (`É` is
 * `é`, but `ß` is not `SS`). Two entries of one directory can't have the same one (Lore 0.16).
 */
export const loreName = (path: string): string => path.toLowerCase();

/** The directories that hold `files`: every ancestor, "" (the root) included. */
export function foldersOf(files: Iterable<string>): Set<string> {
  const folders = new Set<string>([""]);
  for (const p of files) for (let i = p.indexOf("/"); i >= 0; i = p.indexOf("/", i + 1)) folders.add(p.slice(0, i));
  return folders;
}

/** Walks the whole tree from its root. */
export async function walkTree(session: LoreSession, tree: number): Promise<TreeMaps> {
  const root = await session.treeResolve(tree, "");
  if (root === null) throw new Error("the revision tree has no root");
  const maps: TreeMaps = { dirs: new Map([["", root]]), files: new Map(), others: [] };
  const queue: Array<[string, number]> = [["", root]];
  while (queue.length) {
    const [dir, node] = queue.shift()!;
    const children: ModeTreeNode[] = await session.treeEntries(tree, node);
    for (const c of children) {
      const path = dir ? `${dir}/${c.name}` : c.name;
      if (c.kind === 0) {
        maps.dirs.set(path, c.nodeId);
        queue.push([path, c.nodeId]);
      } else if (c.kind === 1) maps.files.set(path, { nodeId: c.nodeId, size: c.size, mode: c.mode, hash: c.address.hash, context: c.address.context });
      else maps.others.push(path);
    }
  }
  return maps;
}

/**
 * Differences between a Lore tree and the files a Git commit should have produced: paths,
 * sizes, the executable bit, and (where the content's Lore hash is known) the content hash.
 * Empty: they match.
 */
export function compareTree(maps: TreeMaps, plan: PlannedCommit, contents: Map<string, ContentRecord>): string[] {
  const problems: string[] = [];
  for (const p of maps.others) problems.push(`${p}: unexpected link node`);
  for (const [path, want] of plan.files) {
    const got = maps.files.get(path);
    if (!got) { problems.push(`${path}: missing in Lore`); continue; }
    if (got.size !== want.content.size) problems.push(`${path}: size ${got.size}, Git has ${want.content.size}`);
    if (Boolean(got.mode & 1) !== Boolean(want.mode & 1)) problems.push(`${path}: executable bit differs (Lore mode ${got.mode.toString(8)})`);
    const known = contents.get(want.content.key);
    if (known && known.hash !== got.hash) problems.push(`${path}: content hash ${got.hash.slice(0, 12)}, expected ${known.hash.slice(0, 12)}`);
    if (!known && want.content.size > 0) problems.push(`${path}: no upload recorded for ${want.content.key}`);
  }
  for (const path of maps.files.keys()) if (!plan.files.has(path)) problems.push(`${path}: in Lore, not in Git`);
  const needed = new Set<string>([""]);
  for (const path of plan.files.keys()) for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) needed.add(path.slice(0, i));
  for (const d of maps.dirs.keys()) if (!needed.has(d)) problems.push(`${d}/: directory in Lore with no file under it`);
  return problems;
}
