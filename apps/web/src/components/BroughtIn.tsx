/**
 * The Commits page follows first parents, so what a merge brought in isn't among its rows (issue
 * #79). Under the merge's row: how many commits, whose, and links to the newest.
 */
import type { ReactNode } from "react";
import { Link } from "react-router";
import type { RevisionSummary } from "@lorehub/api-types";
import { authorList, isLoreMerge, mergedCount, type Merged } from "../lib/merge.ts";
import { MERGED_IN_LIST } from "../lib/query-core.ts";
import { routes } from "../lib/routes.ts";
import { useMerged } from "../queries.ts";
import { RevisionTitle } from "./RevisionTitle.tsx";

const LINK = "text-link hover:underline";

function BroughtIn({ merged, to, commitTo }: { merged: Merged; to: string; commitTo: (revision: string) => string }) {
  if (merged === null) return null; // said once, under the list
  const count = merged ? mergedCount(merged) : null;
  let text: ReactNode;
  if (merged === undefined) text = "Looking up the commits it brings in…";
  else if (count === null) text = "How many commits it brings in was not counted here.";
  else if (merged.commits === 0) text = "Brings in no new commits.";
  else {
    const more = merged.commits - merged.listed.length;
    text = (
      <>
        Brings in {count} by {authorList(merged.authors)}:{" "}
        {merged.listed.map((r, i) => <span key={r.revision}>{i > 0 && " · "}<Link to={commitTo(r.revision)} className={LINK}><RevisionTitle revision={r} /></Link></span>)}
        {(more > 0 || !merged.complete) && <> · <Link to={to} className={LINK}>{merged.complete ? `${more} more` : "more"}</Link></>}
      </>
    );
  }
  return <p className="mt-1 text-xs break-words text-muted">{text}</p>;
}

/** For the rows of a page of history: what each merge brought in, and what to say about it under the list. */
export function useBroughtIn(server: string, repo: string, revisions: readonly RevisionSummary[], branch: string | null) {
  const merged = useMerged(server, repo, revisions, MERGED_IN_LIST);
  const to = (revision: string) => routes.revision(server, repo, revision, branch);
  return {
    row: (r: RevisionSummary) => isLoreMerge(r) ? { merged: merged.of(r), detail: <BroughtIn merged={merged.of(r)} to={to(r.revision)} commitTo={to} /> } : {},
    note: revisions.some(isLoreMerge) && (
      <p className="mb-2 text-xs text-muted">
        This list follows the first parent of each merge. The commits that a merge brought in are listed under it, not as entries of their own.
        {merged.failed && <> LoreHub could not look them up. <button type="button" onClick={merged.retry} className={LINK}>Try again</button></>}
      </p>
    ),
  };
}
