/**
 * Recovery decisions (docs/design/report-processing-pipeline.md, section 10.3) as pure
 * functions of what is on disk. The caller (stage 4) reads the files and performs the actions;
 * these functions read nothing and change nothing.
 *
 * The recovery protocol (F044), in this order:
 *
 * 1. **R1** (read-only): `findLiveOwners`. A live old publisher refuses the start; nothing changes.
 * 2. **R0**: `planStartup` gives one transition per `running` job; the store commits them all
 *    in one transaction. R0 touches no file.
 * 3. **R2**, per `publishing` job of generation G: `planPublicationRecovery` gives the event
 *    the job will get and the file actions, in order (temporary file G, then lock G). The job
 *    **stays `publishing`** while the caller performs them, so its files keep their owner.
 *    After the actions, the caller syncs the plan's `barrier` directories (F053): a removal
 *    is durable only once its directory is synced, and an earlier attempt (the publication's
 *    own cleanup, or a recovery that stopped) may have unlinked a file of G and failed to sync.
 *    The file is then missing, so a fresh plan has no action for it; the barrier is planned
 *    whatever the actions are, even none.
 *    Then `completePublicationRecovery` commits the event, fenced: only if the job is still
 *    `publishing` with the plan's attempt and generation, only if every action was performed,
 *    and only if every barrier directory was synced. If an action or a sync fails, nothing is
 *    committed (fail closed); the job stays `publishing`, still owning G's files, and the next
 *    recovery plans again from what is then on disk. A crash anywhere in between leaves the job
 *    `publishing`, and recovery runs again from disk.
 *
 * The same plan and completion serve the in-process recovery after the publisher thread has
 * exited (section 10.4); R1 is then not needed.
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
  /** The lock file's path: what a lock removal names, and `lockLeft` when an unreadable lock is left in place. */
  lockPath: string;
  /** Generations of the key's temporary files (`<version>.json.tmp-<generation>`) present. */
  temporaries: readonly string[];
  /**
   * The key's lock staging files (`<key>.lock.tmp-<generation>`, PD-15) present: the generation
   * in the name, the path, and the record inside. Optional: absent means none (stores whose locks
   * predate PD-15).
   */
  lockStaging?: readonly LockStagingObservation[];
}

/** A lock staging file (PD-15): written and synced before it is linked to the lock's name. */
export interface LockStagingObservation {
  /** The generation its name carries. */
  generation: string;
  path: string;
  /** Its content: a record, or unreadable (a crash while it was written). */
  lock: LockObservation;
}

export interface HostIdentity {
  hostname: string;
  pid: number;
  /** Whether a process with this pid runs on this host. */
  isAlive(pid: number): boolean;
}

/**
 * One file removal recovery may make; it only ever names this job's generation G. The caller
 * removes a file only while it still names G (the lock's record is re-read, as
 * `KeyLock.release` does); a file already gone counts as removed.
 */
export type RecoveryAction =
  | { kind: "remove_temporary"; generation: string }
  /** PD-15: the staging file of G's lock. Removed when its name carries G, unless its record names another generation. */
  | { kind: "remove_lock_staging"; generation: string; path: string }
  | { kind: "remove_lock"; generation: string; lockPath: string };

/**
 * A directory whose durability recovery confirms (a directory sync) before it completes:
 * `locks`, the store's lock directory (lock and staging files of G); `key`, the key's report
 * directory (temporary files of G). A directory that does not exist counts as synced.
 */
export type RecoveryDirectory = "key" | "locks";

export interface RecoveryDecision {
  /** The row of the rule that applied, for logs and tests. */
  case:
    | "published_lock_removed" | "published_lock_missing" | "published_lock_other" | "published_lock_unreadable"
    | "report_invalid" | "lock_unreadable" | "interrupted";
  /** The event the job gets once the actions are done (T11, T18 `recovery_blocked`, or T16/T17). */
  event: Extract<LifecycleEvent, { kind: "published" | "publication_refused" | "interrupted" }>;
  /** In order: the temporary file G, then G's lock staging file, then the lock G (the key stays locked until G's other files are gone). */
  actions: readonly RecoveryAction[];
  /** Set when an unreadable lock is left beside a published report G. */
  lockLeft: string | null;
  /**
   * F053: the directories to sync, in order, after the actions and before completion, whatever
   * the actions are (an earlier removal may not be durable). `locks` always. `key` too unless
   * report G is published: there the key directory's durability is that of the report's rename,
   * whose failed sync is a warning (`publishReport`), and no temporary file of G is left after
   * a rename.
   */
  barrier: readonly RecoveryDirectory[];
}

/** R2 for one job: the decision, fenced to the attempt and generation it was made for. */
export interface RecoveryPlan {
  jobId: string;
  attemptId: string;
  generation: string;
  decision: RecoveryDecision;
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
  const removeLock: RecoveryAction = { kind: "remove_lock", generation: g, lockPath: seen.lockPath };
  // PD-15 staging files of G: ours by name (the generation is random and recorded before use), unless
  // the record inside names another generation (then not ours: left). A partial one is ours.
  const staging: RecoveryAction[] = (seen.lockStaging ?? [])
    .filter(s => s.generation === g && !(s.lock.kind === "record" && s.lock.generation !== g))
    .map(s => ({ kind: "remove_lock_staging", generation: g, path: s.path }));
  const published = (c: RecoveryDecision["case"], actions: RecoveryAction[], lockLeft: string | null): RecoveryDecision =>
    ({ case: c, event: { kind: "published", generation: g, lockLeft }, actions, lockLeft, barrier: ["locks"] });
  const blocked = (c: RecoveryDecision["case"]): RecoveryDecision =>
    ({ case: c, event: { kind: "publication_refused", code: "recovery_blocked" }, actions: [], lockLeft: null, barrier: ["key", "locks"] });

  // Step 1: the published report decides first.
  if (report.kind === "valid" && report.generation === g) {
    if (lock.kind === "record" && lock.generation === g) return published("published_lock_removed", [...staging, removeLock], null);
    if (lock.kind === "missing") return published("published_lock_missing", [...staging], null);
    if (lock.kind === "record") return published("published_lock_other", [...staging], null);
    return published("published_lock_unreadable", [...staging], seen.lockPath);
  }
  // Unreadable or invalid: left untouched, and so are the lock and the temporary files.
  if (report.kind === "invalid") return blocked("report_invalid");

  // Missing, or another valid generation: the rename of G did not happen.
  // Step 2: an unreadable lock can't be attributed: left in place, the job blocked, nothing else touched.
  if (lock.kind === "unreadable") return blocked("lock_unreadable");
  // Step 3: only G's files are ours. Step 4: an interruption.
  const actions: RecoveryAction[] = [];
  if (seen.temporaries.includes(g)) actions.push({ kind: "remove_temporary", generation: g });
  actions.push(...staging);
  if (lock.kind === "record" && lock.generation === g) actions.push(removeLock);
  return { case: "interrupted", event: { kind: "interrupted" }, actions, lockLeft: null, barrier: ["key", "locks"] };
}

/** R2's plan for one job in `publishing`. */
export function planPublicationRecovery(job: Job, seen: PublicationObservation): RecoveryPlan {
  const decision = decidePublicationRecovery(job, seen);
  return { jobId: job.id, attemptId: job.attempt!.id, generation: job.attempt!.generation, decision };
}

function sameAction(a: RecoveryAction, b: RecoveryAction): boolean {
  if (a.kind !== b.kind || a.generation !== b.generation) return false;
  if (a.kind === "remove_lock") return a.lockPath === (b as typeof a).lockPath;
  if (a.kind === "remove_lock_staging") return a.path === (b as typeof a).path;
  return true;
}

export type RecoveryCompletion =
  /** The job got the plan's event. */
  | { kind: "committed"; transition: TransitionResult }
  /** Not every action of the plan was performed, or not every barrier directory synced: nothing committed; the job stays `publishing` (fail closed). */
  | { kind: "incomplete" }
  /** The job is no longer `publishing` with the plan's attempt and generation: nothing committed. */
  | { kind: "stale" };

/**
 * Completes R2 for one job: commits the plan's event only if the job is still `publishing`
 * with the plan's attempt and generation, `performed` is exactly the plan's actions, in order,
 * and `synced` is exactly the plan's barrier, in order (F053). Pure; the store applies it in
 * one transaction.
 */
export function completePublicationRecovery(job: Job, plan: RecoveryPlan, performed: readonly RecoveryAction[], synced: readonly RecoveryDirectory[], now: number): RecoveryCompletion {
  const a = job.attempt;
  if (job.id !== plan.jobId || job.state !== "publishing" || !a || a.outcome !== null || a.id !== plan.attemptId || a.generation !== plan.generation) {
    return { kind: "stale" };
  }
  const wanted = plan.decision.actions;
  if (performed.length !== wanted.length || !wanted.every((w, i) => sameAction(w, performed[i]))) return { kind: "incomplete" };
  const barrier = plan.decision.barrier;
  if (synced.length !== barrier.length || !barrier.every((d, i) => synced[i] === d)) return { kind: "incomplete" };
  return { kind: "committed", transition: transition(job, plan.decision.event, now) };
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
    const g = generationOf(job);
    const live = (lock: LockObservation) => lock.kind === "record" && lock.generation === g && lock.hostname === host.hostname
      && lock.pid !== host.pid && host.isAlive(lock.pid);
    if (live(seen.lock)) {
      found.push({ jobId: job.id, lockPath: seen.lockPath, pid: (seen.lock as { pid: number }).pid });
      continue;
    }
    // PD-15: an old publisher between writing its staging file and linking it holds no lock yet.
    const staged = (seen.lockStaging ?? []).find(s => s.generation === g && live(s.lock));
    if (staged) found.push({ jobId: job.id, lockPath: staged.path, pid: (staged.lock as { pid: number }).pid });
  }
  return found;
}

/** R0 for one job: the transition to commit. */
export interface R0Step {
  jobId: string;
  transition: TransitionResult;
}

export type StartupPlan =
  | { kind: "refuse"; owners: LiveOwner[] }
  /** `r0`: committed together by the store. `recoveries`: R2 plans, each completed separately after its actions. */
  | { kind: "proceed"; r0: R0Step[]; recoveries: RecoveryPlan[] };

/**
 * The start-up plan, in the design's order (third review): R1 preflight, then R0, then R2.
 * When R1 refuses, R0 and R2 are never computed and the plan holds no change. Otherwise every
 * `running` job has one R0 step, and every `publishing` job one recovery plan; `queued` and
 * terminal jobs are left as they are.
 */
export function planStartup(jobs: readonly Job[], observations: ReadonlyMap<string, PublicationObservation>, host: HostIdentity, now: number): StartupPlan {
  const owners = findLiveOwners(jobs, observations, host);
  if (owners.length > 0) return { kind: "refuse", owners };
  const r0: R0Step[] = [];
  for (const job of jobs) {
    if (job.state === "running") r0.push({ jobId: job.id, transition: transition(job, { kind: "restart" }, now) });
  }
  const recoveries: RecoveryPlan[] = [];
  for (const job of jobs) {
    if (job.state === "publishing") recoveries.push(planPublicationRecovery(job, observations.get(job.id)!));
  }
  return { kind: "proceed", r0, recoveries };
}

/**
 * What reconciliation of the two stores does for one job (section 10.3, "Reconciliation of
 * the two stores"), from the key's report as read now. Pure. Reconciliation never deletes or
 * rewrites a report: it only changes job rows, through fenced events.
 *
 * - `succeeded`, report missing: a new cycle (`report_missing`), e.g. after a power loss undid
 *   the rename, or a restored job store whose report was removed by hand.
 * - `succeeded`, a valid report of another generation: recorded `external` (`report_replaced`).
 * - `succeeded`, report invalid or unreadable: untouched; listed (`invalid`).
 * - any other state: nothing (a `queued` job whose report exists ends `external` at its next
 *   publication, T12; active jobs are owned by the lifecycle).
 *
 * A report with no job is ignored: recording it needs discovery (stage 7).
 */
export type ReconcileDecision =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "event"; event: Extract<LifecycleEvent, { kind: "report_missing" | "report_replaced" }> };

export function decideReconciliation(job: Job, report: ReportObservation): ReconcileDecision {
  if (job.state !== "succeeded") return { kind: "none" };
  const expectGeneration = job.publishedGeneration;
  if (report.kind === "missing") return { kind: "event", event: { kind: "report_missing", expectGeneration } };
  if (report.kind === "invalid") return { kind: "invalid" };
  if (report.generation === expectGeneration) return { kind: "none" };
  return { kind: "event", event: { kind: "report_replaced", expectGeneration, generation: report.generation } };
}
