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
 * A failure (Lore unavailable, a timeout, a missing branch) changes no checkpoint: the next pass
 * starts from the same place. Passes never overlap; stop() waits for the running one.
 */
import { BrowseError, MAX_HISTORY_LIMIT } from "@lorehub/lore-client";
import type { JobKey } from "@lorehub/jobs";
import type { CheckpointRef, DiscoveryCheckpoint } from "@lorehub/jobs-sqlite";
import { PROCESSOR_VERSION } from "@lorehub/report-store";
import type { RevisionSummary } from "@lorehub/api-types";
import type { DiscoveryConfig, DiscoveryTarget } from "../config.ts";
import type { RepositoryBrowser } from "../server.ts";
import type { Log } from "./processing.ts";


export interface DiscoveryStore {
  discoveryCheckpoint(at: CheckpointRef): DiscoveryCheckpoint | null;
  recordDiscovery(input: { keys: readonly JobKey[]; repositoryName: string; checkpoint: CheckpointRef & { revision: string } }): Array<{ created: boolean }>;
}

export interface DiscoveryOptions {
  config: DiscoveryConfig;
  browser: Pick<RepositoryBrowser, "repositories" | "resolveBranch" | "history">;
  store: DiscoveryStore;
  serverKeyOf(serverId: string): string | undefined;
  /** Called after a pass enqueued at least one new job (wakes waiting runners). */
  notifyClaimable(): void;
  log: Log;
  /** Wall-clock time for status (default Date.now). */
  now?: () => number;
}

/**
 * - `current`: every revision up to the head has a job.
 * - `behind`: new revisions wait for later passes (`waiting`), because of revisionsPerPass.
 * - `stalled`: the checkpoint was not found within historyLimit revisions; nothing is enqueued.
 * - `failed`: this pass could not check the branch (`code`); the next pass tries again.
 */
export type BranchState = "current" | "behind" | "stalled" | "failed";

export interface BranchStatus {
  branch: string;
  state: BranchState | null;
  /** A BrowseError code, `identity_changed` or `internal_error` when failed. */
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

export interface DiscoveryStatus {
  intervalMs: number;
  revisionsPerPass: number;
  historyLimit: number;
  running: boolean;
  passes: number;
  lastPassStartedAt: number | null;
  lastPassEndedAt: number | null;
  targets: Array<{ server: string; repository: string; branches: BranchStatus[] }>;
}

/** The repository's answers no longer carry the id this pass started with. */
class IdentityChanged extends Error {}

export class Discovery {
  readonly #o: DiscoveryOptions;
  readonly #now: () => number;
  readonly #status: Map<DiscoveryTarget, Map<string, BranchStatus>>;
  #timer: NodeJS.Timeout | null = null;
  #pass: Promise<void> | null = null;
  #stopped = false;
  #passes = 0;
  #lastStarted: number | null = null;
  #lastEnded: number | null = null;

  constructor(options: DiscoveryOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#status = new Map(options.config.targets.map(t => [t, new Map(t.branches.map(b => [b, {
      branch: b, state: null, code: null, repositoryId: null, head: null, checkpoint: null, waiting: 0, enqueued: 0, checkedAt: null,
    } satisfies BranchStatus]))]));
  }

  /** Runs a pass now, then one `intervalMs` after each pass ends, until stop(). */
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

  status(): DiscoveryStatus {
    const c = this.#o.config;
    return {
      intervalMs: c.intervalMs, revisionsPerPass: c.revisionsPerPass, historyLimit: c.historyLimit,
      running: this.#pass !== null, passes: this.#passes, lastPassStartedAt: this.#lastStarted, lastPassEndedAt: this.#lastEnded,
      targets: c.targets.map(t => ({ server: t.server, repository: t.repository, branches: [...this.#status.get(t)!.values()].map(b => ({ ...b })) })),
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
    this.#passes++;
    this.#lastEnded = this.#now();
  }

  async #target(target: DiscoveryTarget): Promise<void> {
    const { browser, log } = this.#o;
    const statuses = this.#status.get(target)!;
    const fail = (code: string, branches: Iterable<BranchStatus>) => {
      for (const s of branches) Object.assign(s, { state: "failed", code, checkedAt: this.#now() });
    };
    const server = this.#o.serverKeyOf(target.server);
    if (!server) return fail("unknown_server", statuses.values()); // unreachable: the configuration names configured servers
    let repositoryId: string;
    try {
      const named = (await browser.repositories(target.server)).filter(r => r.name === target.repository);
      if (named.length !== 1) {
        fail(named.length === 0 ? "repository_not_found" : "lore_error", statuses.values());
        log("warn", { server: target.server, repository: target.repository, found: named.length }, "discovery: the repository is not listed exactly once");
        return;
      }
      repositoryId = named[0]!.id;
    } catch (e) {
      fail(this.#codeOf(e, target), statuses.values());
      return;
    }

    const entries = [...statuses];
    for (const [i, [name, status]] of entries.entries()) {
      if (this.#stopped) return;
      try {
        await this.#branch(target, server, repositoryId, name, status);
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

  async #branch(target: DiscoveryTarget, server: string, repositoryId: string, configured: string, status: BranchStatus): Promise<void> {
    const { browser, store, config } = this.#o;
    const head = await browser.resolveBranch(target.server, target.repository, configured);
    if (head.repositoryId !== repositoryId) throw new IdentityChanged();
    const ref: CheckpointRef = { server, repositoryId, branch: head.branch };
    const checkpoint = store.discoveryCheckpoint(ref)?.revision ?? null;
    Object.assign(status, { repositoryId, head: head.revision, checkpoint, code: null, checkedAt: this.#now() });

    if (checkpoint === head.revision) {
      Object.assign(status, { state: "current", waiting: 0 });
      return;
    }

    let fresh: RevisionSummary[]; // newest first
    if (checkpoint === null) {
      fresh = (await this.#history(target, repositoryId, head.revision, null, 1)).revisions.slice(0, 1);
    } else {
      const walk = await this.#walk(target, repositoryId, head.revision, checkpoint);
      if (walk.kind === "limit") {
        Object.assign(status, { state: "stalled", waiting: 0 });
        this.#o.log("warn", { server: target.server, repository: target.repository, branch: head.branch, checkpoint, head: head.revision, historyLimit: config.historyLimit },
          "discovery: the branch's checkpoint is not within historyLimit revisions of its head; nothing is enqueued for it until processing.discovery.historyLimit is raised");
        return;
      }
      if (walk.kind === "root") {
        this.#o.log("warn", { server: target.server, repository: target.repository, branch: head.branch, checkpoint, head: head.revision },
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
    const results = store.recordDiscovery({ keys, repositoryName: target.repository, checkpoint: { ...ref, revision: batch.at(-1)!.revision } });
    const created = results.filter(r => r.created).length;
    const waiting = fresh.length - batch.length;
    Object.assign(status, { state: waiting > 0 ? "behind" : "current", waiting, checkpoint: batch.at(-1)!.revision, enqueued: status.enqueued + created });
    if (created > 0) {
      this.#o.notifyClaimable();
      this.#o.log("info", { server: target.server, repository: target.repository, branch: head.branch, created, found: batch.length, waiting },
        "discovery: enqueued report jobs for new revisions");
    }
  }

  /**
   * Reads history back from `head` until `checkpoint`: the revisions before it, newest first
   * (`found`); all of them when the history ends without it (`root`); or `limit` after
   * historyLimit revisions.
   */
  async #walk(target: DiscoveryTarget, repositoryId: string, head: string, checkpoint: string):
    Promise<{ kind: "found" | "root"; revisions: RevisionSummary[] } | { kind: "limit" }> {
    const seen: RevisionSummary[] = [];
    let cursor: string | null = null;
    for (;;) {
      const room = this.#o.config.historyLimit - seen.length;
      const page = await this.#history(target, repositoryId, head, cursor, Math.min(MAX_HISTORY_LIMIT, room));
      for (const r of page.revisions) {
        if (r.revision === checkpoint) return { kind: "found", revisions: seen };
        seen.push(r);
      }
      if (page.nextCursor === null) return { kind: "root", revisions: seen };
      if (seen.length >= this.#o.config.historyLimit) return { kind: "limit" };
      cursor = page.nextCursor;
    }
  }

  async #history(target: DiscoveryTarget, repositoryId: string, head: string, cursor: string | null, limit: number) {
    const page = await this.#o.browser.history(target.server, target.repository, head, { cursor, limit });
    if (page.repositoryId !== repositoryId) throw new IdentityChanged();
    return page;
  }

  #codeOf(e: unknown, target: DiscoveryTarget, branch?: string): string {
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
