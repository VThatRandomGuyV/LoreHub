/** `/`: the configured servers and the repositories on each (repository discovery). */
import { Link } from "react-router";
import type { ServerSummary } from "@lorehub/api-types";
import { RepoIcon } from "../components/Icons.tsx";
import { Button } from "@primer/react";
import { Box } from "../components/Layout.tsx";
import { Empty, ErrorView, Loading } from "../components/States.tsx";
import { routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";
import { useRepositories, useServerConflict, useServers } from "../queries.ts";

export function Home() {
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
    <Button size="small" onClick={() => repos.refetch()} disabled={repos.isFetching}>
      {repos.isFetching && !repos.isPending ? "Refreshing…" : "Refresh"}
    </Button>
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
        <div className="p-4"><Empty>This server has no repositories.</Empty></div>
      ) : (
        <ul className="divide-y divide-line">
          {repos.data.map(r => (
            <li key={r.id} className="flex items-center justify-between gap-4 px-4 py-3 hover:bg-subtle">
              <span className="flex min-w-0 items-center gap-2">
                <RepoIcon className="text-muted" />
                <Link to={routes.files(server.id, r.name)} className="text-base font-semibold text-link break-all hover:underline">{visibleName(r.name)}</Link>
              </span>
              <code className="shrink-0 font-mono text-xs text-muted" title="Lore repository id">{r.id}</code>
            </li>
          ))}
        </ul>
      )}
    </Box>
  );
}
