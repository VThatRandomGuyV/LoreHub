/**
 * Around every page pinned to a revision (#83). LoreHub shows the first 12 characters of a
 * revision's id, so an address may name a revision by these: the API looks the id up in this
 * repository, and the address goes on with the full one, which every page reads by. The lookup
 * never guesses, and what it can't tell is said here. A full id passes through without a request,
 * and anything else in its place is for the page to refuse.
 */
import { Link, Navigate, Outlet, useLocation, useParams } from "react-router";
import { isShortRevision } from "../lib/api.ts";
import { shortHash } from "../lib/format.ts";
import { routes } from "../lib/routes.ts";
import { useRevisionId, useVisit } from "../queries.ts";
import { RepoHeader } from "./Layout.tsx";
import { ErrorView, Loading } from "./States.tsx";

export function FullRevision() {
  const { server, repo, rev } = useParams() as { server: string; repo: string; rev: string };
  const { pathname, search } = useLocation();
  const short = isShortRevision(rev);
  const found = useRevisionId(server, repo, rev, useVisit(), short);
  if (!short) return <Outlet />;

  const segments = pathname.split("/"); // "", server, repository, page, revision, and what follows
  const code = segments[3] === "tree" || segments[3] === "blob";
  const branch = new URLSearchParams(search).get("branch");
  const header = <RepoHeader server={server} repo={repo} active={code ? "files" : "history"} branch={branch} branchRoute title={[`Revision ${rev}`]} />;
  if (found.isPending) return <>{header}<Loading label={`Looking up revision ${rev}…`} /></>;
  if (found.isError) {
    return (
      <>
        {header}
        <ErrorView error={found.error} onRetry={() => found.refetch()}>
          <p className="mt-1"><Link to={routes.commits(server, repo, branch)} className="underline">Open the list of commits</Link></p>
        </ErrorView>
      </>
    );
  }
  const { revision, complete } = found.data;
  const to = { pathname: segments.map((s, i) => (i === 4 ? revision : s)).join("/"), search };
  if (complete) return <Navigate replace to={to} />;
  return (
    <>
      {header}
      <div role="note" className="rounded-md border border-chg/40 bg-chg-soft px-4 py-3 text-sm text-fg">
        <p>One of the newest revisions starts with <span className="font-mono">{rev}</span>. This repository has more revisions than LoreHub searches, and an older one could start the same way.</p>
        <p className="mt-1"><Link to={to} replace className="text-link underline">Open revision <span className="font-mono" title={revision}>{shortHash(revision)}</span></Link></p>
      </div>
    </>
  );
}
