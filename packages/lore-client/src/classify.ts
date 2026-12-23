/**
 * Classifies Lore revision-diff entries (`LORE_EVENT_REVISION_DIFF_FILE`) as
 * file changes. Pure: no SDK, no I/O.
 *
 * Lore's `lore_file_action_t` says what happened to a path, not to its
 * content: KEEP (same path, changed; Lore's CLI prints it as "M"), ADD, DELETE,
 * MOVE, COPY. There is no MODIFY action and the event carries no content flag,
 * so whether content changed is decided by comparing the two sides' content
 * hashes. The address context is per path, so it is not compared.
 *
 * Lore compares names without their case, so a folder whose name changed only in case is one
 * entry (a MOVE with neither side a file), and the files in it are paired as if nothing had
 * moved: unchanged ones are not listed at all, changed ones are KEEP under their new path. For
 * those, `folders` (movedFolders) says what the path was before; revision.ts `listChanges` adds
 * the unlisted ones from the revision's tree (docs/lore-sdk-browsing.md, "Folder case").
 *
 * An entry with neither side a file is a directory, or a linked repository
 * whose "addresses" are revisions of another repository: it is never read as
 * file content. Moves and copies are reported only when Lore reports them;
 * equal content hashes on a removed and an added path are not taken as a move
 * (two files can hold identical bytes).
 */
import type { Address, DeltaEntry, DiffEntry } from "./sdk.ts";
import type { FileChangeKind } from "@lorehub/core";

/** lore_file_action_t (lore-capi/lore.h, Lore 0.14). */
export const LoreFileAction = { KEEP: 0, ADD: 1, DELETE: 2, MOVE: 3, COPY: 4 } as const;

export interface ClassifiedFile {
  type: "file";
  kind: FileChangeKind;
  path: string;
  previousPath?: string;
  contentChanged: boolean;
  before?: { path: string; address: string };
  after?: { path: string; address: string };
}

export interface OtherEntry {
  type: "other";
  path: string;
  note: string;
  /**
   * True when LoreHub could not account for the entry (the report is then partial); false for directories and links.
   * Such a note ends in "; not processed": MCP search knows from it that a report's list of files is not complete.
   */
  unaccounted: boolean;
}

const isZero = (hash: string) => /^0*$/.test(hash);
const address = (a: Address) => `${a.hash}-${a.context}`;

/**
 * A first revision's delta entry (it has no parent, so every entry is an ADD).
 * Delta entries carry no content address: the content is read by path and revision.
 */
export function classifyRootDelta(e: DeltaEntry): { type: "file"; path: string } | OtherEntry {
  if (e.action === LoreFileAction.ADD) return e.isFile ? { type: "file", path: e.path } : { type: "other", path: e.path, note: "directory added", unaccounted: false };
  return { type: "other", path: e.path, note: `action ${e.action} in a first revision; not processed`, unaccounted: true };
}

/** The folders that a diff lists as moved: path → path before. */
export type MovedFolders = ReadonlyMap<string, string>;

export function movedFolders(entries: readonly DiffEntry[]): MovedFolders {
  return new Map(entries.filter(e => e.action === LoreFileAction.MOVE && !e.oldIsFile && !e.newIsFile && e.fromPath !== "").map(e => [e.path, e.fromPath]));
}

/** What a path in a moved folder was before, from the deepest moved folder it is in; null when it is in none. */
export function pathBefore(folders: MovedFolders, path: string): string | null {
  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const from = folders.get(path.slice(0, i));
    if (from !== undefined) return from + path.slice(i);
  }
  return null;
}

/** A file that moved with its folder and did not change, which the diff leaves out. `node`: its address in the revision's tree. */
export function movedWithFolder(path: string, previousPath: string, node: Address): ClassifiedFile {
  return { type: "file", kind: "moved", path, previousPath, contentChanged: false, before: { path: previousPath, address: address(node) }, after: { path, address: address(node) } };
}

export function classify(e: DiffEntry, folders: MovedFolders = new Map()): ClassifiedFile | OtherEntry {
  const before = (path: string) => ({ path, address: address(e.oldAddress) });
  const after = { path: e.path, address: address(e.newAddress) };
  const changed = e.oldAddress.hash !== e.newAddress.hash;
  const other = (note: string, unaccounted = false): OtherEntry => ({ type: "other", path: e.path, note, unaccounted });

  switch (e.action) {
    case LoreFileAction.ADD:
      return e.newIsFile ? { type: "file", kind: "added", path: e.path, contentChanged: true, after } : other("directory added");
    case LoreFileAction.DELETE:
      return e.oldIsFile ? { type: "file", kind: "removed", path: e.path, contentChanged: true, before: before(e.path) } : other("directory removed");
    case LoreFileAction.MOVE:
    case LoreFileAction.COPY: {
      const kind = e.action === LoreFileAction.MOVE ? "moved" : "copied";
      if (!e.oldIsFile || !e.newIsFile) return other(`directory ${kind}${e.fromPath ? ` from ${e.fromPath}` : ""}`);
      if (!e.fromPath) return other(`${kind} without a source path; not processed`, true);
      return { type: "file", kind, path: e.path, previousPath: e.fromPath, contentChanged: changed, before: before(e.fromPath), after };
    }
    case LoreFileAction.KEEP: {
      const was = pathBefore(folders, e.path);
      if (e.oldIsFile && e.newIsFile) {
        return was === null
          ? { type: "file", kind: "modified", path: e.path, contentChanged: changed, before: before(e.path), after }
          : { type: "file", kind: "moved", path: e.path, previousPath: was, contentChanged: changed, before: before(was), after };
      }
      if (!e.oldIsFile && !e.newIsFile) return other("not a file (a directory or a linked repository); not processed");
      // A file replaced by a directory, or the reverse: only the file side is a file change.
      if (e.oldIsFile && !isZero(e.oldAddress.hash)) return { type: "file", kind: "removed", path: was ?? e.path, contentChanged: true, before: before(was ?? e.path) };
      if (e.newIsFile && !isZero(e.newAddress.hash)) return { type: "file", kind: "added", path: e.path, contentChanged: true, after };
      return other("file/directory change without content; not processed", true);
    }
    default:
      return other(`unknown Lore file action ${e.action}; not processed`, true);
  }
}
