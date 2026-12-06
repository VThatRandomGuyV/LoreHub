/**
 * The main thread's side of the publisher thread (section 10.4).
 *
 * - One long-lived `node:worker_threads` thread, `resourceLimits.maxOldGenerationSizeMb` 512.
 * - One request at a time, in the order they were made (a queue on the main thread).
 * - A thread that throws, exits or exceeds the timeout (60 s) for one request is terminated, and
 *   the request fails only once the thread's `exit` event has arrived: a message from it is never
 *   taken as its end, so whatever the caller does next (recovery for the job it was publishing)
 *   cannot run beside it. The next request starts a new thread.
 * - A request the thread answers with an error (it caught the exception itself) is a
 *   PublisherRequestError; the thread lives on.
 */
import { Worker } from "node:worker_threads";
import type { Faults } from "./faults.ts";
import type { PublisherRequest, PublisherWorkerData } from "./publisher-worker.ts";

export const PUBLISHER_TIMEOUT_MS = 60_000;
export const PUBLISHER_HEAP_MB = 512;

/** The thread failed (it threw, exited, ran out of memory or timed out) and has exited. */
export class PublisherFailedError extends Error {
  readonly reason: "error" | "exit" | "timeout";
  constructor(reason: "error" | "exit" | "timeout", detail: string) {
    super(`the publisher thread failed (${reason}): ${detail}`);
    this.name = "PublisherFailedError";
    this.reason = reason;
  }
}

/** The thread answered a request with an error; the thread itself is fine. */
export class PublisherRequestError extends Error {
  readonly remoteName: string;
  constructor(remote: { name: string; message: string }) {
    super(remote.message);
    this.name = "PublisherRequestError";
    this.remoteName = remote.name;
  }
}

export interface PublisherOptions {
  reportsDir: string;
  fault?: Faults | null;
  timeoutMs?: number;
  log?: (fields: Record<string, unknown>, message: string) => void;
}

type Reply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: { name: string; message: string } };

export class Publisher {
  readonly timeoutMs: number;
  #options: PublisherOptions;
  #worker: Worker | null = null;
  #exited: Promise<void> | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  #nextId = 0;
  #closed = false;
  /** Requests made and not yet answered (queued or in progress). */
  pending = 0;
  /** Threads started so far (1 + restarts). */
  starts = 0;
  failures = 0;
  /** True while a request runs in the thread. */
  busy = false;

  constructor(options: PublisherOptions) {
    this.#options = options;
    this.timeoutMs = options.timeoutMs ?? PUBLISHER_TIMEOUT_MS;
  }

  /** Starts the thread now (otherwise the first request does). Resolves once it runs. */
  async start(): Promise<void> {
    await this.#spawn();
  }

  /** Runs one request after every earlier one has finished. */
  run<T>(request: PublisherRequest, timeoutMs = this.timeoutMs): Promise<T> {
    if (this.#closed) return Promise.reject(new Error("the publisher is stopped"));
    this.pending++;
    const result = this.#queue.then(() => this.#exec<T>(request, timeoutMs)).finally(() => { this.pending--; });
    this.#queue = result.catch(() => undefined);
    return result;
  }

  /** Waits for the requests already made (at most `graceMs`), then terminates the thread and waits for its exit. */
  async stop(graceMs = this.timeoutMs): Promise<void> {
    this.#closed = true;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.#queue, new Promise(r => { timer = setTimeout(r, graceMs); })]);
    clearTimeout(timer);
    await this.#kill();
  }

  async #spawn(): Promise<Worker> {
    if (this.#worker) return this.#worker;
    const data: PublisherWorkerData = { reportsDir: this.#options.reportsDir, fault: this.#options.fault ?? null };
    const worker = new Worker(new URL("./publisher-worker.ts", import.meta.url), {
      workerData: data,
      // An empty environment (A36.1): the thread needs none, and gets no secret of the API's.
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: PUBLISHER_HEAP_MB },
    });
    this.starts++;
    this.#worker = worker;
    this.#exited = new Promise<void>(resolve => worker.once("exit", () => resolve()));
    // A thread that ends between requests is noticed here; the next request starts a new one.
    worker.once("exit", code => {
      if (this.#worker === worker) this.#worker = null;
      if (!this.#closed) this.#options.log?.({ code }, "the publisher thread exited");
    });
    worker.on("error", e => this.#options.log?.({ error: e.message }, "the publisher thread failed"));
    await new Promise<void>((resolve, reject) => {
      const onExit = (code: number) => reject(new PublisherFailedError("exit", `the thread exited at start with code ${code}`));
      worker.once("online", () => { worker.off("exit", onExit); resolve(); });
      worker.once("exit", onExit);
    });
    return worker;
  }

  /** Terminates the current thread (if any) and waits for its `exit` event. */
  async #kill(): Promise<void> {
    const worker = this.#worker;
    const exited = this.#exited;
    if (!worker || !exited) return;
    await worker.terminate().catch(() => undefined);
    await exited;
    if (this.#worker === worker) this.#worker = null;
  }

  async #exec<T>(request: PublisherRequest, timeoutMs: number): Promise<T> {
    const worker = await this.#spawn();
    const exited = this.#exited!;
    const id = ++this.#nextId;
    this.busy = true;
    try {
      return await new Promise<T>((resolve, reject) => {
        let done = false;
        const finish = () => {
          done = true;
          clearTimeout(timer);
          worker.off("message", onMessage);
          worker.off("error", onError);
          worker.off("exit", onExit);
        };
        // The request fails only after the thread's exit event (never on a message alone).
        const fail = (reason: "error" | "exit" | "timeout", detail: string) => {
          if (done) return;
          finish();
          this.failures++;
          void worker.terminate().catch(() => undefined);
          exited.then(() => {
            if (this.#worker === worker) this.#worker = null;
            reject(new PublisherFailedError(reason, detail));
          });
        };
        const onMessage = (reply: Reply) => {
          if (reply.id !== id || done) return;
          finish();
          if (reply.ok) resolve(reply.value as T);
          else reject(new PublisherRequestError(reply.error));
        };
        const onError = (e: Error) => fail("error", e.message);
        const onExit = (code: number) => fail("exit", `exit code ${code}`);
        const timer = setTimeout(() => fail("timeout", `no answer within ${timeoutMs} ms`), timeoutMs);
        worker.on("message", onMessage);
        worker.once("error", onError);
        worker.once("exit", onExit);
        worker.postMessage({ id, ...request });
      });
    } finally {
      this.busy = false;
    }
  }
}
