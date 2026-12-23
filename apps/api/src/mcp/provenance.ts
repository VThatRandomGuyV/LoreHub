/**
 * Merges in MCP answers (docs/mcp.md, "Merges"; owner walkthrough W1, issue #79). A merge is one
 * revision against its first parent, recorded under the name of whoever made the merge. These
 * answers keep that person apart from the authors of the merged commits, and say plainly when those
 * aren't known. For a merge imported from Git they also say, per file, what Git shows about whole
 * file versions; none of it says who wrote a given line. The commits of a merge made in Lore are
 * revisions of the repository, which lists and ranges leave out because they follow first parents.
 */
import type { MergedRevisions, MergeDetail, RevisionDetail, RevisionSummary } from "@lorehub/api-types";
import { cut } from "./evidence.ts";

/** Merged commits listed in one get_revision answer; the rest are counted. */
export const MAX_COMMITS_OUT = 50;
/** Authors named per file. */
const MAX_FILE_AUTHORS = 10;

const NOT_RECORDED_NOTE = "This import did not record the merged commits: `author` made the merge, and who wrote the merged changes is unknown. Do not attribute them to the merge's author.";
const RECORDED_NOTE = "`author` made the merge, which does not show that they wrote its changes. The changes come from the merged commits below and from how the merge combined both sides. "
  + "Each file's `origin` says what Git shows about its whole version (merged_branch: the merge kept the merged branch's version; combined_in_merge: a version none of the parents had, whose author is not established). "
  + "A commit that produced a file version did not necessarily write each of its lines: use search_text to trace a line.";
const COMBINED_NOTE = "The merge's version of this file matches none of its parents: Git may have combined both sides' edits automatically, or the merge resolved a conflict or edited it. "
  + "The record does not show which, or who wrote these lines; it is not evidence that the merge's author did.";
const LINES_NOTE = "This is about the whole file version, not each line: lines in it may have been written earlier, by others.";

const LORE_NOTE = "A merge made in Lore: `author` made the merge, which does not show that they wrote its changes. Lists and ranges follow first parents and leave the merged commits out; get_revision on the merge lists them.";
const LORE_FULL_NOTE = "`author` made the merge, which does not show that they wrote its changes. The changes come from the merged commits below and from how the merge combined both sides. "
  + "Which of them a file's version came from is not worked out: each is a revision of its own, so get_revision or get_file_diff on its hash shows what it changed.";
const LORE_UNKNOWN_NOTE = "`author` made the merge, which does not show that they wrote its changes. LoreHub did not find out which commits the merge brought in (a limit, or Lore did not answer): who wrote the changes is unknown here.";
const LEFT_NOTE = "This merge left the files as they were: they are the same as in its first parent. What the merged commits changed was there already or was not kept.";

const name = (n: string | null) => (n === null ? null : cut(n, 100));
const shortId = (id: string) => id.slice(0, 12);

const authorsOut = (authors: MergedRevisions["authors"]) => authors.slice(0, MAX_FILE_AUTHORS).map(a => ({ name: name(a.name), commits: a.commits }));

/** A merge made in Lore: it has a second parent there, and no record of the importer's. */
export const isLoreMerge = (s: Pick<RevisionSummary, "git" | "parents">) => s.parents.length > 1 && !s.git?.merge;

/** How many commits a merge made in Lore brought in, and whose; a count LoreHub stopped at is `mergedCommitsAtLeast`. */
const counted = (m: MergedRevisions | null | undefined) => !m || (m.commits === 0 && !m.complete) ? { mergedCommits: "not_counted" as const }
  : { ...(m.complete ? { mergedCommits: m.commits } : { mergedCommitsAtLeast: m.commits }), authorsOfMergedCommits: authorsOut(m.authors) };

/** A revision's merge in brief (list and search answers), or undefined when it isn't one. `merged`: what a merge made in Lore brought in, where the answer looked it up. */
export function mergeBrief(s: Pick<RevisionSummary, "git" | "parents">, merged?: MergedRevisions) {
  const m = s.git?.merge;
  if (!m) return isLoreMerge(s) ? { ...counted(merged), note: LORE_NOTE } : undefined;
  if (m.state === "recorded") {
    return {
      mergedCommits: m.commits, authorsOfMergedCommits: authorsOut(m.authors),
      ...(m.commitsListed < m.commits && { authorsKnownFor: m.commitsListed }),
      note: "A merge: `author` made the merge, which does not show that they wrote its changes; the merged commits' authors are listed. get_revision gives what is known about each file.",
    };
  }
  if (m.state === "not_recorded") return { mergedCommits: "not_recorded", note: NOT_RECORDED_NOTE };
  return { mergedCommits: "unreadable", note: "A merge whose record of merged commits can't be read: who wrote its changes is unknown." };
}

/** The full merge record for get_revision, or undefined. `merged` and `link` are for a merge made in Lore. */
export function mergeFull(d: Pick<RevisionDetail, "git" | "parents" | "mergeDetail" | "sameAsBase">, merged: MergedRevisions | undefined, link: (revision: string) => string) {
  const record = mergeRecord(d, merged, link);
  return record && d.sameAsBase ? { ...record, leftFilesAsTheyWere: true, note: LEFT_NOTE } : record;
}

function mergeRecord(d: Pick<RevisionDetail, "git" | "parents" | "mergeDetail">, merged: MergedRevisions | undefined, link: (revision: string) => string) {
  if (isLoreMerge(d)) {
    const count = counted(merged);
    if (!merged || count.mergedCommits === "not_counted") return { ...count, note: LORE_UNKNOWN_NOTE };
    return {
      ...count,
      commits: merged.listed.map(r => ({
        revision: r.revision, number: r.number, author: name(r.author), timestamp: r.timestamp === null ? null : new Date(r.timestamp).toISOString(),
        message: r.message === null ? null : cut(r.message.split(/\r\n|\r|\n/, 1)[0]!, 160), link: link(r.revision), ...(isLoreMerge(r) && { mergeOnBranch: true }),
      })),
      ...(merged.commits > merged.listed.length && { commitsNotShown: merged.commits - merged.listed.length }),
      note: LORE_FULL_NOTE,
    };
  }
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
