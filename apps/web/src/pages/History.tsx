/**
 * Commits: history from a revision, newest first, grouped by day.
 *
 * - `/:server/:repo/history?branch=`: the Commits of a branch (the default branch when none is
 *   given). Its head is resolved through `/resolve` on every visit, like the Files branch view,
 *   so the Commits tab of a page reached from a branch starts at the branch's current head even
 *   when that page shows an older snapshot.
 * - `/:server/:repo/history/:rev?cursor=&branch=`: history from a revision; `branch` is context.
 *
 * Pages are fetched by hash: the first from the anchor (`rev`, or the resolved head), the others
 * from the API's `nextCursor` and `previousCursor`. Newer/Older always link to the pinned route
 * with that anchor and cursor, so a page never shifts when someone pushes. Revision numbers repeat
 * across branches and are shown for orientation only; links use the full hash.
 */
import { Link, useParams, useSearchParams } from "react-router";
import { branchHeadProblem, useBranchHead } from "../components/BranchHead.tsx";
import { useBroughtIn } from "../components/BroughtIn.tsx";
import { CodeIcon } from "../components/Icons.tsx";
import { Button, ButtonGroup } from "@primer/react";
import { PinNotice, RepoHeader } from "../components/Layout.tsx";
import { RefBar } from "../components/RefBar.tsx";
import { RevisionList } from "../components/RevisionList.tsx";
import { Empty, ErrorView, invalidAddress, Loading, REVISION_FORM } from "../components/States.tsx";
import { isRevisionHash } from "../lib/api.ts";
import { shortHash } from "../lib/format.ts";
import { historyPager } from "../lib/refstate.ts";
import { routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";
import { useHistory } from "../queries.ts";

/** `/:server/:repo/history?branch=`: the branch's current head, resolved on this visit. */
export function HistoryAtBranch() {
  const { server, repo } = useParams() as { server: string; repo: string };
  const head = useBranchHead(server, repo);
  const header = <RepoHeader server={server} repo={repo} active="history" branch={head.branchParam} branchRoute repositoryId={head.detail.data?.id} />;
  const problem = branchHeadProblem(server, repo, "commits", head, header);
  if (problem !== null || !head.resolved.data) return problem;
  return <HistoryView server={server} repo={repo} rev={head.resolved.data.revision} cursor={null} branch={head.resolved.data.branch} following />;
}

/** `/:server/:repo/history/:rev?cursor=&branch=`: pinned to `rev`. */
export function HistoryPage() {
  const { server, repo, rev } = useParams() as { server: string; repo: string; rev: string };
  const [search] = useSearchParams();
  const branch = search.get("branch");
  const cursor = search.get("cursor");
  const valid = isRevisionHash(rev) && (cursor === null || isRevisionHash(cursor));
  if (!valid) {
    return (
      <>
        <RepoHeader server={server} repo={repo} active="history" branch={branch} />
        <ErrorView error={invalidAddress(!isRevisionHash(rev) ? REVISION_FORM : "A history cursor must be a revision's full 64-character id.")} />
      </>
    );
  }
  return <HistoryView server={server} repo={repo} rev={rev} cursor={cursor} branch={branch} />;
}

function HistoryView({ server, repo, rev, cursor, branch, following = false }: {
  server: string; repo: string; rev: string; cursor: string | null; branch: string | null; following?: boolean;
}) {
  const history = useHistory(server, repo, rev, cursor);
  const broughtIn = useBroughtIn(server, repo, history.data?.revisions ?? [], branch);
  const pages = historyPager(server, repo, rev, cursor, history.data, branch);

  let body;
  if (history.isPending) body = <Loading label="Loading history…" />;
  else if (history.isError) body = <ErrorView error={history.error} onRetry={() => history.refetch()} />;
  else if (history.data.revisions.length === 0) body = <Empty>No revisions.</Empty>;
  else {
    body = (
      <RevisionList title="Commits" rows={history.data.revisions.map(r => ({
        revision: r, to: routes.revision(server, repo, r.revision, branch),
        open: { to: routes.tree(server, repo, r.revision, "", branch), icon: CodeIcon, label: "Browse files at this revision" },
        ...broughtIn.row(r),
      }))} />
    );
  }

  return (
    <>
      <RepoHeader server={server} repo={repo} active="history" rev={rev} branch={branch} repositoryId={history.data?.repositoryId}
        title={[following && branch !== null ? `Commits on ${visibleName(branch)}` : `Commits up to ${shortHash(rev)}`]} />
      <RefBar server={server} repo={repo} rev={rev} branch={branch} following={following} area="commits">
        <PinNotice server={server} repo={repo} rev={rev} branch={branch} latest={following} />
      </RefBar>
      {cursor && <p className="mb-3 text-sm text-muted">Older revisions, from <span className="font-mono" title={cursor}>{shortHash(cursor)}</span>.</p>}
      {body}
      {broughtIn.note}
      <nav className="mt-2 flex justify-center" aria-label="History pages">
        <ButtonGroup>
          {pages.newer && !history.isPending && <Button as={Link} to={pages.newer.to}>{pages.newer.label}</Button>}
          {pages.older && <Button as={Link} to={pages.older}>Older</Button>}
        </ButtonGroup>
      </nav>
    </>
  );
}
