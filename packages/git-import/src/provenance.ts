/**
 * Merge provenance (docs/git-import.md, "Merges"). The importer flattens a merge into one Lore
 * revision against its first parent, so the merged branch's commits are not imported and the
 * revision carries the merger's name. This records, for each merge commit, what Git still knows:
 *
 * - the merged commits: those reachable from a later parent and not from the first
 *   (`git rev-list --topo-order --reverse <p2>… ^<p1>`), oldest first, each with its author name,
 *   author time, the start of its subject and whether it is itself a merge;
 * - for each file the merge changes against its first parent: whether the merge kept a later
 *   parent's version (`b`) or has a version none of its parents has (`m`: a combined result, from
 *   Git merging both sides' edits automatically, a conflict resolution or an edit in the merge;
 *   the record does not tell these apart, nor who wrote it); which merged commits changed the
 *   file; and, for `b`, the one merged commit that produced the exact version the merge kept, when
 *   exactly one did (SOURCE_SEVERAL when more than one did, SOURCE_NONE when none did or the
 *   commits are not all listed).
 *
 * These are file-version facts, not line authorship: a commit that produced a version did not
 * necessarily write each of its lines. A merged commit "changed" a file when its version differs
 * from each of its own parents' versions (for a merge on the merged branch: a combined result in
 * that merge). Email addresses are never recorded. The record is bounded (MAX_MERGED_COMMITS,
 * MAX_MERGED_BYTES): what does not fit is counted, never silently dropped. Reads Git objects only.
 */
import { runGit, type GitObjects, type GitRepository } from "./git.ts";
import { readCommit, type Commit, type GitEntry, type TreeReader } from "./history.ts";

/** The metadata key, and the record's version. */
export const MERGED_KEY = "git.merged";
export const MERGED_VERSION = 1;
/** Merged commits listed (and used for file attribution); more are counted in `total`. */
export const MAX_MERGED_COMMITS = 150;
/** The record's size as JSON. Files are left out first, then the newest listed commits. */
export const MAX_MERGED_BYTES = 48 * 1024;
const MAX_SUBJECT = 100;

/** [commit, author name, author seconds, author offset, subject, parent count] */
export type MergedCommitRecord = [string, string, number, string, string, number];
/** `source` when no single listed merged commit is established as having produced the kept version. */
export const SOURCE_NONE = -1;
/** `source` when several merged commits produced that exact version (a version reintroduced, for example). */
export const SOURCE_SEVERAL = -2;
/** [path, "b" (a later parent's version) | "m" (none of the parents' versions), indexes of the merged commits that changed it, index of the one that produced the kept version, SOURCE_NONE or SOURCE_SEVERAL] */
export type MergedPathRecord = [string, "b" | "m", number[], number];

export interface MergedRecord {
  v: 1;
  /** All merged commits, listed or not. */
  total: number;
  commits: MergedCommitRecord[];
  /** All files the merge changed against its first parent, listed or not. */
  pathsTotal: number;
  paths: MergedPathRecord[];
}

const sameEntry = (a: GitEntry | undefined, b: GitEntry | undefined) =>
  a === undefined ? b === undefined : b !== undefined && a.oid === b.oid && a.mode === b.mode && a.kind === b.kind;

function subjectOf(message: string): string {
  const line = message.split(/\r\n|\r|\n/, 1)[0] ?? "";
  return line.length > MAX_SUBJECT ? `${line.slice(0, MAX_SUBJECT - 1)}…` : line;
}

/** The merged commits of `merge`, oldest first in topological order. */
export async function mergedCommitIds(repo: GitRepository, merge: Commit): Promise<string[]> {
  if (merge.parents.length < 2) return [];
  const [first, ...later] = merge.parents;
  const out = await runGit(repo.path, ["rev-list", "--topo-order", "--reverse", ...later, `^${first}`, "--"], repo.gitDir);
  return out.toString("utf8").split(/\r?\n/).filter(Boolean);
}

/** The record for a merge commit, or null for any other commit. */
export async function mergeRecord(repo: GitRepository, objects: GitObjects, trees: TreeReader, merge: Commit, maxCommits = MAX_MERGED_COMMITS): Promise<MergedRecord | null> {
  if (merge.parents.length < 2) return null;
  const ids = await mergedCommitIds(repo, merge);
  const listed = ids.slice(0, maxCommits);
  const complete = listed.length === ids.length;
  // With several later parents (an octopus merge), a version's source must be reachable from a
  // later parent that has that version, not merely from some later parent.
  const [first, ...later] = merge.parents;
  const reachable: Set<string>[] = [];
  if (later.length > 1) {
    for (const l of later) reachable.push(new Set((await runGit(repo.path, ["rev-list", l, `^${first}`, "--"], repo.gitDir)).toString("utf8").split(/\r?\n/).filter(Boolean)));
  }
  const commits: Commit[] = [];
  for (const id of listed) commits.push(await readCommit(objects, id));

  // The files the merge changed against its first parent, and how.
  const after = (await trees.snapshot(merge.tree)).entries;
  const parentTrees: Array<Map<string, GitEntry>> = [];
  for (const p of merge.parents) parentTrees.push((await trees.snapshot((await readCommit(objects, p)).tree)).entries);
  const firstTree = parentTrees[0]!;
  const changed = [...new Set([...after.keys(), ...firstTree.keys()])].filter(p => !sameEntry(after.get(p), firstTree.get(p))).sort();
  const attribution = new Map<string, { how: "b" | "m"; by: number[]; candidates: number[]; from: number[] }>();
  for (const p of changed) {
    // The later parents (by position among `later`) whose version the merge kept.
    const from = later.map((_, i) => i).filter(i => sameEntry(after.get(p), parentTrees[i + 1]!.get(p)));
    attribution.set(p, { how: from.length > 0 ? "b" : "m", by: [], candidates: [], from });
  }

  // Which merged commits changed each of those files.
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i]!;
    const own = (await trees.snapshot(c.tree)).entries;
    const parents = [];
    for (const p of c.parents) parents.push((await trees.snapshot((await readCommit(objects, p)).tree)).entries);
    for (const [p, a] of attribution) {
      const mine = own.get(p);
      const changedHere = parents.length === 0 ? mine !== undefined : parents.every(t => !sameEntry(mine, t.get(p)));
      if (!changedHere) continue;
      a.by.push(i);
      if (a.how === "b" && sameEntry(mine, after.get(p)) && (reachable.length === 0 || a.from.some(l => reachable[l]!.has(c.oid)))) a.candidates.push(i);
    }
  }
  // A unique source only when every merged commit was examined and exactly one produced the version.
  const sourceOf = (a: { how: "b" | "m"; candidates: number[] }) =>
    a.how !== "b" ? SOURCE_NONE : a.candidates.length > 1 ? SOURCE_SEVERAL : a.candidates.length === 1 && complete ? a.candidates[0]! : SOURCE_NONE;

  const record: MergedRecord = {
    v: MERGED_VERSION,
    total: ids.length,
    commits: commits.map(c => [c.oid, c.author.name, c.author.parsed ? c.author.seconds : 0, c.author.parsed ? c.author.offset : "+0000", subjectOf(c.message), c.parents.length]),
    pathsTotal: changed.length,
    paths: changed.map(p => { const a = attribution.get(p)!; return [p, a.how, a.by, sourceOf(a)]; }),
  };
  return fit(record);
}

/** The record within MAX_MERGED_BYTES: files are left out from the end first, then commits (and the files citing them). */
export function fit(record: MergedRecord, maxBytes = MAX_MERGED_BYTES): MergedRecord {
  const size = (r: MergedRecord) => Buffer.byteLength(JSON.stringify(r), "utf8");
  if (size(record) <= maxBytes) return record;
  // Largest number of files that fits, by halving.
  let lo = 0, hi = record.paths.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (size({ ...record, paths: record.paths.slice(0, mid) }) <= maxBytes) lo = mid; else hi = mid - 1;
  }
  if (lo > 0 || size({ ...record, paths: [] }) <= maxBytes) return { ...record, paths: record.paths.slice(0, lo) };
  let commits = record.commits;
  while (commits.length > 0 && size({ ...record, commits, paths: [] }) > maxBytes) commits = commits.slice(0, Math.floor(commits.length / 2));
  return { ...record, commits, paths: [] };
}

/** The metadata value: the record as JSON. */
export function mergedMetadata(record: MergedRecord | null): string | null {
  return record === null ? null : JSON.stringify(record);
}
