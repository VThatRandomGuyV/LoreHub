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
 */
import { BrowseError, OperationAbandoned } from "./errors.ts";

export interface LimiterOptions {
  maxConcurrent: number;
  maxQueued: number;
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
  start: () => void;
  timer: ReturnType<typeof setTimeout>;
}

export class Limiter {
  private readonly options: LimiterOptions;
  private readonly onEvent?: (event: LimiterEvent) => void;
  private running = 0;
  private timedOutRunning = 0;
  private readonly queue: Waiting[] = [];

  constructor(options: LimiterOptions, onEvent?: (event: LimiterEvent) => void) {
    if (!(options.maxConcurrent >= 1) || !(options.maxQueued >= 0)) throw new Error("maxConcurrent must be at least 1 and maxQueued at least 0");
    this.options = options;
    this.onEvent = onEvent;
  }

  stats(): LimiterStats {
    return { running: this.running, queued: this.queue.length, timedOutStillRunning: this.timedOutRunning };
  }

  /**
   * Run `task` within the bounds. Rejects with BrowseError `busy` when the queue is
   * full, and `timeout` when `timeoutMs` passes, counted from this call.
   */
  run<T>(task: (op: Operation) => Promise<T>, timeoutMs: number, label = "lore operation"): Promise<T> {
    const arrived = performance.now();
    return new Promise<T>((resolve, reject) => {
      const start = () => this.start(task, arrived, timeoutMs, label, resolve, reject);
      if (this.running < this.options.maxConcurrent) return start();
      if (this.queue.length >= this.options.maxQueued) {
        return reject(new BrowseError("busy", "too many Lore operations are waiting; try again shortly"));
      }
      const waiting: Waiting = {
        start,
        timer: setTimeout(() => {
          const i = this.queue.indexOf(waiting);
          if (i >= 0) this.queue.splice(i, 1);
          reject(new BrowseError("timeout", `${label} timed out while waiting to start`));
        }, timeoutMs),
      };
      this.queue.push(waiting);
    });
  }

  private start<T>(task: (op: Operation) => Promise<T>, arrived: number, timeoutMs: number, label: string,
    resolve: (v: T) => void, reject: (e: unknown) => void): void {
    this.running++;
    const controller = new AbortController();
    const op: Operation = {
      signal: controller.signal,
      check: () => { if (controller.signal.aborted) throw new OperationAbandoned(); },
    };
    let settled = false;
    let timedOut = false;
    const remaining = Math.max(0, timeoutMs - (performance.now() - arrived));
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      this.timedOutRunning++;
      controller.abort();
      this.onEvent?.({ type: "timed_out_running", label, elapsedMs: Math.round(performance.now() - arrived) });
      reject(new BrowseError("timeout", `${label} timed out`));
    }, remaining);

    const finish = (ok: boolean, value: T | undefined, error: unknown) => {
      settled = true;
      clearTimeout(timer);
      this.running--;
      if (timedOut) {
        this.timedOutRunning--;
        this.onEvent?.({ type: "late_settled", label, elapsedMs: Math.round(performance.now() - arrived), ok, ...(!ok && { error }) });
      } else if (ok) {
        resolve(value as T);
      } else {
        reject(error);
      }
      this.next();
    };

    let pending: Promise<T>;
    try {
      pending = task(op);
    } catch (e) {
      pending = Promise.reject(e);
    }
    pending.then(v => finish(true, v, undefined), e => finish(false, undefined, e));
  }

  private next(): void {
    while (this.running < this.options.maxConcurrent && this.queue.length > 0) {
      const waiting = this.queue.shift()!;
      clearTimeout(waiting.timer);
      waiting.start();
    }
  }
}
