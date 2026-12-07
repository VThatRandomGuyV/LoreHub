/**
 * An in-memory JobStore (stage 2): the reference implementation for tests and for the stage 3
 * suite. Each method computes all of its changes first and commits them at the end, so a
 * method that throws (an invalid transition, a failing `lockExists`) changes nothing.
 */
import { randomBytes } from "node:crypto";
import type { Clock } from "./clock.ts";
import type { AttemptRecord, HistoryEntry, Job } from "./job.ts";
import type { ReportKey } from "@lorehub/report-store";
import { checkJobKey, checkReportKey, jobKeyString, reportKeyOf, sameReportKey, type JobKey } from "./key.ts";
import { completePublicationRecovery, planStartup, type HostIdentity, type PublicationObservation, type RecoveryAction, type RecoveryCompletion, type RecoveryDirectory, type RecoveryPlan } from "./recovery.ts";
import type { ClaimOptions, Claimed, EnqueueResult, JobStore, StartupOutcome, StoreEvent } from "./store.ts";
import { UnknownJobError } from "./store.ts";
import { attemptRecordsOf, claimLoop, expireAll } from "./store-steps.ts";
import { admitResult, createJob, observe, transition, type Admission, type ResultOffer, type RunnerInfo, type TransitionResult } from "./transition.ts";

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

  findByReportKey(key: ReportKey): Job | null {
    checkReportKey(key);
    let found: Job | null = null;
    for (const job of this.#sorted()) {
      if (!sameReportKey(reportKeyOf(job.key), key)) continue;
      if (found === null || job.updatedAt >= found.updatedAt) found = job; // later in creation order wins a tie
    }
    return found === null ? null : this.get(found.id);
  }

  list(): Job[] {
    const now = this.clock.now();
    return this.#sorted().map(job => deepFreeze(observe(job, now)));
  }

  claim(runner: RunnerInfo, options: ClaimOptions): Claimed | null {
    const now = this.clock.now();
    // Rule E for every running job, then the claim loop over the jobs as rule E left them.
    const expired = expireAll(this.#sorted(), now);
    const staged = new Map(expired.map(r => [r.job.id, r.job]));
    const loop = claimLoop(this.#sorted().map(job => staged.get(job.id) ?? job), runner, now, options.lockExists, this.#random);
    this.#commit([...expired, ...loop.results]);
    return loop.claimed ? { job: loop.claimed.result.job, token: loop.claimed.token, transition: loop.claimed.result } : null;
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
    const results = expireAll(this.#sorted(), this.clock.now());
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

  completeRecovery(plan: RecoveryPlan, performed: readonly RecoveryAction[], synced: readonly RecoveryDirectory[]): RecoveryCompletion {
    const now = this.clock.now();
    const completion = completePublicationRecovery(this.#require(plan.jobId), plan, performed, synced, now);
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
      const records = attemptRecordsOf(this.#jobs.get(r.job.id) ?? null, r);
      this.#jobs.set(r.job.id, r.job);
      if (r.history.length > 0) {
        const list = this.#history.get(r.job.id) ?? [];
        list.push(...r.history);
        this.#history.set(r.job.id, list);
      }
      if (records.length > 0) {
        const stored = this.#attempts.get(r.job.id) ?? new Map<string, AttemptRecord>();
        for (const record of records) stored.set(record.attemptId, Object.freeze(record));
        this.#attempts.set(r.job.id, stored);
      }
    }
  }
}
