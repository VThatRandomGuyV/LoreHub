/**
 * Bounds Lore work: how many operations run at once, how many may wait, and how
 * long a caller waits for one. See docs/design/repository-browser.md, section 3,
 * rules 10 and 11.
 *
 * - At most `maxConcurrent` operations run. At most `maxQueued` wait, in arrival
 *   order; one more is refused at once with `busy`.
 * - The deadline counts from arrival. An operation whose deadline passes while it
 *   waits is removed from the queue and never starts.
 * - Native Lore calls cannot be cancelled. When a running operation's deadline
 *   passes, its caller gets `timeout` at once, but the operation keeps its slot
 *   until it settles: the slot is what bounds native work. Its `check()` then
 *   throws, so it starts no new Lore call and unwinds through its own `finally`
 *   blocks, releasing storage handles, trees, clone use counts and temp files.
 *   Its eventual result is discarded.
 * - A queued operation's deadline is checked again right before it starts, so
 *   one whose deadline passed is never started, even if its timer hasn't fired yet.
 * - close() refuses new operations, rejects queued ones (they never start), and
 *   resolves once every running operation has settled, including those whose
 *   callers already timed out. Calling it again returns the same promise.
 */
import { BrowseError, OperationAbandoned } from "./errors.ts";

export interface LimiterOptions {
  maxConcurrent: number;
  maxQueued: number;
  /** Clock in ms; tests only. Default: performance.now. */
  now?: () => number;
}

/** What a running operation sees of its own state. */
export interface Operation {
  /** Aborted when the caller timed out. */
  readonly signal: AbortSignal;
  /** Throws OperationAbandoned once the caller has timed out. Call it before starting Lore work. */
  check(): void;
}

export interface LimiterStats {
  running: number;
  queued: number;
  /** Operations whose caller timed out but whose native work has not settled yet. They still hold a slot. */
  timedOutStillRunning: number;
}

export type LimiterEvent =
  | { type: "timed_out_running"; label: string; elapsedMs: number }
  | { type: "late_settled"; label: string; elapsedMs: number; ok: boolean; error?: unknown };

interface Waiting {
  label: string;
  deadline: number;
  start: () => void;
  expire: (error: BrowseError) => void;
  timer: ReturnType<typeof setTimeout>;
}

const shuttingDown = () => new BrowseError("busy", "LoreHub is shutting down");

export class Limiter {
  private readonly options: LimiterOptions;
  private readonly onEvent?: (event: LimiterEvent) => void;
  private readonly now: () => number;
  private running = 0;
  private timedOutRunning = 0;
  private readonly queue: Waiting[] = [];
  private closing: Promise<void> | null = null;
  private drained: (() => void) | null = null;

  constructor(options: LimiterOptions, onEvent?: (event: LimiterEvent) => void) {
    if (!Number.isInteger(options.maxConcurrent) || options.maxConcurrent < 1 || !Number.isInteger(options.maxQueued) || options.maxQueued < 0) {
      throw new Error("maxConcurrent must be an integer of at least 1 and maxQueued an integer of at least 0");
    }
    this.options = options;
    this.onEvent = onEvent;
    this.now = options.now ?? (() => performance.now());
  }

  stats(): LimiterStats {
    return { running: this.running, queued: this.queue.length, timedOutStillRunning: this.timedOutRunning };
  }

  get closed(): boolean {
    return this.closing !== null;
  }

  /**
   * Run `task` within the bounds. Rejects with BrowseError `busy` when the queue is
   * full or the limiter is closing, and `timeout` when `timeoutMs` passes, counted from this call.
   */
  run<T>(task: (op: Operation) => Promise<T>, timeoutMs: number, label = "lore operation"): Promise<T> {
    const arrived = this.now();
    const deadline = arrived + timeoutMs;
    return new Promise<T>((resolve, reject) => {
      if (this.closing) return reject(shuttingDown());
      if (!(timeoutMs > 0)) return reject(new BrowseError("timeout", `${label} timed out before it started`));
      const start = () => this.start(task, arrived, deadline, label, resolve, reject);
      if (this.running < this.options.maxConcurrent) return start();
      if (this.queue.length >= this.options.maxQueued) {
        return reject(new BrowseError("busy", "too many Lore operations are waiting; try again shortly"));
      }
      const waiting: Waiting = {
        label,
        deadline,
        start,
        expire: error => reject(error),
        timer: setTimeout(() => {
          const i = this.queue.indexOf(waiting);
          if (i >= 0) this.queue.splice(i, 1);
          waiting.expire(new BrowseError("timeout", `${label} timed out while waiting to start`));
        }, timeoutMs),
      };
      this.queue.push(waiting);
    });
  }

  /**
   * Stop: refuse new operations, reject the queued ones, and resolve once every running
   * operation (timed out or not) has settled. Idempotent.
   */
  close(): Promise<void> {
    if (!this.closing) {
      this.closing = new Promise<void>(resolve => { this.drained = resolve; });
      for (const waiting of this.queue.splice(0)) {
        clearTimeout(waiting.timer);
        waiting.expire(shuttingDown());
      }
      this.checkDrained();
    }
    return this.closing;
  }

  private checkDrained(): void {
    if (this.drained && this.running === 0) {
      const done = this.drained;
      this.drained = null;
      done();
    }
  }

  private start<T>(task: (op: Operation) => Promise<T>, arrived: number, deadline: number, label: string,
    resolve: (v: T) => void, reject: (e: unknown) => void): void {
    this.running++;
    const controller = new AbortController();
    const op: Operation = {
      signal: controller.signal,
      check: () => { if (controller.signal.aborted) throw new OperationAbandoned(); },
    };
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      this.timedOutRunning++;
      controller.abort();
      this.onEvent?.({ type: "timed_out_running", label, elapsedMs: Math.round(this.now() - arrived) });
      reject(new BrowseError("timeout", `${label} timed out`));
    }, Math.max(0, deadline - this.now()));

    const finish = (ok: boolean, value: T | undefined, error: unknown) => {
      settled = true;
      clearTimeout(timer);
      this.running--;
      if (timedOut) {
        this.timedOutRunning--;
        this.onEvent?.({ type: "late_settled", label, elapsedMs: Math.round(this.now() - arrived), ok, ...(!ok && { error }) });
      } else if (ok) {
        resolve(value as T);
      } else {
        reject(error);
      }
      this.next();
      this.checkDrained();
    };

    let pending: Promise<T>;
    try {
      pending = task(op);
    } catch (e) {
      pending = Promise.reject(e);
    }
    pending.then(v => finish(true, v, undefined), e => finish(false, undefined, e));
  }

  /** Starts queued operations while slots are free; one whose deadline has passed is dropped, never started. */
  private next(): void {
    while (this.running < this.options.maxConcurrent && this.queue.length > 0) {
      const waiting = this.queue.shift()!;
      clearTimeout(waiting.timer);
      if (this.now() >= waiting.deadline) {
        waiting.expire(new BrowseError("timeout", `${waiting.label} timed out while waiting to start`));
        continue;
      }
      waiting.start();
    }
  }
}
