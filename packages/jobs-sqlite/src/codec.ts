/**
 * Rows to values and back. Reads are validated: a row that does not decode to a well-formed
 * job (an unknown state or code, a malformed key) throws CorruptRowError instead of being
 * guessed at. The values produced are the same plain objects the in-memory store holds, so the
 * lifecycle functions of @lorehub/jobs see no difference between the stores.
 */
import { checkJobKey, isFailureCode, isJobState, type AttemptOutcome, type AttemptRecord, type FailureCode, type HistoryEntry, type Job, type JobState } from "@lorehub/jobs";

export class CorruptRowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorruptRowError";
  }
}

type Row = Record<string, unknown>;

const OUTCOMES: readonly AttemptOutcome[] = ["succeeded", "failed", "lost", "cancelled", "deferred", "interrupted"];

function int(row: Row, col: string): number {
  const v = row[col];
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new CorruptRowError(`${col}: not an integer`);
  return v;
}
function intOrNull(row: Row, col: string): number | null {
  return row[col] === null ? null : int(row, col);
}
function text(row: Row, col: string): string {
  const v = row[col];
  if (typeof v !== "string") throw new CorruptRowError(`${col}: not text`);
  return v;
}
function textOrNull(row: Row, col: string): string | null {
  return row[col] === null ? null : text(row, col);
}
function flag(row: Row, col: string): boolean {
  const v = int(row, col);
  if (v !== 0 && v !== 1) throw new CorruptRowError(`${col}: not 0 or 1`);
  return v === 1;
}
function state(row: Row, col: string): JobState {
  const v = text(row, col);
  if (!isJobState(v)) throw new CorruptRowError(`${col}: unknown state ${v}`);
  return v;
}
function code(row: Row, col: string): FailureCode | null {
  const v = textOrNull(row, col);
  if (v !== null && !isFailureCode(v)) throw new CorruptRowError(`${col}: unknown code ${v}`);
  return v as FailureCode | null;
}
function outcome(row: Row, col: string): AttemptOutcome | null {
  const v = textOrNull(row, col);
  if (v !== null && !OUTCOMES.includes(v as AttemptOutcome)) throw new CorruptRowError(`${col}: unknown outcome ${v}`);
  return v as AttemptOutcome | null;
}

/**
 * A job is read as its jobs row plus, when it has an attempt, that attempt's job_attempts row,
 * with two statements in one transaction. (A join is correct too, but node:sqlite reads its
 * many columns several times slower: measured 55 µs against 10 µs per job.)
 */
export const JOB_SELECT = "SELECT * FROM jobs j";
export const ATTEMPT_SELECT = "SELECT * FROM job_attempts WHERE job_id = ? AND attempt_id = ?";

/** A job row (with its attempt) and its row_version. */
export interface Loaded {
  job: Job;
  version: number;
}

export function decodeJob(row: Row, attemptRow: Row | undefined): Loaded {
  const id = String(int(row, "id"));
  const key = {
    server: text(row, "server"), repositoryId: text(row, "repository_id"), revision: text(row, "revision"),
    baseline: text(row, "baseline"), processorVersion: text(row, "processor_version"),
  };
  try {
    checkJobKey(key);
  } catch {
    throw new CorruptRowError(`job ${id}: malformed key`);
  }
  let attempt: Job["attempt"] = null;
  const attemptId = textOrNull(row, "attempt_id");
  if (attemptId !== null) {
    const a = attemptRow;
    if (!a) throw new CorruptRowError(`job ${id}: attempt ${attemptId} has no record`);
    attempt = {
      id: attemptId, cycle: int(a, "cycle"), runnerId: text(a, "runner_id"), generation: text(a, "generation"),
      tokenHash: text(row, "token_hash"), claimedAt: int(a, "claimed_at"), leaseExpiresAt: int(row, "lease_expires_at"),
      cancelRequested: flag(row, "cancel_requested"), resultDigest: textOrNull(a, "result_digest"),
      endedAt: intOrNull(a, "ended_at"), outcome: outcome(a, "outcome"), code: code(a, "code"),
    };
  }
  const job: Job = {
    id, key, state: state(row, "state"), cycle: int(row, "cycle"), replace: flag(row, "replace"),
    replaceGeneration: textOrNull(row, "replace_generation"), availableAt: int(row, "available_at"),
    claims: int(row, "claims"), failures: int(row, "failures"), deferrals: int(row, "deferrals"), interruptions: int(row, "interruptions"),
    attempt, publishedGeneration: textOrNull(row, "published_generation"), external: flag(row, "external"),
    code: code(row, "code"), lockLeft: textOrNull(row, "lock_left"), createdAt: int(row, "created_at"), updatedAt: int(row, "updated_at"),
  };
  return { job, version: int(row, "row_version") };
}

const b = (v: boolean) => (v ? 1 : 0);

/** The jobs row's columns for a job (row_version excluded), in JOB_COLUMNS order. */
export function jobColumns(job: Job): (string | number | null)[] {
  const a = job.attempt;
  return [
    Number(job.id), job.key.server, job.key.repositoryId, job.key.revision, job.key.baseline, job.key.processorVersion,
    job.state, job.cycle, b(job.replace), job.replaceGeneration, job.availableAt,
    job.claims, job.failures, job.deferrals, job.interruptions,
    a?.id ?? null, a?.tokenHash ?? null, a?.leaseExpiresAt ?? null, a ? b(a.cancelRequested) : null,
    job.publishedGeneration, b(job.external), job.code, job.lockLeft, job.createdAt, job.updatedAt,
  ];
}

export const JOB_COLUMNS = [
  "id", "server", "repository_id", "revision", "baseline", "processor_version",
  "state", "cycle", "replace", "replace_generation", "available_at",
  "claims", "failures", "deferrals", "interruptions",
  "attempt_id", "token_hash", "lease_expires_at", "cancel_requested",
  "published_generation", "external", "code", "lock_left", "created_at", "updated_at",
] as const;

export function decodeEvent(row: Row): HistoryEntry {
  const kind = text(row, "kind");
  if (kind !== "transition" && kind !== "stale_call") throw new CorruptRowError(`event kind ${kind}`);
  const from = textOrNull(row, "from_state");
  if (from !== null && !isJobState(from)) throw new CorruptRowError(`event from_state ${from}`);
  return {
    at: int(row, "at"), jobId: String(int(row, "job_id")), cycle: int(row, "cycle"), row: text(row, "rule"), kind,
    from: from as JobState | null, to: state(row, "to_state"),
    attemptId: textOrNull(row, "attempt_id"), runnerId: textOrNull(row, "runner_id"), callerRunnerId: textOrNull(row, "caller_runner_id"),
    code: code(row, "code"),
  };
}

export function eventColumns(h: HistoryEntry): (string | number | null)[] {
  return [Number(h.jobId), h.at, h.cycle, h.row, h.kind, h.from, h.to, h.attemptId, h.runnerId, h.callerRunnerId, h.code];
}

export function decodeAttempt(row: Row): AttemptRecord {
  return {
    jobId: String(int(row, "job_id")), attemptId: text(row, "attempt_id"), cycle: int(row, "cycle"), runnerId: text(row, "runner_id"),
    generation: text(row, "generation"), claimedAt: int(row, "claimed_at"), endedAt: intOrNull(row, "ended_at"),
    outcome: outcome(row, "outcome"), code: code(row, "code"), resultDigest: textOrNull(row, "result_digest"),
  };
}

export function attemptColumns(r: AttemptRecord): (string | number | null)[] {
  return [Number(r.jobId), r.attemptId, r.cycle, r.runnerId, r.generation, r.claimedAt, r.endedAt, r.outcome, r.code, r.resultDigest];
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}
