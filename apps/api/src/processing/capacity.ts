/**
 * Admission capacity and the spool (section 10.4), on the main thread.
 *
 * Admission takes, in one synchronous step before any byte of the body is read: the attempt's
 * reservation, the receiving slot (1), one of the downstream slots (2) and the declared bytes
 * (48 MiB in all). If any is unavailable it takes none (the caller answers 503).
 *
 * Who owns the spool file:
 *
 * | Phase | Owner | Ends |
 * |---|---|---|
 * | `receiving` | the request | body complete and its file closed → `received`; the request is destroyed before the body is application-received (its stream ended, or every byte counted) → file removed after its writer closed, all released |
 * | `received` | the attempt's reservation, not the connection | T6 → `publisher` (`handOver`, same synchronous step as the commit); otherwise `release` |
 * | `publisher` | the publisher | `release` after P5 or recovery |
 *
 * The attempt's reservation (409 `result_in_progress` for another request of the attempt) lasts
 * from admission to the commit (or the refusal, or the early end of the body). The downstream
 * slot and the bytes last until the spool file is removed. A file that can't be removed keeps
 * its bytes reserved (the spool never holds more than is reserved).
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, createWriteStream, openSync, rmSync, type WriteStream } from "node:fs";
import { join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface CapacityLimits {
  /** Uploads receiving at once. */
  uploadSlots: number;
  /** Results between "received" and "published". */
  downstreamSlots: number;
  /** Declared bytes reserved in every phase together. */
  maxSpoolBytes: number;
}

export const CAPACITY_LIMITS: Readonly<CapacityLimits> = Object.freeze({ uploadSlots: 1, downstreamSlots: 2, maxSpoolBytes: 48 * 1024 * 1024 });

/** Tests only. */
export interface CapacityHooks {
  /** Holds the last chunk of a body after it was counted, before it is written. */
  bodyComplete?: (attemptId: string) => Promise<void> | void;
  /** Holds each chunk before it is counted (`counted`: bytes counted so far), with the body stream. */
  bodyChunk?: (attemptId: string, counted: number, body: Readable) => Promise<void> | void;
}

export type Phase = "receiving" | "received" | "publisher" | "released" | "leaked";

export class Reservation {
  readonly attemptId: string;
  readonly requestId: string;
  readonly bytes: number;
  readonly spoolPath: string;
  #phase: Phase = "receiving";
  #capacity: Capacity;
  /** `receive` is running (its pipeline, or the writer's close). */
  #receiving = false;
  #abortRequested = false;
  #count = 0;
  #body: Readable | null = null;
  /** SHA-256 of the received bytes, once complete. */
  digest: string | null = null;

  constructor(capacity: Capacity, attemptId: string, bytes: number, spoolDir: string) {
    this.#capacity = capacity;
    this.attemptId = attemptId;
    this.bytes = bytes;
    this.requestId = randomBytes(16).toString("hex");
    this.spoolPath = join(spoolDir, `${attemptId}-${this.requestId}.part`);
  }

  get phase(): Phase {
    return this.#phase;
  }

  /**
   * Streams the body into this request's own spool file (created exclusively, 0600), counting
   * bytes and hashing as it goes; nothing is buffered. True when exactly `bytes` arrived (the
   * reservation is then `received` and the receiving slot is free); false when the body ended
   * early, was too long, the connection failed or the request was aborted (the file is removed
   * and everything released).
   *
   * F057: the file is only ever removed here, after the pipeline has settled and the file's
   * writer has closed; an abort while receiving only asks for it (`abortReceiving`). Once every
   * declared byte has arrived, an abort changes nothing: the input is complete and is decided.
   */
  async receive(body: Readable): Promise<boolean> {
    if (this.#phase !== "receiving" || this.#receiving) return false;
    if (this.#abortRequested) {
      this.#finishAborted();
      return false;
    }
    this.#receiving = true;
    this.#body = body;
    const hash = createHash("sha256");
    const limit = this.bytes;
    const reservation = this;
    const { bodyComplete, bodyChunk } = this.#capacity.hooks;
    const count = (chunk: Buffer, callback: (error?: Error | null, data?: Buffer) => void) => {
      reservation.#count += chunk.length;
      if (reservation.#count > limit) return callback(new Error("more bytes than Content-Length"));
      hash.update(chunk);
      if (reservation.#count === limit && bodyComplete) {
        Promise.resolve(bodyComplete(reservation.attemptId)).then(() => callback(null, chunk), callback);
        return;
      }
      callback(null, chunk);
    };
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        if (bodyChunk) {
          Promise.resolve(bodyChunk(reservation.attemptId, reservation.#count, body)).then(() => count(chunk, callback), callback);
          return;
        }
        count(chunk, callback);
      },
    });
    let ok = false;
    let out: WriteStream | null = null;
    try {
      const fd = openSync(this.spoolPath, "wx", 0o600);
      try {
        out = createWriteStream("", { fd, autoClose: true });
      } catch (e) {
        closeSync(fd);
        throw e;
      }
      await pipeline(body, counter, out);
      ok = true;
    } catch {
      ok = false;
    }
    // The writer's descriptor must be closed before the file is validated or removed.
    if (out !== null && !out.closed) await new Promise<void>(resolve => out!.once("close", () => resolve()));
    this.#receiving = false;
    this.#body = null;
    if (!ok || this.#count !== this.bytes) {
      this.#finishAborted();
      return false;
    }
    this.digest = hash.digest("hex");
    this.#phase = "received";
    this.#capacity.receiving--;
    return true;
  }

  /**
   * The request ended (or will end) before its body was complete. While `receive` runs, this only
   * asks it to stop (the body stream is destroyed) and `receive` removes the file once its writer
   * has closed; before `receive` started, it releases at once (no file exists). True when it
   * ended or will end the upload.
   *
   * Ignored once the body is application-received (F057), and in any later phase. The body is
   * application-received when the request stream has ended (Node has delivered every byte into
   * this request's pipeline, whose buffers are bounded; counting and hashing finish whatever the
   * connection does) or every declared byte is counted. A request destroyed before its stream
   * ended is incomplete, even if Node's HTTP parser had the whole body: Node destroys a request
   * whose socket closes before its response, and bytes still in its buffer never reach a pipe.
   * The runner, which got no answer, resends (I10). See docs/processing.md, the receipt boundary.
   */
  abortReceiving(): boolean {
    if (this.#phase !== "receiving" || this.#abortRequested) return false;
    if (this.#receiving) {
      if (this.#count === this.bytes || this.#body?.readableEnded) return false; // application-received: a disconnect no longer matters
      this.#abortRequested = true;
      this.#body?.destroy(new Error("the request ended before its body was complete"));
      return true;
    }
    this.#abortRequested = true;
    this.#finishAborted();
    return true;
  }

  /** Ends a receiving reservation that did not complete: the file (if any) is removed, everything released. */
  #finishAborted(): void {
    if (this.#phase !== "receiving") return;
    this.#capacity.receiving--;
    this.#capacity.endAttempt(this);
    this.#remove();
  }

  /**
   * T6 committed: the publisher owns the file from now on. Called in the same synchronous step
   * as the commit, so no disconnect or timeout of the request can run in between.
   */
  handOver(): void {
    if (this.#phase !== "received") throw new Error(`handOver in phase ${this.#phase}`);
    this.#phase = "publisher";
    this.#capacity.endAttempt(this);
  }

  /**
   * Removes the file and releases the downstream slot and the bytes: by the reservation (T28,
   * no longer current, or the API could not validate) or by the publisher (after P5 or recovery).
   */
  release(): void {
    if (this.#phase === "received") this.#capacity.endAttempt(this);
    else if (this.#phase !== "publisher") throw new Error(`release in phase ${this.#phase}`);
    this.#remove();
  }

  #remove(): void {
    try {
      rmSync(this.spoolPath, { force: true });
    } catch (e) {
      // Kept reserved: the spool never holds more than is reserved (fail closed until restart).
      this.#phase = "leaked";
      this.#capacity.leaked.push({ path: this.spoolPath, error: (e as NodeJS.ErrnoException).code ?? String(e) });
      return;
    }
    this.#phase = "released";
    this.#capacity.downstream--;
    this.#capacity.bytes -= this.bytes;
  }
}

export class Capacity {
  readonly limits: CapacityLimits;
  readonly spoolDir: string;
  receiving = 0;
  downstream = 0;
  bytes = 0;
  /** Spool files that could not be removed (their bytes stay reserved). */
  readonly leaked: Array<{ path: string; error: string }> = [];
  /** Attempts with a reservation (admission to commit). */
  readonly #attempts = new Map<string, Reservation>();
  /** Highest values seen (tests assert the bounds held throughout). */
  readonly peak = { receiving: 0, downstream: 0, bytes: 0 };
  /** Tests only. */
  readonly hooks: CapacityHooks;

  constructor(spoolDir: string, limits: Partial<CapacityLimits> = {}, hooks: CapacityHooks = {}) {
    this.spoolDir = spoolDir;
    this.limits = { ...CAPACITY_LIMITS, ...limits };
    this.hooks = hooks;
  }

  /** Whether a request of this attempt holds its reservation (section 9: `result_in_progress`). */
  isReserved(attemptId: string | null | undefined): boolean {
    return attemptId != null && this.#attempts.has(attemptId);
  }

  /** Takes the attempt's reservation, the receiving slot, a downstream slot and the bytes, all or none. */
  admit(attemptId: string, bytes: number): Reservation | "in_progress" | "busy" {
    if (this.#attempts.has(attemptId)) return "in_progress";
    if (this.receiving >= this.limits.uploadSlots || this.downstream >= this.limits.downstreamSlots
      || this.bytes + bytes > this.limits.maxSpoolBytes) return "busy";
    const reservation = new Reservation(this, attemptId, bytes, this.spoolDir);
    this.#attempts.set(attemptId, reservation);
    this.receiving++;
    this.downstream++;
    this.bytes += bytes;
    this.peak.receiving = Math.max(this.peak.receiving, this.receiving);
    this.peak.downstream = Math.max(this.peak.downstream, this.downstream);
    this.peak.bytes = Math.max(this.peak.bytes, this.bytes);
    return reservation;
  }

  /** @internal */
  endAttempt(reservation: Reservation): void {
    if (this.#attempts.get(reservation.attemptId) === reservation) this.#attempts.delete(reservation.attemptId);
  }

  get reservedAttempts(): number {
    return this.#attempts.size;
  }
}
