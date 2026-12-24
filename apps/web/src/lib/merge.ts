/**
 * Plain-language wording for merges: an imported Git merge (docs/git-import.md, "Merges"; owner
 * walkthrough W1), and a merge made in Lore (issue #79). Either is one revision against its first
 * parent, under the name of whoever made the merge. These lines keep the merger and the people who
 * wrote the merged commits apart, and say so when it isn't known who they are. Pure: no DOM, no React.
 */
import type { MergeAuthor, MergedRevisions, MergeSummary, RevisionDetail, RevisionSummary } from "@lorehub/api-types";
import { recordedName } from "./authors.ts";
import { visibleName } from "./text.ts";

/** At most this many author names in a one-line note; the rest are counted. */
const NAMES_IN_NOTE = 3;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Bea Example, Cy Example and 2 others", from the recorded authors (unknown names counted as such). */
export function authorList(authors: MergeAuthor[], max = NAMES_IN_NOTE): string {
  const named = authors.map(a => recordedName(a.name)).filter((n): n is string => n !== null).map(visibleName);
  const unknown = authors.length - named.length;
  const shown = named.slice(0, max);
  const others = named.length - shown.length + unknown;
  if (shown.length === 0) return unknown > 0 ? "unrecorded authors" : "no one";
  if (others === 0) return shown.length === 1 ? shown[0]! : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
  return `${shown.join(", ")} and ${plural(others, "other")}`;
}

/** Authors are known for the listed commits only. */
const unlisted = (m: Extract<MergeSummary, { state: "recorded" }>) =>
  m.commitsListed < m.commits ? ` (authors of ${plural(m.commits - m.commitsListed, "more commit")} not recorded)` : "";

/** The merge summary of an imported revision, or null when it is not an imported Git merge. */
export function mergeOf(r: Pick<RevisionSummary, "git">): MergeSummary | null {
  return r.git?.merge ?? null;
}

/** The short note on a history row: "merge of 4 commits by Bea Example and Cy Example". */
export function mergeNote(r: Pick<RevisionSummary, "git" | "parents">): string | null {
  const m = mergeOf(r);
  if (m === null) return r.parents.length > 1 ? "merge" : null;
  if (m.state === "recorded") return `merge of ${plural(m.commits, "commit")} by ${authorList(m.authors)}${unlisted(m)}`;
  if (m.state === "not_recorded") return "merge · merged commits not recorded";
  return "merge";
}

/** What a merge that is proven to equal its first parent did (RevisionDetail `sameAsBase`). `none`: it had no commits to bring in. */
const leftAsTheyWere = (none = false) => "This merge left the files as they were: they are the same as in its first parent."
  + (none ? "" : " What the merged commits changed was there already or was not kept.");

const madeBy = (merger: string | null) => merger === null ? "Whoever made the merge did not necessarily make its changes."
  : `${visibleName(merger)} made the merge, not necessarily its changes.`;

/** The panel's lead sentence on the revision page of an imported Git merge. `same`: its files are proven to be its first parent's. */
export function mergeLead(m: MergeSummary, merger: string | null, parents: number, same = false): string {
  const left = same ? ` ${leftAsTheyWere()}` : "";
  if (m.state === "recorded") {
    return `Imported from a Git merge of ${plural(m.commits, "commit")} from another branch, written by ${authorList(m.authors, 6)}${unlisted(m)}. `
      + `${madeBy(merger)}${left || " This revision shows the merged branch's whole change against the first parent."}`;
  }
  if (m.state === "not_recorded") {
    return `Imported from a Git merge with ${parents} parents. This import did not record the merged commits, so who wrote the merged changes is not known here: `
      + `${madeBy(merger)}${left}`;
  }
  return `Imported from a Git merge. Its record of the merged commits can't be read, so who wrote the merged changes is not known here.${left}`;
}

// ---------------------------------------------------------------- merges made in Lore (issue #79)

/** What is known of the commits a merge made in Lore brought in: undefined while it is looked up, null when that failed. */
export type Merged = MergedRevisions | null | undefined;

/** A merge made in Lore: it has a second parent there. An imported Git merge has a record of its own instead. */
export const isLoreMerge = (r: Pick<RevisionSummary, "git" | "parents">): boolean => r.parents.length > 1 && mergeOf(r) === null;

/** "1 commit", "at least 40 commits" (LoreHub stopped counting), "no new commits"; null when it stopped before it knew of any. */
export function mergedCount(m: Pick<MergedRevisions, "commits" | "complete">): string | null {
  if (m.commits === 0) return m.complete ? "no new commits" : null;
  return `${m.complete ? "" : "at least "}${plural(m.commits, "commit")}`;
}

/**
 * LoreHub's own title for a merge that nobody wrote a message for ("Merge of 1 commit"), else null.
 * A message, however short, is never replaced; pages show this one in the style of "No message".
 */
export function mergeTitle(r: Pick<RevisionSummary, "message" | "git" | "parents">, merged?: Merged): string | null {
  const git = mergeOf(r);
  if ((git === null && r.parents.length < 2) || (r.message !== null && r.message.trim() !== "")) return null;
  const count = git === null ? (merged ? mergedCount(merged) : null) : git.state === "recorded" ? plural(git.commits, "commit") : null;
  return count === null ? "Merge" : merged?.commits === 0 ? "Merge without new commits" : `Merge of ${count}`;
}

/** The panel's lead sentence on the revision page of a merge made in Lore. `merger`: the name the page shows as its author. */
export function loreMergeLead(merged: Merged, d: Pick<RevisionDetail, "sameAsBase">, merger: string | null): string {
  const none = merged?.commits === 0 && merged.complete;
  const count = merged ? mergedCount(merged) : null;
  // The everyday merge: someone brings their own commits together with what others pushed.
  const own = merger !== null && merged?.complete === true && merged.authors.length === 1 && recordedName(merged.authors[0]!.name) === merger;
  const brought = merged === undefined ? "Looking up the commits this merge brings in…"
    : merged === null ? "LoreHub could not look up the commits this merge brings in."
    : count === null ? "How many commits this merge brings in is not known: LoreHub stopped looking before it found any."
    : none ? "This merge brings in no new commits: its second parent was already part of the first one's history."
    : `This merge brings in ${count}, written by ${authorList(merged.authors, 6)}${own ? ", who also made the merge" : merged.complete ? "" : ", as far as LoreHub counted"}.`;
  return [brought, ...(none || own ? [] : [madeBy(merger)]), d.sameAsBase ? leftAsTheyWere(none) : "This revision shows the merge's whole change against its first parent."].join(" ");
}

/** The revision's own note that it is a merge: the page says it in words, with the parent linked. */
export const isMergeNote = (warning: string): boolean => /^merge revision: changes are listed against the first parent [0-9a-f]{64}$/.test(warning);
