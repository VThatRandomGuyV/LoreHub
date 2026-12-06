/**
 * The local processing runner (stage 4b; docs/design/report-processing-pipeline.md, sections 7,
 * 8, 10.4, 11 and 12; docs/runner.md).
 *
 *   claim (long poll) → work directory + owner record → worker (stage 1 producer) → envelope
 *   → POST result (resend by the I10 receipt rules) → remove the work directory → claim again
 *
 * The runner parent never loads the Lore SDK and never parses asset bytes: the worker does both
 * (produce.ts). One job at a time (section 11).
 *
 * **The lease, conservatively (sections 7, 8.3).** The runner's lease ends `leaseMs` after it
 * *sent* the last call that renewed it (the claim, or a heartbeat answered 200), on its own
 * monotonic clock; the API's `leaseExpiresAt` is never compared with it. Only a 200 heartbeat
 * renews it, never a 429, a 503 or a resend. When it ends, the runner kills its worker and
 * discards the attempt (the API has ended it by rule E by then, or will), and no call for that
 * attempt is made any more.
 *
 * **Heartbeats** come from the runner parent every `heartbeatMs` while the attempt is the
 * runner's: while the worker runs, while the result is sent and resent, while a failure is
 * reported. A transient answer (429, 503, none) is retried sooner, after Retry-After or a short
 * backoff. 410 (cancelled), 409 (any code) and any other answer end the attempt: the worker's tree
 * is killed, the result discarded, the work directory removed (A34.16, A35.14). `publishing`
 * means the API owns the job; heartbeats stop.
 *
 * **Results** (section 10.4, I10): `classifyResultAnswer` decides. 409 `result_in_progress`, 429,
 * 503 and no answer resend the same bytes with the same digest after `resendDelayMs` (Retry-After
 * respected), only while the lease is valid; 202, 200 and 422 are done; 409 `stale`,
 * `digest_conflict` or any other 409, and 410, discard; 400, 411 and 413 are a runner bug,
 * reported as `internal_error`.
 *
 * **Failures** go through the `failure` call with the producer's code; the API decides what the
 * code means (section 8.1). A worker that does not die after the kill gives `operator_required`:
 * the work directory is kept, and the runner stops (exit 4) and refuses to claim until an
 * operator has checked it (section 8.3).
 *
 * **Stopping** (a signal, or the supervising API closing stdin): no new claim; a running attempt
 * is ended at once (its worker killed, its work directory removed) and nothing is reported for
 * it: its lease expires and the API retries the job, or the API's next start ends it (R0).
 */
import { statfsSync } from "node:fs";
import { constants as osConstants, setPriority } from "node:os";
import { classifyFailureAnswer, classifyHeartbeatAnswer, classifyResultAnswer, HEARTBEAT_MS, LOCAL_LEASE_MS, resendDelayMs } from "@lorehub/jobs";
import { MAX_STORED_BYTES, PROCESSOR_VERSION, type ReportKey } from "@lorehub/report-store";
import { HANDLERS } from "@lorehub/cli/report/handlers";
import { errorText, produceEnvelope, type ProduceOptions, type Production } from "@lorehub/cli/report/produce";
import { sha256, type Called, type RunnerClient } from "./client.ts";
import type { RunnerConfig, RunnerServer } from "./config.ts";
import type { WorkDirectory, WorkRoot } from "./work-root.ts";

/** Exit codes of the runner process. */
export const RUNNER_EXIT = {
  /** Stopped on request. */
  stopped: 0,
  /** An unexpected error. */
  failed: 1,
  /** Usage or configuration. */
  usage: 2,
  /** Refused: the work root is in use or unsafe, the token is not accepted (revoked, wrong), or the API speaks another protocol. */
  refused: 3,
  /** An operator must look: a worker that may still run has kept its work directory. */
  operatorRequired: 4,
} as const;

export interface RunnerOutcome { code: typeof RUNNER_EXIT[keyof typeof RUNNER_EXIT]; reason: string }

/** Defaults are the production values; tests change them. */
export interface RunnerOptions extends Pick<ProduceOptions, "workerScript" | "workerEnv" | "killWaitMs" | "killTree"> {
  /** Operator messages (one line each, never a token). Default: stderr. */
  log?: (line: string) => void;
  /** Default HEARTBEAT_MS (15 s). */
  heartbeatMs?: number;
  /** The runner's own lease length. Default LOCAL_LEASE_MS (the API's 60 s). */
  leaseMs?: number;
  /** HTTP timeout of a claim: the API's long poll (25 s) plus a margin. Default 35 s. */
  claimTimeoutMs?: number;
  /** HTTP timeout of a heartbeat or failure call. Default 10 s. */
  callTimeoutMs?: number;
  /** HTTP timeout of one result upload (section 10.4: 5 min). */
  resultTimeoutMs?: number;
  /** The longest wait between claims after an error. Default 30 s. */
  maxIdleBackoffMs?: number;
  /** How long to wait before looking again when the disk is short. Default 60 s. */
  diskWaitMs?: number;
  /** The runner's monotonic clock in ms. Default performance.now. */
  now?: () => number;
  /** Observes what the runner does (tests). Synchronous; a throw is ignored. */
  onEvent?: (event: RunnerEvent) => void;
}

export type RunnerEvent =
  | { kind: "claimed"; jobId: string; generation: string }
  | { kind: "worker"; jobId: string; pid: number; workDir: string }
  | { kind: "heartbeat"; jobId: string; status: number | null; receipt: string }
  | { kind: "result"; jobId: string; status: number | null; code: string | null; receipt: string }
  | { kind: "failure"; jobId: string; code: string; status: number | null; receipt: string }
  | { kind: "ended"; jobId: string; outcome: AttemptOutcome; reason: string };

export type AttemptOutcome = "done" | "failed" | "discarded" | "operator_required";

export const HEARTBEAT_BACKOFF_MS: readonly number[] = Object.freeze([1000, 2000, 4000, 8000]);
const IDLE_BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000, 30_000];
/** The last bytes of a worker's output kept for the log of a failed attempt (section 11: a 64 KiB ring). */
export const WORKER_OUTPUT_RING_BYTES = 64 * 1024;
/** How much of that ring a failed attempt logs. */
const WORKER_OUTPUT_LOGGED_BYTES = 8 * 1024;

const JOB_ID = /^[1-9][0-9]{0,15}$/, HEX32 = /^[0-9a-f]{32}$/, HEX64 = /^[0-9a-f]{64}$/, SERVER_KEY = /^[0-9a-f]{16}$/, LEASE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** A repository name hint as the API stores it: one URL path segment (lore-client checks it again). */
const REPOSITORY_NAME = /^[^/\\?#\s]{1,255}$/;

/** A claim's job, as the runner uses it (checked: the API's answer is not trusted blindly). */
export interface ClaimedJob {
  jobId: string;
  key: ReportKey;
  repositoryName: string;
  generation: string;
  attempt: string;
  leaseToken: string;
  wallClockMs: number;
  maxReportBytes: number;
}

/** Parses a 200 claim answer. Null: malformed (it is then never acted on). */
export function parseClaim(body: unknown): ClaimedJob | null {
  const o = (v: unknown) => (typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null);
  const top = o(body), job = o(top?.job), key = o(job?.key), limits = o(job?.limits);
  if (!top || !job || !key || !limits) return null;
  const s = (v: unknown, re: RegExp) => typeof v === "string" && re.test(v);
  if (!s(job.id, JOB_ID) || !s(top.generation, HEX32) || !s(top.attempt, HEX32) || !s(top.leaseToken, LEASE_TOKEN)) return null;
  if (!s(key.server, SERVER_KEY) || !s(key.repositoryId, HEX32) || !s(key.revision, HEX64) || key.processorVersion !== PROCESSOR_VERSION) return null;
  if (!s(job.repositoryName, REPOSITORY_NAME)) return null;
  const wall = limits.wallClockMs, max = limits.maxReportBytes;
  if (!Number.isInteger(wall) || (wall as number) < 1000 || (wall as number) > 86_400_000) return null;
  if (!Number.isInteger(max) || (max as number) < 1) return null;
  return {
    jobId: job.id as string,
    key: { server: key.server as string, repositoryId: key.repositoryId as string, revision: key.revision as string, processorVersion: PROCESSOR_VERSION },
    repositoryName: job.repositoryName as string, generation: top.generation as string, attempt: top.attempt as string,
    leaseToken: top.leaseToken as string, wallClockMs: wall as number, maxReportBytes: Math.min(max as number, MAX_STORED_BYTES),
  };
}

const status = (c: Called) => (c.kind === "answer" ? c.status : null);
const describe = (c: Called) => (c.kind === "answer" ? `${c.status}${c.code ? ` ${c.code}` : ""}` : `no answer (${c.error})`);

/** Resolves after `ms`, or at once when `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Why an attempt was ended before its result was decided. */
type AbortReason = "cancelled" | "stale" | "lease" | "stopping";

/** One attempt: its lease, its heartbeats, its abort signal. */
class Attempt {
  readonly job: ClaimedJob;
  readonly controller = new AbortController();
  /** The runner's own end of the lease (monotonic ms). */
  leaseValidUntil: number;
  /** The API answered a heartbeat with `publishing`: the result was accepted (T6). */
  publishing = false;
  #now: () => number;
  #watchdog: ReturnType<typeof setTimeout> | null = null;
  #heartbeats: Promise<void> | null = null;
  readonly #ended = new AbortController();

  constructor(job: ClaimedJob, claimSentAt: number, leaseMs: number, now: () => number) {
    this.job = job;
    this.#now = now;
    this.leaseValidUntil = claimSentAt + leaseMs;
    this.#arm();
  }

  get signal(): AbortSignal { return this.controller.signal; }
  get reason(): AbortReason | null { return this.signal.aborted ? this.signal.reason as AbortReason : null; }
  leaseValid(): boolean { return this.#now() < this.leaseValidUntil; }

  abort(reason: AbortReason): void {
    if (!this.signal.aborted) this.controller.abort(reason);
  }

  /** A 200 heartbeat renewed the lease: it now ends `leaseMs` after that heartbeat was sent. */
  renew(sentAt: number, leaseMs: number): void {
    if (this.signal.aborted) return;
    this.leaseValidUntil = Math.max(this.leaseValidUntil, sentAt + leaseMs);
    this.#arm();
  }

  #arm(): void {
    if (this.#watchdog) clearTimeout(this.#watchdog);
    this.#watchdog = setTimeout(() => {
      if (!this.publishing) this.abort("lease");
    }, Math.max(0, this.leaseValidUntil - this.#now()));
  }

  startHeartbeats(loop: (ended: AbortSignal) => Promise<void>): void {
    this.#heartbeats = loop(this.#ended.signal);
  }

  /** Stops the heartbeats and the watchdog, and waits for a heartbeat in flight to finish. */
  async end(): Promise<void> {
    this.#ended.abort();
    if (this.#watchdog) clearTimeout(this.#watchdog);
    await this.#heartbeats;
  }
}

export class Runner {
  readonly #config: RunnerConfig;
  readonly #client: RunnerClient;
  readonly #work: WorkRoot;
  readonly #options: RunnerOptions;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  readonly #stop = new AbortController();
  #attempt: Attempt | null = null;

  constructor(config: RunnerConfig, client: RunnerClient, work: WorkRoot, options: RunnerOptions = {}) {
    this.#config = config;
    this.#client = client;
    this.#work = work;
    this.#options = options;
    const log = options.log ?? (line => console.error(line));
    this.#log = line => {
      try {
        log(line);
      } catch {
        // Nothing better to do with the message.
      }
    };
    this.#now = options.now ?? (() => performance.now());
  }

  #event(event: RunnerEvent): void {
    try {
      this.#options.onEvent?.(event);
    } catch {
      // Observation only.
    }
  }

  get stopping(): boolean { return this.#stop.signal.aborted; }

  /** Asks the runner to stop: no new claim; a running attempt is ended at once (its worker killed). */
  stop(reason = "stop requested"): void {
    if (this.#stop.signal.aborted) return;
    this.#log(`runner: stopping (${reason})`);
    this.#stop.abort(reason);
    this.#attempt?.abort("stopping");
  }

  /**
   * Claims and processes jobs until stopped. Returns how the runner ended. It does not release the
   * work root (its owner does, after this returns).
   */
  async run(): Promise<RunnerOutcome> {
    if (this.#work.kept.length) {
      return {
        code: RUNNER_EXIT.operatorRequired,
        reason: `the work root holds ${this.#work.kept.length} work director${this.#work.kept.length === 1 ? "y" : "ies"} whose worker may still run, so this runner does not claim jobs. `
          + `Once no worker uses them, delete them (and their .owner.json records) and start the runner again:\n`
          + this.#work.kept.map(k => `  ${k.path}: ${k.reason}`).join("\n"),
      };
    }
    const servers = this.#config.servers.map(s => s.key);
    const handlers = HANDLERS.map(h => h.id);
    let errors = 0;
    let shortOnDisk = false;
    while (!this.stopping) {
      // Disk: claim only with enough free space on the work root (section 11).
      const free = this.#freeBytes();
      if (free !== null && free < this.#config.limits.minFreeBytes) {
        if (!shortOnDisk) this.#log(`runner: ${Math.floor(free / 2 ** 20)} MiB free on the work root's disk, less than the required ${Math.floor(this.#config.limits.minFreeBytes / 2 ** 20)} MiB; not claiming until there is more`);
        shortOnDisk = true;
        await sleep(this.#options.diskWaitMs ?? 60_000, this.#stop.signal);
        continue;
      }
      shortOnDisk = false;
      const sentAt = this.#now();
      const answer = await this.#client.claim({ processorVersion: PROCESSOR_VERSION, handlers, servers }, { timeoutMs: this.#options.claimTimeoutMs ?? 35_000, signal: this.#stop.signal });
      if (this.stopping) break;
      if (answer.kind === "no_answer") {
        const wait = Math.min(IDLE_BACKOFF_MS[Math.min(errors, IDLE_BACKOFF_MS.length - 1)]!, this.#options.maxIdleBackoffMs ?? 30_000);
        if (errors === 0) this.#log(`runner: claim got no answer (${answer.error}); trying again with backoff`);
        errors++;
        await sleep(wait, this.#stop.signal);
        continue;
      }
      switch (answer.status) {
        case 200: {
          errors = 0;
          const job = parseClaim(answer.body);
          if (!job) {
            // Without a usable lease token nothing can be reported; the lease expires (rule E).
            this.#log("runner: the API's claim answer is malformed; ignoring it (its lease will expire)");
            await sleep(1000, this.#stop.signal);
            continue;
          }
          const outcome = await this.#process(job, sentAt);
          if (outcome === "operator_required") {
            return {
              code: RUNNER_EXIT.operatorRequired,
              reason: `the worker of job ${job.jobId} did not exit after being killed; its work directory is kept and this runner stops claiming. Once that process is gone, delete:\n  ${this.#work.root}/${job.generation}\n  ${this.#work.root}/${job.generation}.owner.json`,
            };
          }
          continue;
        }
        case 204:
          errors = 0;
          continue;
        case 401:
          return { code: RUNNER_EXIT.refused, reason: "the API does not accept this runner's token (revoked, or not a runner token)" };
        case 426:
          return { code: RUNNER_EXIT.refused, reason: "the API speaks another runner protocol version" };
        case 429:
          await sleep(Math.max(1000, (answer.retryAfterSeconds ?? 1) * 1000), this.#stop.signal);
          continue;
        default: {
          const wait = Math.min(IDLE_BACKOFF_MS[Math.min(errors, IDLE_BACKOFF_MS.length - 1)]!, this.#options.maxIdleBackoffMs ?? 30_000);
          this.#log(`runner: claim answered ${describe(answer)}; trying again in ${wait / 1000} s`);
          errors++;
          await sleep(wait, this.#stop.signal);
        }
      }
    }
    return { code: RUNNER_EXIT.stopped, reason: String(this.#stop.signal.reason ?? "stopped") };
  }

  #freeBytes(): number | null {
    try {
      const s = statfsSync(this.#work.root);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      return null;
    }
  }

  /** One attempt, from the claim to the end of its result. Never throws. */
  async #process(job: ClaimedJob, claimSentAt: number): Promise<AttemptOutcome> {
    const leaseMs = this.#options.leaseMs ?? LOCAL_LEASE_MS;
    const attempt = new Attempt(job, claimSentAt, leaseMs, this.#now);
    this.#attempt = attempt;
    if (this.stopping) attempt.abort("stopping");
    this.#event({ kind: "claimed", jobId: job.jobId, generation: job.generation });
    this.#log(`runner: claimed job ${job.jobId} (revision ${job.key.revision.slice(0, 12)}, attempt ${job.attempt.slice(0, 8)})`);
    attempt.startHeartbeats(ended => this.#heartbeats(attempt, ended));
    let outcome: AttemptOutcome = "discarded";
    let reason = "";
    try {
      ({ outcome, reason } = await this.#runAttempt(attempt));
    } catch (e) {
      // A bug: report it while the lease holds, so the job is retried sooner than by expiry.
      reason = `unexpected error: ${errorText(e)}`;
      outcome = (await this.#reportFailure(attempt, "internal_error")) ? "failed" : "discarded";
    } finally {
      await attempt.end();
      this.#attempt = null;
    }
    this.#event({ kind: "ended", jobId: job.jobId, outcome, reason });
    this.#log(`runner: job ${job.jobId}: ${outcome}${reason ? ` (${reason})` : ""}`);
    return outcome;
  }

  async #runAttempt(attempt: Attempt): Promise<{ outcome: AttemptOutcome; reason: string }> {
    const job = attempt.job;
    const server: RunnerServer | undefined = this.#config.servers.find(s => s.key === job.key.server);
    if (!server) {
      // The API only gives jobs of servers this runner listed; anything else is a bug somewhere.
      const reported = await this.#reportFailure(attempt, "internal_error");
      return { outcome: reported ? "failed" : "discarded", reason: "the job's server is not in this runner's configuration" };
    }
    if (attempt.signal.aborted) return { outcome: "discarded", reason: attempt.reason ?? "aborted" };

    let work: WorkDirectory;
    try {
      work = this.#work.prepare(job.generation, job.jobId);
    } catch (e) {
      const reported = await this.#reportFailure(attempt, "internal_error");
      return { outcome: reported ? "failed" : "discarded", reason: `the work directory could not be made: ${errorText(e)}` };
    }

    // The worker: the stage 1 producer, under this attempt's abort signal (cancel, stale, lease, stop).
    const ring = new OutputRing(WORKER_OUTPUT_RING_BYTES);
    const production: Production = await produceEnvelope({
      url: `${server.url}/${job.repositoryName}`, key: job.key, generation: job.generation, workDir: work.dir,
      limits: {
        maxHandledFiles: this.#config.limits.maxHandledFiles, maxFileBytes: this.#config.limits.maxFileBytes,
        timeoutMs: job.wallClockMs, heapMiB: this.#config.limits.heapMiB,
      },
      maxStoredBytes: job.maxReportBytes,
      privateDirectories: [this.#work.root, this.#config.dir],
    }, {
      log: line => this.#log(`runner: job ${job.jobId}: ${line}`),
      signal: attempt.signal,
      workerOutput: chunk => { ring.push(chunk); },
      maxWorkerOutputBytes: Number.MAX_SAFE_INTEGER,
      ...(this.#options.workerScript && { workerScript: this.#options.workerScript }),
      ...(this.#options.workerEnv && { workerEnv: this.#options.workerEnv }),
      ...(this.#options.killWaitMs !== undefined && { killWaitMs: this.#options.killWaitMs }),
      ...(this.#options.killTree && { killTree: this.#options.killTree }),
      onWorkerStart: pid => {
        this.#work.recordWorker(work, pid);
        try {
          setPriority(pid, osConstants.priority.PRIORITY_BELOW_NORMAL); // section 11: below normal CPU priority
        } catch (e) {
          this.#log(`runner: job ${job.jobId}: the worker's priority could not be lowered (${(e as NodeJS.ErrnoException).code ?? "error"})`);
        }
        this.#event({ kind: "worker", jobId: job.jobId, pid, workDir: work.dir });
      },
    });

    if (production.worker.state === "survived") {
      // Fail closed: keep the work directory (the worker may still use it); stop claiming.
      if (!attempt.signal.aborted) await this.#reportFailure(attempt, "operator_required");
      return { outcome: "operator_required", reason: `the worker (pid ${production.worker.pid}) did not exit within ${production.worker.killWaitMs / 1000} s of being killed` };
    }
    // The worker has exited: its directory can go now (the envelope's bytes are in memory).
    const removed = await this.#work.remove(work);
    if (!removed.ok) this.#log(`runner: job ${job.jobId}: the work directory could not be removed yet (${removed.error}); the next start removes it: ${work.dir}`);

    if (attempt.signal.aborted) return { outcome: "discarded", reason: this.#abortText(attempt) };
    if (!production.ok) {
      const tail = ring.tail(WORKER_OUTPUT_LOGGED_BYTES);
      if (tail) this.#log(`runner: job ${job.jobId}: the worker's last output:\n${tail}`);
      if (production.code === "interrupted") return { outcome: "discarded", reason: this.#abortText(attempt) };
      const reported = await this.#reportFailure(attempt, production.code);
      return { outcome: reported ? "failed" : "discarded", reason: production.code };
    }
    return this.#sendResult(attempt, production.bytes);
  }

  #abortText(attempt: Attempt): string {
    switch (attempt.reason) {
      case "cancelled": return "the job was cancelled (410); the worker was killed";
      case "stale": return "the attempt is no longer current (409); the worker was killed";
      case "lease": return "the lease could not be renewed in time; the worker was killed";
      case "stopping": return "the runner is stopping; the worker was killed";
      default: return "ended";
    }
  }

  /** Sends the result and resends it by the receipt rules (section 10.4, I10) while the lease holds. */
  async #sendResult(attempt: Attempt, bytes: Buffer): Promise<{ outcome: AttemptOutcome; reason: string }> {
    const job = attempt.job;
    const digest = sha256(bytes);
    for (let resend = 0; ; resend++) {
      if (attempt.signal.aborted) return { outcome: "discarded", reason: this.#abortText(attempt) };
      if (!attempt.leaseValid()) return { outcome: "discarded", reason: "the lease ended before the result was accepted" };
      const answer = await this.#client.result(job.jobId, job.leaseToken, bytes, digest, { timeoutMs: this.#options.resultTimeoutMs ?? 5 * 60_000, signal: attempt.signal });
      const receipt = classifyResultAnswer(answer, attempt.leaseValid());
      this.#event({ kind: "result", jobId: job.jobId, status: status(answer), code: answer.kind === "answer" ? answer.code ?? null : null, receipt });
      switch (receipt) {
        case "done":
          return answer.kind === "answer" && answer.status === 422
            ? { outcome: "failed", reason: `the API refused the result (${answer.code ?? "422"})` }
            : { outcome: "done", reason: `${describe(answer)}, ${bytes.length} bytes` };
        case "discard":
          if (attempt.signal.aborted) return { outcome: "discarded", reason: this.#abortText(attempt) };
          return { outcome: "discarded", reason: `the result was not accepted (${describe(answer)})` };
        case "report_internal_error": {
          const reported = await this.#reportFailure(attempt, "internal_error");
          return { outcome: reported ? "failed" : "discarded", reason: `the API refused the request as malformed (${describe(answer)})` };
        }
        case "resend": {
          if (attempt.publishing) return { outcome: "done", reason: "accepted (the job is publishing)" };
          const delay = resendDelayMs({ attempt: resend + 1, retryAfterSeconds: answer.kind === "answer" ? answer.retryAfterSeconds ?? null : null, now: this.#now(), leaseValidUntil: attempt.leaseValidUntil });
          if (delay === null) return { outcome: "discarded", reason: `no resend before the lease ends (${describe(answer)})` };
          await sleep(delay, attempt.signal);
          // A heartbeat answered `publishing` while we waited: the API has the result.
          if (attempt.publishing && !attempt.signal.aborted) return { outcome: "done", reason: "accepted (the job is publishing)" };
        }
      }
    }
  }

  /**
   * Reports a failure code while the lease holds; transient answers are retried (I10 timing). True:
   * the API recorded it. The API decides what the code means (section 8.1).
   */
  async #reportFailure(attempt: Attempt, code: string): Promise<boolean> {
    const job = attempt.job;
    for (let n = 0; ; n++) {
      if (!attempt.leaseValid()) {
        this.#log(`runner: job ${job.jobId}: the lease ended before the failure ${code} could be reported; the API ends the attempt itself`);
        return false;
      }
      if (this.stopping) return false;
      const answer = await this.#client.failure(job.jobId, job.leaseToken, code, { timeoutMs: this.#options.callTimeoutMs ?? 10_000, signal: this.#stop.signal });
      const receipt = classifyFailureAnswer(answer);
      this.#event({ kind: "failure", jobId: job.jobId, code, status: status(answer), receipt });
      if (receipt === "recorded") return true;
      if (receipt === "discard") {
        this.#log(`runner: job ${job.jobId}: the failure ${code} was not recorded (${describe(answer)}): the attempt is no longer current`);
        return false;
      }
      const delay = resendDelayMs({ attempt: n + 1, retryAfterSeconds: answer.kind === "answer" ? answer.retryAfterSeconds ?? null : null, now: this.#now(), leaseValidUntil: attempt.leaseValidUntil });
      if (delay === null) return false;
      await sleep(delay, this.#stop.signal);
    }
  }

  /** The attempt's heartbeats, from the runner parent, until the attempt ends (section 7). */
  async #heartbeats(attempt: Attempt, ended: AbortSignal): Promise<void> {
    const job = attempt.job;
    const heartbeatMs = this.#options.heartbeatMs ?? HEARTBEAT_MS;
    const leaseMs = this.#options.leaseMs ?? LOCAL_LEASE_MS;
    let delay = heartbeatMs;
    let transient = 0;
    for (;;) {
      await sleep(delay, ended);
      if (ended.aborted || attempt.signal.aborted || attempt.publishing) return;
      if (!attempt.leaseValid()) return; // the watchdog ends the attempt
      const sentAt = this.#now();
      const answer = await this.#client.heartbeat(job.jobId, job.leaseToken, { timeoutMs: this.#options.callTimeoutMs ?? 10_000, signal: ended });
      if (ended.aborted) return;
      const receipt = classifyHeartbeatAnswer(answer);
      this.#event({ kind: "heartbeat", jobId: job.jobId, status: status(answer), receipt });
      switch (receipt) {
        case "renewed":
          attempt.renew(sentAt, leaseMs);
          transient = 0;
          delay = heartbeatMs;
          break;
        case "publishing":
          attempt.publishing = true;
          return;
        case "retry": {
          // Not renewed. Sooner than usual, while the lease can still be valid (section 8.3).
          const backoff = HEARTBEAT_BACKOFF_MS[Math.min(transient, HEARTBEAT_BACKOFF_MS.length - 1)]!;
          const retryAfter = answer.kind === "answer" && answer.retryAfterSeconds !== null && answer.retryAfterSeconds !== undefined ? answer.retryAfterSeconds * 1000 : 0;
          delay = Math.min(heartbeatMs, Math.max(backoff, retryAfter));
          if (transient === 0) this.#log(`runner: job ${job.jobId}: heartbeat ${describe(answer)}; trying again`);
          transient++;
          break;
        }
        case "cancelled":
          this.#log(`runner: job ${job.jobId}: cancelled (410); killing the worker`);
          attempt.abort("cancelled");
          return;
        case "discard":
          this.#log(`runner: job ${job.jobId}: heartbeat ${describe(answer)}: the attempt is no longer current; killing the worker`);
          attempt.abort("stale");
          return;
      }
    }
  }
}

/** The last `size` bytes of a worker's output (section 11: worker output into a bounded ring). */
class OutputRing {
  readonly #size: number;
  #chunks: Buffer[] = [];
  #bytes = 0;
  constructor(size: number) {
    this.#size = size;
  }
  push(chunk: Buffer): void {
    const copy = Buffer.from(chunk.length > this.#size ? chunk.subarray(chunk.length - this.#size) : chunk);
    this.#chunks.push(copy);
    this.#bytes += copy.length;
    while (this.#bytes - this.#chunks[0]!.length >= this.#size) this.#bytes -= this.#chunks.shift()!.length;
  }
  /** The last `n` bytes as text, without a partial first line. */
  tail(n: number): string {
    const all = Buffer.concat(this.#chunks);
    const text = all.subarray(Math.max(0, all.length - n)).toString("utf8");
    const cut = all.length > n ? text.slice(text.indexOf("\n") + 1) : text;
    return cut.trimEnd();
  }
}
