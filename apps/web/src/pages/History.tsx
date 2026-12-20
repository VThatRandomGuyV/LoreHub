/**
 * Commits: history from a revision, newest first, grouped by day.
 *
 * - `/:server/:repo/history?branch=`: the Commits of a branch (the default branch when none is
 *   given). Its head is resolved through `/resolve` on every visit, like the Files branch view,
 *   so the Commits tab of a page reached from a branch starts at the branch's current head even
 *   when that page shows an older snapshot.
 * - `/:server/:repo/history/:rev?cursor=&branch=`: history from a revision; `branch` is context.
 *
 * Pages are fetched by hash: the first from the anchor (`rev`, or the resolved head), older
 * ones from the API's `nextCursor`. Newer/Older always link to the pinned route with that
 * anchor and cursor, so a page never shifts when someone pushes. Revision numbers repeat
 * across branches and are shown for orientation only; links use the full hash.
 */
import { Link, useParams, useSearchParams } from "react-router";
import type { RevisionSummary } from "@lorehub/api-types";
import { branchHeadProblem, useBranchHead } from "../components/BranchHead.tsx";
import { CodeIcon, CommitIcon } from "../components/Icons.tsx";
import { Button, ButtonGroup, IconButton } from "@primer/react";
import { PinNotice, RepoHeader } from "../components/Layout.tsx";
import { RefBar } from "../components/RefBar.tsx";
import { Empty, ErrorView, invalidAddress, Loading } from "../components/States.tsx";
import { isRevisionHash } from "../lib/api.ts";
import { shortHash } from "../lib/format.ts";
import { timesOf } from "../lib/authors.ts";
import { Byline } from "../components/Byline.tsx";
import { mergeNote } from "../lib/merge.ts";
import { historyPager } from "../lib/refstate.ts";
import { routes } from "../lib/routes.ts";
import { firstLine, visibleMessage } from "../lib/text.ts";
import { useHistory } from "../queries.ts";

const day = (ms: number | null) => ms === null ? "an unknown date" : new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** Consecutive revisions of the same day, in the given order. */
function byDay(revisions: RevisionSummary[]): Array<{ day: string; revisions: RevisionSummary[] }> {
  const groups: Array<{ day: string; revisions: RevisionSummary[] }> = [];
  for (const r of revisions) {
    // The time the page shows for the revision: Git's authored time when valid, else Lore's.
    const t = timesOf(r);
    const d = day(t.kind === "git" ? t.authored.ms : t.dated);
    const last = groups.at(-1);
    if (last && last.day === d) last.revisions.push(r);
    else groups.push({ day: d, revisions: [r] });
  }
  return groups;
}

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
        <ErrorView error={invalidAddress("A revision and a history cursor must be full 64-character lower-case hashes.")} />
      </>
    );
  }
  return <HistoryView server={server} repo={repo} rev={rev} cursor={cursor} branch={branch} />;
}

function HistoryView({ server, repo, rev, cursor, branch, following = false }: {
  server: string; repo: string; rev: string; cursor: string | null; branch: string | null; following?: boolean;
}) {
  const history = useHistory(server, repo, rev, cursor);
  const pages = historyPager(server, repo, rev, cursor, history.data?.nextCursor, branch);

  let body;
  if (history.isPending) body = <Loading label="Loading history…" />;
  else if (history.isError) body = <ErrorView error={history.error} onRetry={() => history.refetch()} />;
  else if (history.data.revisions.length === 0) body = <Empty>No revisions.</Empty>;
  else {
    body = byDay(history.data.revisions).map(g => (
      <div key={g.day} className="relative mb-2 pb-4 pl-7">
        <span aria-hidden="true" className="absolute top-6 bottom-0 left-[7px] w-0.5 bg-line" />
        <h2 className="mb-2 flex items-center gap-2 text-sm text-muted">
          <CommitIcon className="absolute left-0 bg-canvas text-muted" />
          Commits on {g.day}
        </h2>
        <ol className="divide-y divide-line rounded-md border border-line">
          {g.revisions.map(r => (
            <li key={r.revision} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 hover:bg-subtle">
              <div className="min-w-0 grow">
                <Link to={routes.revision(server, repo, r.revision, branch)} className="text-base font-semibold break-words text-fg hover:text-link hover:underline">
                  {r.message === null ? <span className="font-normal text-muted italic">No message</span> : visibleMessage(firstLine(r.message)) || <span className="font-normal text-muted italic">Empty message</span>}
                </Link>
                <p className="mt-1 text-xs text-muted">
                  <Byline revision={r} /> · #{r.number}{mergeNote(r) !== null && <> · {mergeNote(r)}</>}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button as={Link} to={routes.revision(server, repo, r.revision, branch)} size="small" className="font-mono" title={r.revision}>{shortHash(r.revision)}</Button>
                <IconButton as={Link} to={routes.tree(server, repo, r.revision, "", branch)} size="small" icon={CodeIcon} aria-label="Browse files at this revision" />
              </div>
            </li>
          ))}
        </ol>
      </div>
    ));
  }

  return (
    <>
      <RepoHeader server={server} repo={repo} active="history" rev={rev} branch={branch} repositoryId={history.data?.repositoryId} />
      <RefBar server={server} repo={repo} rev={rev} branch={branch} following={following} area="commits">
        <PinNotice server={server} repo={repo} rev={rev} branch={branch} latest={following} />
      </RefBar>
      {cursor && <p className="mb-3 text-sm text-muted">Older revisions, from <span className="font-mono" title={cursor}>{shortHash(cursor)}</span>.</p>}
      {body}
      <nav className="mt-2 flex justify-center" aria-label="History pages">
        <ButtonGroup>
          {pages.newer && <Button as={Link} to={pages.newer}>Newer</Button>}
          {pages.older && <Button as={Link} to={pages.older}>Older</Button>}
        </ButtonGroup>
      </nav>
    </>
  );
}
