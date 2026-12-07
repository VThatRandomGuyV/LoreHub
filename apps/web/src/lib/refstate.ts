/**
 * Which ref a Code or Commits page shows, and where its navigation goes (roadmap item 3a).
 * Pure functions: no React, no requests (tested with node --test).
 *
 * A page is read by a revision hash (`rev`). It may also carry a branch as context: the
 * branch the user came from, never what is read. The page states one of three things:
 *
 * - **branch**: it follows the branch. The branch routes (`/:server/:repo?branch=` and
 *   `/:server/:repo/history?branch=`) resolve the head on every visit and read it, so they
 *   always do; a pinned route with branch context does when the head resolved on this
 *   visit is the revision it shows.
 * - **behind**: pinned to a revision that is known not to be the branch's current head: the
 *   head was resolved on this visit and differs. Said with a banner and a "View latest" link.
 *   "Not the latest" only: the revision may be older, or on another line entirely.
 * - **pinned**: pinned to a revision, and nothing more is claimed: there is no branch context,
 *   or its head is not known (still resolving, or the lookup failed).
 */
import { shortHash } from "./format.ts";
import { routes } from "./routes.ts";

/** What the page can say about its ref. */
export type RefState =
  | { kind: "branch"; branch: string; revision: string }
  | { kind: "behind"; branch: string; revision: string; head: string }
  | { kind: "pinned"; revision: string; branch: string | null };

/** The page's branch head lookup, as far as it went: the head, or nothing known. */
export interface HeadLookup {
  /** The current head and the branch's own spelling, when resolved on this visit. */
  resolved?: { branch: string; revision: string };
}

/**
 * The ref state of a page showing `revision`, with `branch` as context (null: none).
 * `following` is true on a branch route, which read the head it resolved on this visit.
 * A branch is never guessed: without context, or without a resolved head, the page is pinned.
 */
export function refState(revision: string, branch: string | null, lookup: HeadLookup, following = false): RefState {
  if (branch === null) return { kind: "pinned", revision, branch: null };
  if (following) return { kind: "branch", branch, revision };
  const head = lookup.resolved;
  if (head === undefined) return { kind: "pinned", revision, branch };
  if (head.revision === revision) return { kind: "branch", branch: head.branch, revision };
  return { kind: "behind", branch: head.branch, revision, head: head.revision };
}

/** The page has a branch context whose head should be resolved on this visit to know its state. */
export const needsHeadLookup = (branch: string | null, following: boolean): boolean => branch !== null && !following;

/** The pinned identity, e.g. "7efab1f · r3", or the short hash alone while the number is unknown. */
export function pinnedLabel(revision: string, number: number | null | undefined): string {
  return typeof number === "number" ? `${shortHash(revision)} · r${number}` : shortHash(revision);
}

/** The historical banner's sentence: "You're viewing r3 (7efab1f), not the latest on main." */
export function behindMessage(state: Extract<RefState, { kind: "behind" }>, number: number | null | undefined): string {
  const what = typeof number === "number" ? `r${number} (${shortHash(state.revision)})` : shortHash(state.revision);
  return `You're viewing ${what}, not the latest on ${state.branch}.`;
}

export type Area = "code" | "commits";

/** Where a branch's latest view is, for the area the page belongs to: both are resolved on arrival. */
export function latestLink(server: string, repo: string, area: Area, branch: string): string {
  return area === "code" ? routes.files(server, repo, branch) : routes.commits(server, repo, branch);
}

/**
 * The Commits tab. With branch context (or on a branch route, `branch` null meaning the
 * default branch), it opens the branch's Commits, which resolves the current head on arrival,
 * even if this page is pinned to an older snapshot. Without one, the history of the pinned
 * revision; with neither, no link (null).
 */
export function commitsTab(server: string, repo: string, rev: string | undefined, branch: string | null | undefined, branchRoute = false): string | null {
  if (branch) return routes.commits(server, repo, branch);
  if (branchRoute) return routes.commits(server, repo);
  if (rev) return routes.history(server, repo, rev, null, null);
  return null;
}

/**
 * History page links. A page is identified by its anchor (the revision the history started
 * from, the head resolved on a branch route) and cursor; Newer and Older keep that anchor, so
 * a push to the branch can't shift the pages being read. Never a branch route.
 */
export function historyPager(server: string, repo: string, anchor: string, cursor: string | null, nextCursor: string | null | undefined, branch: string | null): { newer: string | null; older: string | null } {
  return {
    newer: cursor ? routes.history(server, repo, anchor, null, branch) : null,
    older: nextCursor ? routes.history(server, repo, anchor, nextCursor, branch) : null,
  };
}
