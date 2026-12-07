/**
 * The head of a branch route (`/:server/:repo?branch=` for Code, `/:server/:repo/history?branch=`
 * for Commits): the named branch, or the repository's default branch, resolved to the server's
 * current head through `/resolve`, a single-branch lookup, on every visit (F011, F051). Within
 * the visit the head is fixed; the page reads it by hash and pins every link to it.
 */
import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { ApiFailure } from "../lib/api.ts";
import type { Area } from "../lib/refstate.ts";
import { routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";
import { useRepository, useResolvedBranch, useVisit } from "../queries.ts";
import { Empty, ErrorView, Loading } from "./States.tsx";

export function useBranchHead(server: string, repo: string) {
  const [search] = useSearchParams();
  const branchParam = search.get("branch");
  const visit = useVisit();
  const detail = useRepository(server, repo, visit);
  const name = branchParam ?? detail.data?.defaultBranch;
  // The head: one lookup of this branch, per visit. Never one lookup per listed branch.
  const resolved = useResolvedBranch(server, repo, name ?? "", visit, name !== undefined);
  return { branchParam, name, detail, resolved, visit };
}

/**
 * What a branch route shows instead of its view while the head is not resolved: the failure,
 * with recovery actions, or the loading state. Null once the head is known.
 */
export function branchHeadProblem(server: string, repo: string, area: Area, head: ReturnType<typeof useBranchHead>, header: ReactNode): ReactNode | null {
  const { branchParam, name, detail, resolved } = head;
  if (detail.isError && name === undefined) return <>{header}<ErrorView error={detail.error} onRetry={() => detail.refetch()} /></>;
  if (resolved.isError) {
    const code = resolved.error instanceof ApiFailure ? resolved.error.code : null;
    const shown = visibleName(name!);
    // A branch can be created or receive its first revision at any moment: let the user ask again.
    const again = (
      <button type="button" onClick={() => resolved.refetch()} disabled={resolved.isFetching} className="mt-2 text-xs text-link hover:underline disabled:text-muted">
        {resolved.isFetching ? "Checking…" : "Check again"}
      </button>
    );
    if (code === "branch_empty") return <>{header}<Empty>The branch "{shown}" has no revisions yet. {again}</Empty></>;
    if (code === "branch_not_found") {
      // Only the lookup decides that the branch is missing. The branch list is not consulted:
      // it may be a stale shared read (an empty one included), so it can't prove that the
      // repository has no branches, and it never hides the recovery actions (F052).
      const defaultView = area === "code" ? routes.files(server, repo) : routes.commits(server, repo);
      return (
        <>
          {header}
          <ErrorView error={new ApiFailure("branch_not_found", `The server has no branch named "${shown}".`, null)}>
            {branchParam !== null && <p className="mt-1"><Link to={defaultView} className="underline">Open the default branch</Link></p>}
            {again}
          </ErrorView>
        </>
      );
    }
    return <>{header}<ErrorView error={resolved.error} onRetry={() => resolved.refetch()} /></>;
  }
  if (detail.isError) return <>{header}<ErrorView error={detail.error} onRetry={() => detail.refetch()} /></>;
  if (detail.isPending || resolved.isPending) return <>{header}<Loading label="Resolving the branch…" /></>;
  return null;
}
