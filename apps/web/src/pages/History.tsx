/**
 * `/:server/:repo/history/:rev?cursor=&branch=`: history from a revision, newest first, grouped
 * by day. Pages are fetched by hash: the first from `rev`, older ones from the API's
 * `nextCursor`, so a page never shifts when someone pushes. Revision numbers repeat across
 * branches and are shown for orientation only; links use the full hash.
 */
import { Link, useParams, useSearchParams } from "react-router";
import type { RevisionSummary } from "@lorehub/api-types";
import { CodeIcon, CommitIcon } from "../components/Icons.tsx";
import { Button, ButtonGroup, IconButton } from "@primer/react";
import { PinNotice, RepoHeader } from "../components/Layout.tsx";
import { Empty, ErrorView, invalidAddress, Loading } from "../components/States.tsx";
import { isRevisionHash } from "../lib/api.ts";
import { AUTHOR_NOT_RECORDED, formatTime, shortHash } from "../lib/format.ts";
import { routes } from "../lib/routes.ts";
import { firstLine, visibleMessage } from "../lib/text.ts";
import { useHistory } from "../queries.ts";

const day = (ms: number | null) => ms === null ? "an unknown date" : new Date(ms).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** Consecutive revisions of the same day, in the given order. */
function byDay(revisions: RevisionSummary[]): Array<{ day: string; revisions: RevisionSummary[] }> {
  const groups: Array<{ day: string; revisions: RevisionSummary[] }> = [];
  for (const r of revisions) {
    const d = day(r.timestamp);
    const last = groups.at(-1);
    if (last && last.day === d) last.revisions.push(r);
    else groups.push({ day: d, revisions: [r] });
  }
  return groups;
}

export function HistoryPage() {
  const { server, repo, rev } = useParams() as { server: string; repo: string; rev: string };
  const [search] = useSearchParams();
  const branch = search.get("branch");
  const cursor = search.get("cursor");
  const valid = isRevisionHash(rev) && (cursor === null || isRevisionHash(cursor));
  const history = useHistory(server, repo, rev, cursor, valid);

  const header = <RepoHeader server={server} repo={repo} active="history" rev={valid ? rev : undefined} branch={branch} repositoryId={history.data?.repositoryId} />;
  if (!valid) return <>{header}<ErrorView error={invalidAddress("A revision and a history cursor must be full 64-character lower-case hashes.")} /></>;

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
                  {AUTHOR_NOT_RECORDED} · committed {formatTime(r.timestamp)} · #{r.number}{r.parents.length > 1 ? " · merge" : ""}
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
      {header}
      <div className="mb-4"><PinNotice server={server} repo={repo} rev={rev} branch={branch} /></div>
      {cursor && <p className="mb-3 text-sm text-muted">Older revisions, from <span className="font-mono" title={cursor}>{shortHash(cursor)}</span>.</p>}
      {body}
      <nav className="mt-2 flex justify-center" aria-label="History pages">
        <ButtonGroup>
          {cursor && <Button as={Link} to={routes.history(server, repo, rev, null, branch)}>Newer</Button>}
          {history.data?.nextCursor && <Button as={Link} to={routes.history(server, repo, rev, history.data.nextCursor, branch)}>Older</Button>}
        </ButtonGroup>
      </nav>
    </>
  );
}
