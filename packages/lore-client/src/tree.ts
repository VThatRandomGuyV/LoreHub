/**
 * Storage handle lifecycle for reading a revision tree. See
 * docs/design/repository-browser.md, section 3, rule 7, and
 * docs/lore-sdk-browsing.md (Storage handles and concurrency).
 *
 * A storage handle and its tree exist only for one operation: opened, used,
 * then closed in `finally` (the tree first, then the storage handle), whether the
 * operation succeeded, failed or was abandoned after a timeout. Closes are not
 * guarded, so they run even for an abandoned operation. Every close result is
 * checked; a failed close is reported through `onReleaseFailure`, because a
 * handle left open blocks other processes and, on Windows, locks the clone's
 * files. The caller then treats the clone as suspect.
 *
 * The storage handle is opened with the server as its remote, so the tree fetches
 * directory data the clone does not hold yet. A bare clone holds almost none.
 *
 * `revisionTrees` (below) is the one exception to "one operation": it keeps a storage
 * handle and tree per revision for the life of one opened revision (openRevision's size
 * lookups, stage P), and releases them on close with the same checks.
 */
import type { Address, LoreSession, TreeNode } from "./sdk.ts";

/** The part of LoreSession withRevisionTree uses; tests pass a fake. */
export type TreeSession = Pick<LoreSession, "storageOpen" | "storageClose" | "treeLoad" | "treeClose">;

export interface TreeTarget {
  /** The Lore server, `lore://host:port`: the storage handle's remote. */
  serverUrl: string;
  repositoryId: string;
  revision: string;
}

export async function withRevisionTree<T>(
  session: TreeSession,
  target: TreeTarget,
  use: (tree: number) => Promise<T>,
  onReleaseFailure: (detail: string) => void,
): Promise<T> {
  const store = await session.storageOpen(target.serverUrl);
  const failures: string[] = [];
  try {
    const tree = await session.treeLoad(store, target.repositoryId, target.revision);
    try {
      return await use(tree);
    } finally {
      try {
        await session.treeClose(tree);
      } catch (e) {
        failures.push(`tree close: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } finally {
    try {
      await session.storageClose(store);
    } catch (e) {
      failures.push(`storage close: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (failures.length) onReleaseFailure(failures.join("; "));
  }
}

/**
 * Every file below `folders` of a loaded tree, with its content address: one treeChildren call for
 * each folder. A linked repository, there or among `folders`, holds none of this repository's files.
 */
export async function filesBelow(
  session: Pick<LoreSession, "treeResolve" | "treeNodeInfo" | "treeChildren">, tree: number, folders: readonly string[],
): Promise<Array<{ path: string; address: Address }>> {
  const files: Array<{ path: string; address: Address }> = [];
  for (const folder of folders) {
    const root = await session.treeResolve(tree, folder);
    if (root === null) throw new Error("a folder of the revision's changes is not in its tree");
    if ((await session.treeNodeInfo(tree, root)).kind !== 0) continue;
    const open = [{ path: folder, node: root }];
    for (let dir = open.pop(); dir; dir = open.pop()) {
      for (const child of await session.treeChildren(tree, dir.node)) {
        const path = `${dir.path}/${child.name}`;
        if (child.kind === 0) open.push({ path, node: child.nodeId });
        else if (child.kind === 1) files.push({ path, address: child.address });
      }
    }
  }
  return files;
}

/** How far sameFiles looks: the revision page waits for it. */
const COMPARE_LIMITS = { folders: 1000, timeMs: 2000 };

/**
 * Whether two loaded trees hold the same files: the same names, contents and modes in every folder.
 * null: not established within `limits`.
 *
 * Lore has no hash to compare for a whole tree: a root folder's address is always zero. Every other
 * folder's covers all that is below it, so a folder with the same address on both sides isn't
 * opened. A different address doesn't mean that files differ (it also changes when a file is removed
 * and the same one added again), so that folder's entries are compared.
 */
export async function sameFiles(
  session: Pick<LoreSession, "treeResolve" | "treeEntries">, first: number, second: number, limits = COMPARE_LIMITS, now: () => number = () => performance.now(),
): Promise<boolean | null> {
  const deadline = now() + limits.timeMs;
  const roots = [await session.treeResolve(first, ""), await session.treeResolve(second, "")];
  if (roots[0] === null || roots[1] === null) return null;
  const open: Array<[number, number]> = [[roots[0]!, roots[1]!]];
  for (let folders = 1, pair = open.pop(); pair; folders++, pair = open.pop()) {
    if (folders > limits.folders || now() >= deadline) return null;
    const ones = await session.treeEntries(first, pair[0]);
    const others = new Map((await session.treeEntries(second, pair[1])).map(e => [e.name, e]));
    if (ones.length !== others.size) return false;
    for (const one of ones) {
      const other = others.get(one.name);
      if (other === undefined || other.kind !== one.kind || other.mode !== one.mode) return false;
      const sameHash = one.address.hash === other.address.hash, sameAddress = sameHash && one.address.context === other.address.context;
      if (one.kind === 0) {
        if (!sameAddress || /^0*$/.test(one.address.hash)) open.push([one.nodeId, other.nodeId]);
      } else if (one.kind === 1 ? !sameHash || one.size !== other.size : !sameAddress) return false;
    }
  }
  return true;
}

/** The part of LoreSession revisionTrees uses; tests pass a fake. */
export type NodeSession = TreeSession & Pick<LoreSession, "treeResolve" | "treeNodeInfo">;

/**
 * Revision trees kept open for the life of one opened revision (openRevision): at most one
 * storage handle and one tree per revision, opened on the first lookup and reused by later
 * ones (stage P, docs/design/report-processing-pipeline.md section 18). Unlike
 * withRevisionTree, handles outlive one operation, so their release is `close()`'s job.
 *
 * - A failed open is not kept: the storage handle of a tree that failed to load is closed at
 *   once, and the next lookup tries again (as each lookup did when it opened its own tree).
 * - A lookup whose Lore call fails retires its tree: no later lookup uses it, it is released
 *   once no lookup is using it, and the next lookup opens a new one. A path with no node is
 *   not a failure.
 * - `close()` waits for the lookups in progress, then releases every tree and storage handle
 *   (the tree first), each once. It never rejects; a failed release is reported through
 *   `onReleaseFailure`. Lookups after `close()` are refused and open nothing.
 */
export interface RevisionTrees {
  /** The node at `path` in `revision`'s tree, or null when the tree has no node at that path. */
  node(revision: string, path: string): Promise<TreeNode | null>;
  close(): Promise<void>;
}

interface Held { store: number; tree: number; users: number; retired: boolean }

const detailOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function revisionTrees(
  session: NodeSession,
  source: { serverUrl: string; repositoryId: string },
  onReleaseFailure: (revision: string, detail: string) => void,
): RevisionTrees {
  const held = new Map<string, Promise<Held>>();
  const inFlight = new Set<Promise<unknown>>();
  let closing: Promise<void> | null = null;

  const report = (revision: string, detail: string) => {
    try {
      onReleaseFailure(revision, detail);
    } catch {
      // A failing report must not make a release throw.
    }
  };
  /** Closes the tree (if any), then the storage handle; never throws. */
  const release = async (revision: string, store: number, tree?: number) => {
    const failures: string[] = [];
    if (tree !== undefined) {
      try {
        await session.treeClose(tree);
      } catch (e) {
        failures.push(`tree close: ${detailOf(e)}`);
      }
    }
    try {
      await session.storageClose(store);
    } catch (e) {
      failures.push(`storage close: ${detailOf(e)}`);
    }
    if (failures.length) report(revision, failures.join("; "));
  };
  const open = async (revision: string): Promise<Held> => {
    const store = await session.storageOpen(source.serverUrl);
    let tree: number;
    try {
      tree = await session.treeLoad(store, source.repositoryId, revision);
    } catch (e) {
      await release(revision, store);
      throw e;
    }
    return { store, tree, users: 0, retired: false };
  };

  const acquire = (revision: string): Promise<Held> => {
    const existing = held.get(revision);
    if (existing) return existing;
    const opening = open(revision);
    held.set(revision, opening);
    opening.catch(() => {
      if (held.get(revision) === opening) held.delete(revision);
    });
    return opening;
  };

  const lookup = async (revision: string, path: string): Promise<TreeNode | null> => {
    const entry = acquire(revision);
    const h = await entry;
    h.users++;
    let failed = false;
    try {
      const id = await session.treeResolve(h.tree, path);
      return id === null ? null : await session.treeNodeInfo(h.tree, id);
    } catch (e) {
      failed = true;
      throw e;
    } finally {
      h.users--;
      if (failed && !h.retired) {
        h.retired = true;
        if (held.get(revision) === entry) held.delete(revision);
      }
      // Released once: by the last lookup using it. close() never sees a retired tree (it is
      // no longer in `held`) and waits for this lookup to finish.
      if (h.retired && h.users === 0) await release(revision, h.store, h.tree);
    }
  };

  return {
    node(revision, path) {
      if (closing) return Promise.reject(new Error("the revision trees are closed"));
      const p = lookup(revision, path);
      inFlight.add(p);
      const done = () => { inFlight.delete(p); };
      p.then(done, done);
      return p;
    },
    close() {
      closing ??= (async () => {
        while (inFlight.size) await Promise.allSettled([...inFlight]);
        for (const [revision, entry] of [...held]) {
          held.delete(revision);
          const h = await entry.catch(() => null);
          if (h) await release(revision, h.store, h.tree);
        }
      })();
      return closing;
    },
  };
}
