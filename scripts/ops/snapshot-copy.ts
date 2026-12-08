/**
 * The restore drill's copy of a Lore store snapshot (lore-restore-drill.ts). The disposable
 * server must work on a copy that shares nothing with the snapshot, so:
 *
 * - the snapshot path is resolved first: `<backup>/latest` is usually a symbolic link, and the
 *   copy is of the directory it names, not of the link;
 * - a symbolic link inside the snapshot is refused (a store has none; one could point anywhere,
 *   including the live store), as is anything that is not a directory or a regular file;
 * - every file is copied as a new file, so hard links between nightly snapshots
 *   (rsync --link-dest) are not shared with the copy either;
 * - the target must be new and outside the snapshot, and is checked once copied.
 */
import { copyFileSync, constants, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, utimesSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface SnapshotCopy {
  /** The snapshot directory actually copied, after resolving links. */
  source: string;
  files: number;
}

export function copySnapshot(snapshot: string, target: string): SnapshotCopy {
  const source = realpathSync(snapshot);
  if (!statSync(source).isDirectory()) throw new Error(`${snapshot} is not a directory`);
  const parent = realpathSync(dirname(resolve(target)));
  const into = join(parent, relative(dirname(resolve(target)), resolve(target)));
  if (within(source, into) || within(into, source)) throw new Error(`the copy ${into} and the snapshot ${source} overlap`);

  let files = 0;
  const walk = (from: string, to: string): void => {
    const self = lstatSync(from);
    mkdirSync(to, { mode: 0o700 }); // fails if it exists: the copy is always new
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const src = join(from, entry.name);
      const dst = join(to, entry.name);
      const info = lstatSync(src);
      if (info.isSymbolicLink()) throw new Error(`refusing a symbolic link inside the snapshot: ${relative(source, src)}`);
      if (info.isDirectory()) walk(src, dst);
      else if (info.isFile()) {
        copyFileSync(src, dst, constants.COPYFILE_EXCL);
        utimesSync(dst, info.atime, info.mtime);
        files++;
      } else throw new Error(`refusing a special file inside the snapshot: ${relative(source, src)}`);
    }
    utimesSync(to, self.atime, self.mtime);
  };
  walk(source, into);
  assertIndependent(source, into);
  return { source, files };
}

/** The copy is a real directory, not the snapshot and not inside it. */
export function assertIndependent(source: string, copy: string): void {
  const info = lstatSync(copy);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${copy} is not a plain directory`);
  const real = realpathSync(copy);
  const original = statSync(source);
  if (info.ino === original.ino && info.dev === original.dev) throw new Error(`${copy} is the snapshot itself`);
  if (within(source, real) || within(real, source)) throw new Error(`${copy} overlaps the snapshot ${source}`);
}

function within(outer: string, inner: string): boolean {
  const rel = relative(outer, inner);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}
