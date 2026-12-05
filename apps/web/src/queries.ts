/**
 * React hooks over the query options in lib/query-core.ts (cache policy, F011) and the
 * repository identity registry (F012).
 *
 * One API client and one registry per app instance (one per tab in production), provided
 * through ServicesContext. main.tsx creates them over the browser's fetch; component tests
 * create them over a fake API (test/ui).
 */
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { QueryClientProvider, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router";
import { createApi, type Api } from "./lib/api.ts";
import { IdentityMismatchError, RepositoryIdentities } from "./lib/identity.ts";
import { createQueryClient, forgetRepository, forgetServer, queries } from "./lib/query-core.ts";

export interface Services {
  identities: RepositoryIdentities;
  api: Api;
  q: ReturnType<typeof queries>;
  queryClient: QueryClient;
}

type Fetch = Parameters<typeof createApi>[0];

/** A fresh registry, API client and query client over `fetchImpl`. */
export function createServices(fetchImpl: Fetch): Services {
  const identities = new RepositoryIdentities();
  const api = createApi(fetchImpl, identities);
  return { identities, api, q: queries(api), queryClient: createQueryClient() };
}

const ServicesContext = createContext<Services | null>(null);

/** Provides the services and their query client to everything below. */
export function ServicesProvider({ services, children }: { services: Services; children: ReactNode }) {
  return createElement(ServicesContext.Provider, { value: services },
    createElement(QueryClientProvider, { client: services.queryClient }, children));
}

function useServices(): Services {
  const services = useContext(ServicesContext);
  if (!services) throw new Error("ServicesProvider is missing");
  return services;
}

/** The current navigation: new for every link, branch selection or history step. Keys mutable metadata. */
export const useVisit = (): string => useLocation().key;

let entries = 0;

/**
 * This entry to the page: like the visit, but new also when the same history step is entered
 * again. A report must be asked for on every entry (F018). The visit key alone would let a
 * back step that comes before the unused query is dropped show the earlier lookup.
 */
export function useEntry(): string {
  const visit = useVisit();
  return useMemo(() => `${visit}:${++entries}`, [visit]);
}

export const useServers = () => useQuery(useServices().q.servers());
export const useRepositories = (server: string) => useQuery(useServices().q.repositories(server));
export const useRepository = (server: string, repo: string, visit: string) => useQuery(useServices().q.repository(server, repo, visit));
export const useBranches = (server: string, repo: string, visit: string) => useQuery(useServices().q.branches(server, repo, visit));
export const useResolvedBranch = (server: string, repo: string, branch: string, visit: string, enabled = true) =>
  useQuery({ ...useServices().q.resolve(server, repo, branch, visit), enabled });
export const useTree = (server: string, repo: string, rev: string, path: string, enabled = true) => useQuery({ ...useServices().q.tree(server, repo, rev, path), enabled });
export const useBlob = (server: string, repo: string, rev: string, path: string, enabled = true) => useQuery({ ...useServices().q.blob(server, repo, rev, path), enabled });
export const useHistory = (server: string, repo: string, rev: string, cursor: string | null, enabled = true) => useQuery({ ...useServices().q.history(server, repo, rev, cursor), enabled });
export const useRevision = (server: string, repo: string, rev: string, enabled = true) => useQuery({ ...useServices().q.revision(server, repo, rev), enabled });
export const useReport = (server: string, repo: string, rev: string, entry: string, enabled = true) => useQuery({ ...useServices().q.report(server, repo, rev, entry), enabled });

/**
 * The conflict when data that should be about the same repository carries two ids, else null.
 * The caller must not show the data together. It is also recorded, so that RepoGuard replaces
 * every view of the repository (F020).
 */
export function useIdentityAgreement(server: string, repo: string, expected: string | undefined, actual: string | undefined): IdentityMismatchError | null {
  const { identities } = useServices();
  const differs = expected !== undefined && actual !== undefined && expected !== actual;
  useEffect(() => {
    if (differs) identities.recordConflict(server, repo, expected, actual);
  }, [differs, identities, server, repo, expected, actual]);
  return differs ? new IdentityMismatchError(server, repo, expected, actual) : null;
}

function useIdentitySubscription() {
  const { identities } = useServices();
  return { identities, subscribe: useCallback((listener: () => void) => identities.subscribe(listener), [identities]) };
}

/** The recorded identity conflict of a repository, re-rendering when one is recorded or cleared. */
export function useIdentityConflict(server: string, repo: string) {
  const { identities, subscribe } = useIdentitySubscription();
  return useSyncExternalStore(subscribe, () => identities.conflict(server, repo));
}

/** The first recorded identity conflict of any repository on a server. */
export function useServerConflict(server: string) {
  const { identities, subscribe } = useIdentitySubscription();
  return useSyncExternalStore(subscribe, () => identities.serverConflict(server));
}

/** "Start over" actions: forget identities, cancel requests in flight, drop cached data. */
export function useStartOver() {
  const client = useQueryClient();
  const { identities } = useServices();
  return {
    repository: (server: string, repo: string) => forgetRepository(client, identities, server, repo),
    server: (server: string) => forgetServer(client, identities, server),
  };
}
