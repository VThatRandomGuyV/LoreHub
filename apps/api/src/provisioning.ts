/**
 * Repository creation through LoreHub (self-service S2; docs/repository-provisioning.md,
 * docs/design/self-service-repositories.md sections 4.2–4.6).
 *
 * A request is admitted and reserved in one job store transaction (eligibility, limits, the name
 * within LoreHub, a random repository id), then driven by an attempt. Every attempt on an intent,
 * whoever starts it (the request, a recovery pass, `lorehub-admin provisioning retry`), goes
 * through one in-process registry keyed by the intent: while one is active, the others join it
 * (single flight). The admin listener is in this process, and one API process holds the data
 * directory, so no other lock is needed.
 *
 * One attempt, ID first (never by name alone):
 * 1. A fresh listing of the server. The intent's id listed (under any name) after a counted create
 *    completes it: in one transaction, conditional on the intent still being pending, the intent
 *    ends `complete` and the requester's owner grant on exactly that id is written. With no create
 *    counted, the listed repository can't be from LoreHub's call: `id_taken`. A counted create is
 *    not proof of provenance either (F100): completion relies on the id being LoreHub's random
 *    choice and never reused (docs/repository-provisioning.md, "What a counted create proves").
 *    The id absent and the name listed under another id: `name_taken`, and nothing is granted.
 *    The listing failed: the intent stays pending, with a backoff.
 * 2. The create budget (5 calls, 24 hours from the request): spent, `retries_exhausted`. Otherwise
 *    the call is counted (conditionally) before it is made.
 * 3. The create call, with the server's provisioning token, through the API's limiter. Its caller
 *    may time out; the attempt still waits until the native call has actually settled, and stays
 *    registered (blocking retry and abandonment) until then. Then a fresh listing, classified as
 *    in 1, plus: the id absent and Lore refused the call definitively: `invalid_name` or
 *    `refused`. Anything else (success unconfirmed, an unknown outcome): pending, with a backoff.
 *    A later create with the same id and name is idempotent in Lore, so a retry never makes a
 *    second repository.
 *
 * Recovery passes run every minute, after the listeners are up (startup never waits for Lore):
 * at most 10 due intents per pass, one at a time, never two passes at once. Intents of a server
 * no longer enabled for provisioning are left untouched (and can't be retried). stop() lets the
 * running pass and every active attempt settle, so the job store is never closed under one.
 *
 * Guarantees and their limits are in docs/repository-provisioning.md: in particular the 24-hour
 * budget is a create budget, not a promise that an intent ends within 24 hours (while Lore can't
 * be listed, an intent stays pending).
 */
import { ProvisioningError, type DiscoveryCapacity, type PrincipalRef, type ProvisioningFailure, type ProvisioningIntent, type ProvisioningLimits, type SqliteJobStore } from "@lorehub/jobs-sqlite";
import type { CreateCall, CreateOutcome, RepositorySpec } from "@lorehub/lore-client";
import type { Log } from "./processing/processing.ts";

/** What provisioning needs of the job store. */
export type ProvisioningStore = Pick<SqliteJobStore,
  | "reserveProvisioning" | "provisioningIntent" | "provisioningIntents" | "dueProvisioning" | "provisioningCounts"
  | "recordProvisioningCreate" | "deferProvisioning" | "completeProvisioning" | "failProvisioning" | "abandonProvisioning" | "discoveryEnrollment">;

/** What provisioning needs of Lore: lore-client's LoreBrowser, the create call bound to each server's provisioning token. */
export interface ProvisioningLore {
  /** A fresh repository listing (`repositoryList`, uncached), through the API's limiter. */
  list(serverId: string): Promise<ReadonlyArray<{ id: string; name: string }>>;
  /** One create call with that server's provisioning token. */
  create(serverId: string, spec: RepositorySpec): CreateCall;
}

export interface ProvisioningTiming {
  waitMs: number;
  maxCreates: number;
  budgetMs: number;
  passIntervalMs: number;
  passSize: number;
  backoffMs: readonly number[];
}

export const PROVISIONING_TIMING: Readonly<ProvisioningTiming> = Object.freeze({
  /** How long a browser request waits for its attempt before answering 202. */
  waitMs: 10_000,
  /** Native create calls per intent. */
  maxCreates: 5,
  /** After this long from the request, no new create call is made. */
  budgetMs: 24 * 3_600_000,
  /** Pause between recovery passes. */
  passIntervalMs: 60_000,
  /** Due intents one pass drives, one at a time. */
  passSize: 10,
  /** Backoff after an unconfirmed attempt, by the number of create calls made (1, 2, 5, 15, then 30 minutes). */
  backoffMs: Object.freeze([60_000, 120_000, 300_000, 900_000, 1_800_000]),
});

/**
 * LoreHub's repository name rule (design section 7; stricter than Lore's): one segment of ASCII
 * letters, digits, `.`, `_` and `-`, starting with a letter or digit, at most 100 characters, and
 * not 32 hexadecimal characters (Lore refuses a name that reads as a repository id).
 */
export function validRepositoryName(name: unknown): name is string {
  return typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) && !/^[0-9A-Fa-f]{32}$/.test(name);
}

export const MAX_DESCRIPTION_LENGTH = 1000;

/**
 * F101: the credentials themselves must be separate, not only their files. Refuses a provisioning
 * token equal to the browsing token (`loreAccessTokenFile`), and one token used by two enabled
 * servers, whatever files hold them. The message names configuration keys and server ids only,
 * never token material.
 */
export function checkCredentialSeparation(browsing: string | null, provisioning: ReadonlyMap<string, string>): void {
  const seen = new Map<string, string>();
  for (const [id, token] of provisioning) {
    if (browsing !== null && token === browsing) {
      throw new Error(`provisioning.servers.${id}.loreAccessTokenFile holds the same token as loreAccessTokenFile: mint a separate provisioning token (docs/repository-provisioning.md)`);
    }
    const other = seen.get(token);
    if (other !== undefined) {
      throw new Error(`provisioning.servers.${other} and provisioning.servers.${id} hold the same token: each enabled server needs its own provisioning token (docs/repository-provisioning.md)`);
    }
    seen.set(token, id);
  }
}

/**
 * A provisioning request or admin operation refused; nothing was written. `not_creator`,
 * `name_pending`, `quota_exceeded` (with `retryAfterMs` for the hourly rate) come from the
 * reservation; `stopped`: the API is shutting down; `not_found`; `not_pending`: the intent has
 * ended; `disabled`: its server is not enabled for provisioning; `active`: a native call for it is
 * in flight.
 */
export class ProvisioningRefused extends Error {
  readonly code: ProvisioningError["code"] | "stopped" | "not_found" | "not_pending" | "disabled" | "active";
  readonly retryAfterMs: number | null;
  constructor(code: ProvisioningRefused["code"], message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = "ProvisioningRefused";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface ProvisionerOptions {
  /** The job store (opened after the listeners are built, before anything listens). */
  store: () => ProvisioningStore;
  lore: ProvisioningLore;
  /** Server id to server key, for every configured server (an intent names its server by key). */
  serverKeys: ReadonlyMap<string, string>;
  /** The server ids enabled for provisioning (configuration `provisioning.servers`). */
  enabled: ReadonlySet<string>;
  limits: ProvisioningLimits;
  log: Log;
  /** The job store's clock (requests are timed by it). */
  now: () => number;
  timing?: Partial<ProvisioningTiming>;
  /**
   * Self-service S3: automatic discovery's shared target limit as it stands, when discovery is
   * configured (null or absent: off, and a completed repository is left undecided until it is on).
   * A completion decides the repository's enrollment in its own transaction.
   */
  discovery?: (() => DiscoveryCapacity | null) | null;
}

export interface ProvisioningStatus {
  enabledServers: string[];
  counts: Record<ProvisioningIntent["state"], number>;
  /** Intents with an attempt in flight (its native call may outlive its caller). */
  active: string[];
  /** Pending intents of servers not enabled now: left untouched until enabled again or abandoned. */
  pendingOnDisabledServers: number;
  passes: number;
  lastPassStartedAt: number | null;
  lastPassEndedAt: number | null;
}

export class Provisioner {
  readonly #o: ProvisionerOptions;
  readonly #t: ProvisioningTiming;
  readonly #byKey: Map<string, string>;
  readonly #active = new Map<string, Promise<void>>();
  #timer: NodeJS.Timeout | null = null;
  #pass: Promise<void> | null = null;
  #stopped = false;
  #passes = 0;
  #lastStarted: number | null = null;
  #lastEnded: number | null = null;

  constructor(options: ProvisionerOptions) {
    this.#o = options;
    this.#t = { ...PROVISIONING_TIMING, ...options.timing };
    this.#byKey = new Map([...options.serverKeys].map(([id, key]) => [key, id]));
  }

  get #store(): ProvisioningStore {
    return this.#o.store();
  }

  /** Whether server `serverId` is enabled for provisioning. */
  enabled(serverId: string): boolean {
    return this.#o.enabled.has(serverId);
  }

  /** The configured server id of a server key (null: not configured now). */
  serverIdOf(key: string): string | null {
    return this.#byKey.get(key) ?? null;
  }

  /** Whether an attempt on this intent is in flight. */
  isActive(repositoryId: string): boolean {
    return this.#active.has(repositoryId);
  }

  /** Recovery passes: the first at once (in the background), then one `passIntervalMs` after each ends. Never blocks. */
  start(): void {
    const pending = this.#store.provisioningIntents({ state: "pending", limit: 10_000 });
    const untouched = pending.filter(i => !this.#enabledKey(i.server)).length;
    if (pending.length > 0) {
      this.#o.log("info", { pending: pending.length, onDisabledServers: untouched }, "provisioning: pending repository creations will be reconciled with Lore in the background");
    }
    this.#schedule(0);
  }

  /** No new pass or attempt starts; waits for the running pass and for every active attempt, native calls included, to settle. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#pass;
    await Promise.allSettled([...this.#active.values()]);
  }

  /**
   * A browser request (design section 4.2): reserves the intent (throws ProvisioningRefused, with
   * nothing written, when refused), starts its attempt and waits for it at most `waitMs`. The
   * attempt goes on without the request. Returns the intent as it is then.
   */
  async request(principal: PrincipalRef, serverId: string, name: string, description: string): Promise<ProvisioningIntent> {
    const server = this.#enabledServer(serverId);
    if (server === null) throw new ProvisioningRefused("not_creator", "you may not create repositories on this server");
    if (this.#stopped) throw new ProvisioningRefused("stopped", "LoreHub is shutting down; try again shortly");
    let intent: ProvisioningIntent;
    try {
      intent = this.#store.reserveProvisioning({ principal, server, name, description, limits: this.#o.limits });
    } catch (e) {
      if (e instanceof ProvisioningError) throw new ProvisioningRefused(e.code, e.message, e.retryAfterMs);
      throw e;
    }
    this.#o.log("info", { repositoryId: intent.repositoryId, server, name, requester: ref(principal) }, "provisioning: admitted a repository creation");
    await this.#wait(this.#drive(intent.repositoryId));
    return this.#store.provisioningIntent(intent.repositoryId)!;
  }

  /**
   * `lorehub-admin provisioning retry`: only a pending intent of an enabled server; clears its
   * backoff and drives it (joining an active attempt), waiting at most `waitMs`. A terminal intent
   * is never reopened.
   */
  async retry(repositoryId: string): Promise<ProvisioningIntent> {
    const intent = this.#store.provisioningIntent(repositoryId);
    if (!intent) throw new ProvisioningRefused("not_found", "no such provisioning intent");
    if (intent.state !== "pending") throw new ProvisioningRefused("not_pending", `the intent has ended (${intent.state}); a terminal intent is never reopened: ask again for a new one`);
    if (!this.#enabledKey(intent.server)) throw new ProvisioningRefused("disabled", "its server is not enabled for provisioning: enable it in the configuration, or abandon the intent");
    if (this.#stopped) throw new ProvisioningRefused("stopped", "LoreHub is shutting down; try again shortly");
    this.#store.deferProvisioning(repositoryId, 0);
    this.#o.log("info", { repositoryId }, "provisioning: the administrator retried an intent");
    await this.#wait(this.#drive(repositoryId));
    return this.#store.provisioningIntent(repositoryId)!;
  }

  /**
   * `lorehub-admin provisioning abandon`: only a pending intent without an active attempt (a native
   * call may be in flight: try again once it has settled). Releases the name and the quota in
   * LoreHub. A repository Lore created anyway is then an ordinary unassigned one.
   */
  abandon(repositoryId: string): ProvisioningIntent {
    const intent = this.#store.provisioningIntent(repositoryId);
    if (!intent) throw new ProvisioningRefused("not_found", "no such provisioning intent");
    if (this.#active.has(repositoryId)) throw new ProvisioningRefused("active", "an attempt is in flight (its Lore call may still be running); try again once it has settled");
    if (!this.#store.abandonProvisioning(repositoryId)) throw new ProvisioningRefused("not_pending", `the intent has ended (${this.#store.provisioningIntent(repositoryId)!.state})`);
    this.#o.log("info", { repositoryId, server: intent.server, name: intent.name, requester: ref(intent.requester) }, "provisioning: the administrator abandoned an intent");
    return this.#store.provisioningIntent(repositoryId)!;
  }

  /** `principal`'s own intents, newest first (the browser's list). */
  intentsOf(principal: PrincipalRef, limit: number): ProvisioningIntent[] {
    return this.#store.provisioningIntents({ requester: principal, limit });
  }

  /** One of `principal`'s own intents; null for anyone else's (answered like a missing one). */
  intentOf(principal: PrincipalRef, repositoryId: string): ProvisioningIntent | null {
    const intent = this.#store.provisioningIntent(repositoryId);
    return intent && intent.requester.issuer === principal.issuer && intent.requester.subject === principal.subject ? intent : null;
  }

  /** One recovery pass now (or the running one). Never throws. */
  runPass(): Promise<void> {
    this.#pass ??= this.#runPass().finally(() => { this.#pass = null; });
    return this.#pass;
  }

  status(): ProvisioningStatus {
    const pending = this.#store.provisioningIntents({ state: "pending", limit: 10_000 });
    return {
      enabledServers: [...this.#o.enabled],
      counts: this.#store.provisioningCounts(),
      active: [...this.#active.keys()],
      pendingOnDisabledServers: pending.filter(i => !this.#enabledKey(i.server)).length,
      passes: this.#passes, lastPassStartedAt: this.#lastStarted, lastPassEndedAt: this.#lastEnded,
    };
  }

  // ------------------------------------------------------------ internals

  #enabledServer(serverId: string): string | null {
    return this.#o.enabled.has(serverId) ? this.#o.serverKeys.get(serverId) ?? null : null;
  }

  #enabledKey(key: string): boolean {
    const id = this.#byKey.get(key);
    return id !== undefined && this.#o.enabled.has(id);
  }

  async #wait(attempt: Promise<void>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([attempt, new Promise<void>(resolve => { timer = setTimeout(resolve, this.#t.waitMs); })]);
    clearTimeout(timer);
  }

  #schedule(ms: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.runPass().then(() => this.#schedule(this.#t.passIntervalMs));
    }, ms);
    this.#timer.unref();
  }

  async #runPass(): Promise<void> {
    this.#passes++;
    this.#lastStarted = this.#o.now();
    try {
      const keys = [...this.#o.enabled].map(id => this.#o.serverKeys.get(id)!);
      const due = this.#store.dueProvisioning(keys, this.#t.passSize).filter(i => !this.#active.has(i.repositoryId));
      for (const intent of due) {
        if (this.#stopped) break;
        await this.#drive(intent.repositoryId);
      }
    } catch (e) {
      this.#o.log("error", { error: (e as Error).message }, "provisioning: a recovery pass failed");
    } finally {
      this.#lastEnded = this.#o.now();
    }
  }

  /** The intent's attempt: the active one, or a new one (none once stopping). Resolves once it has settled; never rejects. */
  #drive(repositoryId: string): Promise<void> {
    const running = this.#active.get(repositoryId);
    if (running) return running;
    if (this.#stopped) return Promise.resolve();
    const attempt = this.#attempt(repositoryId)
      .catch(e => this.#o.log("error", { repositoryId, error: (e as Error).message }, "provisioning: an attempt failed unexpectedly; the intent stays pending"))
      .finally(() => { this.#active.delete(repositoryId); });
    this.#active.set(repositoryId, attempt);
    return attempt;
  }

  async #attempt(repositoryId: string): Promise<void> {
    const store = this.#store;
    let intent = store.provisioningIntent(repositoryId);
    if (!intent || intent.state !== "pending") return;
    const serverId = this.#byKey.get(intent.server);
    if (serverId === undefined || !this.#o.enabled.has(serverId)) return; // disabled: left untouched

    const before = await this.#list(serverId, intent);
    if (before === null || this.#settle(intent, before)) return;

    if (intent.creates >= this.#t.maxCreates || this.#o.now() - intent.requestedAt >= this.#t.budgetMs) {
      this.#end(intent, "retries_exhausted");
      return;
    }
    const counted = store.recordProvisioningCreate(repositoryId);
    if (!counted) return; // ended meanwhile
    intent = counted;

    const call = this.#o.lore.create(serverId, { id: intent.repositoryId, name: intent.name, description: intent.description });
    let outcome: CreateOutcome | null = null;
    let error: unknown = null;
    try {
      outcome = await call.outcome;
    } catch (e) {
      error = e;
    }
    // A timed-out call may still create the repository: the attempt holds the intent until Lore is done with it.
    await call.settled;
    this.#o.log(outcome?.kind === "created" ? "info" : "warn", {
      repositoryId, server: intent.server, creates: intent.creates,
      outcome: outcome?.kind ?? "unknown", ...(outcome?.kind === "refused" && { reason: outcome.reason, loreCode: outcome.loreCode }),
      ...(error !== null && { error: (error as { code?: string }).code ?? (error as Error).message }),
    }, "provisioning: create call settled");

    const after = await this.#list(serverId, intent);
    if (after === null || this.#settle(intent, after)) return;
    if (outcome?.kind === "refused") {
      this.#end(intent, outcome.reason === "invalid_arguments" ? "invalid_name" : "refused");
      return;
    }
    this.#defer(intent, "the repository is not listed yet");
  }

  /** A fresh listing, or null after deferring the intent (the listing failed). */
  async #list(serverId: string, intent: ProvisioningIntent): Promise<ReadonlyArray<{ id: string; name: string }> | null> {
    try {
      return await this.#o.lore.list(serverId);
    } catch (e) {
      this.#defer(intent, `the server could not be listed (${(e as { code?: string }).code ?? (e as Error).message})`);
      return null;
    }
  }

  /**
   * ID first: the intent's id listed completes it (or fails it `id_taken` when LoreHub never asked
   * Lore to create it); else its name listed under another id fails it `name_taken`. True when the
   * intent was decided (whether or not this transition won: every one is conditional).
   */
  #settle(intent: ProvisioningIntent, listed: ReadonlyArray<{ id: string; name: string }>): boolean {
    const byId = listed.find(r => r.id === intent.repositoryId);
    if (byId) {
      if (intent.creates === 0) {
        this.#end(intent, "id_taken");
        return true;
      }
      if (this.#store.completeProvisioning(intent.repositoryId, byId.name, this.#o.discovery?.() ?? null)) {
        this.#o.log("info", { repositoryId: intent.repositoryId, server: intent.server, name: byId.name, owner: ref(intent.requester) },
          "provisioning: repository created; its requester is its owner");
        const enrollment = this.#store.discoveryEnrollment({ server: intent.server, repositoryId: intent.repositoryId });
        if (enrollment?.state === "not_enrolled") {
          this.#o.log("warn", { repositoryId: intent.repositoryId, server: intent.server, name: byId.name },
            "provisioning: the repository is not enrolled in automatic discovery: the shared target limit is reached (its owner is told; lorehub-admin discovery enroll)");
        } else if (enrollment === null && this.#o.discovery?.()) {
          this.#o.log("info", { repositoryId: intent.repositoryId, server: intent.server, name: byId.name },
            "provisioning: the repository's discovery enrollment waits for the next pass (not every configured target has been listed yet)");
        }
      }
      return true;
    }
    if (listed.some(r => r.name === intent.name)) {
      this.#end(intent, "name_taken");
      return true;
    }
    return false;
  }

  #end(intent: ProvisioningIntent, failure: ProvisioningFailure): void {
    if (this.#store.failProvisioning(intent.repositoryId, failure)) {
      this.#o.log(failure === "name_taken" || failure === "invalid_name" ? "info" : "warn",
        { repositoryId: intent.repositoryId, server: intent.server, name: intent.name, requester: ref(intent.requester), failure }, "provisioning: repository creation failed");
    }
  }

  #defer(intent: ProvisioningIntent, why: string): void {
    const delay = this.#t.backoffMs[Math.min(Math.max(intent.creates - 1, 0), this.#t.backoffMs.length - 1)]!;
    if (this.#store.deferProvisioning(intent.repositoryId, delay)) {
      this.#o.log("warn", { repositoryId: intent.repositoryId, server: intent.server, creates: intent.creates, retryInMs: delay }, `provisioning: ${why}; the intent stays pending`);
    }
  }
}

const ref = (p: PrincipalRef) => ({ issuer: p.issuer, subject: p.subject });
