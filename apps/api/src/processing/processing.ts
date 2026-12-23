/**
 * Durable report processing in the API (stage 4a; docs/design/report-processing-pipeline.md,
 * sections 7–10 and 12; notes in docs/processing.md).
 *
 * `Processing.open` runs the whole start-up sequence of section 10.3 synchronously, before any
 * listener opens and before the publisher thread starts: job store, report store, publisher
 * registration, R1 (read-only), R0, R2 with fenced completion, reconciliation, spool cleanup,
 * admin token. Any failure stops the start with nothing half-done that the next start cannot
 * redo from disk.
 *
 * Afterwards every lifecycle change goes through `@lorehub/jobs` (the store's transactions);
 * this file never decides a transition itself. The main thread does only job store
 * transactions and HTTP; the report store is read and written by the publisher thread.
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, rmSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import {
  decideReconciliation, hashToken, isActive, planPublicationRecovery, reportKeyOf, systemClock, tokenMatches,
  type Clock, type HostIdentity, type Job, type JobKey, type PublicationObservation, type ReportObservation, type ResultVerdict, type RunnerInfo,
  type TransitionResult, type Answer,
} from "@lorehub/jobs";
import { SqliteJobStore, type RunnerKind, type RunnerRecord } from "@lorehub/jobs-sqlite";
import { PROCESSOR_VERSION, ReportStore, checkPublisher, defaultLockEnvironment, forbiddenStrings, machineDirectories, registerPublisher, type ReportKey } from "@lorehub/report-store";
import type { ConfiguredServer } from "../config.ts";
import { Capacity, type CapacityLimits, type Reservation } from "./capacity.ts";
import { hit, type Faults } from "./faults.ts";
import { lockPathOf, observePublication, observeReport, openReportStore, performActions, syncDirectory, type Performed, type PublishOutcome, type StoreScan } from "./publication.ts";
import { Publisher, PublisherFailedError } from "./publisher.ts";
import { ProgressMemory, processingView } from "./status.ts";
import type { ProcessingProgress, ReportProcessing } from "@lorehub/api-types";

export const SWEEP_MS = 15_000;
export const RECONCILE_MS = 10 * 60_000;
export const CLAIM_WAIT_MS = 25_000;
/** How often a waiting claim looks again without a wake-up (jobs whose `availableAt` has come). */
export const CLAIM_TICK_MS = 1000;

export const ADMIN_TOKEN_FILE = "admin.token";
export const JOB_STORE_FILE = "jobs.db";
export const SPOOL_DIR = "spool";
const SPOOL_NAME = /^[0-9a-f]{32}-[0-9a-f]{32}\.part$/;
const POSIX = process.platform !== "win32";

export type Log = (level: "info" | "warn" | "error", fields: Record<string, unknown>, message: string) => void;

/** The start was refused; nothing that a later start relies on was changed (R1), or the start stopped fail-closed. */
export class StartupRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartupRefusedError";
  }
}

export interface ProcessingOptions {
  dataDir: string;
  reportsDir: string;
  servers: ConfiguredServer[];
  /** Server id → server key. */
  serverKeys: ReadonlyMap<string, string>;
  log: Log;
  clock?: Clock;
  fault?: Faults | null;
  publisherTimeoutMs?: number;
  capacity?: Partial<CapacityLimits>;
  /** Host identity for R1 (tests make other pids look alive). */
  host?: HostIdentity;
  /** Tests only: awaited at steps of a result, to interleave other requests there. */
  hooks?: ProcessingHooks;
}

export interface ProcessingHooks {
  /** The body is complete; validation has not started. */
  beforeValidate?: (jobId: string) => Promise<void> | void;
  /** Validation is done; the commit (T6/T28) has not run. */
  beforeCommit?: (jobId: string) => Promise<void> | void;
  /** T6 is committed and the publisher owns the file; the publication has not been sent to the thread. */
  beforePublish?: (jobId: string) => Promise<void> | void;
  /** A reconciliation batch's reports are read; its decisions have not been applied. */
  afterReconcileRead?: (jobIds: string[]) => Promise<void> | void;
  /** The receiving counter has seen every declared byte; the last chunk is not yet written to the spool file. */
  bodyComplete?: (attemptId: string) => Promise<void> | void;
  /** Holds each chunk of a body before it is counted (F057's receipt-boundary test). */
  bodyChunk?: (attemptId: string, counted: number, body: Readable) => Promise<void> | void;
}

/** What the result route needs to decide, besides the reservation. */
export interface ResultCall {
  jobId: string;
  runnerId: string;
  token: string;
  /** From the `X-LoreHub-Digest` header. */
  digest: string;
}

/** An answer to a runner or admin call: status, JSON body, optional Retry-After. */
export interface Reply {
  status: number;
  body: Record<string, unknown>;
  retryAfter?: number;
}

export function replyOf(answer: Answer): Reply {
  const body: Record<string, unknown> = {};
  if (answer.code !== undefined) body.code = answer.code;
  if (answer.state !== undefined) body.state = answer.state;
  if (answer.leaseExpiresAt !== undefined) body.leaseExpiresAt = answer.leaseExpiresAt;
  if (answer.published !== undefined) body.published = answer.published;
  if (answer.generation !== undefined) body.generation = answer.generation;
  return { status: answer.status, body, ...(answer.retryAfterSeconds !== undefined && { retryAfter: answer.retryAfterSeconds }) };
}

/** Reads a small private file whole (at most `max` bytes) through one descriptor. */
export function readSmall(path: string, max: number): { text: string; mode: number; uid: number } {
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) throw new StartupRefusedError(`${path} is not a small regular file`);
    const buffer = Buffer.alloc(st.size);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, read);
      if (n === 0) break;
      read += n;
    }
    return { text: buffer.subarray(0, read).toString("utf8"), mode: Number(st.mode), uid: st.uid };
  } finally {
    closeSync(fd);
  }
}

/** Creates `path` with `content` exclusively, 0600, synced. */
export function writeExclusive(path: string, content: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

/**
 * Profile B (section 13.2): with processing on, the API's data and report directories are its own
 * and closed to every other user, so a runner under another OS user gets EACCES there (A36.6).
 * Creates `path` (0700) when missing; on POSIX refuses the start when it is not a directory, is a
 * link, belongs to another user, or grants group or other users any access. On Windows the
 * directory's ACL decides (documented).
 */
export function privateDirectory(path: string, what: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new StartupRefusedError(`the ${what} is not a directory: ${path}`);
  if (!POSIX) return;
  if (typeof process.getuid === "function" && Number(st.uid) !== process.getuid()) throw new StartupRefusedError(`the ${what} belongs to another user: ${path}`);
  if ((Number(st.mode) & 0o077) !== 0) throw new StartupRefusedError(`the ${what} is accessible to other users (mode ${(Number(st.mode) & 0o777).toString(8)}); make it 0700: ${path}`);
}

/**
 * The admin token (section 13.4): created at first start in `<dataDir>/admin.token` (0600), read
 * at every start. On POSIX a token file other users could read, or that another user owns,
 * refuses the start. On Windows the data directory's ACL protects it (documented).
 */
export function loadAdminToken(dataDir: string): { path: string; token: string; created: boolean } {
  const path = join(dataDir, ADMIN_TOKEN_FILE);
  let created = false;
  if (!existsSync(path)) {
    try {
      writeExclusive(path, `${randomBytes(32).toString("hex")}\n`);
      created = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  if (lstatSync(path).isSymbolicLink()) throw new StartupRefusedError(`the admin token file is a link: ${path}`);
  const file = readSmall(path, 1024);
  if (POSIX) {
    if ((file.mode & 0o077) !== 0) throw new StartupRefusedError(`the admin token file is readable by other users (mode ${(file.mode & 0o777).toString(8)}); make it 0600: ${path}`);
    if (typeof process.getuid === "function" && file.uid !== process.getuid()) throw new StartupRefusedError(`the admin token file belongs to another user: ${path}`);
  }
  const token = file.text.trim();
  if (!/^[0-9a-f]{64}$/.test(token)) throw new StartupRefusedError(`the admin token file does not hold a token: ${path}`);
  return { path, token, created };
}

/** A view of a job for runners' and admins' answers: never a token or its hash. */
export function jobView(job: Job, repositoryName: string | null = null): Record<string, unknown> {
  const a = job.attempt;
  return {
    id: job.id, key: job.key, repositoryName, state: job.state, cycle: job.cycle, replace: job.replace, replaceGeneration: job.replaceGeneration,
    availableAt: job.availableAt, claims: job.claims, failures: job.failures, deferrals: job.deferrals, interruptions: job.interruptions,
    attempt: a && {
      id: a.id, cycle: a.cycle, runnerId: a.runnerId, generation: a.generation, claimedAt: a.claimedAt, leaseExpiresAt: a.leaseExpiresAt,
      cancelRequested: a.cancelRequested, resultDigest: a.resultDigest, endedAt: a.endedAt, outcome: a.outcome, code: a.code,
    },
    publishedGeneration: job.publishedGeneration, external: job.external, code: job.code, lockLeft: job.lockLeft,
    createdAt: job.createdAt, updatedAt: job.updatedAt,
  };
}

/** What the start did, for the log and the tests. */
export interface StartupReport {
  r0: Array<{ jobId: string; row: string }>;
  recovered: Array<{ jobId: string; case: string; row: string; actions: number }>;
  reconciled: Array<{ jobId: string; row: string }>;
  invalidReports: string[];
  spoolRemoved: number;
  publisherRegistration: { path: string; created: boolean };
  adminTokenCreated: boolean;
}

export class Processing {
  readonly jobs: SqliteJobStore;
  readonly store: ReportStore;
  readonly capacity: Capacity;
  readonly publisher: Publisher;
  readonly clock: Clock;
  readonly startup: StartupReport;
  readonly adminTokenPath: string;
  readonly spoolDir: string;
  #adminTokenHash: string;
  #options: ProcessingOptions;
  #runnersByHash = new Map<string, RunnerRecord>();
  #waiters = new Set<() => void>();
  #waitingClaims = new Set<string>();
  #timers: NodeJS.Timeout[] = [];
  #tasks = new Set<Promise<unknown>>();
  #closed = false;
  readonly #progress = new ProgressMemory();
  /** Jobs left in `publishing` after an in-process recovery that could not complete (the next start recovers them). */
  readonly stuck = new Set<string>();
  /** Succeeded jobs whose report was invalid at the last reconciliation (listed, never touched). */
  invalidReports = new Set<string>();
  lastReconciliation: number | null = null;
  readonly #forbidden: string[];

  private constructor(options: ProcessingOptions, jobs: SqliteJobStore, store: ReportStore, startup: StartupReport, adminToken: { path: string; token: string }, spoolDir: string) {
    this.#options = options;
    this.jobs = jobs;
    this.store = store;
    this.clock = jobs.clock;
    this.startup = startup;
    this.adminTokenPath = adminToken.path;
    this.#adminTokenHash = hashToken(adminToken.token);
    this.spoolDir = spoolDir;
    this.capacity = new Capacity(spoolDir, options.capacity, {
      ...(options.hooks?.bodyComplete && { bodyComplete: options.hooks.bodyComplete }),
      ...(options.hooks?.bodyChunk && { bodyChunk: options.hooks.bodyChunk }),
    });
    this.publisher = new Publisher({
      reportsDir: store.root, fault: options.fault ?? null, timeoutMs: options.publisherTimeoutMs,
      log: (fields, message) => options.log("error", fields, message),
    });
    this.invalidReports = new Set(startup.invalidReports);
    this.lastReconciliation = this.clock.now();
    // The API's own directories and server URLs must never appear in a published report (section 10.1).
    const strings = new Set<string>();
    for (const server of options.servers) {
      for (const s of forbiddenStrings({ url: server.url, serverUrl: server.url, directories: [options.dataDir, store.root, spoolDir, ...machineDirectories()] })) strings.add(s);
    }
    this.#forbidden = [...strings];
    this.refreshRunners();
  }

  /**
   * The strings the publisher refuses in a result (section 10.1): this API's server URLs and its
   * own directories. A supervised runner gets them in its handshake, so that its producer withholds
   * an optional graph view the publisher would refuse instead of the whole result being refused.
   */
  get forbiddenStrings(): readonly string[] {
    return this.#forbidden;
  }

  /**
   * The start-up sequence of section 10.3. The data directory must already be locked by this
   * process (LoreBrowser's DataDirLock). Throws StartupRefusedError (or the underlying error);
   * then nothing is listening and the caller releases the data directory.
   */
  static open(options: ProcessingOptions): Processing {
    const log = options.log;
    const clock = options.clock ?? systemClock;
    const host: HostIdentity = options.host ?? { hostname: hostname(), pid: process.pid, isAlive: defaultLockEnvironment.isAlive };
    const jobs = new SqliteJobStore({ path: join(options.dataDir, JOB_STORE_FILE), clock });
    try {
      const store = openReportStore(options.reportsDir);
      const dataDirReal = realpathSync(options.dataDir);
      // Read-only before R1: another API's registration refuses the start with nothing changed (A34.8, A34.15).
      checkPublisher(store, dataDirReal, { hostname: host.hostname });

      // R1 then R0 (one call: R1 is read-only and refuses before R0 runs).
      const publishing = jobs.list().filter(j => j.state === "publishing");
      const observations = new Map<string, PublicationObservation>();
      for (const job of publishing) observations.set(job.id, observePublication(store, reportKeyOf(job.key), job.attempt!.generation));
      const begun = jobs.beginStartup(observations, host);
      if (begun.kind === "refused") {
        const who = begun.owners.map(o => `job ${o.jobId}: ${o.lockPath} names live process ${o.pid}`).join("; ");
        throw new StartupRefusedError(`another LoreHub process seems to be publishing into this report store (${who}). `
          + "Nothing was changed. Check that process; if it is not a LoreHub API, or it has stopped, delete the lock file(s) and start again.");
      }
      // R1 passed and R0 is committed: now the registration is created (or confirmed), atomically.
      const registration = registerPublisher(store, dataDirReal, { hostname: host.hostname });
      const startup: StartupReport = {
        r0: begun.r0.map(s => ({ jobId: s.transition.job.id, row: s.transition.row })),
        recovered: [], reconciled: [], invalidReports: [], spoolRemoved: 0, publisherRegistration: registration, adminTokenCreated: false,
      };
      for (const step of startup.r0) log("info", step, "start-up: a running attempt was ended (R0)");

      // R2: the file actions in order, then the fenced completion; any failure stops the start.
      for (const plan of begun.recoveries) {
        const job = jobs.get(plan.jobId)!;
        // F053: the actions, then the plan's durability barrier; completion needs both done.
        const done: Performed = performActions(store, reportKeyOf(job.key), plan.decision, dir => { hit(options.fault, "recovery-sync"); syncDirectory(dir); });
        const completion = jobs.completeRecovery(plan, done.performed, done.synced);
        if (completion.kind !== "committed") {
          throw new StartupRefusedError(`start-up recovery of job ${plan.jobId} could not complete (${completion.kind}${done.error ? `: ${done.error}` : ""}). `
            + "The job stays publishing; nothing else was changed for it. Fix the cause and start again.");
        }
        startup.recovered.push({ jobId: plan.jobId, case: plan.decision.case, row: completion.transition.row, actions: done.performed.length });
        log("info", { jobId: plan.jobId, case: plan.decision.case, row: completion.transition.row, lockLeft: plan.decision.lockLeft }, "start-up: publication recovered (R2)");
      }

      // Reconciliation of the two stores (main thread: nothing listens yet).
      for (const job of jobs.list()) {
        if (job.state !== "succeeded") continue;
        const decision = decideReconciliation(job, observeReport(store, reportKeyOf(job.key)));
        if (decision.kind === "invalid") startup.invalidReports.push(job.id);
        if (decision.kind !== "event") continue;
        const result = jobs.apply(job.id, decision.event);
        startup.reconciled.push({ jobId: job.id, row: result.row });
        log("warn", { jobId: job.id, row: result.row }, "start-up: the job store and the report store disagreed; reconciled");
      }

      // Every spool file: no job is publishing now and no request is in progress.
      const spoolDir = join(options.dataDir, SPOOL_DIR);
      try {
        mkdirSync(spoolDir, { mode: 0o700 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const st = lstatSync(spoolDir);
      if (!st.isDirectory() || st.isSymbolicLink()) throw new StartupRefusedError(`the spool is not a directory: ${spoolDir}`);
      if (POSIX && (Number(st.mode) & 0o077) !== 0) throw new StartupRefusedError(`the spool directory is accessible to other users; make it 0700: ${spoolDir}`);
      for (const name of readdirSync(spoolDir)) {
        if (!SPOOL_NAME.test(name)) {
          log("warn", { name }, "start-up: an unknown file in the spool directory was left in place");
          continue;
        }
        rmSync(join(spoolDir, name), { force: true });
        startup.spoolRemoved++;
      }

      const admin = loadAdminToken(options.dataDir);
      startup.adminTokenCreated = admin.created;
      return new Processing({ ...options, clock }, jobs, store, startup, admin, spoolDir);
    } catch (e) {
      jobs.close();
      throw e;
    }
  }

  /** Starts the publisher thread and the timers (sweep, reconciliation). After this, listeners may open. */
  async start(): Promise<void> {
    // Jobs of another processor version are never claimed by this version's runners (they claim
    // only their own version): say so at every start, so an upgrade that left jobs behind is seen.
    const stranded = this.otherVersionJobs();
    if (stranded.total > 0) {
      this.#options.log("warn", { processorVersion: PROCESSOR_VERSION, ...stranded.counts },
        `start-up: ${stranded.total} unfinished job(s) of another processor version will not be claimed; cancel them (lorehub-admin cancel) or re-enqueue chosen revisions (docs/operations.md, "Upgrading the processor version")`);
    }
    await this.publisher.start();
    this.#timers.push(setInterval(() => this.#sweep(), SWEEP_MS).unref());
    this.#timers.push(setInterval(() => { this.#track(this.reconcile()); }, RECONCILE_MS).unref());
  }

  /** Stops the timers, wakes waiting claims, lets publications finish (bounded), stops the thread, closes the job store. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const t of this.#timers) clearInterval(t);
    this.#wake();
    await Promise.allSettled([...this.#tasks]);
    await this.publisher.stop();
    this.jobs.close();
  }

  get closed(): boolean {
    return this.#closed;
  }

  #track<T>(task: Promise<T>): Promise<T> {
    this.#tasks.add(task);
    void task.finally(() => this.#tasks.delete(task)).catch(() => undefined);
    return task;
  }

  #sweep(): void {
    try {
      if (this.jobs.sweep() > 0) this.#wake();
      this.#progress.prune(id => this.jobs.get(id));
    } catch (e) {
      this.#options.log("error", { error: (e as Error).message }, "the lease sweep failed");
    }
  }

  // ---------------------------------------------------------------- page status (stage 5)

  /** Keeps a running attempt's latest progress (from its heartbeat), in memory only. */
  recordProgress(jobId: string, attemptId: string, progress: ProcessingProgress): void {
    this.#progress.record(jobId, attemptId, progress);
  }

  /** The job status of a report key for the browser API (section 16): one indexed read of the job store, rule E applied. Null: no job. */
  statusOf(key: ReportKey): ReportProcessing | null {
    const job = this.jobs.findByReportKey(key);
    if (!job) return null;
    return processingView(job, this.jobs.clock.now(), this.#progress.of(job.id));
  }

  // ---------------------------------------------------------------- authentication

  refreshRunners(): void {
    this.#runnersByHash = new Map(this.jobs.listRunners().filter(r => r.revokedAt === null).map(r => [r.tokenHash, r]));
  }

  /** The runner a bearer token belongs to (not revoked, and registered for this kind of work), or null. */
  runnerOf(token: string, kind: RunnerKind = "reports"): RunnerRecord | null {
    const runner = this.#runnersByHash.get(hashToken(token));
    return runner?.kind === kind ? runner : null;
  }

  isAdminToken(token: string): boolean {
    return tokenMatches(token, this.#adminTokenHash);
  }

  /** Registers a runner; the token is returned once and only its hash is kept. */
  addRunner(input: { name: string; kind?: RunnerKind; servers: string[]; repositories?: string[] | null }): { runner: RunnerRecord; token: string } {
    const token = randomBytes(32).toString("hex");
    const runner = this.jobs.addRunner({ ...input, tokenHash: hashToken(token) });
    this.refreshRunners();
    return { runner, token };
  }

  revokeRunner(name: string): RunnerRecord | null {
    const runner = this.jobs.revokeRunner(name);
    this.refreshRunners();
    // A waiting claim of this runner looks again now, sees the revocation and ends (F056).
    if (runner) this.#wake();
    return runner;
  }

  /** Whether this runner record is still registered and not revoked (checked before every claim). */
  isActive(runner: RunnerRecord): boolean {
    return this.#runnersByHash.get(runner.tokenHash)?.id === runner.id;
  }

  // ---------------------------------------------------------------- claims (section 7)

  #wake(): void {
    const waiters = [...this.#waiters];
    this.#waiters.clear();
    for (const w of waiters) w();
  }

  /** Wakes waiting claims (an enqueue, retry or replace made a job claimable). */
  notifyClaimable(): void {
    this.#wake();
  }

  /**
   * Waits for a wake-up or `ms`. The callback leaves the waiter set however it settles: a timed-out
   * wait must not stay in the set until the next wake-up (F055: idle polling would grow it).
   */
  #waitForWork(ms: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.#waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#waiters.add(done);
    });
  }

  /** Waiting-claim callbacks registered now (tests: bounded by the waiting claims). */
  get waiterCount(): number {
    return this.#waiters.size;
  }

  /** The runner's scope as the lifecycle needs it: its records' servers that it also says it serves. */
  runnerInfo(runner: RunnerRecord, servers: readonly string[], processorVersion: string): RunnerInfo {
    const offered = new Set(servers);
    return { id: runner.id, servers: runner.servers.filter(s => offered.has(s)), repositories: runner.repositories, processorVersion };
  }

  /**
   * One long-polling claim: claims at once if it can, else waits for a wake-up or the tick, up
   * to CLAIM_WAIT_MS. "busy": this runner already has a waiting claim (429). Null: nothing (204).
   * `gone()` says the client has gone; then nothing is claimed for it. "revoked": the runner was
   * revoked while its claim waited (F056); it gets no lease (401).
   */
  async claim(runner: RunnerRecord, info: RunnerInfo, gone: () => boolean, waitMs = CLAIM_WAIT_MS): Promise<{ job: Job; token: string; transition: TransitionResult } | "busy" | "revoked" | null> {
    if (this.#waitingClaims.has(runner.id)) return "busy";
    this.#waitingClaims.add(runner.id);
    try {
      const deadline = Date.now() + waitMs;
      for (;;) {
        if (gone() || this.#closed) return null;
        // Authenticated when the request arrived; the registration is checked again right before
        // each claim, in the same synchronous step as the claim's transaction.
        if (!this.isActive(runner)) return "revoked";
        const claimed = this.jobs.claim(info, { lockExists: key => existsSync(lockPathOf(this.store, reportKeyOf(key))) });
        if (claimed) return claimed;
        const left = deadline - Date.now();
        if (left <= 0) return null;
        await this.#waitForWork(Math.min(CLAIM_TICK_MS, left));
      }
    } finally {
      this.#waitingClaims.delete(runner.id);
    }
  }

  // ---------------------------------------------------------------- results (sections 9, 10.1, 10.4)

  /**
   * Admission from headers, before the body: the read-only guards and idempotency answers
   * (`admitResult`), then the capacity, in one synchronous step. A reply refuses (the body is
   * not read); a Reservation admits.
   */
  admit(call: ResultCall, contentLength: number): Reply | Reservation {
    const job = this.jobs.get(call.jobId);
    if (!job) return { status: 409, body: { code: "stale" } };
    const attemptId = job.attempt?.id ?? null;
    const admission = this.jobs.admitResult(call.jobId, { runnerId: call.runnerId, token: call.token, digest: call.digest, reserved: this.capacity.isReserved(attemptId) });
    if (!admission.proceed) return replyOf(admission.answer!);
    const reserved = this.capacity.admit(attemptId!, contentLength);
    if (reserved === "in_progress") return { status: 409, body: { code: "result_in_progress" }, retryAfter: 2 };
    if (reserved === "busy") return { status: 503, body: { code: "busy", message: "the API is receiving or publishing other results; send again later" }, retryAfter: 5 };
    return reserved;
  }

  /**
   * After the body arrived complete: validation in the publisher thread, then one transaction
   * (T6, T28, or a refusal when the attempt is no longer current). Not tied to the connection:
   * a client that has gone still gets its result decided. From T6 the publisher owns the file.
   */
  async decide(reservation: Reservation, call: ResultCall): Promise<Reply> {
    hit(this.#options.fault ?? null, "received");
    await this.#options.hooks?.beforeValidate?.(call.jobId);
    const job = this.jobs.get(call.jobId)!;
    let verdict: ResultVerdict;
    if (reservation.digest !== call.digest) {
      verdict = { kind: "refused", code: "digest_mismatch" };
    } else {
      try {
        verdict = await this.publisher.run<ResultVerdict>({ op: "validate", args: { spoolPath: reservation.spoolPath, key: job.key, forbidden: this.#forbidden } });
      } catch (e) {
        reservation.release();
        this.#options.log("error", { jobId: call.jobId, error: (e as Error).message }, "a result could not be validated; the runner will send it again");
        return { status: 503, body: { code: "busy", message: "the API could not validate the result; send it again" }, retryAfter: 5 };
      }
    }
    await this.#options.hooks?.beforeCommit?.(call.jobId);
    let result: TransitionResult;
    try {
      result = this.jobs.apply(call.jobId, { kind: "result_commit", runnerId: call.runnerId, token: call.token, digest: call.digest, verdict });
    } catch (e) {
      reservation.release();
      this.#options.log("error", { jobId: call.jobId, error: (e as Error).message }, "the result's transaction failed");
      return { status: 503, body: { code: "busy", message: "the API could not record the result; send it again" }, retryAfter: 5 };
    }
    if (result.row === "T6") {
      reservation.handOver(); // same synchronous step as the commit
      hit(this.#options.fault ?? null, "P1");
      this.#track(this.#publish(result.job, reservation));
    } else {
      reservation.release();
    }
    if (result.row === "T28") this.#options.log("warn", { jobId: call.jobId, code: result.answer?.code }, "a result was refused by validation");
    return replyOf(result.answer!);
  }

  /** P2–P5 for a job that T6 put in `publishing`; on any failure, recovery for that job (after the thread exited). */
  async #publish(job: Job, reservation: Reservation): Promise<void> {
    const attempt = job.attempt!;
    try {
      await this.#options.hooks?.beforePublish?.(job.id);
      let outcome: PublishOutcome;
      try {
        outcome = await this.publisher.run<PublishOutcome>({
          op: "publish",
          args: { key: job.key, generation: attempt.generation, spoolPath: reservation.spoolPath, digest: attempt.resultDigest!, replace: job.replace, replaceGeneration: job.replaceGeneration },
        });
      } catch (e) {
        this.#options.log("error", { jobId: job.id, error: (e as Error).message, threadFailed: e instanceof PublisherFailedError }, "publication failed; recovering the job");
        await this.recoverInProcess(job.id);
        return;
      }
      hit(this.#options.fault ?? null, "P4");
      if (!outcome.cleanup.ok) {
        // F053: G's lock or other files are not durably gone. P5 would end `publishing` and with it
        // the job's ownership of those files; recovery removes them first (or the job stays
        // `publishing` for the next start). A publication that happened stays published: report G
        // valid decides recovery first.
        this.#options.log("error", { jobId: job.id, event: outcome.event, error: outcome.cleanup.error }, "publication's cleanup failed; recovering the job");
        await this.recoverInProcess(job.id);
        return;
      }
      if ("detail" in outcome) this.#options.log("warn", { jobId: job.id, event: outcome.event, detail: outcome.detail }, "publication did not publish");
      if ("directorySync" in outcome && !outcome.directorySync.ok) {
        this.#options.log("warn", { jobId: job.id, error: outcome.directorySync.error }, "the report was published but its directory could not be synced");
      }
      const result = this.jobs.apply(job.id, outcome.event); // P5
      if (result.row === "T13" || result.row === "T14" || result.row === "T16") this.#wake();
    } catch (e) {
      this.#options.log("error", { jobId: job.id, error: (e as Error).message }, "recording the publication failed; the job stays publishing until the next start");
      this.stuck.add(job.id);
    } finally {
      reservation.release();
    }
  }

  /**
   * The recovery rule of section 10.3 for one job, in process: the failed thread has exited
   * (Publisher guarantees it before the failing request settles), the new thread observes and
   * performs, the main thread commits the fenced completion.
   */
  async recoverInProcess(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job || job.state !== "publishing") return;
    try {
      const seen = await this.publisher.run<PublicationObservation>({ op: "observe", args: { key: reportKeyOf(job.key), generation: job.attempt!.generation } });
      const plan = planPublicationRecovery(job, seen);
      const done = await this.publisher.run<Performed>({ op: "perform", args: { key: reportKeyOf(job.key), plan: { actions: [...plan.decision.actions], barrier: [...plan.decision.barrier] } } });
      // Fenced on the actions and the barrier (F053): a failed sync leaves the job publishing.
      const completion = this.jobs.completeRecovery(plan, done.performed, done.synced);
      if (completion.kind !== "committed") throw new Error(`recovery ${completion.kind}${done.error ? `: ${done.error}` : ""}`);
      this.stuck.delete(jobId);
      this.#options.log("warn", { jobId, case: plan.decision.case, row: completion.transition.row }, "publication recovered in process");
      if (completion.transition.job.state === "queued") this.#wake();
    } catch (e) {
      this.stuck.add(jobId);
      this.#options.log("error", { jobId, error: (e as Error).message }, "in-process recovery could not complete; the job stays publishing until the next start");
    }
  }

  // ---------------------------------------------------------------- reconciliation (section 10.3)

  /** The periodic reconciliation: reads in the publisher thread, fenced events on the main thread. */
  async reconcile(): Promise<Array<{ jobId: string; row: string }>> {
    const changed: Array<{ jobId: string; row: string }> = [];
    const succeeded = this.jobs.list().filter(j => j.state === "succeeded");
    const invalid = new Set<string>();
    try {
      for (let i = 0; i < succeeded.length; i += 50) {
        const batch = succeeded.slice(i, i + 50);
        const seen = await this.publisher.run<ReportObservation[]>({ op: "observeReports", args: { keys: batch.map(j => reportKeyOf(j.key)) } });
        await this.#options.hooks?.afterReconcileRead?.(batch.map(j => j.id));
        batch.forEach((job, n) => {
          // The decision, and so its generation fence, comes from the job as it was when its
          // report was read (`batch`), not from a re-read: a job republished since then (another
          // generation) must get RC.stale, not an event built from a stale observation.
          const decision = decideReconciliation(job, seen[n]!);
          if (decision.kind === "invalid") invalid.add(job.id);
          if (decision.kind !== "event") return;
          const result = this.jobs.apply(job.id, decision.event); // fenced: RC.stale if the job changed since it was read
          if (result.changed) {
            changed.push({ jobId: job.id, row: result.row });
            this.#options.log("warn", { jobId: job.id, row: result.row }, "the job store and the report store disagreed; reconciled");
          }
        });
      }
      this.invalidReports = invalid;
      this.lastReconciliation = this.clock.now();
      if (changed.some(c => c.row === "RC.report_missing")) this.#wake();
    } catch (e) {
      this.#options.log("error", { error: (e as Error).message }, "reconciliation failed; it runs again later");
    }
    return changed;
  }

  // ---------------------------------------------------------------- admin

  /** The generation of the key's report now, for `replace` (read in the thread). */
  async currentReport(key: JobKey): Promise<ReportObservation> {
    const [seen] = await this.publisher.run<ReportObservation[]>({ op: "observeReports", args: { keys: [reportKeyOf(key)] } });
    return seen!;
  }

  async scan(): Promise<StoreScan> {
    return this.publisher.run<StoreScan>({ op: "scan", args: {} });
  }

  /** The repository-name hint stored with the job, for claims. */
  repositoryNameOf(jobId: string): string | null {
    return this.jobs.repositoryNameOf(jobId);
  }

  serverKeyOf(serverId: string): string | undefined {
    return this.#options.serverKeys.get(serverId);
  }

  /** The configured server id of a server key (null: no configured server has it). */
  serverIdOf(serverKey: string): string | null {
    for (const [id, key] of this.#options.serverKeys) if (key === serverKey) return id;
    return null;
  }

  get processorVersion(): string {
    return PROCESSOR_VERSION;
  }

  /**
   * Unfinished jobs (queued, running, publishing) of a processor version other than this API's
   * (ES-6). This API's runners never claim them, so after an upgrade they stay until cancelled.
   * A running one whose lease is still valid means a runner of that version may still be working:
   * the upgrade procedure waits for none to remain. Lists at most `limit`, oldest first.
   */
  otherVersionJobs(limit = 50): {
    total: number;
    counts: Record<string, number>;
    jobs: Array<{ id: string; state: string; processorVersion: string; leaseActive: boolean }>;
  } {
    const now = this.clock.now();
    const stranded = this.jobs.list().filter(j => j.key.processorVersion !== PROCESSOR_VERSION && isActive(j.state));
    const counts: Record<string, number> = {};
    for (const j of stranded) counts[j.state] = (counts[j.state] ?? 0) + 1;
    return {
      total: stranded.length,
      counts,
      jobs: stranded.slice(0, limit).map(j => ({
        id: j.id, state: j.state, processorVersion: j.key.processorVersion,
        leaseActive: j.state === "running" && !!j.attempt && now < j.attempt.leaseExpiresAt,
      })),
    };
  }

  stats() {
    return {
      capacity: {
        receiving: this.capacity.receiving, downstream: this.capacity.downstream, bytes: this.capacity.bytes, limits: this.capacity.limits,
        reservedAttempts: this.capacity.reservedAttempts, peak: this.capacity.peak, leaked: this.capacity.leaked,
      },
      publisher: { pending: this.publisher.pending, busy: this.publisher.busy, starts: this.publisher.starts, failures: this.publisher.failures },
      waitingClaims: this.#waitingClaims.size,
      waiters: this.#waiters.size,
      progressEntries: this.#progress.size,
      tasks: this.#tasks.size,
    };
  }

  /** Waits until every publication started so far has finished (tests). */
  async idle(): Promise<void> {
    while (this.#tasks.size > 0) await Promise.allSettled([...this.#tasks]);
  }
}

/** Report keys of a job key (re-exported for routes). */
export type { ReportKey };
