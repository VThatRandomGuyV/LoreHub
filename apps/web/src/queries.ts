/**
 * TanStack Query hooks over the API client. Query keys start with ["repo", server, repo]
 * for everything about one repository, so "start over" can drop them all at once.
 *
 * Caching: data for a fixed hash never changes, and a branch is resolved once per page
 * load (design, section 6), so queries never go stale on their own. Nothing refetches on
 * focus or reconnect; "Refresh" actions refetch explicitly.
 */
import { QueryClient, useQuery } from "@tanstack/react-query";
import { ApiFailure, createApi } from "./lib/api.ts";
import { RepositoryIdentities } from "./lib/identity.ts";

export const identities = new RepositoryIdentities();
export const api = createApi((input, init) => fetch(input, init), identities);

/** History page size: the API's default. */
export const HISTORY_LIMIT = 30;

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: Infinity,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        // Retry only when the API's queue was full (503 busy, Retry-After: 1). A timeout may
        // leave Lore work running, so it is not retried automatically.
        retry: (count, error) => error instanceof ApiFailure && error.code === "busy" && count < 2,
        retryDelay: 1000,
      },
    },
  });
}

const repoKey = (server: string, repo: string) => ["repo", server, repo] as const;

export const useServers = () =>
  useQuery({ queryKey: ["servers"], queryFn: ({ signal }) => api.servers(signal) });

export const useRepositories = (server: string) =>
  useQuery({ queryKey: ["servers", server, "repositories"], queryFn: ({ signal }) => api.repositories(server, signal) });

export const useRepository = (server: string, repo: string) =>
  useQuery({ queryKey: [...repoKey(server, repo), "detail"], queryFn: ({ signal }) => api.repository(server, repo, signal) });

export const useBranches = (server: string, repo: string) =>
  useQuery({ queryKey: [...repoKey(server, repo), "branches"], queryFn: ({ signal }) => api.branches(server, repo, signal) });

export const useTree = (server: string, repo: string, rev: string | undefined, path: string, enabled = true) =>
  useQuery({
    queryKey: [...repoKey(server, repo), "tree", rev, path],
    queryFn: ({ signal }) => api.tree(server, repo, rev!, path, signal),
    enabled: enabled && rev !== undefined,
  });

export const useBlob = (server: string, repo: string, rev: string, path: string, enabled = true) =>
  useQuery({
    queryKey: [...repoKey(server, repo), "blob", rev, path],
    queryFn: ({ signal }) => api.blob(server, repo, rev, path, signal),
    enabled,
    gcTime: 30_000, // up to 5 MiB each: don't keep many around
  });

export const useHistory = (server: string, repo: string, rev: string, cursor: string | null, enabled = true) =>
  useQuery({
    queryKey: [...repoKey(server, repo), "history", rev, cursor ?? ""],
    queryFn: ({ signal }) => api.history(server, repo, rev, cursor, HISTORY_LIMIT, signal),
    enabled,
  });

export const useRevision = (server: string, repo: string, rev: string, enabled = true) =>
  useQuery({ queryKey: [...repoKey(server, repo), "revision", rev], queryFn: ({ signal }) => api.revision(server, repo, rev, signal), enabled });

/**
 * Start over after a repository's identity changed: forget its expected id and drop every
 * cached response about it (and the server's repository list), so nothing from the old
 * repository is shown next to the new one.
 */
export function forgetRepository(client: QueryClient, server: string, repo: string): void {
  identities.forget(server, repo);
  client.removeQueries({ queryKey: repoKey(server, repo) });
  client.removeQueries({ queryKey: ["servers", server, "repositories"] });
}

/** The same for every repository of a server (a changed id seen in its repository list). */
export function forgetServer(client: QueryClient, server: string): void {
  identities.forgetServer(server);
  client.removeQueries({ queryKey: ["repo", server] });
  client.removeQueries({ queryKey: ["servers", server, "repositories"] });
}
