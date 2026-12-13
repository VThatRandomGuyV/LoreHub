/**
 * Turns a commit's tree into what the importer writes: each tracked regular file with its mode
 * and where its bytes come from (a Git blob, or the local Git LFS object its pointer names), and
 * the entries that cannot be imported, each with a reason. Nothing is decided silently: an
 * unsupported entry is either a blocker or, when the operator chose so, an omission recorded on
 * the imported revision and in the mapping.
 */
import type { GitObjects, GitRepository } from "./git.ts";
import { GitError } from "./git.ts";
import { lfsObjectPath, lfsObjectPresent, MAX_POINTER_BYTES, parseLfsPointer, type Commit, type TreeReader } from "./history.ts";

/** Where a file's bytes come from. `key` identifies the content across the history. */
export type Content =
  | { key: string; kind: "blob"; oid: string; size: number }
  | { key: string; kind: "lfs"; oid: string; size: number; path: string; pointer: string };

export interface PlannedFile { mode: number; content: Content }

export type UnsupportedReason = "symlink" | "submodule" | "undecodable_path" | "lfs_missing";

export interface Unsupported { path: string; reason: UnsupportedReason; detail?: string }

export interface PlannedCommit {
  commit: Commit;
  /** Tracked regular files by path, as they will be in Lore. */
  files: Map<string, PlannedFile>;
  /** Entries that are not imported (only when the policy allows omitting them; else planning throws). */
  omitted: Unsupported[];
  /** Every unsupported entry found, omitted or not. */
  unsupported: Unsupported[];
}

export interface OmitPolicy {
  /** Omit symbolic links, submodules and paths that are not UTF-8, recording each omission. */
  unsupported: boolean;
  /** Omit files whose Git LFS object is not in the local LFS store, recording each omission. */
  missingLfs: boolean;
}

export class UnsupportedContentError extends Error {
  readonly entries: Unsupported[];
  constructor(commit: string, entries: Unsupported[]) {
    super(`commit ${commit} has ${entries.length} entr${entries.length === 1 ? "y" : "ies"} that cannot be imported: ${entries.slice(0, 5).map(e => `${e.path} (${e.reason})`).join(", ")}${entries.length > 5 ? ", …" : ""}`);
    this.entries = entries;
  }
}

/** Resolves Git blob ids to Content once each. */
export class ContentResolver {
  #repo: GitRepository;
  #objects: GitObjects;
  #cache = new Map<string, Content | { missingLfs: { oid: string; size: number } }>();

  constructor(repo: GitRepository, objects: GitObjects) {
    this.#repo = repo;
    this.#objects = objects;
  }

  async resolve(blobOid: string): Promise<Content | { missingLfs: { oid: string; size: number } }> {
    const hit = this.#cache.get(blobOid);
    if (hit) return hit;
    const info = await this.#objects.info(blobOid);
    if (!info) throw new GitError(`the repository does not hold blob ${blobOid} (a partial or damaged clone?)`);
    if (info.type !== "blob") throw new GitError(`${blobOid} is a ${info.type}, not a blob`);
    let result: Content | { missingLfs: { oid: string; size: number } } = { key: `git:${blobOid}`, kind: "blob", oid: blobOid, size: info.size };
    if (info.size <= MAX_POINTER_BYTES) {
      const o = await this.#objects.read(blobOid);
      const pointer = o && parseLfsPointer(o.data);
      if (pointer) {
        result = lfsObjectPresent(this.#repo, pointer)
          ? { key: `lfs:${pointer.oid}`, kind: "lfs", oid: pointer.oid, size: pointer.size, path: lfsObjectPath(this.#repo, pointer.oid), pointer: blobOid }
          : { missingLfs: pointer };
      }
    }
    this.#cache.set(blobOid, result);
    return result;
  }
}

/** Plans one commit. Throws UnsupportedContentError when it has entries the policy does not let it omit. */
export async function planCommit(commit: Commit, trees: TreeReader, resolver: ContentResolver, policy: OmitPolicy): Promise<PlannedCommit> {
  const snapshot = await trees.snapshot(commit.tree);
  const files = new Map<string, PlannedFile>();
  const unsupported: Unsupported[] = snapshot.undecodable.map(path => ({ path, reason: "undecodable_path" as const }));
  for (const [path, entry] of snapshot.entries) {
    if (entry.kind === "symlink") { unsupported.push({ path, reason: "symlink" }); continue; }
    if (entry.kind === "submodule") { unsupported.push({ path, reason: "submodule", detail: entry.oid }); continue; }
    const content = await resolver.resolve(entry.oid);
    if ("missingLfs" in content) {
      unsupported.push({ path, reason: "lfs_missing", detail: `sha256:${content.missingLfs.oid} (${content.missingLfs.size} bytes)` });
      continue;
    }
    files.set(path, { mode: entry.mode === "100755" ? 0o755 : 0o644, content });
  }
  const blocking = unsupported.filter(u => (u.reason === "lfs_missing" ? !policy.missingLfs : !policy.unsupported));
  if (blocking.length) throw new UnsupportedContentError(commit.oid, blocking);
  return { commit, files, omitted: unsupported, unsupported };
}
