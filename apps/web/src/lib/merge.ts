/**
 * Plain-language wording for an imported Git merge (docs/git-import.md, "Merges"; owner
 * walkthrough W1). A merge is imported as one revision against its first parent, under the name
 * of whoever made the merge. These lines keep the merger and the people who wrote the merged
 * commits apart, and say so when the import did not record them. Pure: no DOM, no React.
 */
import type { MergeAuthor, MergeSummary, RevisionSummary } from "@lorehub/api-types";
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

/** The panel's lead sentence on the revision page. */
export function mergeLead(m: MergeSummary, merger: string | null, parents: number): string {
  const who = merger === null ? "The person who made the merge" : visibleName(merger);
  if (m.state === "recorded") {
    return `Imported from a Git merge of ${plural(m.commits, "commit")} from another branch, written by ${authorList(m.authors, 6)}${unlisted(m)}. `
      + `${who} made the merge, not necessarily its changes. This revision shows the merged branch's whole change against the first parent.`;
  }
  if (m.state === "not_recorded") {
    return `Imported from a Git merge with ${parents} parents. This import did not record the merged commits, so who wrote the merged changes is not known here: `
      + `${who} made the merge, not necessarily its changes.`;
  }
  return "Imported from a Git merge. Its record of the merged commits can't be read, so who wrote the merged changes is not known here.";
}
