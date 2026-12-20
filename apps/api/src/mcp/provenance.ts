/**
 * Git merge provenance in MCP answers (docs/mcp.md, "Merges"; owner walkthrough W1). A merge
 * imported from Git is one revision against its first parent, recorded under the name of whoever
 * made the merge. These answers keep that person apart from the authors of the merged commits,
 * per revision and per file, and say plainly when the import did not record them.
 */
import type { MergeDetail, RevisionDetail, RevisionSummary } from "@lorehub/api-types";
import { cut } from "./evidence.ts";

/** Merged commits listed in one get_revision answer; the rest are counted. */
const MAX_COMMITS_OUT = 50;
/** Authors named per file. */
const MAX_FILE_AUTHORS = 10;

const NOT_RECORDED_NOTE = "This import did not record the merged commits: `author` made the merge, and who wrote the merged changes is unknown. Do not attribute them to the merge's author.";
const RECORDED_NOTE = "`author` made the merge. The changes came from the merged commits below (and, for files with origin made_in_merge, from the merge itself). Attribute each file by its `origin`.";

const name = (n: string | null) => (n === null ? null : cut(n, 100));
const shortId = (id: string) => id.slice(0, 12);

/** A revision's merge in brief (list and search answers), or undefined when it is not an imported Git merge. */
export function mergeBrief(s: Pick<RevisionSummary, "git">) {
  const m = s.git?.merge;
  if (!m) return undefined;
  if (m.state === "recorded") {
    return {
      mergedCommits: m.commits, authorsOfMergedCommits: m.authors.slice(0, MAX_FILE_AUTHORS).map(a => ({ name: name(a.name), commits: a.commits })),
      ...(m.commitsListed < m.commits && { authorsKnownFor: m.commitsListed }),
      note: "A merge: `author` made the merge; the merged commits' authors wrote its changes. get_revision gives each file's origin.",
    };
  }
  if (m.state === "not_recorded") return { mergedCommits: "not_recorded", note: NOT_RECORDED_NOTE };
  return { mergedCommits: "unreadable", note: "A merge whose record of merged commits can't be read: who wrote its changes is unknown." };
}

/** The full merge record for get_revision, or undefined. */
export function mergeFull(d: Pick<RevisionDetail, "git" | "mergeDetail">) {
  const m = d.git?.merge;
  if (!m) return undefined;
  if (m.state !== "recorded" || !d.mergeDetail) return mergeBrief(d);
  const r = d.mergeDetail;
  return {
    gitParents: d.git!.parents,
    mergedCommits: m.commits,
    commits: r.commits.slice(0, MAX_COMMITS_OUT).map(c => ({
      commit: c.commit, author: name(c.author), authored: c.authored === null ? null : new Date(c.authored.seconds * 1000).toISOString(),
      subject: cut(c.subject, 160), ...(c.merge && { mergeOnBranch: true }),
    })),
    ...(r.commits.length > MAX_COMMITS_OUT && { commitsNotShown: r.commits.length - MAX_COMMITS_OUT }),
    ...(m.commitsListed < m.commits && { commitsNotRecorded: m.commits - m.commitsListed }),
    filesMadeInMerge: r.paths.filter(p => p.origin === "made_in_merge").length,
    filesFromMergedBranch: r.paths.filter(p => p.origin === "merged_branch").length,
    ...(r.paths.length < r.pathsTotal && { filesNotRecorded: r.pathsTotal - r.paths.length }),
    note: RECORDED_NOTE,
  };
}

/**
 * Where one file of a merge revision came from, or undefined for any other revision:
 * `merged_branch` (the version a merged commit made, by whom), `made_in_merge` (written by whoever
 * made the merge), or `not_recorded`.
 */
export function fileOrigin(d: Pick<RevisionDetail, "git" | "mergeDetail">, path: string) {
  const m = d.git?.merge;
  if (!m) return undefined;
  if (m.state !== "recorded" || !d.mergeDetail) return { origin: "not_recorded" as const };
  const r: MergeDetail = d.mergeDetail;
  const p = r.paths.find(x => x.path === path);
  if (!p) return { origin: "not_recorded" as const, ...(r.paths.length < r.pathsTotal && { note: "the merge record lists only its first files" }) };
  const commit = (i: number) => ({ commit: shortId(r.commits[i]!.commit), author: name(r.commits[i]!.author) });
  const changedBy = p.commits.slice(-MAX_FILE_AUTHORS).map(commit);
  if (p.origin === "made_in_merge") {
    return { origin: "made_in_merge" as const, note: "this version is none of the merge's parents' versions: whoever made the merge wrote it", ...(changedBy.length > 0 && { alsoChangedOnBranchBy: changedBy }) };
  }
  return { origin: "merged_branch" as const, ...(p.source !== null ? { versionFrom: commit(p.source) } : { versionFrom: null }), changedOnBranchBy: changedBy };
}
