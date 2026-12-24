/**
 * A Lore revision as LoreHub `RevisionChanges`: its repository, the revision
 * and parents, and every changed file with both sides readable on demand.
 *
 * Lore calls used (all through @lore-vcs/sdk):
 *   repositoryClone (bare, only with a URL) → a temporary local instance
 *   repositoryInfo  → repository id, name, server URL, default branch
 *   revisionInfo    → revision hash, number and parents
 *   revisionDiff    → the entries that differ from the first parent
 *   storageOpen, revisionTreeLoad, revisionTreeResolvePath, revisionTreeListChildren
 *                   → only when the diff lists a folder as moved: the files in it (listChanges)
 *   revisionInfo with delta → a first revision's entries (it has no parent to diff against)
 *   fileWrite       → a file's content, by content address (or by path and revision for a
 *                     first revision), when a handler reads it
 *   storageOpen, revisionTreeLoad, revisionTreeResolvePath, revisionTreeNodeInfo
 *                   → a file's size from the revision tree, without its content; one storage
 *                     handle and tree per revision, reused by every size lookup and released
 *                     by close() (revisionTrees in tree.ts)
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ContentTooLargeError, type FileChange, type FileVersion, type ReadOptions, type RevisionChanges } from "@lorehub/core";
import { LoreCallError, LoreErrorCodes, LoreSession } from "./sdk.ts";
import { classify, classifyRootDelta, LoreFileAction, movedFolders, movedWithFolder, pathBefore, type ClassifiedFile } from "./classify.ts";
import { filesBelow, revisionTrees, withRevisionTree, type RevisionTrees } from "./tree.ts";
import { canonicalServerUrl } from "./server-url.ts";

export interface LoreTarget {
  /** A Lore repository URL, e.g. lore://127.0.0.1:41337/my-repo. A temporary bare clone is made and removed. */
  url?: string;
  /** Path of an existing local instance (working tree or clone) to use instead of `url`. */
  instance?: string;
  /** A Lore revision specifier (`<hash>`, `[branch]@<number>`, `[branch]@LATEST`, `~<n>` suffix). Default: the instance's current revision. */
  revision?: string;
}

/**
 * RevisionChanges plus `close`, which releases the revision trees that `size()` opened, then
 * removes the temporary files. Call it after the report is built, and await it. It never
 * rejects: a release or removal that fails is logged (`OpenRevisionOptions.log`). It waits
 * for size lookups still in progress; later `size()` calls fail. Calling it again returns
 * the same promise.
 */
export interface OpenRevision extends RevisionChanges { close(): Promise<void> }

export interface OpenRevisionOptions {
  /**
   * A directory the caller owns (it exists, and the caller removes it). The bare clone and
   * content files are made inside it, the clone keeps its data there rather than in a
   * machine-wide shared store, and `close()` tries to remove only what was made inside (the
   * caller removes the directory, best after this process has exited). Without it, a
   * temporary directory is made in the OS temp folder and `close()` tries to remove it.
   */
  workDir?: string;
  /**
   * The Lore repository id (32 hex) the repository must have. Checked right after the clone
   * (or on the instance), before the revision is resolved or anything is listed or read:
   * otherwise `RevisionOpenError` with code `identity_mismatch`.
   */
  expectedRepositoryId?: string;
  /** Operator diagnostics (for example a revision tree that failed to close, or a clone that could not be removed). Default: none. */
  log?: (line: string) => void;
}

/** Why `openRevision` refused a repository or revision. The message is for the operator. */
export class RevisionOpenError extends Error {
  readonly code: "identity_mismatch" | "revision_not_found";
  constructor(code: RevisionOpenError["code"], message: string) {
    super(message);
    this.name = "RevisionOpenError";
    this.code = code;
  }
}

const isZero = (hash: string) => /^0*$/.test(hash);
const FULL_HASH = /^[0-9a-f]{64}$/;

/**
 * Reads a file a Lore call wrote to `out`, then removes it. With `maxBytes`, the written
 * size is checked first: over the limit, the file is removed and never read into memory
 * (ContentTooLargeError). Exported for tests; `readFile` is replaceable for them.
 */
export async function readWritten(
  out: string,
  write: (out: string) => Promise<void>,
  options: ReadOptions | undefined,
  readFile: (path: string) => Uint8Array = path => new Uint8Array(readFileSync(path)),
): Promise<Uint8Array> {
  try {
    await write(out);
    if (options?.maxBytes !== undefined) {
      const size = statSync(out).size;
      if (size > options.maxBytes) throw new ContentTooLargeError(size, options.maxBytes);
    }
    return readFile(out);
  } finally {
    rmSync(out, { force: true });
  }
}

/** A first revision's file, from its delta: added, readable only by path and revision. */
export interface RootFile { type: "root"; path: string }

export interface ListedChanges {
  /** In Lore's order, then the files of moved folders that Lore's diff leaves out. */
  changes: (ClassifiedFile | RootFile)[];
  /** Entries that are not file changes (directories, links) or could not be classified. */
  warnings: string[];
  /** Some entry could not be accounted for. */
  incomplete: boolean;
}

/**
 * The files `revision` changed against `base` (its first parent), classified, without
 * reading any content. `base` null is a first revision: its delta lists every entry as
 * added, because Lore's revision diff needs a source revision (the all-zero hash is
 * refused as "revision not found").
 *
 * A folder that the diff lists as moved (only the case of its name changed; see classify.ts) moved
 * with every file in it, but the diff lists only the files whose content differs. The rest come
 * from `filesIn`: every file below the given folders of `revision`'s tree (filesBelow). Lore's
 * delta would name them too, but not for a merge.
 *
 * Lore calls: revisionDiff, or revisionInfo with delta for a first revision.
 */
export async function listChanges(
  session: Pick<LoreSession, "delta" | "diff">, revision: string, base: string | null,
  filesIn: (folders: string[]) => ReturnType<typeof filesBelow>,
): Promise<ListedChanges> {
  const changes: (ClassifiedFile | RootFile)[] = [];
  const warnings: string[] = [];
  let incomplete = false;
  if (base === null) {
    for (const entry of await session.delta(revision)) {
      const c = classifyRootDelta(entry);
      if (c.type === "other") {
        warnings.push(`${c.path}: ${c.note}`);
        incomplete ||= c.unaccounted;
      } else {
        changes.push({ type: "root", path: c.path });
      }
    }
    return { changes, warnings, incomplete };
  }
  const entries = await session.diff(base, revision);
  const folders = movedFolders(entries);
  for (const entry of entries) {
    const c = classify(entry, folders);
    if (c.type === "other") {
      warnings.push(`${c.path}: ${c.note}`);
      incomplete ||= c.unaccounted;
    } else {
      changes.push(c);
    }
  }
  if (folders.size > 0) {
    const listed = new Set(entries.filter(e => e.action !== LoreFileAction.DELETE).map(e => e.path));
    const outermost = [...folders.keys()].filter(path => pathBefore(folders, path) === null);
    for (const { path, address } of await filesIn(outermost)) {
      if (!listed.has(path)) changes.push(movedWithFolder(path, pathBefore(folders, path)!, address));
    }
  }
  return { changes, warnings, incomplete };
}

/**
 * The size of `path` in `revision`'s tree; with `hash`, the tree's content hash must equal it.
 * Fails if the path isn't a file there. Exported for tests.
 */
export async function treeSize(trees: Pick<RevisionTrees, "node">, revision: string, path: string, hash?: string): Promise<number> {
  const node = await trees.node(revision, path);
  if (node === null) throw new Error("the path is not in the revision tree");
  if (node.kind !== 1) throw new Error("the path is not a file in the revision tree");
  if (hash !== undefined && node.address.hash !== hash) throw new Error("the revision tree's content hash differs from the change's");
  return node.size;
}

export function sdkVersion(): string {
  try {
    const entry = createRequire(import.meta.url).resolve("@lore-vcs/sdk");
    const pkg = JSON.parse(readFileSync(join(dirname(entry), "..", "package.json"), "utf8"));
    return String(pkg.version);
  } catch {
    return "unknown";
  }
}

/**
 * Opens `target`'s revision: a temporary bare clone (with a URL) or a local instance, the
 * revision and its parents, and the changed files, each side readable on demand.
 *
 * Each side also has `size()`: the size recorded in the revision tree (the base for the
 * previous version, the revision for the current one), read without fetching the content.
 * It fails if the path isn't a file there, or if the tree's content hash differs from the
 * diff's. `read({ maxBytes })` checks the size of the written file before reading it.
 */
export async function openRevision(target: LoreTarget, options: OpenRevisionOptions = {}): Promise<OpenRevision> {
  if (!target.url === !target.instance) throw new Error("give exactly one of a repository URL or a local instance path");
  // Diagnostics never throw (F041): a failing log must not make best-effort cleanup throw or
  // replace the error that made openRevision give up.
  const log = (line: string) => {
    try {
      options.log?.(line);
    } catch {
      // Nothing better to do with the message.
    }
  };
  // Anything put in the temp directory starts with `lorehub`: report-store's forbidden.ts looks for that name in a shared /tmp.
  const dir = options.workDir ?? mkdtempSync(join(tmpdir(), "lorehub-lore-"));
  const instancePath = join(dir, "instance");
  // Best effort: Lore writes to the clone's index shortly after calls return, and on Windows
  // a removal that races that write fails and keeps failing while this process lives
  // (docs/design/report-processing-measurements.md, section 7). A failed removal is logged,
  // never thrown, so it can't turn a finished report into a failure or hide the error that
  // made `openRevision` give up. With a caller-owned work directory, only what was made
  // inside it is removed, in one attempt (retries don't help while the process lives): the
  // owner removes the directory after this process's exit, which works. Without one, the
  // temporary directory may be left behind; its path is logged.
  const remove = (path: string, owner: string) => {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (e) {
      log(`the temporary clone could not be removed yet (${(e as NodeJS.ErrnoException).code ?? "error"}); ${owner}: ${path}`);
    }
  };
  const removeClone = options.workDir
    ? () => remove(instancePath, "the work directory's owner removes it")
    : () => remove(dir, "delete it by hand");
  // The size lookups' trees (set once the repository is known). Released before the clone is
  // removed: an open storage handle holds the clone's files.
  let trees: RevisionTrees | null = null;
  let closing: Promise<void> | null = null;
  const close = () => {
    closing ??= (async () => {
      try {
        await trees?.close();
      } finally {
        removeClone();
      }
    })();
    return closing;
  };
  try {
    const session = target.instance
      ? new LoreSession(target.instance)
      : await LoreSession.clone(target.url!, instancePath, true, { ownStore: options.workDir !== undefined });
    const repo = await session.repository();
    if (options.expectedRepositoryId !== undefined && repo.id !== options.expectedRepositoryId) {
      throw new RevisionOpenError("identity_mismatch", `the repository has id ${repo.id}, expected ${options.expectedRepositoryId}`);
    }
    let rev;
    try {
      rev = await session.revision(target.revision ?? "");
    } catch (e) {
      if (e instanceof LoreCallError && e.code === LoreErrorCodes.NOT_FOUND) throw new RevisionOpenError("revision_not_found", e.message);
      throw e;
    }
    if (isZero(rev.revision)) throw new RevisionOpenError("revision_not_found", `revision ${target.revision || "(current)"} not found, or the repository has no revisions`);
    if (target.revision !== undefined && FULL_HASH.test(target.revision) && rev.revision !== target.revision) {
      throw new RevisionOpenError("revision_not_found", `revision ${target.revision} resolved to ${rev.revision}`);
    }

    const parents = rev.parents.filter(p => !isZero(p));
    const base = parents[0] ?? null;
    const warnings: string[] = [];
    if (parents.length > 1) warnings.push(`merge revision: changes are listed against the first parent ${parents[0]}`);

    let reads = 0;
    const readVia = (write: (out: string) => Promise<void>) => (readOptions?: ReadOptions) =>
      readWritten(join(dir, `content-${reads++}`), write, readOptions);

    let remote = "";
    try {
      remote = canonicalServerUrl(repo.remoteUrl);
    } catch {
      // A local instance without a server: trees read the local store only.
    }
    // One storage handle and tree per revision (both sides), opened by the first size lookup,
    // released by close() (stage P: before, each lookup opened and closed its own).
    const sizeTrees = revisionTrees(session, { serverUrl: remote, repositoryId: repo.id }, (revision, detail) => log(`revision tree release failed (${revision}): ${detail}`));
    trees = sizeTrees;
    const sizeAt = (revision: string, path: string, hash?: string) => () => treeSize(sizeTrees, revision, path, hash);
    const version = (path: string, address: string, revision: string | null): FileVersion => ({
      path,
      contentId: address,
      read: readVia(out => session.writeContent(address, out)),
      // A content address is <hash>-<context>; the hash is hex.
      ...(revision !== null && { size: sizeAt(revision, path, address.split("-")[0]) }),
    });

    const listed = await listChanges(session, rev.revision, base, folders =>
      withRevisionTree(session, { serverUrl: remote, repositoryId: repo.id, revision: rev.revision }, tree => filesBelow(session, tree, folders),
        detail => log(`revision tree release failed (${rev.revision}): ${detail}`)));
    warnings.push(...listed.warnings);
    const incomplete = listed.incomplete;
    const changes: FileChange[] = listed.changes.map(c => c.type === "root" ? {
      // A first revision's file: its content is read by path and revision (delta entries carry no address).
      path: c.path, kind: "added" as const, contentChanged: true,
      after: { path: c.path, read: readVia(out => session.writeFileAt(c.path, rev.revision, out)), size: sizeAt(rev.revision, c.path) },
    } : {
      path: c.path,
      ...(c.previousPath !== undefined && { previousPath: c.previousPath }),
      kind: c.kind,
      contentChanged: c.contentChanged,
      ...(c.before && { before: version(c.before.path, c.before.address, base) }),
      ...(c.after && { after: version(c.after.path, c.after.address, rev.revision) }),
    });

    return {
      source: {
        system: "lore",
        client: `@lore-vcs/sdk ${sdkVersion()}`,
        server: repo.remoteUrl,
        access: target.instance ? "local instance" : "temporary bare clone",
      },
      repository: {
        id: repo.id,
        name: repo.name,
        url: target.url ?? `${repo.remoteUrl}/${repo.name}`,
        defaultBranch: repo.defaultBranchName,
      },
      revision: {
        id: rev.revision,
        number: rev.revisionNumber,
        parents,
        base,
        ...(target.revision && { requested: target.revision }),
      },
      changes,
      warnings,
      ...(incomplete && { incomplete: true }),
      close,
    };
  } catch (e) {
    await close(); // never rejects: the error that made openRevision give up is the one thrown
    throw e;
  }
}
