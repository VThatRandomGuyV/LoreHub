/**
 * The job store contract (section 14.3). Stage 2 implements it in memory; stage 3 on SQLite,
 * against the same test suite.
 *
 * Every method is one transaction in the API's single writer: it reads `now` once from the
 * store's clock, applies rule E first, and either commits all of its changes (job, history,
 * attempt records) or none. The interface is synchronous on purpose: section 10.4 relies on
 * the commit returning on the main thread with no await before the spool file is handed over
 * (`node:sqlite`'s DatabaseSync and better-sqlite3 are both synchronous).
 *
 * Reads (`get`, `getByKey`, `list`) apply rule E to the copy they return and write nothing.
 * Returned jobs and records are frozen.
 */
import type { Clock } from "./clock.ts";
import type { AttemptRecord, HistoryEntry, Job } from "./job.ts";
import type { JobKey } from "./key.ts";
import type { HostIdentity, LiveOwner, PublicationObservation, StartupStep } from "./recovery.ts";
import type { Answer, LifecycleEvent, RunnerInfo, TransitionResult } from "./transition.ts";

/** Events applied with `apply`. Enqueue and claim have their own methods (they create ids and tokens); R0 runs only in `startup`. */
export type StoreEvent = Exclude<LifecycleEvent, { kind: "enqueue" | "claim" | "restart" }>;

export interface EnqueueResult {
  job: Job;
  /** T1 (created) or T2 (a job already existed for the key, whatever its state). */
  created: boolean;
  answer: Answer;
}

export interface ClaimOptions {
  /** Whether the key's lock file exists in the report store (T15). Called only for jobs this runner could claim now. */
  lockExists(key: JobKey): boolean;
}

export interface Claimed {
  job: Job;
  /** The lease token, returned once; the store keeps only its hash. */
  token: string;
  transition: TransitionResult;
}

export type StartupOutcome =
  /** R1 found a live old publisher: nothing was changed. */
  | { kind: "refused"; owners: LiveOwner[] }
  /** R0 and R2 were committed in one transaction. The caller performs each R2 step's file actions. */
  | { kind: "recovered"; steps: StartupStep[] };

export class UnknownJobError extends Error {
  readonly jobId: string;
  constructor(jobId: string) {
    super(`no job with id ${jobId}`);
    this.name = "UnknownJobError";
    this.jobId = jobId;
  }
}

export interface JobStore {
  readonly clock: Clock;
  /** T1 or T2: idempotent by key. */
  enqueue(key: JobKey): EnqueueResult;
  get(id: string): Job | null;
  getByKey(key: JobKey): Job | null;
  /** Every job, in creation order. */
  list(): Job[];
  /**
   * The atomic claim (section 7): rule E for every running job, then the first claimable
   * `queued` job (by `availableAt`, then creation order) for this runner. A job whose key lock
   * exists is deferred (T15) and the claim moves on. Null: nothing to claim now.
   */
  claim(runner: RunnerInfo, options: ClaimOptions): Claimed | null;
  /** One event on one job. Throws UnknownJobError, or InvalidTransitionError (nothing committed). */
  apply(id: string, event: StoreEvent): TransitionResult;
  /** Rule E for every running job (the sweep, every 15 s in stage 4). Returns how many changed. */
  sweep(): number;
  /**
   * Start-up recovery (section 10.3): R1, then R0, then R2, from `observations` of every job in
   * `publishing` (keyed by job id). Refused: nothing changed.
   */
  startup(observations: ReadonlyMap<string, PublicationObservation>, host: HostIdentity): StartupOutcome;
  history(id: string): readonly HistoryEntry[];
  attempts(id: string): readonly AttemptRecord[];
}
