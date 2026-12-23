/**
 * `/`: the configured servers and the repositories on each (repository discovery). When people
 * sign in (self-service S1), each server's list is split into "Your repositories" (owned in
 * LoreHub) and "Shared with you" (read grants, and community repositories, labelled), with the
 * notice that this is LoreHub's own permission, not Lore CLI access. A server where the person may
 * create repositories (self-service S2) is listed even with nothing to read, with "New repository".
 */
import { Link } from "react-router";
import type { RepositorySummary, ServerSummary } from "@lorehub/api-types";
import { RepoIcon } from "../components/Icons.tsx";
import { Button, Label } from "@primer/react";
import { Box, linkText, useTitle } from "../components/Layout.tsx";
import { Empty, ErrorView, Loading } from "../components/States.tsx";
import { groupRepositories, PRIVACY_NOTICE } from "../lib/access.ts";
import { routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";
import { useRepositories, useServerConflict, useServers } from "../queries.ts";

export function Home() {
  useTitle("Repositories");
  const servers = useServers();
  if (servers.isPending) return <Loading label="Loading servers…" />;
  if (servers.isError) return <ErrorView error={servers.error} onRetry={() => servers.refetch()} />;
  if (servers.data.length === 0) return <Empty>No repositories to show. If you expected some, ask a LoreHub administrator for access (they grant it to the email you signed in with).</Empty>;
  return (
    <>
      <h1 className="mb-4 text-2xl font-semibold">Repositories</h1>
      {servers.data.map(s => <ServerRepositories key={s.id} server={s} />)}
    </>
  );
}

function ServerRepositories({ server }: { server: ServerSummary }) {
  const repos = useRepositories(server.id);
  // A changed identity of any of its repositories, seen on any page, replaces the (possibly cached) list.
  const conflict = useServerConflict(server.id);
  const refresh = (
    <span className="flex gap-2">
      {server.canCreate && <Link to={routes.newRepository(server.id)} className="rounded border border-line px-2 py-1 text-xs font-medium hover:bg-subtle">New repository</Link>}
      <Button size="small" onClick={() => repos.refetch()} disabled={repos.isFetching}>
        {repos.isFetching && !repos.isPending ? "Refreshing…" : "Refresh"}
      </Button>
    </span>
  );
  const title = <>{visibleName(server.label)} <span className="font-normal text-muted">({visibleName(server.id)})</span></>;
  return (
    <Box title={title} actions={refresh}>
      {conflict ? (
        <div className="p-4"><ErrorView error={conflict} /></div>
      ) : repos.isPending ? (
        <div className="px-4"><Loading label="Listing repositories…" /></div>
      ) : repos.isError ? (
        <div className="p-4"><ErrorView error={repos.error} onRetry={() => repos.refetch()} /></div>
      ) : repos.data.length === 0 ? (
        <div className="p-4"><Empty>{server.canCreate ? "You have no repositories on this server yet. Create one with New repository." : "This server has no repositories."}</Empty></div>
      ) : (
        <GroupedList server={server.id} list={repos.data} />
      )}
    </Box>
  );
}

function GroupedList({ server, list }: { server: string; list: RepositorySummary[] }) {
  const { annotated, owned, shared } = groupRepositories(list);
  if (!annotated) return <RepositoryList server={server} list={shared} />;
  return (
    <>
      <p className="border-b border-line px-4 py-2 text-xs text-muted">{PRIVACY_NOTICE}</p>
      <h3 className="border-b border-line px-4 py-2 text-sm font-semibold">Your repositories <span className="font-normal text-muted">({owned.length})</span></h3>
      {owned.length === 0 ? <p className="border-b border-line px-4 py-3 text-sm text-muted">You don't own a repository on this server.</p> : <RepositoryList server={server} list={owned} />}
      <h3 className="border-b border-line px-4 py-2 text-sm font-semibold">Shared with you <span className="font-normal text-muted">({shared.length})</span></h3>
      {shared.length === 0 ? <p className="px-4 py-3 text-sm text-muted">Nothing is shared with you on this server.</p> : <RepositoryList server={server} list={shared} />}
    </>
  );
}

function RepositoryList({ server, list }: { server: string; list: RepositorySummary[] }) {
  return (
    <ul className="divide-y divide-line border-b border-line last:border-b-0">
      {list.map(r => (
        <li key={r.id} className="flex items-center justify-between gap-4 px-4 py-3 hover:bg-subtle">
          <span className="flex min-w-0 items-center gap-2">
            <RepoIcon className="text-muted" />
            <Link to={routes.files(server, r.name)} className="text-base font-semibold text-link break-all hover:underline">{visibleName(r.name)}</Link>
            {r.access === "community" && <Label variant="accent" title="Every signed-in person can view this repository">Community</Label>}
          </span>
          <span className="flex shrink-0 items-center gap-3">
            {r.access === "owner" && <Link to={routes.collaborators(server, r.name)} className={`text-sm ${linkText}`}>Manage access</Link>}
            <code className="font-mono text-xs text-muted" title="Lore repository id">{r.id}</code>
          </span>
        </li>
      ))}
    </ul>
  );
}
