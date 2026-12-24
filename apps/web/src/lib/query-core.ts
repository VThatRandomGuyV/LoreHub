/**
 * Query options and cache policy, without React (tested with node --test).
 *
 * Two kinds of data, cached differently (F011):
 *
 * - **Revision data** (listings, files, history pages and revisions read by hash) never
 *   changes. Its queries never go stale and are shared between pages, under
 *   ["repo", server, repo, "rev", ...].
 * - **Mutable metadata** (branch heads, repository details such as the default branch,
 *   repository lists) can change on the server. A branch view's head comes from `/resolve`, a
 *   single-branch lookup; the branch list only fills the branch selector, because a Lore 0.15
 *   server may answer it from a read up to about a second old (F051). Repository, resolve and
 *   branch-list queries are keyed
 *   by a *visit*: the router's location key, which is new for every navigation. Entering
 *   a branch view, through a link, the branch selector or "latest on <branch>", therefore
 *   resolves the current remote head. Within one visit the result is fixed (no refetch on
 *   focus, reconnect or a timer), so an active snapshot never changes by itself; only the
 *   explicit "Check for newer revisions" refetches it. These queries are dropped as soon as
 *   no page uses them (gcTime 0), so returning to a page later also resolves afresh.
 *   Repository lists are refetched whenever a list is shown.
 *
 * - **Semantic reports** are mutable metadata too, although they are about one revision: a
 *   report can appear, be replaced or become unusable (design 9.4, F018). They are keyed by
 *   entry to the page (useEntry) and refetched only by "Reload report" or "Check again". Text diffs read revision
 *   data and don't depend on them.
 *
 * Everything about one repository is under ["repo", server, repo], so starting over after an
 * identity change cancels and drops it in one step.
 */
import { QueryClient, queryOptions } from "@tanstack/react-query";
import { ApiFailure, type Api } from "./api.ts";
import { isActiveBuild } from "./builds.ts";
import { SupersededError, type RepositoryIdentities } from "./identity.ts";

/** History page size: the API's default. */
export const HISTORY_LIMIT = 30;
/** Merged commits listed under a merge on the Commits page, and on the merge's own page. */
export const MERGED_IN_LIST = 3;
export const MERGED_ON_PAGE = 100;

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: Infinity,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        retry: (count, error) =>
          // The API's queue was full (503 busy, Retry-After: 1). A timeout may leave Lore work
          // running, so it is not retried automatically.
          (error instanceof ApiFailure && error.code === "busy" && count < 2) ||
          // The response belonged to a request from before starting over: ask again once.
          (error instanceof SupersededError && count < 1),
        retryDelay: (_count, error) => (error instanceof SupersededError ? 0 : 1000),
      },
    },
  });
}

export const repoKey = (server: string, repo: string) => ["repo", server, repo] as const;
/** Everything about a repository's builds: refetched together after an owner's change. */
export const buildsKey = (server: string, repo: string) => [...repoKey(server, repo), "live", "builds"] as const;

/** How often a page asks again while a build waits or runs, and how often the builds page looks for new automatic builds. */
export const BUILDS_POLL_MS = 5000;
export const NEW_BUILDS_POLL_MS = 30_000;

/** Mutable metadata for one visit: fetched on entry, fixed for the visit, dropped when unused. */
const perVisit = { staleTime: Infinity, gcTime: 0 } as const;

export function queries(api: Api) {
  return {
    servers: () => queryOptions({ queryKey: ["servers"], queryFn: ({ signal }) => api.servers(signal), staleTime: 0 }),

    repositories: (server: string) =>
      queryOptions({ queryKey: ["servers", server, "repositories"], queryFn: ({ signal }) => api.repositories(server, signal), staleTime: 0 }),

    repository: (server: string, repo: string, visit: string) =>
      queryOptions({ queryKey: [...repoKey(server, repo), "live", "detail", visit], queryFn: ({ signal }) => api.repository(server, repo, signal), ...perVisit }),

    /** Branch enumeration, for the selector. Its heads are not used for navigation (F051). */
    branches: (server: string, repo: string, visit: string) =>
      queryOptions({ queryKey: [...repoKey(server, repo), "live", "branches", visit], queryFn: ({ signal }) => api.branches(server, repo, signal), ...perVisit }),

    /** Branch resolution: the head a branch view is read at, from a single-branch lookup. */
    resolve: (server: string, repo: string, branch: string, visit: string) =>
      queryOptions({ queryKey: [...repoKey(server, repo), "live", "resolve", branch, visit], queryFn: ({ signal }) => api.resolve(server, repo, branch, signal), ...perVisit }),

    /** The full id behind a shortened one. A push can add the revision, or another one that starts the same. */
    revisionId: (server: string, repo: string, short: string, visit: string) =>
      queryOptions({ queryKey: [...repoKey(server, repo), "live", "revision-id", short, visit], queryFn: ({ signal }) => api.resolveRevision(server, repo, short, signal), ...perVisit }),

    report: (server: string, repo: string, rev: string, entry: string) =>
      queryOptions({ queryKey: [...repoKey(server, repo), "live", "report", rev, entry], queryFn: ({ signal }) => api.report(server, repo, rev, signal), ...perVisit }),
    // A graph answer belongs to one report generation, which never changes: cached by it. A
    // replaced report answers 409 report_replaced, and the page looks the report up again.
    graphIndex: (server: string, repo: string, rev: string, generation: string, entry: number, path: string) =>
      queryOptions({ queryKey: [...repoKey(server, repo), "live", "graphs", rev, generation, entry, path], queryFn: ({ signal }) => api.graphIndex(server, repo, rev, generation, entry, path, signal) }),
    graphView: (server: string, repo: string, rev: string, generation: string, entry: number, path: string, graphId: string) =>
      queryOptions({ queryKey: [...repoKey(server, repo), "live", "graphs", rev, generation, entry, path, graphId], queryFn: ({ signal }) => api.graphView(server, repo, rev, generation, entry, path, graphId, signal) }),

    /**
     * Game builds: mutable, read from the API's job store only. Asked for on every visit, and again
     * while something is being built, so that the state shown is the build's.
     */
    revisionBuilds: (server: string, repo: string, rev: string, repositoryId: string) =>
      queryOptions({
        queryKey: [...buildsKey(server, repo), "revision", rev, repositoryId], queryFn: ({ signal }) => api.revisionBuilds(server, repo, rev, repositoryId, signal), staleTime: 0,
        refetchInterval: q => (q.state.data?.targets.some(t => t.build && isActiveBuild(t.build)) ? BUILDS_POLL_MS : false),
      }),
    builds: (server: string, repo: string, repositoryId: string, before: string | null) =>
      queryOptions({ queryKey: [...buildsKey(server, repo), "list", repositoryId, before ?? ""], queryFn: ({ signal }) => api.builds(server, repo, repositoryId, before, signal) }),
    /** What came between an ended build and the last good one: a later success elsewhere can change it, so it is asked for once a visit. */
    buildChanges: (server: string, repo: string, repositoryId: string, build: string, visit: string) =>
      queryOptions({ queryKey: [...buildsKey(server, repo), "changes", repositoryId, build, visit], queryFn: ({ signal }) => api.buildChanges(server, repo, repositoryId, build, signal), ...perVisit }),

    tree: (server: string, repo: string, rev: string, path: string) =>
      queryOptions({ queryKey: [...repoKey(server, repo), "rev", rev, "tree", path], queryFn: ({ signal }) => api.tree(server, repo, rev, path, signal) }),

    blob: (server: string, repo: string, rev: string, path: string) =>
      queryOptions({
        queryKey: [...repoKey(server, repo), "rev", rev, "blob", path],
        queryFn: ({ signal }) => api.blob(server, repo, rev, path, signal),
        gcTime: 30_000, // up to 5 MiB each: don't keep many around
      }),

    history: (server: string, repo: string, rev: string, cursor: string | null) =>
      queryOptions({
        queryKey: [...repoKey(server, repo), "rev", rev, "history", cursor ?? ""],
        queryFn: ({ signal }) => api.history(server, repo, rev, cursor, HISTORY_LIMIT, signal),
      }),

    /** What the merges of a page of history brought in (its first revision, and how many it has); a request of its own, so the page never waits for it. */
    merges: (server: string, repo: string, rev: string, revisions: number, commits: number) =>
      queryOptions({
        queryKey: [...repoKey(server, repo), "rev", rev, "merges", revisions, commits],
        queryFn: ({ signal }) => api.merges(server, repo, rev, revisions, commits, signal),
      }),

    fileHistory: (server: string, repo: string, rev: string, path: string) =>
      queryOptions({
        queryKey: [...repoKey(server, repo), "rev", rev, "file-history", path],
        queryFn: ({ signal }) => api.fileHistory(server, repo, rev, path, HISTORY_LIMIT, signal),
      }),

    revision: (server: string, repo: string, rev: string) =>
      queryOptions({ queryKey: [...repoKey(server, repo), "rev", rev, "revision"], queryFn: ({ signal }) => api.revision(server, repo, rev, signal) }),

    /** Collaborators of a repository by its id (S1): fetched whenever the page shows them, refetched after each change. */
    collaborators: (server: string, repositoryId: string) =>
      queryOptions({ queryKey: ["servers", server, "collaborators", repositoryId], queryFn: ({ signal }) => api.collaborators(server, repositoryId, signal), staleTime: 0, gcTime: 0 }),
  };
}

/**
 * Start over after a repository's identity changed (F012). In this order:
 * 1. forget its expected id and conflict and advance the server's epoch, so any response
 *    still in flight is refused as superseded and can't re-establish the old id;
 * 2. cancel its requests in flight;
 * 3. drop every cached response about it, and the server's repository list.
 */
export function forgetRepository(client: QueryClient, identities: RepositoryIdentities, server: string, repo: string): void {
  identities.forget(server, repo);
  void client.cancelQueries({ queryKey: repoKey(server, repo) });
  void client.cancelQueries({ queryKey: ["servers", server, "repositories"] });
  client.removeQueries({ queryKey: repoKey(server, repo) });
  client.removeQueries({ queryKey: ["servers", server, "repositories"] });
}

/** The same for every repository of a server (a changed id seen in its repository list). */
export function forgetServer(client: QueryClient, identities: RepositoryIdentities, server: string): void {
  identities.forgetServer(server);
  void client.cancelQueries({ queryKey: ["repo", server] });
  void client.cancelQueries({ queryKey: ["servers", server, "repositories"] });
  client.removeQueries({ queryKey: ["repo", server] });
  client.removeQueries({ queryKey: ["servers", server, "repositories"] });
}
