/**
 * An in-memory JobStore (stage 2): the reference implementation for tests and for the stage 3
 * suite. Each method computes all of its changes first and commits them at the end, so a
 * method that throws (an invalid transition, a failing `lockExists`) changes nothing.
 */
import { randomBytes } from "node:crypto";
import type { Clock } from "./clock.ts";
import { attemptRecord, type AttemptRecord, type HistoryEntry, type Job } from "./job.ts";
import { checkJobKey, jobKeyString, type JobKey } from "./key.ts";
import { completePublicationRecovery, planStartup, type HostIdentity, type PublicationObservation, type RecoveryAction, type RecoveryCompletion, type RecoveryPlan } from "./recovery.ts";
import type { ClaimOptions, Claimed, EnqueueResult, JobStore, StartupOutcome, StoreEvent } from "./store.ts";
import { UnknownJobError } from "./store.ts";
import { hashToken } from "./token.ts";
import { admitResult, claimable, createJob, expire, observe, transition, type Admission, type ResultOffer, type RunnerInfo, type TransitionResult } from "./transition.ts";

export interface InMemoryJobStoreOptions {
  clock: Clock;
  /** Random bytes for attempt ids, generations and tokens (default: node:crypto). Inject for deterministic tests. */
  random?: (bytes: number) => Uint8Array;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

export class InMemoryJobStore implements JobStore {
  readonly clock: Clock;
  readonly #random: (bytes: number) => Uint8Array;
  readonly #jobs = new Map<string, Job>();
  readonly #order = new Map<string, number>();
  readonly #byKey = new Map<string, string>();
  readonly #history = new Map<string, HistoryEntry[]>();
  readonly #attempts = new Map<string, Map<string, AttemptRecord>>();
  #seq = 0;

  constructor(options: InMemoryJobStoreOptions) {
    this.clock = options.clock;
    this.#random = options.random ?? (n => randomBytes(n));
  }

  enqueue(key: JobKey): EnqueueResult {
    const now = this.clock.now();
    checkJobKey(key);
    const existing = this.#byKey.get(jobKeyString(key));
    if (existing !== undefined) {
      const result = transition(this.#require(existing), { kind: "enqueue" }, now);
      this.#commit([result]);
      return { job: result.job, created: false, answer: result.answer! };
    }
    const id = String(this.#seq + 1);
    const result = createJob(id, key, now);
    this.#seq += 1;
    this.#order.set(id, this.#seq);
    this.#byKey.set(jobKeyString(key), id);
    this.#commit([result]);
    return { job: result.job, created: true, answer: result.answer! };
  }

  get(id: string): Job | null {
    const job = this.#jobs.get(id);
    return job ? deepFreeze(observe(job, this.clock.now())) : null;
  }

  getByKey(key: JobKey): Job | null {
    checkJobKey(key);
    const id = this.#byKey.get(jobKeyString(key));
    return id === undefined ? null : this.get(id);
  }

  list(): Job[] {
    const now = this.clock.now();
    return this.#sorted().map(job => deepFreeze(observe(job, now)));
  }

  claim(runner: RunnerInfo, options: ClaimOptions): Claimed | null {
    const now = this.clock.now();
    const staged = new Map<string, Job>();
    const results: TransitionResult[] = [];
    for (const job of this.#sorted()) {
      const e = expire(job, now);
      if (e.row) {
        results.push({ job: e.job, row: e.row, expired: e.row, answer: null, history: e.history, changed: true });
        staged.set(job.id, e.job);
      }
    }
    const current = (job: Job) => staged.get(job.id) ?? job;
    const candidates = this.#sorted().map(current)
      .filter(job => claimable(job, runner, now))
      .sort((a, b) => a.availableAt - b.availableAt || this.#order.get(a.id)! - this.#order.get(b.id)!);
    for (const job of candidates) {
      if (options.lockExists(job.key)) {
        const deferred = transition(job, { kind: "claim", runner, lockPresent: true }, now);
        results.push(deferred);
        staged.set(job.id, deferred.job);
        continue;
      }
      const token = Buffer.from(this.#random(32)).toString("base64url");
      const claimed = transition(job, {
        kind: "claim", runner, lockPresent: false,
        attemptId: hex(this.#random(16)), generation: hex(this.#random(16)), tokenHash: hashToken(token),
      }, now);
      if (claimed.row !== "T3") throw new Error(`claim of a claimable job gave ${claimed.row}`);
      results.push(claimed);
      this.#commit(results);
      return { job: claimed.job, token, transition: claimed };
    }
    this.#commit(results);
    return null;
  }

  apply(id: string, event: StoreEvent): TransitionResult {
    const now = this.clock.now();
    const kind = (event as { kind?: string }).kind;
    if (kind === "enqueue" || kind === "claim" || kind === "restart") throw new TypeError(`${kind} is not applied with apply()`);
    const result = transition(this.#require(id), event, now);
    this.#commit([result]);
    return result;
  }

  sweep(): number {
    const now = this.clock.now();
    const results: TransitionResult[] = [];
    for (const job of this.#sorted()) {
      const e = expire(job, now);
      if (e.row) results.push({ job: e.job, row: e.row, expired: e.row, answer: null, history: e.history, changed: true });
    }
    this.#commit(results);
    return results.length;
  }

  beginStartup(observations: ReadonlyMap<string, PublicationObservation>, host: HostIdentity): StartupOutcome {
    const now = this.clock.now();
    const plan = planStartup(this.#sorted(), observations, host, now);
    if (plan.kind === "refuse") return { kind: "refused", owners: plan.owners };
    // R0 only: the R2 plans are returned uncommitted (F044).
    this.#commit(plan.r0.map(s => s.transition));
    return deepFreeze({ kind: "started", r0: plan.r0, recoveries: plan.recoveries });
  }

  completeRecovery(plan: RecoveryPlan, performed: readonly RecoveryAction[]): RecoveryCompletion {
    const now = this.clock.now();
    const completion = completePublicationRecovery(this.#require(plan.jobId), plan, performed, now);
    if (completion.kind === "committed") this.#commit([completion.transition]);
    return completion;
  }

  admitResult(id: string, offer: ResultOffer): Admission {
    return admitResult(this.#require(id), offer, this.clock.now());
  }

  history(id: string): readonly HistoryEntry[] {
    this.#require(id);
    return Object.freeze([...(this.#history.get(id) ?? [])]);
  }

  attempts(id: string): readonly AttemptRecord[] {
    this.#require(id);
    return Object.freeze([...(this.#attempts.get(id)?.values() ?? [])]);
  }

  #require(id: string): Job {
    const job = this.#jobs.get(id);
    if (!job) throw new UnknownJobError(id);
    return job;
  }

  #sorted(): Job[] {
    return [...this.#jobs.values()].sort((a, b) => this.#order.get(a.id)! - this.#order.get(b.id)!);
  }

  /** Commits computed results: nothing above may throw after this starts. */
  #commit(results: readonly TransitionResult[]): void {
    for (const r of results) {
      deepFreeze(r);
      this.#jobs.set(r.job.id, r.job);
      if (r.history.length > 0) {
        const list = this.#history.get(r.job.id) ?? [];
        list.push(...r.history);
        this.#history.set(r.job.id, list);
      }
      const record = attemptRecord(r.job);
      if (record) {
        const records = this.#attempts.get(r.job.id) ?? new Map<string, AttemptRecord>();
        records.set(record.attemptId, Object.freeze(record));
        this.#attempts.set(r.job.id, records);
      }
    }
  }
}
