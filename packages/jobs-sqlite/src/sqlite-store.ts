/**
 * The JobStore on SQLite (stage 3; sections 6, 7, 10.3, 14; PD-1, PD-2, PD-18).
 *
 * Every method is one SQLite transaction on one synchronous connection (`DatabaseSync`):
 *
 * - Writes start with `BEGIN IMMEDIATE`: the write lock is taken first, then `now` is read once,
 *   so the times of two transactions are in commit order even across processes. The jobs are
 *   loaded, the pure functions of @lorehub/jobs compute every result (rule E, the transition
 *   table, the claim loop, start-up and recovery decisions), and each result is written; any
 *   throw, from the lifecycle, a callback or SQLite, rolls the whole transaction back. No
 *   lifecycle rule is implemented here.
 * - Each job update is a compare-and-set on `row_version`: a row that changed since it was
 *   loaded aborts the transaction instead of being overwritten.
 * - Reads run in a read transaction (one snapshot), apply rule E to the copy they return and
 *   write nothing.
 *
 * Durability: WAL with `synchronous=FULL` (PD-18), checked after they are set; foreign keys on.
 * The file must be on a local disk (Q8). Several processes may open the same file: SQLite's
 * locks serialize the writers (`busyTimeoutMs`, default 5 s), which is what the multi-process
 * tests exercise; the design's deployment still has one writer, the API.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, statSync } from "node:fs";
import {
  UnknownJobError, admitResult, attemptRecordsOf, checkJobKey, checkReportKey, claimLoop, completePublicationRecovery, createJob, expireAll,
  observe, planStartup, transition,
  type Admission, type AttemptRecord, type ClaimOptions, type Claimed, type Clock, type EnqueueResult, type HistoryEntry, type HostIdentity, type Job,
  type JobKey, type JobStore, type PublicationObservation, type RecoveryAction, type RecoveryCompletion, type RecoveryDirectory, type RecoveryPlan, type ResultOffer,
  type RunnerInfo, type StartupOutcome, type StoreEvent, type TransitionResult,
} from "@lorehub/jobs";
import { ATTEMPT_SELECT, JOB_COLUMNS, JOB_SELECT, attemptColumns, decodeAttempt, decodeEvent, decodeJob, deepFreeze, eventColumns, jobColumns, type Loaded } from "./codec.ts";
import { checkSqliteVersion, loadSqlite, setBusyTimeout, type Database, type StatementSync } from "./driver.ts";
import { connections } from "./internal.ts";

/** The report store's key (the job key without its baseline), as the JobStore contract names it. */
type ReportKey = Parameters<JobStore["findByReportKey"]>[0];
import { inspectSchema, migrate, rollback } from "./schema.ts";
import { vacuumInto, type BackupResult } from "./backup.ts";

export interface SqliteJobStoreOptions {
  /** The database file, or ":memory:" (tests only: no WAL, no durability, one connection). */
  path: string;
  clock: Clock;
  /** Random bytes for attempt ids, generations and tokens (default: node:crypto). */
  random?: (bytes: number) => Uint8Array;
  /** How long a transaction waits for another connection's lock before failing (default 5,000 ms). */
  busyTimeoutMs?: number;
}

/** What a runner's token is good for (migration 8): report jobs, or game builds (a builder). Never both. */
export type RunnerKind = "reports" | "builds";
export const RUNNER_KINDS: readonly RunnerKind[] = Object.freeze(["reports", "builds"]);

/** A runner record (migration 2, section 12). The token is kept only as its SHA-256. */
export interface RunnerRecord {
  /** 32 hex, random. */
  id: string;
  name: string;
  kind: RunnerKind;
  tokenHash: string;
  /** Server keys whose jobs this runner gets (its scope, section 13.6). */
  servers: string[];
  /** Optional: only these repository ids; null for every repository of those servers. */
  repositories: string[] | null;
  createdAt: number;
  revokedAt: number | null;
}

/** A runner with this name already exists (names are unique; revoked runners keep theirs). */
export class RunnerExistsError extends Error {
  constructor(name: string) {
    super(`a runner named ${name} already exists`);
    this.name = "RunnerExistsError";
  }
}

export const RUNNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A monitored branch (migration 3): server key, repository id, the branch's name as Lore spells it. */
export interface CheckpointRef { server: string; repositoryId: string; branch: string }

/** A branch's discovery checkpoint: the newest revision of it whose job discovery has enqueued. */
export interface DiscoveryCheckpoint extends CheckpointRef { revision: string; updatedAt: number }

function checkCheckpointRef(at: CheckpointRef): void {
  if (typeof at?.server !== "string" || !/^[0-9a-f]{16}$/.test(at.server)) throw new TypeError("server must be a server key (16 hex)");
  if (typeof at.repositoryId !== "string" || !/^[0-9a-f]{32}$/.test(at.repositoryId)) throw new TypeError("repositoryId must be 32 hex");
  if (typeof at.branch !== "string" || at.branch.length < 1 || at.branch.length > 255) throw new TypeError("branch must be 1 to 255 characters");
}

/** A verified identity (migration 4): the token issuer and its subject. */
export interface PrincipalRef { issuer: string; subject: string }

/** A principal's record. `email` is display only: the last one the identity provider sent. */
export interface PrincipalRecord extends PrincipalRef {
  id: number;
  email: string | null;
  createdAt: number;
  /** When a request of this principal was last recorded (at most hourly); null: granted before it was seen. */
  lastSeenAt: number | null;
}

/** A repository by its stable identity: the server key and the Lore repository id, never its name. */
export interface RepositoryKey { server: string; repositoryId: string }

/** A grant or a community repository, with the repository's name when it was recorded (display only). */
export interface RepositoryEntry extends RepositoryKey { repositoryName: string; at: number }

/** A grant's role (migration 5): `owner` implies read. */
export type GrantRole = "read" | "owner";
export const GRANT_ROLES: readonly GrantRole[] = Object.freeze(["read", "owner"]);

/** Why a principal may read a repository; the strongest source wins: owner > read > community. */
export type RepositoryAccess = GrantRole | "community";

/** A readable repository and why it is readable. */
export interface ReadableRepository extends RepositoryKey { access: RepositoryAccess }

/** A grant, with its role. */
export interface GrantEntry extends RepositoryEntry { role: GrantRole }

export interface PrincipalWithGrants extends PrincipalRecord { grants: GrantEntry[] }

/** A principal with a grant on one repository, as an owner (or the administrator) sees it. */
export interface Collaborator extends PrincipalRef { email: string | null; role: GrantRole }

/** Names a principal: by issuer and subject, or by the email it last signed in with (with the issuer it must have). */
export type PrincipalLookup = PrincipalRef | { email: string; issuer: string };

/**
 * A grant change refused by an ownership rule (self-service S1, design section 4.8). Nothing was
 * written. `not_owner`: the caller (or `--from`) holds no owner grant on the repository;
 * `principal_not_found`: nobody with this identity has signed in; `ambiguous_email`: several have
 * signed in with this email; `owner_change_admin_only`: a browser request would change an owner;
 * `grant_not_found`: there is no such grant; `last_owner`: the change would leave the repository
 * without an owner.
 */
export class GrantError extends Error {
  readonly code: "not_owner" | "principal_not_found" | "ambiguous_email" | "owner_change_admin_only" | "grant_not_found" | "last_owner";
  constructor(code: GrantError["code"], message: string) {
    super(message);
    this.name = "GrantError";
    this.code = code;
  }
}

const ACCESS_RANK: Record<RepositoryAccess, number> = { community: 0, read: 1, owner: 2 };

/** A principal allowed to create repositories through LoreHub on one server (migration 6, SS-1). */
export interface CreatorRecord extends PrincipalRef { email: string | null; server: string; allowedAt: number }

/** A creation intent's state (migration 6; design section 4.1). Only `pending` is not final. */
export type ProvisioningState = "pending" | "complete" | "failed" | "abandoned";
export const PROVISIONING_STATES: readonly ProvisioningState[] = Object.freeze(["pending", "complete", "failed", "abandoned"]);

/**
 * Why an intent failed: `name_taken` (Lore lists the name under another id), `invalid_name` or
 * `refused` (Lore refused the create call definitively and did not list the id), `id_taken` (the
 * id was listed before LoreHub ever asked Lore to create it: not LoreHub's repository),
 * `retries_exhausted` (the create budget ran out without Lore listing the id).
 */
export type ProvisioningFailure = "name_taken" | "invalid_name" | "refused" | "id_taken" | "retries_exhausted";

/** A creation intent, keyed by the repository id LoreHub chose for it. */
export interface ProvisioningIntent {
  repositoryId: string;
  /** Server key. */
  server: string;
  /** The name asked for. */
  name: string;
  description: string;
  /** Who asked, through LoreHub (provenance; never changes). */
  requester: PrincipalRef & { email: string | null };
  state: ProvisioningState;
  failure: ProvisioningFailure | null;
  /** The name Lore listed the id under at completion; null unless complete. */
  listedName: string | null;
  /** Native create calls made for it. */
  creates: number;
  nextAttemptAt: number;
  requestedAt: number;
  updatedAt: number;
}

/** The limits a reservation checks and reserves in one transaction (design section 7.1, SS-11). */
export interface ProvisioningLimits {
  /** Per principal and server: its pending intents plus completed LoreHub-created repositories it owns there. */
  ownedPerPrincipal: number;
  /** Per principal: its pending intents, on every server. */
  pendingPerPrincipal: number;
  /** Per principal: intents admitted in the last rolling hour, whatever became of them. */
  admissionsPerHour: number;
  /** Per server: pending intents plus completed LoreHub-created repositories with at least one owner. */
  perServer: number;
  /** Per server: pending intents. */
  pendingPerServer: number;
}

export const DEFAULT_PROVISIONING_LIMITS: Readonly<ProvisioningLimits> = Object.freeze({
  ownedPerPrincipal: 10, pendingPerPrincipal: 2, admissionsPerHour: 10, perServer: 200, pendingPerServer: 20,
});

export const HOUR_MS = 3_600_000;

/**
 * A reservation refused; nothing was written. `not_creator`: the principal may not create on this
 * server (or has never signed in); `name_pending`: a pending intent holds the name there;
 * `quota_exceeded`: `limit` would be exceeded (`retryAfterMs` when only the hourly rate is).
 */
export class ProvisioningError extends Error {
  readonly code: "not_creator" | "name_pending" | "quota_exceeded";
  readonly limit: keyof ProvisioningLimits | null;
  readonly retryAfterMs: number | null;
  constructor(code: ProvisioningError["code"], message: string, limit: keyof ProvisioningLimits | null = null, retryAfterMs: number | null = null) {
    super(message);
    this.name = "ProvisioningError";
    this.code = code;
    this.limit = limit;
    this.retryAfterMs = retryAfterMs;
  }
}

/** A repository's discovery enrollment (migration 7, self-service S3; docs/discovery.md). */
export type EnrollmentState = "enrolled" | "not_enrolled" | "unenrolled";
export const ENROLLMENT_STATES: readonly EnrollmentState[] = Object.freeze(["enrolled", "not_enrolled", "unenrolled"]);

export interface DiscoveryEnrollment extends RepositoryKey {
  /** The name when decided (display only). */
  repositoryName: string | null;
  state: EnrollmentState;
  /** `creation`: when LoreHub completed its creation; `backlog`: decided by a later discovery pass (enrollBacklog); `admin`. */
  decidedBy: "creation" | "backlog" | "admin";
  /** While the default branch has no checkpoint: enqueue its head only, or all its revisions. */
  firstSight: "head" | "all";
  decidedAt: number;
}

/**
 * The one discovery target limit an enrollment must fit in, shared with the configured targets
 * (design section 7.2): `configured` targets take one each; an enrolled repository takes one
 * unless a configured target already follows it (`covered`, keys from `enrollmentKey`: the ids
 * discovery last saw for its configured targets), in which case it is counted once, as the
 * configured target.
 *
 * `resolved` (F104): every configured target's coverage is known (its latest repository listing
 * succeeded). While it is not, an automatic decision that finds no room is deferred instead of
 * recorded as `not_enrolled`: a configured target not resolved yet may follow an enrolled
 * repository, so the count may be too high. Enrolling while there is room is always safe (credit
 * only lowers the count).
 */
export interface DiscoveryCapacity {
  limit: number;
  configured: number;
  covered: ReadonlySet<string>;
  resolved: boolean;
}

/** The key of `covered`. */
export const enrollmentKey = (server: string, repositoryId: string): string => `${server}/${repositoryId}`;

/** How a discovery capacity is used now. */
export interface DiscoveryUsage {
  limit: number;
  configured: number;
  /** Enrolled repositories that take a slot (not followed by a configured target). */
  enrolled: number;
  /** Enrolled repositories a configured target follows (counted once, as that target). */
  coveredByConfiguration: number;
  /** Slots left: limit − configured − enrolled (negative when over: discovery then leaves the newest enrollments out). */
  free: number;
  notEnrolled: number;
  unenrolled: number;
  /** Repositories created through LoreHub with no decision yet (deferred, or discovery was off). */
  undecided: number;
}

/** How long a principal's `lastSeenAt` may lag before a request writes it again (writes stay rare). */
export const PRINCIPAL_SEEN_REFRESH_MS = 3_600_000;

function checkPrincipalRef(p: PrincipalRef): void {
  if (typeof p?.issuer !== "string" || p.issuer.length < 1 || p.issuer.length > 255) throw new TypeError("a principal's issuer must be 1 to 255 characters");
  if (typeof p.subject !== "string" || p.subject.length < 1 || p.subject.length > 255) throw new TypeError("a principal's subject must be 1 to 255 characters");
}

function checkRepositoryKey(r: RepositoryKey): void {
  if (typeof r?.server !== "string" || !/^[0-9a-f]{16}$/.test(r.server)) throw new TypeError("server must be a server key (16 hex)");
  if (typeof r.repositoryId !== "string" || !/^[0-9a-f]{32}$/.test(r.repositoryId)) throw new TypeError("repositoryId must be 32 hex");
}

function checkServerKey(server: unknown): void {
  if (typeof server !== "string" || !/^[0-9a-f]{16}$/.test(server)) throw new TypeError("server must be a server key (16 hex)");
}

function checkEmail(email: unknown): void {
  if (email !== null && (typeof email !== "string" || email.length < 1 || email.length > 320)) throw new TypeError("email must be null or 1 to 320 characters");
}

function checkRepositoryName(name: unknown): void {
  if (name !== undefined && (typeof name !== "string" || name.length < 1 || name.length > 255)) throw new TypeError("repositoryName must be 1 to 255 characters");
}

/** A concurrent writer changed a row this transaction had loaded (should not happen under BEGIN IMMEDIATE). */
export class ConcurrentUpdateError extends Error {
  constructor(jobId: string) {
    super(`job ${jobId} changed under this transaction`);
    this.name = "ConcurrentUpdateError";
  }
}

const INSERT_JOB = `INSERT INTO jobs (${JOB_COLUMNS.join(", ")}, row_version) VALUES (${JOB_COLUMNS.map(() => "?").join(", ")}, 1)`;
const UPDATE_JOB = `UPDATE jobs SET ${JOB_COLUMNS.slice(1).map(c => `${c} = ?`).join(", ")}, row_version = row_version + 1
  WHERE id = ? AND row_version = ?`;
const UPSERT_ATTEMPT = `INSERT INTO job_attempts (job_id, attempt_id, cycle, runner_id, generation, claimed_at, ended_at, outcome, code, result_digest)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (job_id, attempt_id) DO UPDATE SET ended_at = excluded.ended_at, outcome = excluded.outcome, code = excluded.code,
    result_digest = excluded.result_digest
  WHERE job_attempts.cycle = excluded.cycle AND job_attempts.runner_id = excluded.runner_id
    AND job_attempts.generation = excluded.generation AND job_attempts.claimed_at = excluded.claimed_at`;
const INSERT_EVENT = `INSERT INTO job_events (job_id, at, cycle, rule, kind, from_state, to_state, attempt_id, runner_id, caller_runner_id, code)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export class SqliteJobStore implements JobStore {
  readonly clock: Clock;
  readonly path: string;
  readonly #db: Database;
  readonly #random: (bytes: number) => Uint8Array;
  readonly #statements = new Map<string, StatementSync>();
  #inTransaction = false;
  #closed = false;

  constructor(options: SqliteJobStoreOptions) {
    this.clock = options.clock;
    this.path = options.path;
    this.#random = options.random ?? (n => randomBytes(n));
    const memory = options.path === ":memory:";
    const { DatabaseSync } = loadSqlite();
    if (!memory) createPrivateFile(options.path);
    const db = new DatabaseSync(options.path, { enableForeignKeyConstraints: true });
    try {
      configure(db, { memory, busyTimeoutMs: options.busyTimeoutMs ?? 5000 });
      migrate(db, () => this.clock.now());
    } catch (error) {
      db.close();
      throw error;
    }
    this.#db = db;
    connections.set(this, db);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  // ----- writes -----

  /**
   * T1 or T2. `hint.repositoryName`: the repository name the job was enqueued with (a hint for
   * cloning, never identity), written in the same transaction; a later enqueue updates it.
   */
  enqueue(key: JobKey, hint: { repositoryName?: string } = {}): EnqueueResult {
    checkJobKey(key);
    const name = hint.repositoryName;
    checkRepositoryName(name);
    return this.#write(now => this.#enqueueIn(now, key, name));
  }

  #enqueueIn(now: number, key: JobKey, name: string | undefined): EnqueueResult {
    const existing = this.#loadByKey(key);
    let out: EnqueueResult;
    if (existing) {
      const result = transition(existing.job, { kind: "enqueue" }, now);
      this.#save(existing, result);
      out = { job: result.job, created: false, answer: result.answer! };
    } else {
      const seq = this.#sql("SELECT seq FROM sqlite_sequence WHERE name = 'jobs'").get() as { seq: number } | undefined;
      const result = createJob(String((seq?.seq ?? 0) + 1), key, now);
      this.#save(null, result);
      out = { job: result.job, created: true, answer: result.answer! };
    }
    if (name !== undefined) {
      this.#sql("INSERT INTO job_hints (job_id, repository_name) VALUES (?, ?) ON CONFLICT (job_id) DO UPDATE SET repository_name = excluded.repository_name")
        .run(jobRowId(out.job.id)!, name);
    }
    return out;
  }

  // ----- discovery checkpoints (migration 3, stage 7a) -----

  /** The checkpoint of one monitored branch: the newest revision discovery has enqueued; null if none yet. */
  discoveryCheckpoint(at: CheckpointRef): DiscoveryCheckpoint | null {
    checkCheckpointRef(at);
    return this.#read(() => {
      const row = this.#sql("SELECT revision, updated_at FROM discovery_checkpoints WHERE server = ? AND repository_id = ? AND branch = ?")
        .get(at.server, at.repositoryId, at.branch) as { revision: string; updated_at: number } | undefined;
      return row ? deepFreeze({ ...at, revision: row.revision, updatedAt: row.updated_at }) : null;
    });
  }

  /**
   * Enqueues discovered revisions (oldest first, each like `enqueue`) and moves the branch's
   * checkpoint to `checkpoint`, in one transaction: either all of it is recorded or none.
   */
  recordDiscovery(input: { keys: readonly JobKey[]; repositoryName: string; checkpoint: CheckpointRef & { revision: string } }): EnqueueResult[] {
    input.keys.forEach(checkJobKey);
    checkRepositoryName(input.repositoryName);
    checkCheckpointRef(input.checkpoint);
    if (!/^[0-9a-f]{64}$/.test(input.checkpoint.revision)) throw new TypeError("the checkpoint revision must be 64 hex");
    return this.#write(now => {
      const results = input.keys.map(key => this.#enqueueIn(now, key, input.repositoryName));
      const c = input.checkpoint;
      this.#sql(`INSERT INTO discovery_checkpoints (server, repository_id, branch, revision, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (server, repository_id, branch) DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at`)
        .run(c.server, c.repositoryId, c.branch, c.revision, now);
      return results;
    });
  }

  /** The repository name hint of a job (null: none recorded). */
  repositoryNameOf(id: string): string | null {
    return this.#read(() => {
      const rowId = jobRowId(id);
      if (rowId === null) return null;
      const row = this.#sql("SELECT repository_name FROM job_hints WHERE job_id = ?").get(rowId) as { repository_name: string } | undefined;
      return row?.repository_name ?? null;
    });
  }

  // ----- runners (migration 2) -----

  /** Adds a runner record. The caller makes the token and passes its hash; the id is random. */
  addRunner(input: { name: string; kind?: RunnerKind; tokenHash: string; servers: readonly string[]; repositories?: readonly string[] | null }): RunnerRecord {
    const kind = input.kind ?? "reports";
    if (!RUNNER_KINDS.includes(kind)) throw new TypeError("a runner's kind must be reports or builds");
    if (typeof input.name !== "string" || !RUNNER_NAME.test(input.name)) throw new TypeError("a runner name is 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit");
    if (!/^[0-9a-f]{64}$/.test(input.tokenHash)) throw new TypeError("tokenHash must be 64 hex");
    if (!Array.isArray(input.servers) || input.servers.length === 0 || !input.servers.every(k => /^[0-9a-f]{16}$/.test(k))) throw new TypeError("servers must be a non-empty list of server keys");
    const repositories = input.repositories ?? null;
    if (repositories !== null && (!Array.isArray(repositories) || repositories.length === 0 || !repositories.every(r => /^[0-9a-f]{32}$/.test(r)))) {
      throw new TypeError("repositories must be null or a non-empty list of repository ids");
    }
    return this.#write(now => {
      if (this.#sql("SELECT 1 FROM runners WHERE name = ?").get(input.name)) throw new RunnerExistsError(input.name);
      const id = Buffer.from(this.#random(16)).toString("hex");
      const servers = [...new Set(input.servers)].sort();
      const repos = repositories === null ? null : [...new Set(repositories)].sort();
      this.#sql("INSERT INTO runners (id, name, kind, token_hash, servers, repositories, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)")
        .run(id, input.name, kind, input.tokenHash, JSON.stringify(servers), repos === null ? null : JSON.stringify(repos), now);
      return deepFreeze({ id, name: input.name, kind, tokenHash: input.tokenHash, servers, repositories: repos, createdAt: now, revokedAt: null });
    });
  }

  /** Revokes a runner by name (once; a second revocation changes nothing). Null: no such runner. */
  revokeRunner(name: string): RunnerRecord | null {
    return this.#write(now => {
      const row = this.#sql("SELECT * FROM runners WHERE name = ?").get(name);
      if (!row) return null;
      if ((row as { revoked_at: number | null }).revoked_at === null) this.#sql("UPDATE runners SET revoked_at = ? WHERE name = ?").run(now, name);
      return decodeRunner(this.#sql("SELECT * FROM runners WHERE name = ?").get(name)!);
    });
  }

  /** Every runner record, revoked ones included, by name. */
  listRunners(): RunnerRecord[] {
    return this.#read(() => this.#sql("SELECT * FROM runners ORDER BY name").all().map(decodeRunner));
  }

  // ----- principals and repository grants (migration 4, D031; docs/access-control.md) -----
  // Every read is its own transaction, so a grant revoked is gone from the next check.

  /**
   * Records a request of a verified principal: adds it the first time (with no grant), updates
   * its email when the provider sends another, and refreshes `lastSeenAt` at most every
   * `refreshMs`. Most calls only read.
   */
  seePrincipal(p: PrincipalRef & { email: string | null }, refreshMs = PRINCIPAL_SEEN_REFRESH_MS): PrincipalRecord {
    checkPrincipalRef(p);
    checkEmail(p.email);
    const current = this.#read(() => this.#principal(p));
    if (current && current.email === p.email && current.lastSeenAt !== null && this.clock.now() - current.lastSeenAt < refreshMs) return current;
    return this.#write(now => {
      this.#sql(`INSERT INTO principals (issuer, subject, email, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (issuer, subject) DO UPDATE SET email = excluded.email, last_seen_at = excluded.last_seen_at`)
        .run(p.issuer, p.subject, p.email, now, now);
      return this.#principal(p)!;
    });
  }

  /** Every principal with its grants, by issuer then subject. */
  principals(): PrincipalWithGrants[] {
    return this.#read(() => {
      const grants = this.#sql("SELECT * FROM repository_grants ORDER BY server, repository_name, repository_id").all();
      return this.#sql("SELECT * FROM principals ORDER BY issuer, subject").all().map(row => deepFreeze({
        ...decodePrincipal(row),
        grants: grants.filter(g => g.principal_id === row.id).map(decodeGrant),
      }));
    });
  }

  /** The principals whose recorded email is `email` (compared without case). Lookup only: grants are kept by issuer and subject. */
  principalsByEmail(email: string): PrincipalRecord[] {
    checkEmail(email);
    return this.#read(() => this.#sql("SELECT * FROM principals WHERE lower(email) = lower(?) ORDER BY issuer, subject").all(email).map(decodePrincipal));
  }

  /**
   * Lets `principal` read `repository`, as `role` (default read). A principal not seen yet is
   * recorded (with no email). The upsert never lowers a role: granting `read` to an owner keeps
   * the owner (S1, F095), so the existing admin command can't demote anyone by accident.
   * `created`: false when the grant existed already (its recorded name is then updated);
   * `role`: the role the grant has now.
   */
  grantRepository(principal: PrincipalRef, repository: RepositoryKey & { repositoryName: string }, role: GrantRole = "read"): { created: boolean; role: GrantRole } {
    checkPrincipalRef(principal);
    checkRepositoryKey(repository);
    checkRepositoryName(repository.repositoryName);
    checkRole(role);
    return this.#write(now => {
      const id = this.#ensurePrincipal(principal, now);
      const existed = this.#grantRole(id, repository) !== null;
      this.#upsertGrant(id, repository, repository.repositoryName, role, now);
      return { created: !existed, role: this.#grantRole(id, repository)! };
    });
  }

  /**
   * Removes `principal`'s grant on `repository`. False: there was none. Throws GrantError
   * `last_owner`, and removes nothing, when it is the repository's only owner grant, unless
   * `orphan` (the repository then has no owner).
   */
  revokeRepository(principal: PrincipalRef, repository: RepositoryKey, options: { orphan?: boolean } = {}): boolean {
    return this.revokeGrant(principal, repository, options).role !== null;
  }

  /** As revokeRepository, with what was removed: its role (null: no grant) and whether the repository is now without an owner. */
  revokeGrant(principal: PrincipalRef, repository: RepositoryKey, options: { orphan?: boolean } = {}): { role: GrantRole | null; orphaned: boolean } {
    checkPrincipalRef(principal);
    checkRepositoryKey(repository);
    return this.#write(() => {
      const p = this.#principal(principal);
      const role = p ? this.#grantRole(p.id, repository) : null;
      if (!p || role === null) return { role: null, orphaned: false };
      const orphaned = role === "owner" && this.#ownerCount(repository) === 1;
      if (orphaned && options.orphan !== true) throw new GrantError("last_owner", "this is the repository's only owner: transfer ownership first, or revoke with --orphan");
      this.#sql("DELETE FROM repository_grants WHERE principal_id = ? AND server = ? AND repository_id = ?").run(p.id, repository.server, repository.repositoryId);
      return { role, orphaned };
    });
  }

  /**
   * Makes `principal`'s owner grant a read grant. `changed` false: it was read already. Throws
   * GrantError `grant_not_found` (no grant) or `last_owner` (the only owner).
   */
  demoteOwner(principal: PrincipalRef, repository: RepositoryKey): { changed: boolean } {
    checkPrincipalRef(principal);
    checkRepositoryKey(repository);
    return this.#write(() => {
      const p = this.#principal(principal);
      const role = p ? this.#grantRole(p.id, repository) : null;
      if (!p || role === null) throw new GrantError("grant_not_found", "this principal has no grant on this repository");
      if (role === "read") return { changed: false };
      if (this.#ownerCount(repository) === 1) throw new GrantError("last_owner", "this is the repository's only owner: transfer ownership instead");
      this.#sql("UPDATE repository_grants SET role = 'read' WHERE principal_id = ? AND server = ? AND repository_id = ?").run(p.id, repository.server, repository.repositoryId);
      return { changed: true };
    });
  }

  /**
   * In one transaction: `to` becomes an owner of `repository` (recorded if not seen yet), and
   * `from`, when given, stops being one (its grant removed, or kept as read with `keepRead`).
   * Throws GrantError `not_owner` when `from` is not an owner. A transfer to the same principal
   * changes nothing (it never demotes the owner). `changed`: whether anything was written.
   */
  transferOwnership(repository: RepositoryKey & { repositoryName: string }, to: PrincipalRef, from?: PrincipalRef | null, options: { keepRead?: boolean } = {}): { changed: boolean } {
    checkRepositoryKey(repository);
    checkRepositoryName(repository.repositoryName);
    checkPrincipalRef(to);
    if (from) checkPrincipalRef(from);
    return this.#write(now => {
      const fromRecord = from ? this.#principal(from) : null;
      if (from && (!fromRecord || this.#grantRole(fromRecord.id, repository) !== "owner")) {
        throw new GrantError("not_owner", "the principal to transfer from is not an owner of this repository");
      }
      const toId = this.#ensurePrincipal(to, now);
      const wasOwner = this.#grantRole(toId, repository) === "owner";
      if (fromRecord && fromRecord.id === toId) return { changed: false };
      this.#upsertGrant(toId, repository, repository.repositoryName, "owner", now);
      if (fromRecord) {
        if (options.keepRead === true) {
          this.#sql("UPDATE repository_grants SET role = 'read' WHERE principal_id = ? AND server = ? AND repository_id = ?").run(fromRecord.id, repository.server, repository.repositoryId);
        } else {
          this.#sql("DELETE FROM repository_grants WHERE principal_id = ? AND server = ? AND repository_id = ?").run(fromRecord.id, repository.server, repository.repositoryId);
        }
      }
      // Defence in depth: `to` is an owner now, so the repository has one.
      if (this.#ownerCount(repository) < 1) throw new Error("a transfer left the repository without an owner");
      return { changed: !wasOwner || fromRecord !== null };
    });
  }

  /** The repository ids of server `server` that have at least one owner grant. */
  ownedRepositoryIds(server: string): Set<string> {
    if (typeof server !== "string" || !/^[0-9a-f]{16}$/.test(server)) throw new TypeError("server must be a server key (16 hex)");
    return this.#read(() => new Set(this.#sql("SELECT DISTINCT repository_id FROM repository_grants WHERE server = ? AND role = 'owner'").all(server)
      .map(r => r.repository_id as string)));
  }

  /** Every principal with a grant on `repository`, owners first, then by email and subject. */
  repositoryGrants(repository: RepositoryKey): Collaborator[] {
    checkRepositoryKey(repository);
    return this.#read(() => this.#collaborators(repository));
  }

  // ----- owner operations (self-service S1, design section 4.8) -----
  // Each is one transaction that first checks the caller's owner grant on exactly this server key
  // and repository id, so a caller demoted or revoked meanwhile can't complete the change. They
  // read and write the grant tables only: no Lore call, no name.

  /** The grants on `repository`, for one of its owners. Throws GrantError `not_owner` for anyone else. */
  collaborators(owner: PrincipalRef, repository: RepositoryKey, community: boolean): { repositoryName: string; community: boolean; collaborators: Collaborator[] } {
    checkPrincipalRef(owner);
    checkRepositoryKey(repository);
    return this.#read(() => {
      const name = this.#requireOwner(owner, repository);
      const marked = this.#sql("SELECT 1 FROM community_repositories WHERE server = ? AND repository_id = ?").get(repository.server, repository.repositoryId) !== undefined;
      return deepFreeze({ repositoryName: name, community: community && marked, collaborators: this.#collaborators(repository) });
    });
  }

  /**
   * For an owner of `repository`: lets `target`, who must have signed in once (SS-7), read it.
   * Never changes an owner: GrantError `owner_change_admin_only` when the target is one.
   * `created`: false when the target could read it already.
   */
  addCollaborator(owner: PrincipalRef, repository: RepositoryKey, target: PrincipalLookup): { created: boolean; collaborator: Collaborator } {
    checkPrincipalRef(owner);
    checkRepositoryKey(repository);
    checkLookup(target);
    return this.#write(now => {
      const name = this.#requireOwner(owner, repository);
      const t = this.#lookup(target);
      const role = t ? this.#grantRole(t.id, repository) : null;
      if (role === "owner") throw new GrantError("owner_change_admin_only", "this person is an owner; only the administrator changes owners");
      if (!t || t.lastSeenAt === null) throw new GrantError("principal_not_found", "nobody has signed in to LoreHub with this identity yet: ask them to open LoreHub once");
      if (role === null) this.#upsertGrant(t.id, repository, name, "read", now);
      return { created: role === null, collaborator: deepFreeze({ issuer: t.issuer, subject: t.subject, email: t.email, role: "read" as const }) };
    });
  }

  /**
   * For an owner of `repository`: removes `target`'s read grant. Never removes an owner (the
   * caller included): GrantError `owner_change_admin_only`; `grant_not_found` when there is none.
   */
  removeCollaborator(owner: PrincipalRef, repository: RepositoryKey, target: PrincipalRef): { collaborator: Collaborator } {
    checkPrincipalRef(owner);
    checkRepositoryKey(repository);
    checkPrincipalRef(target);
    return this.#write(() => {
      this.#requireOwner(owner, repository);
      const t = this.#principal(target);
      const role = t ? this.#grantRole(t.id, repository) : null;
      if (!t || role === null) throw new GrantError("grant_not_found", "this person has no access to this repository");
      if (role === "owner") throw new GrantError("owner_change_admin_only", "this person is an owner; only the administrator changes owners");
      this.#sql("DELETE FROM repository_grants WHERE principal_id = ? AND server = ? AND repository_id = ?").run(t.id, repository.server, repository.repositoryId);
      return { collaborator: deepFreeze({ issuer: t.issuer, subject: t.subject, email: t.email, role }) };
    });
  }

  /** Marks `repository` as a community repository, or unmarks it (`enabled` false). Returns whether anything changed. */
  setCommunityRepository(repository: RepositoryKey & { repositoryName: string }, enabled: boolean): boolean {
    checkRepositoryKey(repository);
    checkRepositoryName(repository.repositoryName);
    return this.#write(now => {
      if (!enabled) return Number(this.#sql("DELETE FROM community_repositories WHERE server = ? AND repository_id = ?").run(repository.server, repository.repositoryId).changes) > 0;
      return Number(this.#sql("INSERT INTO community_repositories (server, repository_id, repository_name, enabled_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
        .run(repository.server, repository.repositoryId, repository.repositoryName, now).changes) > 0;
    });
  }

  /** Every community repository (whether community visibility is on is the configuration's business). */
  communityRepositories(): RepositoryEntry[] {
    return this.#read(() => this.#sql("SELECT * FROM community_repositories ORDER BY server, repository_name, repository_id").all().map(r => decodeEntry(r, "enabled_at")));
  }

  /**
   * The repositories `principal` may read: its grants, plus the community repositories when
   * `community`. Each repository once, with the strongest reason: owner > read > community.
   */
  readableRepositories(principal: PrincipalRef, community: boolean): ReadableRepository[] {
    checkPrincipalRef(principal);
    return this.#read(() => {
      const rows = this.#sql(`SELECT g.server, g.repository_id, g.role AS access FROM repository_grants g JOIN principals p ON p.id = g.principal_id
        WHERE p.issuer = ? AND p.subject = ?`).all(principal.issuer, principal.subject);
      if (community) rows.push(...this.#sql("SELECT server, repository_id, 'community' AS access FROM community_repositories").all());
      const strongest = new Map<string, ReadableRepository>();
      for (const r of rows) {
        const entry = { server: r.server as string, repositoryId: r.repository_id as string, access: r.access as RepositoryAccess };
        const key = `${entry.server}/${entry.repositoryId}`;
        const seen = strongest.get(key);
        if (!seen || ACCESS_RANK[entry.access] > ACCESS_RANK[seen.access]) strongest.set(key, entry);
      }
      return [...strongest.values()];
    });
  }

  /** Whether `principal` may read `repository`: a grant, or a community repository when `community`. */
  canReadRepository(principal: PrincipalRef, repository: RepositoryKey, community: boolean): boolean {
    checkPrincipalRef(principal);
    checkRepositoryKey(repository);
    return this.#read(() => {
      if (this.#sql(`SELECT 1 FROM repository_grants g JOIN principals p ON p.id = g.principal_id
        WHERE p.issuer = ? AND p.subject = ? AND g.server = ? AND g.repository_id = ?`).get(principal.issuer, principal.subject, repository.server, repository.repositoryId)) return true;
      return community && this.#sql("SELECT 1 FROM community_repositories WHERE server = ? AND repository_id = ?").get(repository.server, repository.repositoryId) !== undefined;
    });
  }

  // ----- repository creators and provisioning intents (migration 6, self-service S2) -----
  // Every transition out of `pending` is a conditional update (`… AND state = 'pending'`): the
  // first one wins, and an ended intent never changes (a trigger refuses it as well).

  /** Lets `principal` create repositories through LoreHub on server key `server` (recorded if not seen yet). `created`: false when it could already. */
  allowCreator(principal: PrincipalRef, server: string): { created: boolean } {
    checkPrincipalRef(principal);
    checkServerKey(server);
    return this.#write(now => {
      const id = this.#ensurePrincipal(principal, now);
      const changes = this.#sql("INSERT INTO repository_creators (principal_id, server, allowed_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(id, server, now).changes;
      return { created: Number(changes) > 0 };
    });
  }

  /**
   * Stops `principal` creating on `server`. Intents it was already admitted for stay pending and
   * are completed as usual (the request was authorized when it was admitted, and Lore may already
   * have the repository): `pending` lists them, for the administrator to abandon if wanted.
   */
  denyCreator(principal: PrincipalRef, server: string): { removed: boolean; pending: ProvisioningIntent[] } {
    checkPrincipalRef(principal);
    checkServerKey(server);
    return this.#write(() => {
      const p = this.#principal(principal);
      if (!p) return { removed: false, pending: [] };
      const removed = Number(this.#sql("DELETE FROM repository_creators WHERE principal_id = ? AND server = ?").run(p.id, server).changes) > 0;
      const pending = this.#sql(`${INTENT_SELECT} WHERE v.principal_id = ? AND v.server = ? AND v.state = 'pending' ORDER BY v.requested_at`).all(p.id, server).map(decodeIntent);
      return { removed, pending };
    });
  }

  /** Every creator (of one server key when given), by server then email and subject. */
  creators(server?: string): CreatorRecord[] {
    if (server !== undefined) checkServerKey(server);
    return this.#read(() => this.#sql(`SELECT c.server, c.allowed_at, p.issuer, p.subject, p.email FROM repository_creators c JOIN principals p ON p.id = c.principal_id
      WHERE ?1 IS NULL OR c.server = ?1 ORDER BY c.server, p.email IS NULL, lower(p.email), p.subject`).all(server ?? null)
      .map(r => deepFreeze({ issuer: r.issuer as string, subject: r.subject as string, email: r.email as string | null, server: r.server as string, allowedAt: r.allowed_at as number })));
  }

  /** The server keys where `principal` is an allowed creator. */
  creatorServers(principal: PrincipalRef): string[] {
    checkPrincipalRef(principal);
    return this.#read(() => this.#sql(`SELECT c.server FROM repository_creators c JOIN principals p ON p.id = c.principal_id WHERE p.issuer = ? AND p.subject = ? ORDER BY c.server`)
      .all(principal.issuer, principal.subject).map(r => r.server as string));
  }

  /**
   * Admission's reservation (design section 4.2, step 2), in one transaction: rechecks that
   * `principal` is a creator on `server`, that no pending intent holds the name there, and every
   * limit counting pending intents; then chooses a random repository id (one no intent, grant or
   * community mark has used) and inserts the pending intent. Throws ProvisioningError, with
   * nothing written, when refused. The caller has validated the name and description.
   */
  reserveProvisioning(input: { principal: PrincipalRef; server: string; name: string; description: string; limits: ProvisioningLimits }): ProvisioningIntent {
    const { principal, server, name, description, limits } = input;
    checkPrincipalRef(principal);
    checkServerKey(server);
    if (typeof name !== "string" || name.length < 1 || name.length > 100) throw new TypeError("name must be 1 to 100 characters");
    if (typeof description !== "string" || description.length > 1000) throw new TypeError("description must be at most 1000 characters");
    return this.#write(now => {
      const p = this.#principal(principal);
      if (!p || !this.#sql("SELECT 1 FROM repository_creators WHERE principal_id = ? AND server = ?").get(p.id, server)) {
        throw new ProvisioningError("not_creator", "you may not create repositories on this server");
      }
      if (this.#sql("SELECT 1 FROM repository_provisioning WHERE server = ? AND name = ? AND state = 'pending'").get(server, name)) {
        throw new ProvisioningError("name_pending", "a repository with this name is already being created");
      }
      const count = (sql: string, ...params: (string | number)[]) => Number(this.#sql(sql).get(...params)!.n);
      const ownedHere = count(`SELECT count(*) AS n FROM repository_provisioning v JOIN repository_grants g ON g.server = v.server AND g.repository_id = v.repository_id
        WHERE v.state = 'complete' AND v.server = ? AND g.principal_id = ? AND g.role = 'owner'`, server, p.id);
      const pendingHere = count("SELECT count(*) AS n FROM repository_provisioning WHERE principal_id = ? AND server = ? AND state = 'pending'", p.id, server);
      const pendingMine = count("SELECT count(*) AS n FROM repository_provisioning WHERE principal_id = ? AND state = 'pending'", p.id);
      const serverPending = count("SELECT count(*) AS n FROM repository_provisioning WHERE server = ? AND state = 'pending'", server);
      const serverOwned = count(`SELECT count(*) AS n FROM repository_provisioning v WHERE v.state = 'complete' AND v.server = ?
        AND EXISTS (SELECT 1 FROM repository_grants g WHERE g.server = v.server AND g.repository_id = v.repository_id AND g.role = 'owner')`, server);
      const refuse = (limit: keyof ProvisioningLimits, what: string) => {
        throw new ProvisioningError("quota_exceeded", `${what} (limit ${limits[limit]})`, limit);
      };
      if (pendingMine + 1 > limits.pendingPerPrincipal) refuse("pendingPerPrincipal", "you already have repositories being created");
      if (ownedHere + pendingHere + 1 > limits.ownedPerPrincipal) refuse("ownedPerPrincipal", "you have reached the number of repositories you may create on this server");
      if (serverPending + 1 > limits.pendingPerServer) refuse("pendingPerServer", "too many repositories are being created on this server");
      if (serverOwned + serverPending + 1 > limits.perServer) refuse("perServer", "this server has reached the number of repositories LoreHub may create on it");
      const recent = this.#sql("SELECT count(*) AS n, min(requested_at) AS oldest FROM repository_provisioning WHERE principal_id = ? AND requested_at > ?").get(p.id, now - HOUR_MS)!;
      if (Number(recent.n) + 1 > limits.admissionsPerHour) {
        throw new ProvisioningError("quota_exceeded", `you have asked for too many repositories in the last hour (limit ${limits.admissionsPerHour})`,
          "admissionsPerHour", Math.max(1, Number(recent.oldest) + HOUR_MS - now));
      }
      let repositoryId: string;
      do {
        repositoryId = Buffer.from(this.#random(16)).toString("hex");
      } while (this.#sql(`SELECT 1 FROM repository_provisioning WHERE repository_id = ?1
        UNION ALL SELECT 1 FROM repository_grants WHERE repository_id = ?1 UNION ALL SELECT 1 FROM community_repositories WHERE repository_id = ?1`).get(repositoryId));
      this.#sql(`INSERT INTO repository_provisioning (repository_id, server, name, description, principal_id, state, failure, listed_name, creates, next_attempt_at, requested_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, 0, ?, ?, ?)`).run(repositoryId, server, name, description, p.id, now, now, now);
      return this.#intent(repositoryId)!;
    });
  }

  /** One intent by its repository id. */
  provisioningIntent(repositoryId: string): ProvisioningIntent | null {
    if (typeof repositoryId !== "string" || !/^[0-9a-f]{32}$/.test(repositoryId)) return null;
    return this.#read(() => this.#intent(repositoryId));
  }

  /** Intents, newest first: of one requester and/or state when given; at most `limit` (default 100). */
  provisioningIntents(filter: { requester?: PrincipalRef; state?: ProvisioningState; limit?: number } = {}): ProvisioningIntent[] {
    if (filter.requester) checkPrincipalRef(filter.requester);
    if (filter.state !== undefined && !PROVISIONING_STATES.includes(filter.state)) throw new TypeError("state must be pending, complete, failed or abandoned");
    const limit = filter.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("limit must be a positive integer");
    return this.#read(() => this.#sql(`${INTENT_SELECT} WHERE (?1 IS NULL OR (p.issuer = ?1 AND p.subject = ?2)) AND (?3 IS NULL OR v.state = ?3)
      ORDER BY v.requested_at DESC, v.repository_id LIMIT ?4`).all(filter.requester?.issuer ?? null, filter.requester?.subject ?? null, filter.state ?? null, limit).map(decodeIntent));
  }

  /** Pending intents on these server keys whose next attempt is due, oldest request first, at most `limit`. */
  dueProvisioning(servers: readonly string[], limit: number): ProvisioningIntent[] {
    servers.forEach(checkServerKey);
    return this.#read(now => this.#sql(`${INTENT_SELECT} WHERE v.state = 'pending' AND v.next_attempt_at <= ? AND v.server IN (SELECT value FROM json_each(?))
      ORDER BY v.requested_at, v.repository_id LIMIT ?`).all(now, JSON.stringify(servers), limit).map(decodeIntent));
  }

  /** How many intents are in each state. */
  provisioningCounts(): Record<ProvisioningState, number> {
    return this.#read(() => {
      const counts = Object.fromEntries(PROVISIONING_STATES.map(s => [s, 0])) as Record<ProvisioningState, number>;
      for (const r of this.#sql("SELECT state, count(*) AS n FROM repository_provisioning GROUP BY state").all()) counts[r.state as ProvisioningState] = Number(r.n);
      return counts;
    });
  }

  /** Counts one more native create call, before it is made. Null: the intent is not pending (nothing changed). */
  recordProvisioningCreate(repositoryId: string): ProvisioningIntent | null {
    return this.#pendingUpdate(repositoryId, "creates = creates + 1", []);
  }

  /** Sets when the intent may next be attempted (`delayMs` from now; 0: at once). Null: not pending. */
  deferProvisioning(repositoryId: string, delayMs: number): ProvisioningIntent | null {
    if (!Number.isSafeInteger(delayMs) || delayMs < 0) throw new TypeError("delayMs must be a non-negative integer");
    return this.#pendingUpdate(repositoryId, "next_attempt_at = ?2 + ?3", [delayMs]);
  }

  /**
   * Completes a pending intent, in one transaction with its requester's owner grant on exactly its
   * repository id, under `listedName` (the name Lore listed the id under). False, with nothing
   * written: the intent was not pending (it ended meanwhile, and nothing is granted).
   *
   * S3: with `discovery` (automatic discovery is configured), the same transaction decides the
   * repository's enrollment: `enrolled` (all revisions on first sight) when the shared target
   * limit has room, else `not_enrolled`; the repository is created and owned either way. Without
   * it, or when there is no room and `discovery.resolved` is false (F104), nothing is decided now:
   * a later discovery pass decides it (enrollBacklog).
   */
  completeProvisioning(repositoryId: string, listedName: string, discovery: DiscoveryCapacity | null = null): boolean {
    checkRepositoryName(listedName);
    if (discovery) checkCapacity(discovery);
    return this.#write(now => {
      const row = this.#sql("SELECT principal_id, server FROM repository_provisioning WHERE repository_id = ? AND state = 'pending'").get(repositoryId);
      if (!row) return false;
      this.#sql("UPDATE repository_provisioning SET state = 'complete', listed_name = ?, updated_at = ? WHERE repository_id = ? AND state = 'pending'").run(listedName, now, repositoryId);
      const repository = { server: row.server as string, repositoryId };
      this.#upsertGrant(row.principal_id as number, repository, listedName, "owner", now);
      if (discovery && !this.#enrollment(repository)) this.#decideEnrollment(repository, listedName, discovery, "creation", "all", now);
      return true;
    });
  }

  /** Ends a pending intent as failed. False: it was not pending. */
  failProvisioning(repositoryId: string, failure: ProvisioningFailure): boolean {
    if (!["name_taken", "invalid_name", "refused", "id_taken", "retries_exhausted"].includes(failure)) throw new TypeError("unknown provisioning failure");
    return this.#pendingUpdate(repositoryId, "state = 'failed', failure = ?3", [failure]) !== null;
  }

  /** Ends a pending intent as abandoned (the administrator; the caller checks that no attempt is active). False: it was not pending. */
  abandonProvisioning(repositoryId: string): boolean {
    return this.#pendingUpdate(repositoryId, "state = 'abandoned'", []) !== null;
  }

  // ----- discovery enrollments (migration 7, self-service S3) -----
  // Every check of the shared target limit and the write it allows are one transaction, so two
  // decisions (an administrator's enrollment, a creation completing) can't both take the last slot.

  /** One repository's enrollment, or null when nothing has been decided for it. */
  discoveryEnrollment(repository: RepositoryKey): DiscoveryEnrollment | null {
    checkRepositoryKey(repository);
    return this.#read(() => this.#enrollment(repository));
  }

  /** Enrollments (in one state when given), oldest decision first. */
  discoveryEnrollments(filter: { state?: EnrollmentState } = {}): DiscoveryEnrollment[] {
    if (filter.state !== undefined && !ENROLLMENT_STATES.includes(filter.state)) throw new TypeError("state must be enrolled, not_enrolled or unenrolled");
    return this.#read(() => this.#sql("SELECT * FROM discovery_enrollments WHERE ?1 IS NULL OR state = ?1 ORDER BY decided_at, server, repository_id")
      .all(filter.state ?? null).map(decodeEnrollment));
  }

  /** How `capacity` is used by the enrollments now. */
  discoveryUsage(capacity: DiscoveryCapacity): DiscoveryUsage {
    checkCapacity(capacity);
    return this.#read(() => {
      const rows = this.#sql("SELECT server, repository_id, state FROM discovery_enrollments").all();
      const undecided = Number(this.#sql(`SELECT count(*) AS n FROM repository_provisioning v WHERE v.state = 'complete'
        AND NOT EXISTS (SELECT 1 FROM discovery_enrollments e WHERE e.server = v.server AND e.repository_id = v.repository_id)`).get()!.n);
      const enrolled = rows.filter(r => r.state === "enrolled");
      const covered = enrolled.filter(r => capacity.covered.has(enrollmentKey(r.server as string, r.repository_id as string))).length;
      const taking = enrolled.length - covered;
      return {
        limit: capacity.limit, configured: capacity.configured, enrolled: taking, coveredByConfiguration: covered,
        free: capacity.limit - capacity.configured - taking,
        notEnrolled: rows.filter(r => r.state === "not_enrolled").length, unenrolled: rows.filter(r => r.state === "unenrolled").length, undecided,
      };
    });
  }

  /**
   * The administrator enrolls a repository (first sight: head only), whatever was decided before,
   * within the shared limit: `full` (nothing written) when there is no room; `already` when it is
   * enrolled (nothing changes).
   */
  enrollDiscovery(repository: RepositoryKey & { repositoryName: string }, capacity: DiscoveryCapacity): { outcome: "enrolled" | "already" | "full"; enrollment: DiscoveryEnrollment | null } {
    checkRepositoryKey(repository);
    checkRepositoryName(repository.repositoryName);
    checkCapacity(capacity);
    return this.#write(now => {
      const before = this.#enrollment(repository);
      if (before?.state === "enrolled") return { outcome: "already" as const, enrollment: before };
      if (!this.#hasRoom(repository, capacity)) return { outcome: "full" as const, enrollment: before };
      this.#setEnrollment(repository, repository.repositoryName, "enrolled", "admin", "head", now);
      return { outcome: "enrolled" as const, enrollment: this.#enrollment(repository) };
    });
  }

  /**
   * The administrator unenrolls a repository: recorded as `unenrolled` whether or not anything
   * was decided before (also for a repository not created yet, or one LoreHub didn't create), so
   * no automatic enrollment ever enrolls it again. `changed`: false when it was unenrolled already.
   */
  unenrollDiscovery(repository: RepositoryKey & { repositoryName?: string | null }): { changed: boolean; enrollment: DiscoveryEnrollment } {
    checkRepositoryKey(repository);
    if (repository.repositoryName !== undefined && repository.repositoryName !== null) checkRepositoryName(repository.repositoryName);
    return this.#write(now => {
      const before = this.#enrollment(repository);
      if (before?.state === "unenrolled") return { changed: false, enrollment: before };
      this.#setEnrollment(repository, repository.repositoryName ?? before?.repositoryName ?? null, "unenrolled", "admin", before?.firstSight ?? "head", now);
      return { changed: true, enrollment: this.#enrollment(repository)! };
    });
  }

  /**
   * Decides every repository created through LoreHub (a complete intent) that has no enrollment
   * yet: those completed before migration 7 or while discovery was off, and those deferred
   * (`capacity.resolved` false). Oldest completion first, each `enrolled` while there is room,
   * else `not_enrolled` (or, while `capacity.resolved` is false, left for a later call); one
   * transaction. Repositories with a decision, the administrator's included, are left alone.
   *
   * First sight: all revisions for an intent completed at or after `allSince` (its creation was
   * deferred while discovery ran, so its whole history is new), else the head only (pushes may
   * predate discovery). Returns the decisions made.
   */
  enrollBacklog(capacity: DiscoveryCapacity, allSince: number = Number.POSITIVE_INFINITY): DiscoveryEnrollment[] {
    checkCapacity(capacity);
    return this.#write(now => {
      const rows = this.#sql(`SELECT v.server, v.repository_id, v.listed_name, v.updated_at FROM repository_provisioning v
        WHERE v.state = 'complete' AND NOT EXISTS (SELECT 1 FROM discovery_enrollments e WHERE e.server = v.server AND e.repository_id = v.repository_id)
        ORDER BY v.updated_at, v.repository_id`).all();
      return rows.flatMap(r => {
        const repository = { server: r.server as string, repositoryId: r.repository_id as string };
        const decided = this.#decideEnrollment(repository, r.listed_name as string, capacity, "backlog", (r.updated_at as number) >= allSince ? "all" : "head", now);
        return decided ? [this.#enrollment(repository)!] : [];
      });
    });
  }

  #enrollment(repository: RepositoryKey): DiscoveryEnrollment | null {
    const row = this.#sql("SELECT * FROM discovery_enrollments WHERE server = ? AND repository_id = ?").get(repository.server, repository.repositoryId);
    return row ? decodeEnrollment(row) : null;
  }

  /** Whether `repository` fits in `capacity` now: free when a configured target follows it, else one more slot. */
  #hasRoom(repository: RepositoryKey, capacity: DiscoveryCapacity): boolean {
    if (capacity.covered.has(enrollmentKey(repository.server, repository.repositoryId))) return true;
    const taking = this.#sql("SELECT server, repository_id FROM discovery_enrollments WHERE state = 'enrolled'").all()
      .filter(r => !capacity.covered.has(enrollmentKey(r.server as string, r.repository_id as string))).length;
    return capacity.configured + taking + 1 <= capacity.limit;
  }

  /**
   * Automatic enrollment of a repository without a decision: enrolled when there is room, else
   * not_enrolled, but only once the coverage is known (F104); false when deferred (nothing written).
   */
  #decideEnrollment(repository: RepositoryKey, name: string, capacity: DiscoveryCapacity, by: "creation" | "backlog", firstSight: "head" | "all", now: number): boolean {
    const room = this.#hasRoom(repository, capacity);
    if (!room && !capacity.resolved) return false;
    this.#setEnrollment(repository, name, room ? "enrolled" : "not_enrolled", by, firstSight, now);
    return true;
  }

  #setEnrollment(repository: RepositoryKey, name: string | null, state: EnrollmentState, by: DiscoveryEnrollment["decidedBy"], firstSight: "head" | "all", now: number): void {
    this.#sql(`INSERT INTO discovery_enrollments (server, repository_id, repository_name, state, decided_by, first_sight, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (server, repository_id) DO UPDATE SET repository_name = excluded.repository_name, state = excluded.state, decided_by = excluded.decided_by,
        first_sight = excluded.first_sight, decided_at = excluded.decided_at`).run(repository.server, repository.repositoryId, name, state, by, firstSight, now);
  }

  /** `UPDATE … SET <set>, updated_at = now WHERE repository_id = ?1 AND state = 'pending'`; ?2 is now, ?3… are `params`. The updated intent, or null. */
  #pendingUpdate(repositoryId: string, set: string, params: (string | number)[]): ProvisioningIntent | null {
    if (typeof repositoryId !== "string" || !/^[0-9a-f]{32}$/.test(repositoryId)) return null;
    return this.#write(now => {
      const changed = Number(this.#sql(`UPDATE repository_provisioning SET ${set}, updated_at = ?2 WHERE repository_id = ?1 AND state = 'pending'`).run(repositoryId, now, ...params).changes);
      return changed > 0 ? this.#intent(repositoryId) : null;
    });
  }

  #intent(repositoryId: string): ProvisioningIntent | null {
    const row = this.#sql(`${INTENT_SELECT} WHERE v.repository_id = ?`).get(repositoryId);
    return row ? decodeIntent(row) : null;
  }

  #principal(p: PrincipalRef): PrincipalRecord | null {
    const row = this.#sql("SELECT * FROM principals WHERE issuer = ? AND subject = ?").get(p.issuer, p.subject);
    return row ? decodePrincipal(row) : null;
  }

  /** The principal's row id, recording it (with no email, never seen) if it is new. Inside a write transaction. */
  #ensurePrincipal(p: PrincipalRef, now: number): number {
    this.#sql("INSERT INTO principals (issuer, subject, email, created_at, last_seen_at) VALUES (?, ?, NULL, ?, NULL) ON CONFLICT (issuer, subject) DO NOTHING")
      .run(p.issuer, p.subject, now);
    return this.#principal(p)!.id;
  }

  /** A principal by identity, or by the email it last signed in with under `issuer` (GrantError `ambiguous_email` when several have). */
  #lookup(target: PrincipalLookup): PrincipalRecord | null {
    if ("subject" in target) return this.#principal(target);
    const found = this.#sql("SELECT * FROM principals WHERE lower(email) = lower(?) AND issuer = ? ORDER BY subject").all(target.email, target.issuer);
    if (found.length > 1) throw new GrantError("ambiguous_email", "more than one person has signed in with this email: add them by subject");
    return found.length === 1 ? decodePrincipal(found[0]!) : null;
  }

  #grantRole(principalId: number, repository: RepositoryKey): GrantRole | null {
    const row = this.#sql("SELECT role FROM repository_grants WHERE principal_id = ? AND server = ? AND repository_id = ?").get(principalId, repository.server, repository.repositoryId);
    return row ? row.role as GrantRole : null;
  }

  #ownerCount(repository: RepositoryKey): number {
    return Number(this.#sql("SELECT count(*) AS n FROM repository_grants WHERE server = ? AND repository_id = ? AND role = 'owner'").get(repository.server, repository.repositoryId)!.n);
  }

  /** Inserts or updates a grant; the role is never lowered (owner stays owner). */
  #upsertGrant(principalId: number, repository: RepositoryKey, name: string, role: GrantRole, now: number): void {
    this.#sql(`INSERT INTO repository_grants (principal_id, server, repository_id, repository_name, granted_at, role) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (principal_id, server, repository_id) DO UPDATE SET repository_name = excluded.repository_name,
        role = CASE WHEN excluded.role = 'owner' THEN 'owner' ELSE repository_grants.role END`)
      .run(principalId, repository.server, repository.repositoryId, name, now, role);
  }

  /** The caller's owner grant's recorded repository name; GrantError `not_owner` without one. */
  #requireOwner(owner: PrincipalRef, repository: RepositoryKey): string {
    const row = this.#sql(`SELECT g.repository_name FROM repository_grants g JOIN principals p ON p.id = g.principal_id
      WHERE p.issuer = ? AND p.subject = ? AND g.server = ? AND g.repository_id = ? AND g.role = 'owner'`)
      .get(owner.issuer, owner.subject, repository.server, repository.repositoryId);
    if (!row) throw new GrantError("not_owner", "repository not found");
    return row.repository_name as string;
  }

  #collaborators(repository: RepositoryKey): Collaborator[] {
    return this.#sql(`SELECT p.issuer, p.subject, p.email, g.role FROM repository_grants g JOIN principals p ON p.id = g.principal_id
      WHERE g.server = ? AND g.repository_id = ? ORDER BY g.role = 'owner' DESC, p.email IS NULL, lower(p.email), p.subject`)
      .all(repository.server, repository.repositoryId)
      .map(r => deepFreeze({ issuer: r.issuer as string, subject: r.subject as string, email: r.email as string | null, role: r.role as GrantRole }));
  }

  claim(runner: RunnerInfo, options: ClaimOptions): Claimed | null {
    return this.#write(now => {
      // Rule E for every running job, written first so the candidates below see it.
      const running = this.#loadWhere("j.state = 'running' ORDER BY j.id");
      this.#saveAll(running, expireAll(running.map(l => l.job), now));
      // The claim loop over the queued jobs that are due (an index range); claimable() decides.
      const queued = this.#loadWhere("j.state = 'queued' AND j.available_at <= ? ORDER BY j.id", now);
      const loop = claimLoop(queued.map(l => l.job), runner, now, options.lockExists, this.#random);
      this.#saveAll(queued, loop.results);
      return loop.claimed ? { job: loop.claimed.result.job, token: loop.claimed.token, transition: loop.claimed.result } : null;
    });
  }

  apply(id: string, event: StoreEvent): TransitionResult {
    const kind = (event as { kind?: string }).kind;
    if (kind === "enqueue" || kind === "claim" || kind === "restart") throw new TypeError(`${kind} is not applied with apply()`);
    return this.#write(now => {
      const loaded = this.#require(id);
      const result = transition(loaded.job, event, now);
      this.#save(loaded, result);
      return result;
    });
  }

  sweep(): number {
    return this.#write(now => {
      const running = this.#loadWhere("j.state = 'running' ORDER BY j.id");
      const results = expireAll(running.map(l => l.job), now);
      this.#saveAll(running, results);
      return results.length;
    });
  }

  beginStartup(observations: ReadonlyMap<string, PublicationObservation>, host: HostIdentity): StartupOutcome {
    return this.#write(now => {
      const all = this.#loadWhere("1 ORDER BY j.id");
      const plan = planStartup(all.map(l => l.job), observations, host, now);
      if (plan.kind === "refuse") return deepFreeze({ kind: "refused", owners: plan.owners });
      // R0 only: the R2 plans are returned uncommitted (F044).
      this.#saveAll(all, plan.r0.map(s => s.transition));
      return deepFreeze({ kind: "started", r0: plan.r0, recoveries: plan.recoveries });
    });
  }

  completeRecovery(plan: RecoveryPlan, performed: readonly RecoveryAction[], synced: readonly RecoveryDirectory[]): RecoveryCompletion {
    return this.#write(now => {
      const loaded = this.#require(plan.jobId);
      const completion = completePublicationRecovery(loaded.job, plan, performed, synced, now);
      if (completion.kind === "committed") this.#save(loaded, completion.transition);
      return deepFreeze(completion);
    });
  }

  // ----- reads -----

  get(id: string): Job | null {
    return this.#read(now => {
      const loaded = this.#load(id);
      return loaded ? deepFreeze(observe(loaded.job, now)) : null;
    });
  }

  getByKey(key: JobKey): Job | null {
    checkJobKey(key);
    return this.#read(now => {
      const loaded = this.#loadByKey(key);
      return loaded ? deepFreeze(observe(loaded.job, now)) : null;
    });
  }

  findByReportKey(key: ReportKey): Job | null {
    checkReportKey(key);
    return this.#read(now => {
      // The unique key's index, by its first columns; the baseline is not part of a report key.
      const row = this.#sql(`${JOB_SELECT} WHERE j.server = ? AND j.repository_id = ? AND j.revision = ? AND j.processor_version = ? ORDER BY j.updated_at DESC, j.id DESC LIMIT 1`)
        .get(key.server, key.repositoryId, key.revision, key.processorVersion);
      return row ? deepFreeze(observe(this.#decode(row).job, now)) : null;
    });
  }

  list(): Job[] {
    return this.#read(now => this.#loadWhere("1 ORDER BY j.id").map(l => deepFreeze(observe(l.job, now))));
  }

  admitResult(id: string, offer: ResultOffer): Admission {
    return this.#read(now => admitResult(this.#require(id).job, offer, now));
  }

  history(id: string): readonly HistoryEntry[] {
    return this.#read(() => {
      this.#require(id);
      const rows = this.#sql("SELECT * FROM job_events WHERE job_id = ? ORDER BY seq").all(jobRowId(id)!);
      return Object.freeze(rows.map(r => deepFreeze(decodeEvent(r))));
    });
  }

  attempts(id: string): readonly AttemptRecord[] {
    return this.#read(() => {
      this.#require(id);
      const rows = this.#sql("SELECT * FROM job_attempts WHERE job_id = ? ORDER BY seq").all(jobRowId(id)!);
      return Object.freeze(rows.map(r => deepFreeze(decodeAttempt(r))));
    });
  }

  /**
   * An online, consistent copy of this store (`VACUUM INTO`, section 14.2) at `target`, which
   * must not exist. The copy is written beside the target, synced, checked and then linked into
   * place; see backup.ts.
   */
  backup(target: string): BackupResult {
    if (this.#inTransaction) throw new Error("backup inside a store transaction");
    return vacuumInto(this.#db, target);
  }

  /** A prepared statement, compiled once per connection. */
  #sql(source: string): StatementSync {
    let statement = this.#statements.get(source);
    if (!statement) {
      statement = this.#db.prepare(source);
      this.#statements.set(source, statement);
    }
    return statement;
  }

  // ----- transactions -----

  #write<T>(body: (now: number) => T): T {
    this.#enter();
    try {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        // `now` is read under the write lock: transaction times follow commit order.
        const out = body(this.clock.now());
        this.#db.exec("COMMIT");
        return out;
      } catch (error) {
        rollback(this.#db);
        throw error;
      }
    } finally {
      this.#inTransaction = false;
    }
  }

  #read<T>(body: (now: number) => T): T {
    this.#enter();
    try {
      this.#db.exec("BEGIN");
      try {
        const out = body(this.clock.now());
        this.#db.exec("COMMIT");
        return out;
      } catch (error) {
        rollback(this.#db);
        throw error;
      }
    } finally {
      this.#inTransaction = false;
    }
  }

  /** A callback (lockExists, isAlive, the clock) calling back into the store would nest a transaction: refused. */
  #enter(): void {
    if (this.#closed) throw new Error("the job store is closed");
    if (this.#inTransaction) throw new Error("the job store was called from inside one of its own transactions");
    this.#inTransaction = true;
  }

  // ----- rows -----

  #load(id: string): Loaded | null {
    const rowId = jobRowId(id);
    if (rowId === null) return null;
    const row = this.#sql(`${JOB_SELECT} WHERE j.id = ?`).get(rowId);
    return row ? this.#decode(row) : null;
  }

  #require(id: string): Loaded {
    const loaded = this.#load(id);
    if (!loaded) throw new UnknownJobError(id);
    return loaded;
  }

  #loadByKey(key: JobKey): Loaded | null {
    const row = this.#sql(`${JOB_SELECT} WHERE j.server = ? AND j.repository_id = ? AND j.revision = ? AND j.baseline = ? AND j.processor_version = ?`)
      .get(key.server, key.repositoryId, key.revision, key.baseline, key.processorVersion);
    return row ? this.#decode(row) : null;
  }

  #loadWhere(where: string, ...params: number[]): Loaded[] {
    return this.#sql(`${JOB_SELECT} WHERE ${where}`).all(...params).map(row => this.#decode(row));
  }

  /** A jobs row and its attempt's record (read in the caller's transaction). */
  #decode(row: Record<string, unknown>): Loaded {
    const attemptRow = row.attempt_id === null ? undefined : this.#sql(ATTEMPT_SELECT).get(row.id as number, row.attempt_id as string);
    return decodeJob(row, attemptRow);
  }

  /** Saves each result over the loaded row of its job (a job may have several results; each save advances its version). */
  #saveAll(loaded: readonly Loaded[], results: readonly TransitionResult[]): void {
    const byId = new Map(loaded.map(l => [l.job.id, l]));
    for (const result of results) {
      const before = byId.get(result.job.id);
      if (!before) throw new Error(`result for job ${result.job.id}, which this transaction did not load`);
      byId.set(result.job.id, this.#save(before, result));
    }
  }

  /**
   * Writes one result: the job row if it changed (compare-and-set), the attempt record if the
   * attempt changed, and the history rows. `before` null: T1, a new row.
   */
  #save(before: Loaded | null, result: TransitionResult): Loaded {
    const job = result.job;
    let version = before?.version ?? 1;
    if (!before) {
      this.#sql(INSERT_JOB).run(...jobColumns(job));
    } else if (job !== before.job) {
      const [id, ...rest] = jobColumns(job);
      const r = this.#sql(UPDATE_JOB).run(...rest, id, before.version);
      if (r.changes !== 1) throw new ConcurrentUpdateError(job.id);
      version += 1;
    }
    for (const record of attemptRecordsOf(before?.job ?? null, result)) {
      const r = this.#sql(UPSERT_ATTEMPT).run(...attemptColumns(record));
      if (r.changes !== 1) throw new Error(`attempt ${record.attemptId} of job ${job.id}: its identity does not match the stored record`);
    }
    for (const h of result.history) this.#sql(INSERT_EVENT).run(...eventColumns(h));
    deepFreeze(result);
    return { job, version };
  }
}

const INTENT_SELECT = `SELECT v.*, p.issuer, p.subject, p.email FROM repository_provisioning v JOIN principals p ON p.id = v.principal_id`;

function decodeIntent(row: Record<string, unknown>): ProvisioningIntent {
  return deepFreeze({
    repositoryId: row.repository_id as string, server: row.server as string, name: row.name as string, description: row.description as string,
    requester: { issuer: row.issuer as string, subject: row.subject as string, email: row.email as string | null },
    state: row.state as ProvisioningState, failure: row.failure as ProvisioningFailure | null, listedName: row.listed_name as string | null,
    creates: row.creates as number, nextAttemptAt: row.next_attempt_at as number, requestedAt: row.requested_at as number, updatedAt: row.updated_at as number,
  });
}

function decodeEnrollment(row: Record<string, unknown>): DiscoveryEnrollment {
  return deepFreeze({
    server: row.server as string, repositoryId: row.repository_id as string, repositoryName: row.repository_name as string | null,
    state: row.state as EnrollmentState, decidedBy: row.decided_by as DiscoveryEnrollment["decidedBy"], firstSight: row.first_sight as "head" | "all",
    decidedAt: row.decided_at as number,
  });
}

function checkCapacity(c: DiscoveryCapacity): void {
  if (!Number.isSafeInteger(c?.limit) || c.limit < 0) throw new TypeError("capacity.limit must be a non-negative integer");
  if (!Number.isSafeInteger(c.configured) || c.configured < 0) throw new TypeError("capacity.configured must be a non-negative integer");
  if (!(c.covered instanceof Set)) throw new TypeError("capacity.covered must be a Set");
  if (typeof c.resolved !== "boolean") throw new TypeError("capacity.resolved must be a boolean");
}

function decodeRunner(row: Record<string, unknown>): RunnerRecord {
  return deepFreeze({
    id: row.id as string, name: row.name as string, kind: row.kind as RunnerKind, tokenHash: row.token_hash as string,
    servers: JSON.parse(row.servers as string) as string[],
    repositories: row.repositories === null ? null : JSON.parse(row.repositories as string) as string[],
    createdAt: row.created_at as number, revokedAt: row.revoked_at as number | null,
  });
}

function decodePrincipal(row: Record<string, unknown>): PrincipalRecord {
  return deepFreeze({
    id: row.id as number, issuer: row.issuer as string, subject: row.subject as string, email: row.email as string | null,
    createdAt: row.created_at as number, lastSeenAt: row.last_seen_at as number | null,
  });
}

function decodeEntry(row: Record<string, unknown>, at: "granted_at" | "enabled_at"): RepositoryEntry {
  return deepFreeze({ server: row.server as string, repositoryId: row.repository_id as string, repositoryName: row.repository_name as string, at: row[at] as number });
}

function decodeGrant(row: Record<string, unknown>): GrantEntry {
  return deepFreeze({ ...decodeEntry(row, "granted_at"), role: row.role as GrantRole });
}

function checkRole(role: unknown): void {
  if (!GRANT_ROLES.includes(role as GrantRole)) throw new TypeError("role must be read or owner");
}

function checkLookup(target: PrincipalLookup): void {
  if (typeof target === "object" && target !== null && "subject" in target) return checkPrincipalRef(target);
  const email = (target as { email?: unknown })?.email;
  if (typeof email !== "string") throw new TypeError("name the principal by issuer and subject, or by email");
  checkEmail(email);
  if (typeof target?.issuer !== "string" || target.issuer.length < 1 || target.issuer.length > 255) throw new TypeError("a principal's issuer must be 1 to 255 characters");
}

/** A job id is the decimal row id; anything else names no job. */
function jobRowId(id: string): number | null {
  if (typeof id !== "string" || !/^[1-9][0-9]{0,15}$/.test(id)) return null;
  const n = Number(id);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Sets and checks the connection's pragmas: WAL (a file) and synchronous=FULL (PD-18), foreign
 * keys, the busy timeout, and the SQLite version. A file that is not an empty database or a
 * LoreHub job store of a known version is refused first, unchanged.
 */
function configure(db: Database, options: { memory: boolean; busyTimeoutMs: number }): void {
  const one = <T>(sql: string) => db.prepare(sql).get() as T;
  // The busy timeout first: preparing any statement reads the schema, which waits for a shared
  // lock, and without a timeout a connection opened while another process briefly holds the file
  // (opening, or checkpointing as it closes) fails at once with "database is locked".
  setBusyTimeout(db, options.busyTimeoutMs);
  checkSqliteVersion(one<{ v: string }>("SELECT sqlite_version() AS v").v);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA trusted_schema = OFF");
  // Refuse a file this store did not make before anything below writes to it (WAL changes the header).
  db.exec("BEGIN");
  try {
    inspectSchema(db);
    db.exec("COMMIT");
  } catch (error) {
    rollback(db);
    throw error;
  }
  const mode = one<{ journal_mode: string }>("PRAGMA journal_mode = WAL").journal_mode;
  if (mode !== (options.memory ? "memory" : "wal")) throw new Error(`the job store could not enable WAL (journal_mode is ${mode})`);
  db.exec("PRAGMA synchronous = FULL");
  if (one<{ synchronous: number }>("PRAGMA synchronous").synchronous !== 2) throw new Error("the job store could not set synchronous=FULL");
  if (one<{ foreign_keys: number }>("PRAGMA foreign_keys").foreign_keys !== 1) throw new Error("the job store could not enable foreign keys");
}

/** Creates a missing database file readable by its owner only (POSIX; SQLite gives -wal and -shm the same mode). */
function createPrivateFile(path: string): void {
  if (existsSync(path)) {
    if (!statSync(path).isFile()) throw new Error(`the job store path is not a file: ${path}`);
    return;
  }
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}
