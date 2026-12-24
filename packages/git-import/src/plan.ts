/**
 * Turns a commit's tree into what the importer writes: each tracked regular file with its mode
 * and where its bytes come from (a Git blob, or the local Git LFS object its pointer names), and
 * the entries that cannot be imported, each with a reason. Nothing is decided silently: an
 * unsupported entry is either a blocker or, when the operator chose so, an omission recorded on
 * the imported revision and in the mapping.
 *
 * Whether an LFS object is in the local store is looked at only when a commit is imported. Once
 * a revision exists, its omissions are fixed: resume and verify plan it again from Git with the
 * omissions it recorded (`recorded`), never from what the LFS store holds now.
 */
import type { GitObjects, GitRepository } from "./git.ts";
import { GitError } from "./git.ts";
import { EMPTY_SHA256, lfsObjectPath, lfsObjectPresent, MAX_POINTER_BYTES, parseLfsPointer, type Commit, type TreeReader } from "./history.ts";
import { foldersOf, loreName } from "./lore-tree.ts";
import type { OmittedRecord } from "./state.ts";

/** Where a file's bytes come from. `key` identifies the content across the history. */
export type Content =
  | { key: string; kind: "blob"; oid: string; size: number }
  | { key: string; kind: "lfs"; oid: string; size: number; path: string; pointer: string };

export interface PlannedFile { mode: number; content: Content }

export type UnsupportedReason = "symlink" | "submodule" | "undecodable_path" | "lfs_extension" | "lfs_invalid" | "lfs_missing";

export interface Unsupported { path: string; reason: UnsupportedReason; detail?: string }

export interface PlannedCommit {
  commit: Commit;
  /** Tracked regular files by path, as they will be in Lore. */
  files: Map<string, PlannedFile>;
  /** Entries that are not imported (only when the policy allows omitting them; else planning throws). */
  omitted: Unsupported[];
  /** Every unsupported entry found, omitted or not. */
  unsupported: Unsupported[];
  /** Files or folders of one directory whose names differ only in letter case: Lore can't hold both. */
  caseClashes: CaseClash[];
  /** Planned from recorded omissions only: where Git and the record disagree. */
  problems: string[];
}

/** Two paths to import that Lore takes for the same, though Git holds both. */
export type CaseClash = [string, string];

export const caseClashText = ([a, b]: CaseClash): string => `${a} and ${b}, which differ only in letter case: Lore can hold only one of them`;

/** The clashes among `files` and their folders. Below two clashing folders, only the folders are named. */
export function caseClashes(files: Iterable<string>): CaseClash[] {
  const paths = [...files];
  const first = new Map<string, string>();
  const clashes: CaseClash[] = [];
  for (const path of new Set([...foldersOf(paths), ...paths])) {
    const other = first.get(loreName(path));
    if (other === undefined) first.set(loreName(path), path);
    else if (path.slice(0, path.lastIndexOf("/") + 1) === other.slice(0, other.lastIndexOf("/") + 1)) clashes.push([other, path]);
  }
  return clashes;
}

export interface OmitPolicy {
  /** Omit symbolic links, submodules, paths that are not UTF-8 and LFS pointers this importer cannot resolve, recording each omission. */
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

type Resolved =
  | { content: Content; present: boolean }
  | { unsupported: "lfs_extension" | "lfs_invalid"; detail: string };

/** Resolves Git blob ids once each. LFS availability is looked at here, and only reported. */
export class ContentResolver {
  #repo: GitRepository;
  #objects: GitObjects;
  #cache = new Map<string, Resolved>();

  constructor(repo: GitRepository, objects: GitObjects) {
    this.#repo = repo;
    this.#objects = objects;
  }

  async resolve(blobOid: string): Promise<Resolved> {
    const hit = this.#cache.get(blobOid);
    if (hit) return hit;
    const info = await this.#objects.info(blobOid);
    if (!info) throw new GitError(`the repository does not hold blob ${blobOid} (a partial or damaged clone?)`);
    if (info.type !== "blob") throw new GitError(`${blobOid} is a ${info.type}, not a blob`);
    let result: Resolved = { content: { key: `git:${blobOid}`, kind: "blob", oid: blobOid, size: info.size }, present: true };
    if (info.size <= MAX_POINTER_BYTES) {
      const o = await this.#objects.read(blobOid);
      const pointer = o && parseLfsPointer(o.data);
      if (pointer) {
        if (pointer.extensions.length) result = { unsupported: "lfs_extension", detail: `LFS pointer with extension(s) ${pointer.extensions.join(", ")}` };
        else if (pointer.size === 0 && pointer.oid !== EMPTY_SHA256) result = { unsupported: "lfs_invalid", detail: `LFS pointer of 0 bytes with oid sha256:${pointer.oid}, which is not the empty object's` };
        else {
          result = {
            content: { key: `lfs:${pointer.oid}`, kind: "lfs", oid: pointer.oid, size: pointer.size, path: lfsObjectPath(this.#repo, pointer.oid), pointer: blobOid },
            present: lfsObjectPresent(this.#repo, pointer),
          };
        }
      }
    }
    this.#cache.set(blobOid, result);
    return result;
  }
}

/**
 * Plans one commit.
 *
 * Without `recorded` (a commit about to be imported): an LFS object missing from the local store
 * is an `lfs_missing` entry; entries the policy does not let it omit throw UnsupportedContentError.
 *
 * With `recorded` (a revision already imported): the omissions are exactly the recorded ones, and
 * each must be one the policy allows (the import's own options).
 * LFS files are planned from their pointers whether or not the object is present now, the
 * recorded `lfs_missing` paths are left out, and any disagreement between the record and Git
 * (an unsupported entry not recorded, a recorded omission Git does not explain) is in `problems`.
 */
export async function planCommit(commit: Commit, trees: TreeReader, resolver: ContentResolver, policy: OmitPolicy, recorded?: OmittedRecord[]): Promise<PlannedCommit> {
  const snapshot = await trees.snapshot(commit.tree);
  const files = new Map<string, PlannedFile>();
  const unsupported: Unsupported[] = snapshot.undecodable.map(path => ({ path, reason: "undecodable_path" as const }));
  for (const [path, entry] of snapshot.entries) {
    if (entry.kind === "symlink") { unsupported.push({ path, reason: "symlink" }); continue; }
    if (entry.kind === "submodule") { unsupported.push({ path, reason: "submodule", detail: entry.oid }); continue; }
    const r = await resolver.resolve(entry.oid);
    if ("unsupported" in r) { unsupported.push({ path, reason: r.unsupported, detail: r.detail }); continue; }
    if (!r.present && !recorded) {
      unsupported.push({ path, reason: "lfs_missing", detail: `sha256:${r.content.oid} (${r.content.size} bytes)` });
      continue;
    }
    files.set(path, { mode: entry.mode === "100755" ? 0o755 : 0o644, content: r.content });
  }
  if (!recorded) {
    const blocking = unsupported.filter(u => (u.reason === "lfs_missing" ? !policy.missingLfs : !policy.unsupported));
    if (blocking.length) throw new UnsupportedContentError(commit.oid, blocking);
    return { commit, files, omitted: unsupported, unsupported, caseClashes: snapshot.sameNames ? caseClashes(files.keys()) : [], problems: [] };
  }
  const problems: string[] = [];
  const omitted: Unsupported[] = [];
  const found = new Map(unsupported.map(u => [u.path, u]));
  const seen = new Set<string>();
  for (const o of recorded) {
    if (seen.has(o.path)) { problems.push(`${o.path}: recorded as omitted twice`); continue; }
    seen.add(o.path);
    // The import's policy bounds what may have been omitted, also for a record read back.
    const allowed = o.reason === "lfs_missing" ? policy.missingLfs : policy.unsupported;
    if (!allowed) { problems.push(`${o.path}: recorded as omitted (${o.reason}), which the import's options do not allow`); continue; }
    if (o.reason === "lfs_missing") {
      const f = files.get(o.path);
      if (!f || f.content.kind !== "lfs") { problems.push(`${o.path}: recorded as an omitted LFS file, but Git has no LFS file there`); continue; }
      files.delete(o.path);
      omitted.push({ path: o.path, reason: "lfs_missing", ...(o.detail && { detail: o.detail }) });
      continue;
    }
    const u = found.get(o.path);
    if (!u || u.reason !== o.reason) { problems.push(`${o.path}: recorded as omitted (${o.reason}), but Git has ${u ? u.reason : "no such entry"}`); continue; }
    omitted.push(u);
  }
  for (const u of unsupported) if (!seen.has(u.path)) problems.push(`${u.path}: ${u.reason} in Git, not recorded as omitted`);
  return { commit, files, omitted, unsupported, caseClashes: [], problems };
}
