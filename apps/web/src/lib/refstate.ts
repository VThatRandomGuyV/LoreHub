/**
 * Which ref a Code or Commits page shows, and where its navigation goes (roadmap item 3a).
 * Pure functions: no React, no requests (tested with node --test).
 *
 * A page is read by a revision hash (`rev`). It may also carry a branch as context: the
 * branch the user came from, never what is read. The page states one of three things:
 *
 * - **branch**: it follows the branch. Only the branch routes (`/:server/:repo?branch=` and
 *   `/:server/:repo/history?branch=`) do: they resolve the head on every visit and read it.
 * - **behind**: a hash-pinned route whose revision is known not to be the branch's current
 *   head: the head was resolved on this visit and differs. Said with a banner and a "View
 *   latest" link. "Not the latest" only: the revision may be older, or on another line.
 * - **pinned**: a hash-pinned route, and no historical claim: the head resolved on this visit
 *   is this revision (`atHead`), or there is no branch context, or the head is not known
 *   (still resolving, or the lookup failed).
 *
 * A hash-pinned route always shows its pinned identity, even when its hash is the current
 * head (F080): its address keeps reading that hash after the branch moves, so it never
 * presents itself as following the branch.
 */
import type { HistoryPage } from "@lorehub/api-types";
import { shortHash } from "./format.ts";
import { routes } from "./routes.ts";

/** What the page can say about its ref. */
export type RefState =
  | { kind: "branch"; branch: string; revision: string }
  | { kind: "behind"; branch: string; revision: string; head: string }
  | { kind: "pinned"; revision: string; branch: string | null; atHead: boolean };

/** The page's branch head lookup, as far as it went: the head, or nothing known. */
export interface HeadLookup {
  /** The current head and the branch's own spelling, when resolved on this visit. */
  resolved?: { branch: string; revision: string };
}

/**
 * The ref state of a page showing `revision`, with `branch` as context (null: none).
 * `following` is true on a branch route only, which read the head it resolved on this visit.
 * Every other page is pinned. A branch is never guessed: without context, or without a
 * resolved head, nothing is said about the branch.
 */
export function refState(revision: string, branch: string | null, lookup: HeadLookup, following = false): RefState {
  if (following && branch !== null) return { kind: "branch", branch, revision };
  const head = branch === null ? undefined : lookup.resolved;
  if (head === undefined) return { kind: "pinned", revision, branch, atHead: false };
  if (head.revision === revision) return { kind: "pinned", revision, branch, atHead: true };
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
 *
 * The API says where the page before this one starts, so Newer works from any address, shared or
 * reloaded. Where it can't (`previousCursor` null, or no page), the way back is the first page,
 * labelled as that.
 */
export function historyPager(server: string, repo: string, anchor: string, cursor: string | null, page: Pick<HistoryPage, "nextCursor" | "previousCursor"> | undefined, branch: string | null):
  { newer: { to: string; label: "Newer" | "Newest" } | null; older: string | null } {
  const previous = page?.previousCursor ?? null;
  return {
    newer: cursor === null || cursor === anchor ? null
      : { to: routes.history(server, repo, anchor, previous === anchor ? null : previous, branch), label: previous === null ? "Newest" : "Newer" },
    older: page?.nextCursor ? routes.history(server, repo, anchor, page.nextCursor, branch) : null,
  };
}
