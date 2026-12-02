/** `/`: the configured servers and the repositories on each (repository discovery). */
import { Link } from "react-router";
import type { ServerSummary } from "@lorehub/api-types";
import { Section } from "../components/Layout.tsx";
import { Empty, ErrorView, Loading } from "../components/States.tsx";
import { routes } from "../lib/routes.ts";
import { visibleName } from "../lib/text.ts";
import { useRepositories, useServerConflict, useServers } from "../queries.ts";

export function Home() {
  const servers = useServers();
  if (servers.isPending) return <Loading label="Loading servers…" />;
  if (servers.isError) return <ErrorView error={servers.error} onRetry={() => servers.refetch()} />;
  if (servers.data.length === 0) return <Empty>No Lore servers are configured. Add one to the API's configuration file.</Empty>;
  return (
    <>
      <h1 className="mb-4 text-xl font-semibold">Repositories</h1>
      {servers.data.map(s => <ServerRepositories key={s.id} server={s} />)}
    </>
  );
}

function ServerRepositories({ server }: { server: ServerSummary }) {
  const repos = useRepositories(server.id);
  // A changed identity of any of its repositories, seen on any page, replaces the (possibly cached) list.
  const conflict = useServerConflict(server.id);
  const refresh = (
    <button type="button" onClick={() => repos.refetch()} disabled={repos.isFetching} className="text-xs text-blue-700 hover:underline disabled:text-neutral-400">
      {repos.isFetching && !repos.isPending ? "Refreshing…" : "Refresh"}
    </button>
  );
  return (
    <Section title={`${visibleName(server.label)} (${visibleName(server.id)})`} actions={refresh}>
      {conflict ? (
        <ErrorView error={conflict} />
      ) : repos.isPending ? (
        <Loading label="Listing repositories…" />
      ) : repos.isError ? (
        <ErrorView error={repos.error} onRetry={() => repos.refetch()} />
      ) : repos.data.length === 0 ? (
        <Empty>This server has no repositories.</Empty>
      ) : (
        <ul className="divide-y divide-neutral-200 rounded-md border border-neutral-200">
          {repos.data.map(r => (
            <li key={r.id} className="flex items-baseline justify-between gap-4 px-4 py-2">
              <Link to={routes.files(server.id, r.name)} className="font-medium text-blue-700 break-all hover:underline">{visibleName(r.name)}</Link>
              <code className="shrink-0 font-mono text-xs text-neutral-500" title="Lore repository id">{r.id}</code>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
