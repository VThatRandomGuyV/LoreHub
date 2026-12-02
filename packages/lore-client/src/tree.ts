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
 */
import type { LoreSession } from "./sdk.ts";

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
