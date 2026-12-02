/**
 * `/:server/:repo/history/:rev?cursor=&branch=`: history from a revision, newest first.
 * Pages are fetched by hash: the first from `rev`, older ones from the API's `nextCursor`,
 * so a page never shifts when someone pushes. Revision numbers repeat across branches and
 * are shown for orientation only; links use the full hash.
 */
import { Link, useParams, useSearchParams } from "react-router";
import { PinNotice, RepoHeader } from "../components/Layout.tsx";
import { Empty, ErrorView, invalidAddress, Loading } from "../components/States.tsx";
import { isRevisionHash } from "../lib/api.ts";
import { AUTHOR_NOT_RECORDED, formatTime, shortHash } from "../lib/format.ts";
import { routes } from "../lib/routes.ts";
import { firstLine, visibleMessage } from "../lib/text.ts";
import { useHistory } from "../queries.ts";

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
    body = (
      <ol className="divide-y divide-neutral-200 rounded-md border border-neutral-200">
        {history.data.revisions.map(r => (
          <li key={r.revision} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-2.5">
            <div className="min-w-0 grow">
              <Link to={routes.revision(server, repo, r.revision, branch)} className="font-medium break-words hover:underline">
                {r.message === null ? <span className="text-neutral-500 italic">No message</span> : visibleMessage(firstLine(r.message)) || <span className="text-neutral-500 italic">Empty message</span>}
              </Link>
              <p className="mt-0.5 text-xs text-neutral-500">
                #{r.number} · {formatTime(r.timestamp)} · {AUTHOR_NOT_RECORDED}{r.parents.length > 1 ? " · merge" : ""}
              </p>
            </div>
            <div className="flex shrink-0 items-baseline gap-3 text-xs">
              <Link to={routes.tree(server, repo, r.revision, "", branch)} className="text-blue-700 hover:underline">Browse files</Link>
              <Link to={routes.revision(server, repo, r.revision, branch)} className="font-mono text-neutral-600 hover:underline" title={r.revision}>{shortHash(r.revision)}</Link>
            </div>
          </li>
        ))}
      </ol>
    );
  }

  return (
    <>
      {header}
      <PinNotice server={server} repo={repo} rev={rev} branch={branch} />
      {cursor && <p className="mb-3 text-xs text-neutral-600">Older revisions, from <span className="font-mono" title={cursor}>{shortHash(cursor)}</span>.</p>}
      {body}
      <nav className="mt-4 flex gap-4 text-sm" aria-label="History pages">
        {cursor && <Link to={routes.history(server, repo, rev, null, branch)} className="text-blue-700 hover:underline">← Newest</Link>}
        {history.data?.nextCursor && (
          <Link to={routes.history(server, repo, rev, history.data.nextCursor, branch)} className="text-blue-700 hover:underline">Older →</Link>
        )}
      </nav>
    </>
  );
}
