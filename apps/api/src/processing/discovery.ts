/**
 * Automatic revision discovery (stage 7a, docs/discovery.md): periodic passes over the configured
 * branches that enqueue a report job for every new revision, so nobody has to start one by hand.
 *
 * Lore 0.15 can push notifications (`notificationSubscribe`), but nothing is delivered while the
 * API is down, so a pass that reads from a stored checkpoint is needed in any case; this module
 * is only that pass, run every `intervalMs` (docs/discovery.md, "Why polling").
 *
 * One pass, per monitored branch, through the API's own LoreBrowser (its limiter and deadlines):
 *
 * 1. The repository's id from a fresh repository listing (by name), then the branch's head by an
 *    authoritative single-branch lookup (`resolveBranch`). Every answer must carry the same id,
 *    else the repository changed under its name and the target is skipped until the next pass.
 * 2. The branch's checkpoint, keyed by (server key, repository id, branch): the newest revision
 *    whose job discovery has enqueued. A repository replaced under the same name has a new id and
 *    so no checkpoint.
 *    - No checkpoint (first sight): only the head is enqueued; there is no historical backfill.
 *    - Otherwise history is read back from the head, page by page, until the checkpoint appears.
 *      The revisions before it are new; the oldest `revisionsPerPass` of them are enqueued and the
 *      checkpoint moves to the newest of those, in one transaction. The rest wait for the next
 *      pass, which reads back to the moved checkpoint: a limit delays revisions, never drops them.
 *    - Not found within `historyLimit` revisions: the branch is "stalled" and nothing changes
 *      (status and a warning each pass); raise the limit to let it continue.
 *    - Not found and the history ended (the branch was recreated or reset, so the checkpoint is no
 *      longer in its history): continued from the current head, as on first sight, with a warning.
 * 3. Each job's key is the immutable (server key, repository id, revision, first-parent baseline,
 *    processor version), the baseline from the revision's own parents in the history read. The
 *    store's enqueue is idempotent by key, so a repeated pass or a crash between passes creates no
 *    duplicate, and a revision already enqueued by hand (or on another branch) keeps its job.
 *
 * Enrolled repositories (self-service S3, docs/discovery.md "Enrolled repositories"): after the
 * configured targets, each pass reads the enrollments from the job store (so an enrollment or an
 * unenrollment takes effect at the next pass, without a restart) and follows each enrolled
 * repository's default branch. An enrollment names a repository by server key and id, never by
 * name: the listing gives its current name (a renamed repository stays followed; another one made
 * under its old name is not), `repositoryInfo` its default branch, and every answer must carry
 * the id. Configured targets and enrollments share one limit (`limit`, MAX_DISCOVERY_TARGETS):
 * - an enrollment of a repository a configured target follows (the id the target last resolved
 *   to) is counted once, as the configured target, and the configured branches are followed;
 * - the enrollments that do not fit beside the configured targets (only possible when the
 *   configuration grew, or a configured name now names another repository) are left out, newest
 *   decision first, with a warning each pass and `over_limit` in the status.
 * A configured target's coverage is the id its latest successful listing resolved its name to;
 * a successful listing that does not list the name exactly once clears it (F103), so an enrolled
 * repository renamed away from a configured name is counted, and followed, as an enrollment.
 * Coverage is `resolved` once every configured target's latest listing succeeded.
 *
 * Each pass, after the configured targets, repositories created through LoreHub with no
 * enrollment decision yet (before migration 7, while discovery was off, or deferred because the
 * coverage was not resolved when there was no room, F104) are decided: enrolled while there is
 * room, `not_enrolled` only once the coverage is resolved.
 *
 * A failure (Lore unavailable, a timeout, a missing branch) changes no checkpoint: the next pass
 * starts from the same place. Passes never overlap; stop() waits for the running one.
 */
import { BrowseError, MAX_HISTORY_LIMIT } from "@lorehub/lore-client";
import type { JobKey } from "@lorehub/jobs";
import { enrollmentKey, type CheckpointRef, type DiscoveryCapacity, type DiscoveryCheckpoint, type DiscoveryEnrollment, type DiscoveryUsage, type RepositoryKey } from "@lorehub/jobs-sqlite";
import { PROCESSOR_VERSION } from "@lorehub/report-store";
import type { AutomaticReports, RevisionSummary } from "@lorehub/api-types";
import { MAX_DISCOVERY_TARGETS, type DiscoveryConfig, type DiscoveryTarget } from "../config.ts";
import type { RepositoryBrowser } from "../server.ts";
import type { Log } from "./processing.ts";


export interface DiscoveryStore {
  discoveryCheckpoint(at: CheckpointRef): DiscoveryCheckpoint | null;
  recordDiscovery(input: { keys: readonly JobKey[]; repositoryName: string; checkpoint: CheckpointRef & { revision: string } }): Array<{ created: boolean }>;
  discoveryEnrollment(repository: RepositoryKey): DiscoveryEnrollment | null;
  discoveryEnrollments(filter?: { state?: DiscoveryEnrollment["state"] }): DiscoveryEnrollment[];
  discoveryUsage(capacity: DiscoveryCapacity): DiscoveryUsage;
  enrollBacklog(capacity: DiscoveryCapacity, allSince?: number): DiscoveryEnrollment[];
  provisioningIntent(repositoryId: string): { server: string; state: string } | null;
}

export interface DiscoveryOptions {
  config: DiscoveryConfig;
  browser: Pick<RepositoryBrowser, "repositories" | "repository" | "resolveBranch" | "history">;
  store: DiscoveryStore;
  serverKeyOf(serverId: string): string | undefined;
  /** The configured server id of a server key (enrollments name servers by key). */
  serverIdOf(serverKey: string): string | undefined;
  /** Called after a pass enqueued at least one new job (wakes waiting runners). */
  notifyClaimable(): void;
  log: Log;
  /** Wall-clock time for status (default Date.now). */
  now?: () => number;
  /** The shared target limit (default MAX_DISCOVERY_TARGETS; tests use less). */
  limit?: number;
}

/**
 * - `current`: every revision up to the head has a job.
 * - `behind`: new revisions wait for later passes (`waiting`), because of revisionsPerPass.
 * - `stalled`: the checkpoint was not found within historyLimit revisions; nothing is enqueued.
 * - `failed`: this pass could not check the branch (`code`); the next pass tries again.
 * - `empty`: an enrolled repository's default branch has no revision yet (a new repository).
 */
export type BranchState = "current" | "behind" | "stalled" | "failed" | "empty";

export interface BranchStatus {
  /** The branch's name; for an enrolled repository, its default branch (null before the first check). */
  branch: string | null;
  state: BranchState | null;
  /** A BrowseError code, `identity_changed`, `unknown_server` or `internal_error` when failed. */
  code: string | null;
  repositoryId: string | null;
  head: string | null;
  checkpoint: string | null;
  /** New revisions found but not yet enqueued. */
  waiting: number;
  /** Jobs created for this branch since the API started. */
  enqueued: number;
  checkedAt: number | null;
}

export interface TargetStatus {
  /** `configuration`: a configured target; `enrollment`: an enrolled repository. */
  source: "configuration" | "enrollment";
  /** The configured server id (an enrollment on a server no longer configured: its server key). */
  server: string;
  /** The configured name; for an enrollment, the name last listed (or recorded when it was decided). */
  repository: string | null;
  /** The configured target's id as last resolved; the enrollment's id. */
  repositoryId: string | null;
  /** Enrollments only, why the last pass left it out: a configured target follows it, or it is over the limit. */
  skipped: "configured" | "over_limit" | null;
  branches: BranchStatus[];
}

export interface DiscoveryStatus {
  intervalMs: number;
  revisionsPerPass: number;
  historyLimit: number;
  running: boolean;
  passes: number;
  lastPassStartedAt: number | null;
  lastPassEndedAt: number | null;
  /**
   * The shared target limit and how it is used (`overLimit`: enrollments the last pass left out;
   * `resolved`: every configured target's coverage is known, so no-room decisions are made).
   */
  capacity: DiscoveryUsage & { overLimit: number; resolved: boolean };
  targets: TargetStatus[];
}

/** The repository's answers no longer carry the id this pass started with. */
class IdentityChanged extends Error {}

/** Where browser calls go: a configured server id and the repository's current name. */
interface Where { server: string; repository: string }

interface Enrolled { name: string | null; skipped: TargetStatus["skipped"]; status: BranchStatus }

const blank = (branch: string | null): BranchStatus => ({
  branch, state: null, code: null, repositoryId: null, head: null, checkpoint: null, waiting: 0, enqueued: 0, checkedAt: null,
});

export class Discovery {
  readonly #o: DiscoveryOptions;
  readonly #now: () => number;
  readonly #limit: number;
  /** Per configured target: its branches, the id its name last resolved to (its coverage), and whether its latest listing succeeded. */
  readonly #configured: Map<DiscoveryTarget, { statuses: Map<string, BranchStatus>; repositoryId: string | null; listed: boolean }>;
  /** When this Discovery was made: a deferred creation completed since then is enrolled with all its revisions. */
  readonly #since: number;
  /** The undecided count last logged (the backlog's deferral is logged when it changes). */
  #deferredLogged = 0;
  /** Enrolled repositories by enrollmentKey, as of the last pass. */
  #enrolled = new Map<string, Enrolled>();
  #timer: NodeJS.Timeout | null = null;
  #pass: Promise<void> | null = null;
  #stopped = false;
  #passes = 0;
  #lastStarted: number | null = null;
  #lastEnded: number | null = null;

  constructor(options: DiscoveryOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#limit = options.limit ?? MAX_DISCOVERY_TARGETS;
    this.#configured = new Map(options.config.targets.map(t => [t, { statuses: new Map(t.branches.map(b => [b, blank(b)])), repositoryId: null, listed: false }]));
    this.#since = this.#now();
  }

  /**
   * Runs a pass now and one `intervalMs` after each pass ends, until stop(). Never blocks: the
   * backlog (repositories created through LoreHub with no enrollment decision) is decided by the
   * passes, after the configured targets have resolved their coverage.
   */
  start(): void {
    this.#schedule(0);
  }

  /** No new pass starts; waits for a running one (its Lore calls have the browser's deadlines). */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#pass;
  }

  /** One pass now (or the running one). Never throws: failures go to the status and the log. */
  runPass(): Promise<void> {
    this.#pass ??= this.#runPass().finally(() => { this.#pass = null; });
    return this.#pass;
  }

  /**
   * The shared target limit as it stands: the configured targets, and the repositories they
   * follow (the ids they last resolved to; one not resolved yet earns no credit).
   */
  capacity(): DiscoveryCapacity {
    const covered = new Set<string>();
    let resolved = true;
    for (const [target, state] of this.#configured) {
      const key = this.#o.serverKeyOf(target.server);
      if (key && state.repositoryId) covered.add(enrollmentKey(key, state.repositoryId));
      if (key && !state.listed) resolved = false;
    }
    return { limit: this.#limit, configured: this.#o.config.targets.length, covered, resolved };
  }

  /** Whether a configured target follows this repository (as last resolved). */
  followedByConfiguration(server: string, repositoryId: string): boolean {
    return this.capacity().covered.has(enrollmentKey(server, repositoryId));
  }

  /** What the owner is told of a repository's automatic reports (server key, repository id). */
  automaticReports(server: string, repositoryId: string): AutomaticReports {
    if (this.followedByConfiguration(server, repositoryId)) return "on";
    const e = this.#o.store.discoveryEnrollment({ server, repositoryId });
    if (!e) {
      // Created through LoreHub and not decided yet (deferred, F104): a coming pass decides it.
      const intent = this.#o.store.provisioningIntent(repositoryId);
      return intent?.server === server && intent.state === "complete" ? "pending" : "unavailable";
    }
    if (e.state === "unenrolled") return "turned_off";
    if (e.state === "not_enrolled") return "at_limit";
    return this.#enrolled.get(enrollmentKey(server, repositoryId))?.skipped === "over_limit" ? "at_limit" : "on";
  }

  status(): DiscoveryStatus {
    const c = this.#o.config;
    const capacity = this.capacity();
    const enrolled = this.#o.store.discoveryEnrollments({ state: "enrolled" });
    return {
      intervalMs: c.intervalMs, revisionsPerPass: c.revisionsPerPass, historyLimit: c.historyLimit,
      running: this.#pass !== null, passes: this.#passes, lastPassStartedAt: this.#lastStarted, lastPassEndedAt: this.#lastEnded,
      capacity: { ...this.#o.store.discoveryUsage(capacity), overLimit: [...this.#enrolled.values()].filter(e => e.skipped === "over_limit").length, resolved: capacity.resolved },
      targets: [
        ...c.targets.map((t): TargetStatus => {
          const state = this.#configured.get(t)!;
          return { source: "configuration", server: t.server, repository: t.repository, repositoryId: state.repositoryId, skipped: null, branches: [...state.statuses.values()].map(b => ({ ...b })) };
        }),
        // From the store: an enrollment made since the last pass is listed before its first check.
        ...enrolled.map((e): TargetStatus => {
          const seen = this.#enrolled.get(enrollmentKey(e.server, e.repositoryId));
          return {
            source: "enrollment", server: this.#o.serverIdOf(e.server) ?? e.server, repository: seen?.name ?? e.repositoryName, repositoryId: e.repositoryId,
            skipped: capacity.covered.has(enrollmentKey(e.server, e.repositoryId)) ? "configured" : seen?.skipped ?? null, branches: [{ ...(seen?.status ?? blank(null)) }],
          };
        }),
      ],
    };
  }

  #schedule(ms: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.runPass().then(() => this.#schedule(this.#o.config.intervalMs));
    }, ms);
    this.#timer.unref();
  }

  async #runPass(): Promise<void> {
    this.#lastStarted = this.#now();
    for (const target of this.#o.config.targets) {
      if (this.#stopped) break;
      try {
        await this.#target(target);
      } catch (e) { // #target handles its own failures; this only keeps the schedule alive
        this.#o.log("error", { server: target.server, repository: target.repository, error: e instanceof Error ? e.message : String(e) }, "discovery: unexpected error");
      }
    }
    try {
      if (!this.#stopped) this.#backlog();
      if (!this.#stopped) await this.#enrollments();
    } catch (e) {
      this.#o.log("error", { error: e instanceof Error ? e.message : String(e) }, "discovery: unexpected error in the enrolled repositories");
    }
    this.#passes++;
    this.#lastEnded = this.#now();
  }

  /** Decides the repositories created through LoreHub that have no enrollment decision (F104: after the configured targets were listed). */
  #backlog(): void {
    const capacity = this.capacity();
    const decided = this.#o.store.enrollBacklog(capacity, this.#since);
    if (decided.length > 0) {
      const left = decided.filter(e => e.state === "not_enrolled");
      this.#o.log(left.length > 0 ? "warn" : "info", { enrolled: decided.length - left.length, notEnrolled: left.map(e => ({ server: e.server, repositoryId: e.repositoryId, name: e.repositoryName })) },
        left.length > 0
          ? "discovery: decided repositories created through LoreHub that had no enrollment decision; some are not enrolled: the shared target limit is reached (lorehub-admin discovery enroll)"
          : "discovery: enrolled repositories created through LoreHub that had no enrollment decision");
    }
    const undecided = this.#o.store.discoveryUsage(capacity).undecided;
    if (undecided > 0 && undecided !== this.#deferredLogged) {
      this.#o.log("info", { undecided }, "discovery: repositories created through LoreHub wait for an enrollment decision until every configured target has been listed (the shared limit has no room for them without that)");
    }
    this.#deferredLogged = undecided;
  }

  async #target(target: DiscoveryTarget): Promise<void> {
    const { browser, log } = this.#o;
    const state = this.#configured.get(target)!;
    const statuses = state.statuses;
    const fail = (code: string, branches: Iterable<BranchStatus>) => {
      for (const s of branches) Object.assign(s, { state: "failed", code, checkedAt: this.#now() });
    };
    const server = this.#o.serverKeyOf(target.server);
    if (!server) return fail("unknown_server", statuses.values()); // unreachable: the configuration names configured servers
    let repositoryId: string;
    try {
      const named = (await browser.repositories(target.server)).filter(r => r.name === target.repository);
      // An authoritative answer: the coverage is what it says from now on (F103: a name that no
      // longer lists exactly once follows no repository, so it covers none).
      state.listed = true;
      state.repositoryId = named.length === 1 ? named[0]!.id : null;
      if (named.length !== 1) {
        fail(named.length === 0 ? "repository_not_found" : "lore_error", statuses.values());
        log("warn", { server: target.server, repository: target.repository, found: named.length }, "discovery: the repository is not listed exactly once");
        return;
      }
      repositoryId = named[0]!.id;
    } catch (e) {
      // Not known now: the last coverage is kept, and no-room decisions wait (F104).
      state.listed = false;
      fail(this.#codeOf(e, target), statuses.values());
      return;
    }

    const entries = [...statuses];
    for (const [i, [name, status]] of entries.entries()) {
      if (this.#stopped) return;
      try {
        await this.#branch(target, server, repositoryId, name, status, "head");
      } catch (e) {
        const code = this.#codeOf(e, target, name);
        // A problem of this branch only: go on with the others. Anything else (Lore down, a
        // timeout, the repository replaced): the rest wait for the next pass too.
        const branchOnly = code === "branch_not_found" || code === "branch_empty" || code === "revision_not_found";
        fail(code, branchOnly ? [status] : entries.slice(i).map(([, s]) => s));
        if (!branchOnly) return;
      }
    }
  }

  /** The enrolled repositories, within the shared limit, after the configured targets. */
  async #enrollments(): Promise<void> {
    const capacity = this.capacity();
    const room = capacity.limit - capacity.configured;
    const next = new Map<string, Enrolled>();
    const run: Array<[DiscoveryEnrollment, Enrolled]> = [];
    let used = 0;
    for (const e of this.#o.store.discoveryEnrollments({ state: "enrolled" })) { // oldest decision first
      const key = enrollmentKey(e.server, e.repositoryId);
      const entry = this.#enrolled.get(key) ?? { name: e.repositoryName, skipped: null, status: blank(null) };
      next.set(key, entry);
      if (capacity.covered.has(key)) {
        entry.skipped = "configured"; // counted once, as the configured target, whose branches are followed
      } else if (used >= room) {
        entry.skipped = "over_limit";
        this.#o.log("warn", { server: e.server, repositoryId: e.repositoryId, name: entry.name, limit: capacity.limit, configured: capacity.configured },
          "discovery: an enrolled repository is left out: the configured targets and enrollments exceed the shared target limit (unenroll some, or configure fewer targets)");
      } else {
        used++;
        entry.skipped = null;
        run.push([e, entry]);
      }
    }
    this.#enrolled = next;
    for (const [e, entry] of run) {
      if (this.#stopped) return;
      await this.#enrolledRepository(e, entry);
    }
  }

  async #enrolledRepository(e: DiscoveryEnrollment, entry: Enrolled): Promise<void> {
    const status = entry.status;
    const fail = (code: string) => Object.assign(status, { state: "failed", code, checkedAt: this.#now() });
    const serverId = this.#o.serverIdOf(e.server);
    if (serverId === undefined) {
      fail("unknown_server");
      this.#o.log("warn", { server: e.server, repositoryId: e.repositoryId },
        "discovery: an enrolled repository's server is no longer configured; it still takes a slot (lorehub-admin discovery unenroll <server key> --repository-id <id>)");
      return;
    }
    // Unenrolled since this pass read the enrollments: left out from now on.
    if (this.#o.store.discoveryEnrollment(e)?.state !== "enrolled") {
      this.#enrolled.delete(enrollmentKey(e.server, e.repositoryId));
      return;
    }
    let where: Where = { server: serverId, repository: entry.name ?? e.repositoryId };
    try {
      const listed = (await this.#o.browser.repositories(serverId)).filter(r => r.id === e.repositoryId);
      if (listed.length !== 1) {
        fail("repository_not_found");
        this.#o.log("warn", { server: serverId, repositoryId: e.repositoryId, name: entry.name },
          "discovery: an enrolled repository's id is not listed (deleted?); it is tried again each pass until it is unenrolled");
        return;
      }
      entry.name = listed[0]!.name;
      where = { server: serverId, repository: entry.name };
      const info = await this.#o.browser.repository(serverId, entry.name);
      if (info.id !== e.repositoryId) throw new IdentityChanged();
      status.branch = info.defaultBranch;
      await this.#branch(where, e.server, e.repositoryId, info.defaultBranch, status, e.firstSight);
    } catch (err) {
      if (err instanceof BrowseError && err.code === "branch_empty") {
        // A new repository before its first push: nothing to do, and nothing to warn about.
        Object.assign(status, { state: "empty", code: null, repositoryId: e.repositoryId, head: null, waiting: 0, checkedAt: this.#now() });
        return;
      }
      fail(this.#codeOf(err, where, status.branch ?? undefined));
    }
  }

  async #branch(where: Where, server: string, repositoryId: string, configured: string, status: BranchStatus, firstSight: "head" | "all"): Promise<void> {
    const { browser, store, config } = this.#o;
    const head = await browser.resolveBranch(where.server, where.repository, configured);
    if (head.repositoryId !== repositoryId) throw new IdentityChanged();
    const ref: CheckpointRef = { server, repositoryId, branch: head.branch };
    const checkpoint = store.discoveryCheckpoint(ref)?.revision ?? null;
    Object.assign(status, { repositoryId, head: head.revision, checkpoint, code: null, checkedAt: this.#now() });

    if (checkpoint === head.revision) {
      Object.assign(status, { state: "current", waiting: 0 });
      return;
    }

    let fresh: RevisionSummary[]; // newest first
    if (checkpoint === null && firstSight === "head") {
      fresh = (await this.#history(where, repositoryId, head.revision, null, 1)).revisions.slice(0, 1);
    } else {
      // First sight of a repository enrolled when LoreHub created it (empty then): every revision
      // is new, read back to the start of the history (a checkpoint of null is never found).
      const walk = await this.#walk(where, repositoryId, head.revision, checkpoint);
      if (walk.kind === "limit" && checkpoint !== null) {
        Object.assign(status, { state: "stalled", waiting: 0 });
        this.#o.log("warn", { server: where.server, repository: where.repository, branch: head.branch, checkpoint, head: head.revision, historyLimit: config.historyLimit },
          "discovery: the branch's checkpoint is not within historyLimit revisions of its head; nothing is enqueued for it until processing.discovery.historyLimit is raised");
        return;
      }
      if (walk.kind === "limit") {
        this.#o.log("warn", { server: where.server, repository: where.repository, branch: head.branch, head: head.revision, historyLimit: config.historyLimit },
          "discovery: the branch has more than historyLimit revisions on first sight; only its head is enqueued");
        fresh = walk.revisions.slice(0, 1);
      } else if (walk.kind === "root" && checkpoint !== null) {
        this.#o.log("warn", { server: where.server, repository: where.repository, branch: head.branch, checkpoint, head: head.revision },
          "discovery: the branch's history no longer contains its checkpoint (recreated or reset); continuing from its current head without backfill");
        fresh = walk.revisions.slice(0, 1);
      } else {
        fresh = walk.revisions;
      }
    }
    if (fresh.length === 0) throw new BrowseError("revision_not_found", "the branch head has no history"); // unreachable: history includes its start

    const batch = fresh.slice().reverse().slice(0, config.revisionsPerPass); // oldest first
    const keys: JobKey[] = batch.map(r => ({
      server, repositoryId, revision: r.revision,
      baseline: r.parents[0] ? `first-parent:${r.parents[0]}` : "root", processorVersion: PROCESSOR_VERSION,
    }));
    const results = store.recordDiscovery({ keys, repositoryName: where.repository, checkpoint: { ...ref, revision: batch.at(-1)!.revision } });
    const created = results.filter(r => r.created).length;
    const waiting = fresh.length - batch.length;
    Object.assign(status, { state: waiting > 0 ? "behind" : "current", waiting, checkpoint: batch.at(-1)!.revision, enqueued: status.enqueued + created });
    if (created > 0) {
      this.#o.notifyClaimable();
      this.#o.log("info", { server: where.server, repository: where.repository, branch: head.branch, created, found: batch.length, waiting },
        "discovery: enqueued report jobs for new revisions");
    }
  }

  /**
   * Reads history back from `head` until `checkpoint` (null: never found): the revisions before
   * it, newest first (`found`); all of them when the history ends without it (`root`); or
   * `limit` after historyLimit revisions (with those read).
   */
  async #walk(where: Where, repositoryId: string, head: string, checkpoint: string | null):
    Promise<{ kind: "found" | "root" | "limit"; revisions: RevisionSummary[] }> {
    const seen: RevisionSummary[] = [];
    let cursor: string | null = null;
    for (;;) {
      const room = this.#o.config.historyLimit - seen.length;
      const page = await this.#history(where, repositoryId, head, cursor, Math.min(MAX_HISTORY_LIMIT, room));
      for (const r of page.revisions) {
        if (r.revision === checkpoint) return { kind: "found", revisions: seen };
        seen.push(r);
      }
      if (page.nextCursor === null) return { kind: "root", revisions: seen };
      if (seen.length >= this.#o.config.historyLimit) return { kind: "limit", revisions: seen };
      cursor = page.nextCursor;
    }
  }

  async #history(where: Where, repositoryId: string, head: string, cursor: string | null, limit: number) {
    const page = await this.#o.browser.history(where.server, where.repository, head, { cursor, limit });
    if (page.repositoryId !== repositoryId) throw new IdentityChanged();
    return page;
  }

  #codeOf(e: unknown, target: Where, branch?: string): string {
    const where = { server: target.server, repository: target.repository, ...(branch !== undefined && { branch }) };
    if (e instanceof IdentityChanged) {
      this.#o.log("warn", where, "discovery: the repository changed under its name during the pass; trying again next pass");
      return "identity_changed";
    }
    if (e instanceof BrowseError) {
      this.#o.log("warn", { ...where, code: e.code }, `discovery: ${e.message}`);
      return e.code;
    }
    this.#o.log("error", { ...where, error: e instanceof Error ? e.message : String(e) }, "discovery: unexpected error");
    return "internal_error";
  }
}
