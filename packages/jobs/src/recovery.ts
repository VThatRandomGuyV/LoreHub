/**
 * Recovery decisions (docs/design/report-processing-pipeline.md, section 10.3) as pure
 * functions of what is on disk. The caller (stage 4) reads the files and performs the actions;
 * these functions read nothing and change nothing.
 *
 * - `decidePublicationRecovery`: the recovery rule for one job in `publishing` (generation G).
 *   The published report decides first; the lock never overrides it. Used at start (R2) and in
 *   process after the publisher thread has exited.
 * - `planStartup`: the start-up order. R1 (read-only live-publisher preflight) first: if it
 *   finds a live owner, the plan is "refuse" and nothing else is computed. Then R0 (no lease
 *   survives a start) for every `running` job, then R2 for every `publishing` job.
 */
import type { Job } from "./job.ts";
import { isGenerationId } from "./key.ts";
import { transition, type LifecycleEvent, type TransitionResult } from "./transition.ts";

/** The key's report in the store, after a bounded read and validation. `invalid` covers unreadable too. */
export type ReportObservation =
  | { kind: "missing" }
  | { kind: "valid"; generation: string }
  | { kind: "invalid" };

/** The key's lock file. `unreadable`: empty, partial or not a lock record (a crash between `open wx` and the write). */
export type LockObservation =
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "record"; generation: string; hostname: string; pid: number };

/** What is on disk for one `publishing` job's key. */
export interface PublicationObservation {
  report: ReportObservation;
  lock: LockObservation;
  /** The lock file's path, recorded as `lockLeft` when an unreadable lock is left in place. */
  lockPath: string;
  /** Generations of the key's temporary files (`<version>.json.tmp-<generation>`) present. */
  temporaries: readonly string[];
}

export interface HostIdentity {
  hostname: string;
  pid: number;
  /** Whether a process with this pid runs on this host. */
  isAlive(pid: number): boolean;
}

/** The files recovery may remove: only those naming this job's generation G. */
export interface RecoveryActions {
  removeLock: boolean;
  /** Always empty or `[G]`. */
  removeTemporaries: string[];
  /** Set when an unreadable lock is left beside a published report G. */
  lockLeft: string | null;
}

export interface RecoveryDecision {
  /** The row of the rule that applied, for logs and tests. */
  case:
    | "published_lock_removed" | "published_lock_missing" | "published_lock_other" | "published_lock_unreadable"
    | "report_invalid" | "lock_unreadable" | "interrupted";
  /** The event to apply to the job (T11, T18 `recovery_blocked`, or T16/T17). */
  event: Extract<LifecycleEvent, { kind: "published" | "publication_refused" | "interrupted" }>;
  actions: RecoveryActions;
}

function generationOf(job: Job): string {
  if (job.state !== "publishing" || !job.attempt || job.attempt.outcome !== null || !isGenerationId(job.attempt.generation)) {
    throw new TypeError(`publication recovery applies only to a job in publishing (job ${job.id} is ${job.state})`);
  }
  return job.attempt.generation;
}

/** The recovery rule for one job in `publishing` (section 10.3, steps 1–4). */
export function decidePublicationRecovery(job: Job, seen: PublicationObservation): RecoveryDecision {
  const g = generationOf(job);
  const { report, lock } = seen;
  const nothing: RecoveryActions = { removeLock: false, removeTemporaries: [], lockLeft: null };

  // Step 1: the published report decides first.
  if (report.kind === "valid" && report.generation === g) {
    if (lock.kind === "record" && lock.generation === g) {
      return { case: "published_lock_removed", event: { kind: "published", generation: g, lockLeft: null }, actions: { ...nothing, removeLock: true } };
    }
    if (lock.kind === "missing") {
      return { case: "published_lock_missing", event: { kind: "published", generation: g, lockLeft: null }, actions: nothing };
    }
    if (lock.kind === "record") {
      return { case: "published_lock_other", event: { kind: "published", generation: g, lockLeft: null }, actions: nothing };
    }
    return {
      case: "published_lock_unreadable",
      event: { kind: "published", generation: g, lockLeft: seen.lockPath },
      actions: { ...nothing, lockLeft: seen.lockPath },
    };
  }
  if (report.kind === "invalid") {
    // Unreadable or invalid: left untouched, and so are the lock and the temporary files.
    return { case: "report_invalid", event: { kind: "publication_refused", code: "recovery_blocked" }, actions: nothing };
  }

  // Missing, or another valid generation: the rename of G did not happen.
  // Step 2: the key's lock file.
  if (lock.kind === "unreadable") {
    // Can't be attributed: left in place; the job is blocked. Nothing else is touched either.
    return { case: "lock_unreadable", event: { kind: "publication_refused", code: "recovery_blocked" }, actions: nothing };
  }
  const removeLock = lock.kind === "record" && lock.generation === g;
  // Step 3: only G's temporary file is ours.
  const removeTemporaries = seen.temporaries.includes(g) ? [g] : [];
  // Step 4: an interruption.
  return { case: "interrupted", event: { kind: "interrupted" }, actions: { removeLock, removeTemporaries, lockLeft: null } };
}

/** R1's finding: a lock naming one of our `publishing` generations, held by a live process on this host other than this one. */
export interface LiveOwner {
  jobId: string;
  lockPath: string;
  pid: number;
}

/** R1 (read-only): every `publishing` job whose key lock shows a live other owner. */
export function findLiveOwners(jobs: readonly Job[], observations: ReadonlyMap<string, PublicationObservation>, host: HostIdentity): LiveOwner[] {
  const found: LiveOwner[] = [];
  for (const job of jobs) {
    if (job.state !== "publishing") continue;
    const seen = observations.get(job.id);
    if (!seen) throw new TypeError(`no observation for publishing job ${job.id}`);
    const { lock } = seen;
    if (lock.kind === "record" && lock.generation === generationOf(job) && lock.hostname === host.hostname
      && lock.pid !== host.pid && host.isAlive(lock.pid)) {
      found.push({ jobId: job.id, lockPath: seen.lockPath, pid: lock.pid });
    }
  }
  return found;
}

export interface StartupStep {
  jobId: string;
  phase: "R0" | "R2";
  transition: TransitionResult;
  /** R2 only: the decision whose actions the caller performs on disk. */
  recovery: RecoveryDecision | null;
}

export type StartupPlan =
  | { kind: "refuse"; owners: LiveOwner[] }
  | { kind: "proceed"; steps: StartupStep[] };

/**
 * The start-up plan, in the design's order (third review): R1 preflight, then R0, then R2.
 * When R1 refuses, R0 and R2 are never computed and the plan holds no change. Otherwise every
 * job that changes has exactly one step; `queued` and terminal jobs are left as they are.
 */
export function planStartup(jobs: readonly Job[], observations: ReadonlyMap<string, PublicationObservation>, host: HostIdentity, now: number): StartupPlan {
  const owners = findLiveOwners(jobs, observations, host);
  if (owners.length > 0) return { kind: "refuse", owners };
  const steps: StartupStep[] = [];
  for (const job of jobs) {
    if (job.state !== "running") continue;
    steps.push({ jobId: job.id, phase: "R0", transition: transition(job, { kind: "restart" }, now), recovery: null });
  }
  for (const job of jobs) {
    if (job.state !== "publishing") continue;
    const recovery = decidePublicationRecovery(job, observations.get(job.id)!);
    steps.push({ jobId: job.id, phase: "R2", transition: transition(job, recovery.event, now), recovery });
  }
  return { kind: "proceed", steps };
}
