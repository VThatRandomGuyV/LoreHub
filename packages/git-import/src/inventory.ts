/**
 * The dry run: reads the whole first-parent history of one branch, writes nothing anywhere, and
 * says what an import would do and what stops it.
 */
import { firstParentChain, GitObjects, openRepository, resolveBranch, type GitRepository } from "./git.ts";
import { readCommit, TreeReader } from "./history.ts";
import { ContentResolver, planCommit, type CaseClash, type OmitPolicy, type UnsupportedReason } from "./plan.ts";

export interface Inventory {
  source: { branch: string; head: string; objectFormat: string; shallow: boolean };
  commits: number;
  /** Commits with more than one parent: imported as one revision each, against their first parent. */
  merges: number;
  /** Commits whose tree equals their first parent's: imported as revisions with no file change. */
  emptyCommits: number;
  firstCommit: { oid: string; date: string } | null;
  lastCommit: { oid: string; date: string } | null;
  files: { atHead: number; maxInOneCommit: number; distinctContents: number; distinctBytes: number };
  lfs: { distinctObjects: number; presentBytes: number; missing: Array<{ oid: string; size: number; firstPath: string; firstCommit: string }> };
  /** Unsupported entries, by reason: distinct paths and the first commit holding each. */
  unsupported: Record<UnsupportedReason, Array<{ path: string; firstCommit: string; commits: number }>>;
  messages: { notUtf8OrLossy: number; declaredEncodings: string[] };
  signaturesUnparsed: number;
  /** Paths of one commit that differ only in letter case: the first commit holding both, and how many do. */
  caseClashes: Array<{ paths: CaseClash; firstCommit: string; commits: number }>;
  /** Header kinds Lore does not keep (gpgsig, mergetag, …), with commit counts. */
  droppedHeaders: Record<string, number>;
  /** What stops an import with the given policy. Empty: an import can start. */
  blockers: string[];
}

export function isoDate(seconds: number, offset: string): string {
  const sign = offset.startsWith("-") ? -1 : 1;
  const minutes = sign * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(3, 5)));
  const local = new Date((seconds + minutes * 60) * 1000).toISOString().slice(0, 19);
  return `${local}${offset.slice(0, 3)}:${offset.slice(3)}`;
}

export async function inventory(repoPath: string, branch: string, policy: OmitPolicy, progress?: (done: number, total: number) => void): Promise<Inventory> {
  const repo = await openRepository(repoPath);
  const head = await resolveBranch(repo, branch);
  return inventoryAt(repo, branch, head, policy, progress);
}

export async function inventoryAt(repo: GitRepository, branch: string, head: string, policy: OmitPolicy, progress?: (done: number, total: number) => void): Promise<Inventory> {
  const chain = await firstParentChain(repo, head);
  const objects = new GitObjects(repo.path, repo.gitDir);
  try {
    const trees = new TreeReader(objects, repo.objectFormat);
    const resolver = new ContentResolver(repo, objects);
    const all: OmitPolicy = { unsupported: true, missingLfs: true };
    const inv: Inventory = {
      source: { branch, head, objectFormat: repo.objectFormat, shallow: repo.shallow },
      commits: chain.length, merges: 0, emptyCommits: 0, firstCommit: null, lastCommit: null,
      files: { atHead: 0, maxInOneCommit: 0, distinctContents: 0, distinctBytes: 0 },
      lfs: { distinctObjects: 0, presentBytes: 0, missing: [] },
      unsupported: { symlink: [], submodule: [], undecodable_path: [], lfs_extension: [], lfs_invalid: [], lfs_missing: [] },
      messages: { notUtf8OrLossy: 0, declaredEncodings: [] },
      signaturesUnparsed: 0, caseClashes: [], droppedHeaders: {}, blockers: [],
    };
    const contents = new Map<string, number>();
    const lfsSeen = new Set<string>();
    const missingSeen = new Set<string>();
    const unsupportedSeen = new Map<string, { path: string; firstCommit: string; commits: number }>();
    const clashSeen = new Map<string, Inventory["caseClashes"][number]>();
    const encodings = new Set<string>();
    let previousTree: string | null = null;
    for (let i = 0; i < chain.length; i++) {
      const commit = await readCommit(objects, chain[i]!);
      if (commit.parents.length > 1) inv.merges++;
      if (previousTree !== null && commit.tree === previousTree) inv.emptyCommits++;
      previousTree = commit.tree;
      if (commit.messageLossy) inv.messages.notUtf8OrLossy++;
      if (commit.encoding) encodings.add(commit.encoding);
      if (!commit.author.parsed || !commit.committer.parsed) inv.signaturesUnparsed++;
      for (const h of new Set(commit.otherHeaders)) inv.droppedHeaders[h] = (inv.droppedHeaders[h] ?? 0) + 1;
      const date = { oid: commit.oid, date: isoDate(commit.author.seconds, commit.author.offset) };
      if (i === 0) inv.firstCommit = date;
      inv.lastCommit = date;
      const planned = await planCommit(commit, trees, resolver, all);
      inv.files.maxInOneCommit = Math.max(inv.files.maxInOneCommit, planned.files.size);
      if (i === chain.length - 1) inv.files.atHead = planned.files.size;
      for (const f of planned.files.values()) {
        if (!contents.has(f.content.key)) contents.set(f.content.key, f.content.size);
        if (f.content.kind === "lfs" && !lfsSeen.has(f.content.oid)) {
          lfsSeen.add(f.content.oid);
          inv.lfs.presentBytes += f.content.size;
        }
      }
      for (const u of planned.unsupported) {
        if (u.reason === "lfs_missing") {
          const oid = /^sha256:([0-9a-f]+)/.exec(u.detail ?? "")?.[1] ?? u.path;
          if (!missingSeen.has(oid)) {
            missingSeen.add(oid);
            inv.lfs.missing.push({ oid, size: Number(/\((\d+) bytes\)/.exec(u.detail ?? "")?.[1] ?? 0), firstPath: u.path, firstCommit: commit.oid });
          }
        }
        const k = `${u.reason}\0${u.path}`;
        const seen = unsupportedSeen.get(k);
        if (seen) seen.commits++;
        else {
          const rec = { path: u.path, firstCommit: commit.oid, commits: 1 };
          unsupportedSeen.set(k, rec);
          inv.unsupported[u.reason].push(rec);
        }
      }
      for (const paths of planned.caseClashes) {
        const seen = clashSeen.get(paths.join("\0"));
        if (seen) seen.commits++;
        else clashSeen.set(paths.join("\0"), { paths, firstCommit: commit.oid, commits: 1 });
      }
      progress?.(i + 1, chain.length);
    }
    inv.files.distinctContents = contents.size;
    inv.files.distinctBytes = [...contents.values()].reduce((a, b) => a + b, 0);
    inv.lfs.distinctObjects = lfsSeen.size + missingSeen.size;
    inv.messages.declaredEncodings = [...encodings];
    inv.caseClashes = [...clashSeen.values()];
    if (repo.shallow) inv.blockers.push("the repository is a shallow clone: its history is cut off (run `git fetch --unshallow` in a copy first)");
    if (chain.length === 0) inv.blockers.push("the branch has no commits");
    if (!policy.missingLfs && inv.lfs.missing.length) {
      inv.blockers.push(`${inv.lfs.missing.length} Git LFS object(s) are not in the local LFS store (fetch them with \`git lfs fetch --all\` in the repository, or pass --omit-missing-lfs to import without those files, recorded as omitted)`);
    }
    const kinds = (["symlink", "submodule", "undecodable_path", "lfs_extension", "lfs_invalid"] as const).filter(r => inv.unsupported[r].length);
    if (!policy.unsupported && kinds.length) {
      inv.blockers.push(`the history has entries Lore import does not support (${kinds.map(k => `${inv.unsupported[k].length} ${k}`).join(", ")}); pass --omit-unsupported to import without them, recorded as omitted`);
    }
    if (inv.caseClashes.length) {
      const [c] = inv.caseClashes;
      inv.blockers.push(`${inv.caseClashes.length} pair(s) of paths in one commit differ only in letter case, and Lore can hold only one of each (the first: ${c!.paths.join(" and ")} in ${c!.firstCommit.slice(0, 12)})`);
    }
    return inv;
  } finally {
    await objects.close();
  }
}
