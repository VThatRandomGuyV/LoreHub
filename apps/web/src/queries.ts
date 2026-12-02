/**
 * React hooks over the query options in lib/query-core.ts (cache policy, F011) and the
 * repository identity registry (F012). One API client and one registry per tab.
 */
import { useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router";
import { createApi } from "./lib/api.ts";
import { RepositoryIdentities } from "./lib/identity.ts";
import { forgetRepository, forgetServer, queries } from "./lib/query-core.ts";

export const identities = new RepositoryIdentities();
export const api = createApi((input, init) => fetch(input, init), identities);
const q = queries(api);

/** The current navigation: new for every link, branch selection or history step. Keys mutable metadata. */
export const useVisit = (): string => useLocation().key;

export const useServers = () => useQuery(q.servers());
export const useRepositories = (server: string) => useQuery(q.repositories(server));
export const useRepository = (server: string, repo: string, visit: string) => useQuery(q.repository(server, repo, visit));
export const useBranches = (server: string, repo: string, visit: string) => useQuery(q.branches(server, repo, visit));
export const useTree = (server: string, repo: string, rev: string, path: string, enabled = true) => useQuery({ ...q.tree(server, repo, rev, path), enabled });
export const useBlob = (server: string, repo: string, rev: string, path: string, enabled = true) => useQuery({ ...q.blob(server, repo, rev, path), enabled });
export const useHistory = (server: string, repo: string, rev: string, cursor: string | null, enabled = true) => useQuery({ ...q.history(server, repo, rev, cursor), enabled });
export const useRevision = (server: string, repo: string, rev: string, enabled = true) => useQuery({ ...q.revision(server, repo, rev), enabled });

const subscribe = (listener: () => void) => identities.subscribe(listener);

/** The recorded identity conflict of a repository, re-rendering when one is recorded or cleared. */
export const useIdentityConflict = (server: string, repo: string) =>
  useSyncExternalStore(subscribe, () => identities.conflict(server, repo));

/** The first recorded identity conflict of any repository on a server. */
export const useServerConflict = (server: string) =>
  useSyncExternalStore(subscribe, () => identities.serverConflict(server));

/** "Start over" actions: forget identities, cancel requests in flight, drop cached data. */
export function useStartOver() {
  const client = useQueryClient();
  return {
    repository: (server: string, repo: string) => forgetRepository(client, identities, server, repo),
    server: (server: string) => forgetServer(client, identities, server),
  };
}
