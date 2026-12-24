/**
 * React hooks over the query options in lib/query-core.ts (cache policy, F011) and the
 * repository identity registry (F012).
 *
 * One API client and one registry per app instance (one per tab in production), provided
 * through ServicesContext. main.tsx creates them over the browser's fetch; component tests
 * create them over a fake API (test/ui).
 */
import { createContext, createElement, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { QueryClientProvider, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router";
import type { ReportLookup, ReportProcessing, RevisionSummary } from "@lorehub/api-types";
import { createApi, type Api } from "./lib/api.ts";
import { IdentityMismatchError, RepositoryIdentities, SupersededError } from "./lib/identity.ts";
import { isLoreMerge, type Merged } from "./lib/merge.ts";
import { backoffAfter, isActiveState, POLL, systemClock, type PollClock } from "./lib/processing.ts";
import { isActiveBuild } from "./lib/builds.ts";
import { BUILDS_POLL_MS, buildsKey, createQueryClient, forgetRepository, forgetServer, NEW_BUILDS_POLL_MS, queries } from "./lib/query-core.ts";

export interface Services {
  identities: RepositoryIdentities;
  api: Api;
  q: ReturnType<typeof queries>;
  queryClient: QueryClient;
  /** The timers of the report status polling (stage 5). */
  clock: PollClock;
}

type Fetch = Parameters<typeof createApi>[0];

/** A fresh registry, API client and query client over `fetchImpl`. */
export function createServices(fetchImpl: Fetch, clock: PollClock = systemClock): Services {
  const identities = new RepositoryIdentities();
  const api = createApi(fetchImpl, identities);
  return { identities, api, q: queries(api), queryClient: createQueryClient(), clock };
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
export const useCollaborators = (server: string, repositoryId: string | undefined) =>
  useQuery({ ...useServices().q.collaborators(server, repositoryId ?? ""), enabled: repositoryId !== undefined });
/** The API client, for the few state-changing calls (collaborators, S1); the caller refetches what they change. */
export const useApi = () => useServices().api;
export const useRepository = (server: string, repo: string, visit: string) => useQuery(useServices().q.repository(server, repo, visit));
export const useBranches = (server: string, repo: string, visit: string) => useQuery(useServices().q.branches(server, repo, visit));
export const useResolvedBranch = (server: string, repo: string, branch: string, visit: string, enabled = true) =>
  useQuery({ ...useServices().q.resolve(server, repo, branch, visit), enabled });
export const useRevisionId = (server: string, repo: string, short: string, visit: string, enabled: boolean) =>
  useQuery({ ...useServices().q.revisionId(server, repo, short, visit), enabled });
export const useTree = (server: string, repo: string, rev: string, path: string, enabled = true) => useQuery({ ...useServices().q.tree(server, repo, rev, path), enabled });
export const useBlob = (server: string, repo: string, rev: string, path: string, enabled = true) => useQuery({ ...useServices().q.blob(server, repo, rev, path), enabled });
export const useHistory = (server: string, repo: string, rev: string, cursor: string | null, enabled = true) => useQuery({ ...useServices().q.history(server, repo, rev, cursor), enabled });
/**
 * What the merges made in Lore among `revisions` (a line of history, newest first) brought in, with
 * the newest `commits` of each. Asked only when there is such a merge.
 */
export function useMerged(server: string, repo: string, revisions: readonly RevisionSummary[], commits: number) {
  const enabled = revisions.some(isLoreMerge);
  const query = useQuery({ ...useServices().q.merges(server, repo, revisions[0]?.revision ?? "", revisions.length, commits), enabled });
  return {
    failed: query.isError, retry: () => void query.refetch(),
    of: (r: RevisionSummary): Merged => query.data ? query.data.merges.find(m => m.revision === r.revision) ?? null : query.isError ? null : undefined,
  };
}
export const useFileHistory = (server: string, repo: string, rev: string, path: string) => useQuery(useServices().q.fileHistory(server, repo, rev, path));
export const useRevision = (server: string, repo: string, rev: string, enabled = true) => useQuery({ ...useServices().q.revision(server, repo, rev), enabled });
export const useReport = (server: string, repo: string, rev: string, entry: string, enabled = true) => useQuery({ ...useServices().q.report(server, repo, rev, entry), enabled });
/** Graph views of one report entry (generation-bound, and about the entry's path); disabled until the report lookup gave the generation. */
export const useGraphIndex = (server: string, repo: string, rev: string, generation: string | undefined, entry: number, path: string) =>
  useQuery({ ...useServices().q.graphIndex(server, repo, rev, generation ?? "", entry, path), enabled: generation !== undefined });
export const useGraphView = (server: string, repo: string, rev: string, generation: string | undefined, entry: number, path: string, graphId: string | undefined) =>
  useQuery({ ...useServices().q.graphView(server, repo, rev, generation ?? "", entry, path, graphId ?? ""), enabled: generation !== undefined && graphId !== undefined });

/** The builds of a revision; `repositoryId` is the one its details carry. */
export const useRevisionBuilds = (server: string, repo: string, rev: string, repositoryId: string) => useQuery(useServices().q.revisionBuilds(server, repo, rev, repositoryId));
/** A page of the repository's builds, kept current while it is shown. */
export const useBuilds = (server: string, repo: string, repositoryId: string | undefined, before: string | null) =>
  useQuery({
    ...useServices().q.builds(server, repo, repositoryId ?? "", before), enabled: repositoryId !== undefined, staleTime: 0,
    refetchInterval: q => {
      const d = q.state.data;
      return d?.builds.some(isActiveBuild) || d?.targets.some(t => t.newest && isActiveBuild(t.newest)) ? BUILDS_POLL_MS : d?.targets.some(t => t.target.automatic) ? NEW_BUILDS_POLL_MS : false;
    },
  });
/** Whether the repository has builds to show, or the person may set some up, for its tab. Shares the builds page's answer and doesn't ask on every page. */
export function useHasBuilds(server: string, repo: string, repositoryId: string | undefined): boolean {
  const { data } = useQuery({ ...useServices().q.builds(server, repo, repositoryId ?? "", null), enabled: repositoryId !== undefined, staleTime: 60_000, retry: false });
  return data !== undefined && (data.targets.length > 0 || data.builds.length > 0 || data.setup !== null);
}
export const useBuildChanges = (server: string, repo: string, repositoryId: string, build: string, visit: string) =>
  useQuery(useServices().q.buildChanges(server, repo, repositoryId, build, visit));
/** Asks for everything shown about a repository's builds again, after an owner's change or request. Resolves also if that fails, unless `throwOnError`. */
export function useBuildsChanged(server: string, repo: string): (options?: { throwOnError: boolean }) => Promise<void> {
  const client = useQueryClient();
  return useCallback(options => client.invalidateQueries({ queryKey: buildsKey(server, repo) }, options), [client, server, repo]);
}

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

/** What the page knows of a report's job: the last answer, and whether it is still asking. */
export interface ProcessingView {
  /** The latest of the report lookup's `processing` and the status answers since; null without a job. */
  status: ReportProcessing | null;
  /**
   * The status came from polling and ended the job (or found none) after the lookup the page
   * shows: the report shown does not reflect it yet. Only the next lookup confirms what there
   * is; until it arrives (or when it failed) the page must not say more than the status does.
   */
  unconfirmed: boolean;
  /** The last status request failed or timed out; the page tries again after a back-off. */
  failing: boolean;
  /** Why the page stopped asking while the job was still active: 30 minutes, or 2 minutes of failures. */
  stopped: "timeout" | "errors" | null;
}

/**
 * Polls the job status of a revision's report while its state is active (design 16.1, A38.2,
 * A38.3; F063). It starts from each new report lookup (`stamp` is the lookup's dataUpdatedAt),
 * with the repository id that lookup carried, and
 * - asks every 3 s, one request at a time, while the state is in the shared ACTIVE set;
 * - gives each request at most POLL.requestTimeoutMs: then it is aborted, counts as a failure,
 *   and its answer, if one still comes, is ignored. Every request has its own number, never
 *   reused, and only the request in flight is answered to: a late answer to an earlier one
 *   can't touch the state, the timer or the lookup (F063);
 * - on a terminal state stops and calls `onTerminal` once, for one report lookup; that lookup's
 *   answer starts it again only if a job is active again;
 * - stops when the component unmounts (the visit ends) or a new lookup arrives: the request in
 *   flight is aborted and its answer ignored, so an answer never lands on another visit's page;
 * - stops on an identity conflict or a start-over (RepoGuard shows those);
 * - stops at 30 minutes, or 2 minutes after the first of a run of failures (backing off
 *   3 → 6 → 12 → 30 s), and says so.
 * The deadlines are kept by the clock, not by answers: its one timer is never set past the
 * earlier deadline, whether it waits for the next request or for the one in flight, so a
 * stalled request can't keep the page asking. An answer is checked against both deadlines
 * before it is accepted, so one that comes after a late timer is not. The clock is monotonic
 * (PollClock). A new lookup ("Check again") starts afresh.
 */
export function useProcessingStatus(server: string, repo: string, rev: string, lookup: ReportLookup | undefined, stamp: number, onTerminal: () => void): ProcessingView {
  const { api, clock } = useServices();
  const terminal = useRef(onTerminal);
  useEffect(() => {
    terminal.current = onTerminal;
  });
  // Polled state belongs to the lookup it started from; a newer lookup replaces it at once.
  const [polled, setPolled] = useState<ProcessingView & { stamp: number } | null>(null);

  useEffect(() => {
    const seed = lookup?.processing ?? null;
    if (!lookup || !seed || !isActiveState(seed.state)) return;
    const repositoryId = lookup.repositoryId;
    const deadline = clock.now() + POLL.maxMs;
    let live = true;
    /** The one timer: the next request, or the end of the one in flight. Both stop at a deadline. */
    let timer: unknown = null;
    let controller: AbortController | null = null;
    /** Numbers every request; never reset, so no two requests of a poller share a number. */
    let sequence = 0;
    /** The number of the request in flight, or null; an answer to any other is ignored. */
    let current: number | null = null;
    let status: ReportProcessing = seed;
    let errorDeadline: number | null = null;
    let failures = 0;
    const show = (view: Omit<ProcessingView, "unconfirmed"> & { unconfirmed?: boolean }) => setPolled({ unconfirmed: false, ...view, stamp });
    const wake = (ms: number, fn: () => void) => {
      const at = Math.min(clock.now() + ms, deadline, errorDeadline ?? Infinity);
      timer = clock.setTimeout(() => { timer = null; fn(); }, Math.max(0, at - clock.now()));
    };
    /** Ends the polling, with what it says, once a deadline has come. */
    const pastDeadline = (): boolean => {
      const now = clock.now();
      const stopped = now >= deadline ? "timeout" : errorDeadline !== null && now >= errorDeadline ? "errors" : null;
      if (stopped === null) return false;
      current = null;
      controller?.abort();
      if (timer !== null) clock.clearTimeout(timer);
      timer = null;
      show({ status, failing: false, stopped });
      return true;
    };
    const failed = () => {
      errorDeadline ??= clock.now() + POLL.errorWindowMs;
      failures++;
      if (pastDeadline()) return;
      show({ status, failing: true, stopped: null });
      wake(backoffAfter(failures), () => void ask());
    };

    async function ask() {
      if (pastDeadline()) return;
      const id = ++sequence;
      const mine = new AbortController();
      current = id;
      controller = mine;
      // The request's own end: a timeout counts as a failure; a deadline ends the polling.
      wake(POLL.requestTimeoutMs, () => {
        if (current !== id || pastDeadline()) return;
        current = null;
        mine.abort();
        failed();
      });
      try {
        const answer = await api.processing(server, repo, rev, repositoryId, mine.signal);
        if (!live || current !== id) return;
        // A timer can fire late (a throttled tab): an answer after a deadline is not accepted.
        if (pastDeadline()) return;
        current = null;
        clock.clearTimeout(timer);
        timer = null;
        errorDeadline = null;
        failures = 0;
        if (answer.processing === null || !isActiveState(answer.processing.state)) {
          // Ended (or no job any more): one report lookup says what there is now.
          show({ status: answer.processing, failing: false, stopped: null, unconfirmed: true });
          terminal.current();
          return;
        }
        status = answer.processing;
        show({ status, failing: false, stopped: null });
        wake(POLL.intervalMs, () => void ask());
      } catch (e) {
        if (!live || current !== id) return;
        current = null;
        clock.clearTimeout(timer);
        timer = null;
        // Another repository under the name, or a start-over: the page is replaced; nothing to poll.
        if (e instanceof IdentityMismatchError || e instanceof SupersededError) return;
        failed();
      }
    }

    wake(POLL.intervalMs, () => void ask());
    return () => {
      live = false;
      current = null;
      if (timer !== null) clock.clearTimeout(timer);
      controller?.abort();
    };
  }, [api, clock, server, repo, rev, lookup, stamp]);

  if (polled && polled.stamp === stamp) return { status: polled.status, unconfirmed: polled.unconfirmed, failing: polled.failing, stopped: polled.stopped };
  return { status: lookup?.processing ?? null, unconfirmed: false, failing: false, stopped: null };
}
