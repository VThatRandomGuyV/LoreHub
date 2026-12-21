/**
 * The ref bar of Code and Commits pages (roadmap item 3a): GitHub's branch picker, which also
 * says what the page shows, and the banner of a revision that is known not to be the latest.
 *
 * - A branch route (following a branch): branch icon and branch name.
 * - A hash-pinned route: commit icon, short hash and revision number ("7efab1f · r3"), even
 *   when the hash is the branch's current head (F080).
 * - A hash-pinned route with branch context whose head was resolved on this visit and is
 *   another revision: also a warning banner, "You're viewing r3 (7efab1f), not the latest on
 *   main", with View latest.
 *
 * The head comes from `/resolve`, once per visit, only on a pinned page with branch context;
 * a branch route has just resolved it. The branch list (`/branches`) only fills the menu (F051).
 * See lib/refstate.ts for the rules; nothing is guessed when the head is not known.
 */
import type { ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { ActionList, ActionMenu, Banner, Label, LinkButton } from "@primer/react";
import { ApiFailure } from "../lib/api.ts";
import { behindMessage, latestLink, needsHeadLookup, pinnedLabel, refState, type Area, type RefState } from "../lib/refstate.ts";
import { visibleName } from "../lib/text.ts";
import { useBranches, useHistory, useResolvedBranch, useVisit } from "../queries.ts";
import { BranchIcon, CommitIcon } from "./Icons.tsx";

/**
 * The page's ref state and the shown revision's number (pinned routes only). The number is the
 * first entry of the revision's own history page, the query the Commits page reads too
 * (revision data, cached).
 */
export function usePageRef(server: string, repo: string, rev: string, branch: string | null, following: boolean): { state: RefState; number: number | undefined } {
  const visit = useVisit();
  const lookup = useResolvedBranch(server, repo, branch ?? "", visit, needsHeadLookup(branch, following));
  const state = refState(rev, branch, { resolved: lookup.data }, following);
  const history = useHistory(server, repo, rev, null, !following);
  const first = history.data?.revisions[0];
  return { state, number: first?.revision === rev ? first.number : undefined };
}

export function RefBar({ server, repo, rev, branch, following = false, area, latestTo, children }: {
  server: string; repo: string; rev: string; branch: string | null;
  /** A branch route: `rev` is the head of `branch`, resolved on this visit. */
  following?: boolean;
  area: Area;
  /** Where View latest leads, given the branch's current head; the area's latest view when absent. */
  latestTo?: (head: string) => string;
  /** Shown on the row after the picker (breadcrumbs, actions). */
  children?: ReactNode;
}) {
  const { state, number } = usePageRef(server, repo, rev, branch, following);
  return (
    <>
      {state.kind === "behind" && (
        <Banner
          variant="warning" className="mb-4" title="Historical revision" hideTitle
          description={<span className="font-semibold">{behindMessage({ ...state, branch: visibleName(state.branch) }, number)}</span>}
          primaryAction={<LinkButton as={Link} to={latestTo ? latestTo(state.head) : latestLink(server, repo, area, state.branch)} size="small">View latest</LinkButton>}
        />
      )}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <RefPicker server={server} repo={repo} state={state} number={number} area={area} />
        {children}
      </div>
    </>
  );
}

/** The picker: shows the ref; its menu opens the latest view of a listed branch. */
function RefPicker({ server, repo, state, number, area }: { server: string; repo: string; state: RefState; number: number | undefined; area: Area }) {
  const navigate = useNavigate();
  const branches = useBranches(server, repo, useVisit());
  const following = state.kind === "branch" ? state.branch : null;
  const listed = branches.data?.branches ?? [];
  // A followed branch was resolved on the server: offer it even if the (possibly stale) list lacks it (F051).
  const names = following !== null && !listed.some(b => b.name === following) ? [...listed.map(b => b.name), following] : listed.map(b => b.name);
  const isDefault = new Set(listed.filter(b => b.isDefault).map(b => b.name));
  const label = following !== null ? visibleName(following) : pinnedLabel(state.revision, number);
  const title = following !== null ? `Branch: ${label}` : `Revision ${state.revision}${typeof number === "number" ? `, r${number}` : ""}`;
  return (
    <>
      <ActionMenu>
        <ActionMenu.Button leadingVisual={following !== null ? BranchIcon : CommitIcon} aria-label={following !== null ? title : `Pinned to revision ${label}. Switch branches`} title={title} className="max-w-72">
          <span className={following !== null ? "font-semibold" : "font-mono font-semibold"}>{label}</span>
        </ActionMenu.Button>
        <ActionMenu.Overlay width="medium">
          <ActionList selectionVariant="single" aria-label="Branches">
            <ActionList.GroupHeading>Switch branches</ActionList.GroupHeading>
            {branches.isPending && <ActionList.Item disabled>Loading branches…</ActionList.Item>}
            {names.map(name => (
              <ActionList.Item key={name} selected={name === following} onSelect={() => navigate(latestLink(server, repo, area, name))}>
                {visibleName(name)}
                {isDefault.has(name) && <ActionList.TrailingVisual><Label variant="secondary">default</Label></ActionList.TrailingVisual>}
              </ActionList.Item>
            ))}
          </ActionList>
        </ActionMenu.Overlay>
      </ActionMenu>
      {branches.isError && (
        <span role="alert" className="text-xs text-del">
          Branches could not be listed{branches.error instanceof ApiFailure ? ` (${branches.error.message})` : ""}.{" "}
          <button type="button" onClick={() => branches.refetch()} className="underline">Try again</button>
        </span>
      )}
    </>
  );
}
