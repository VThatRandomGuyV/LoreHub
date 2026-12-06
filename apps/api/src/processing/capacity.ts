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
 * | `receiving` | the request | body complete → `received`; the request ends first → file removed, all released |
 * | `received` | the attempt's reservation, not the connection | T6 → `publisher` (`handOver`, same synchronous step as the commit); otherwise `release` |
 * | `publisher` | the publisher | `release` after P5 or recovery |
 *
 * The attempt's reservation (409 `result_in_progress` for another request of the attempt) lasts
 * from admission to the commit (or the refusal, or the early end of the body). The downstream
 * slot and the bytes last until the spool file is removed. A file that can't be removed keeps
 * its bytes reserved (the spool never holds more than is reserved).
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, createWriteStream, openSync, rmSync } from "node:fs";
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

export type Phase = "receiving" | "received" | "publisher" | "released" | "leaked";

export class Reservation {
  readonly attemptId: string;
  readonly requestId: string;
  readonly bytes: number;
  readonly spoolPath: string;
  #phase: Phase = "receiving";
  #capacity: Capacity;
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
   * early, was too long, or the connection failed (the file is removed and everything released).
   */
  async receive(body: Readable): Promise<boolean> {
    if (this.#phase !== "receiving") throw new Error(`receive in phase ${this.#phase}`);
    const hash = createHash("sha256");
    let count = 0;
    const limit = this.bytes;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        count += chunk.length;
        if (count > limit) return callback(new Error("more bytes than Content-Length"));
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      const fd = openSync(this.spoolPath, "wx", 0o600);
      let out;
      try {
        out = createWriteStream("", { fd, autoClose: true });
      } catch (e) {
        closeSync(fd);
        throw e;
      }
      await pipeline(body, counter, out);
    } catch {
      this.abortReceiving();
      return false;
    }
    if (count !== this.bytes || this.#phase !== "receiving") {
      this.abortReceiving();
      return false;
    }
    this.digest = hash.digest("hex");
    this.#phase = "received";
    this.#capacity.receiving--;
    return true;
  }

  /** The request ended before its body was complete: remove the file, release everything. Only while `receiving`. */
  abortReceiving(): boolean {
    if (this.#phase !== "receiving") return false;
    this.#capacity.receiving--;
    this.#capacity.endAttempt(this);
    this.#remove();
    return true;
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

  constructor(spoolDir: string, limits: Partial<CapacityLimits> = {}) {
    this.spoolDir = spoolDir;
    this.limits = { ...CAPACITY_LIMITS, ...limits };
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
