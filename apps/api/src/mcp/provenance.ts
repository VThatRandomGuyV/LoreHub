/**
 * Git merge provenance in MCP answers (docs/mcp.md, "Merges"; owner walkthrough W1). A merge
 * imported from Git is one revision against its first parent, recorded under the name of whoever
 * made the merge. These answers keep that person apart from the authors of the merged commits,
 * per revision and per file, and say plainly when the import did not record them. What they state
 * is what Git shows about whole file versions; none of it says who wrote a given line.
 */
import type { MergeDetail, RevisionDetail, RevisionSummary } from "@lorehub/api-types";
import { cut } from "./evidence.ts";

/** Merged commits listed in one get_revision answer; the rest are counted. */
const MAX_COMMITS_OUT = 50;
/** Authors named per file. */
const MAX_FILE_AUTHORS = 10;

const NOT_RECORDED_NOTE = "This import did not record the merged commits: `author` made the merge, and who wrote the merged changes is unknown. Do not attribute them to the merge's author.";
const RECORDED_NOTE = "`author` made the merge, which does not show that they wrote its changes. The changes come from the merged commits below and from how the merge combined both sides. "
  + "Each file's `origin` says what Git shows about its whole version (merged_branch: the merge kept the merged branch's version; combined_in_merge: a version none of the parents had, whose author is not established). "
  + "A commit that produced a file version did not necessarily write each of its lines: use search_text to trace a line.";
const COMBINED_NOTE = "The merge's version of this file matches none of its parents: Git may have combined both sides' edits automatically, or the merge resolved a conflict or edited it. "
  + "The record does not show which, or who wrote these lines; it is not evidence that the merge's author did.";
const LINES_NOTE = "This is about the whole file version, not each line: lines in it may have been written earlier, by others.";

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
      note: "A merge: `author` made the merge, which does not show that they wrote its changes; the merged commits' authors are listed. get_revision gives what is known about each file.",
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
    filesCombinedInMerge: r.paths.filter(p => p.origin === "combined_in_merge").length,
    filesFromMergedBranch: r.paths.filter(p => p.origin === "merged_branch").length,
    ...(r.paths.length < r.pathsTotal && { filesNotRecorded: r.pathsTotal - r.paths.length }),
    note: RECORDED_NOTE,
  };
}

/**
 * What is known about one file of a merge revision, or undefined for any other revision:
 * `merged_branch` (the merge kept the merged branch's version; which merged commit produced that
 * exact version, when exactly one did), `combined_in_merge` (none of the parents' versions; who
 * wrote it is not established), or `not_recorded`.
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
  const changed = { changedOnBranchBy: changedBy, ...(p.commits.length > changedBy.length && { changedOnBranchByNotShown: p.commits.length - changedBy.length }) };
  if (p.origin === "combined_in_merge") return { origin: "combined_in_merge" as const, ...changed, note: COMBINED_NOTE };
  const fileVersion = p.version === "one_commit" && p.source !== null
    ? { producedBy: commit(p.source), note: LINES_NOTE }
    : p.version === "several_commits" ? { producedBy: null, note: "Several merged commits produced this exact version (a version reintroduced, for example): which one the merge kept is not established." }
    : p.version === "branch_did_not_change" ? { producedBy: null, note: "No merged commit changed this file: the merge kept the merged branch's older version instead of the first parent's. Who chose that is not recorded." }
    : { producedBy: null, note: m.commitsListed < m.commits ? "The merge record does not list every merged commit, so which one produced this version is not established." : "Which merged commit produced this version is not established." };
  return { origin: "merged_branch" as const, fileVersion, ...changed };
}
