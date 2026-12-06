/**
 * A mock disk and a start-up driver for the F044 protocol tests (not a test file itself).
 * Stage 2 has no filesystem: the disk is a model of one key's report, lock and temporary
 * files, and the driver plays the stage 4 caller of `beginStartup` and `completeRecovery`,
 * with a crash, a failed removal or a failed directory sync injectable at any step.
 */
import type {
  HostIdentity, JobStore, LockObservation, PublicationObservation, RecoveryAction, RecoveryCompletion, RecoveryDirectory, ReportObservation,
} from "../src/index.ts";

/** One key's files. A removal touches a file only while it still names the action's generation. */
export class MockDisk {
  report: ReportObservation;
  lock: LockObservation;
  temporaries: string[];
  readonly lockPath: string;
  /** Every file removed, in order. */
  readonly removed: string[] = [];
  /** F053: removals not yet made durable by a sync of their directory (a power loss could undo them). */
  readonly unsynced = new Set<RecoveryDirectory>();
  /** Every directory synced, in order. */
  readonly synced: RecoveryDirectory[] = [];

  constructor(init: { report: ReportObservation; lock: LockObservation; temporaries?: string[]; lockPath?: string }) {
    this.report = init.report;
    this.lock = init.lock;
    this.temporaries = [...(init.temporaries ?? [])];
    this.lockPath = init.lockPath ?? "/store/.locks/key.lock";
  }

  observe(): PublicationObservation {
    return structuredClone({ report: this.report, lock: this.lock, lockPath: this.lockPath, temporaries: this.temporaries });
  }

  /** Performs one action; a file already gone counts as removed. Throws (fails closed) if the lock no longer names G. */
  perform(action: RecoveryAction): void {
    if (action.kind === "remove_temporary") {
      if (this.temporaries.includes(action.generation)) {
        this.temporaries = this.temporaries.filter(g => g !== action.generation);
        this.removed.push(`tmp-${action.generation}`);
        this.unsynced.add("key");
      }
      return;
    }
    // This model has no PD-15 staging files (observe() reports none), so no plan names one.
    if (action.kind === "remove_lock_staging") throw new DiskError(`no staging file in this model: ${action.path}`);
    if (this.lock.kind === "missing") return;
    if (this.lock.kind !== "record" || this.lock.generation !== action.generation || action.lockPath !== this.lockPath) {
      throw new DiskError(`lock at ${action.lockPath} does not name ${action.generation}`);
    }
    this.lock = { kind: "missing" };
    this.removed.push(`lock-${action.generation}`);
    this.unsynced.add("locks");
  }

  /** A directory sync: the removals in it are durable from now on. */
  sync(dir: RecoveryDirectory): void {
    this.unsynced.delete(dir);
    this.synced.push(dir);
  }

  snapshot() {
    return structuredClone({ report: this.report, lock: this.lock, temporaries: this.temporaries });
  }
}

/** The process died: nothing after this point ran. */
export class Crash extends Error {
  constructor(at: string) { super(`crash before ${at}`); this.name = "Crash"; }
}

/** A removal failed (permissions, I/O). */
export class DiskError extends Error {
  constructor(message: string) { super(message); this.name = "DiskError"; }
}

export interface Faults {
  /** Die before the n-th step of the start (0: before `beginStartup`). */
  crashAt?: number;
  /** The n-th step, if it is a removal or a directory sync, fails with DiskError. */
  failAt?: number;
  /** Every directory sync of this job fails with DiskError (a disk that keeps failing). */
  failSyncsOf?: string;
}

export type StartResult =
  | { kind: "refused" }
  /** A removal or a directory sync failed: the start stopped; the job stays `publishing` (fail closed). */
  | { kind: "stopped"; error: DiskError; completions: RecoveryCompletion[] }
  | { kind: "started"; completions: RecoveryCompletion[]; steps: string[] };

/**
 * One start, as stage 4 must run it: R1 and R0 (`beginStartup`), then for each plan its
 * actions in order, then its barrier directories' syncs (F053), then `completeRecovery`. The
 * start goes on only once every plan has committed. Steps are counted for fault injection:
 * `begin`, `act:<job>:<kind>`, `sync:<job>:<dir>`, `complete:<job>`.
 */
export function startUp(store: JobStore, disks: ReadonlyMap<string, MockDisk>, host: HostIdentity, faults: Faults = {}): StartResult {
  const steps: string[] = [];
  const next = (name: string, removal: boolean) => {
    const n = steps.length;
    steps.push(name);
    if (faults.crashAt === n) throw new Crash(name);
    if (removal && faults.failAt === n) throw new DiskError(`injected failure at ${name}`);
  };
  const observations = new Map<string, PublicationObservation>();
  for (const job of store.list()) {
    if (job.state === "publishing") observations.set(job.id, disks.get(job.id)!.observe());
  }
  next("begin", false);
  const outcome = store.beginStartup(observations, host);
  if (outcome.kind === "refused") return { kind: "refused" };
  const completions: RecoveryCompletion[] = [];
  for (const plan of outcome.recoveries) {
    const disk = disks.get(plan.jobId)!;
    const performed: RecoveryAction[] = [];
    const synced: RecoveryDirectory[] = [];
    try {
      for (const action of plan.decision.actions) {
        next(`act:${plan.jobId}:${action.kind}`, true);
        disk.perform(action);
        performed.push(action);
      }
      for (const dir of plan.decision.barrier) {
        next(`sync:${plan.jobId}:${dir}`, true);
        if (faults.failSyncsOf === plan.jobId) throw new DiskError(`injected sync failure of ${dir}`);
        disk.sync(dir);
        synced.push(dir);
      }
    } catch (error) {
      if (error instanceof DiskError) {
        // Fail closed: the plan is completed with what was done, which commits nothing.
        completions.push(store.completeRecovery(plan, performed, synced));
        return { kind: "stopped", error, completions };
      }
      throw error;
    }
    next(`complete:${plan.jobId}`, false);
    const completion = store.completeRecovery(plan, performed, synced);
    // F053's invariant: a job leaves `publishing` only once every removal of its files is durable.
    if (completion.kind === "committed" && disk.unsynced.size > 0) throw new Error(`job ${plan.jobId} completed with unsynced removals in ${[...disk.unsynced].join(", ")}`);
    completions.push(completion);
  }
  return { kind: "started", completions, steps };
}
