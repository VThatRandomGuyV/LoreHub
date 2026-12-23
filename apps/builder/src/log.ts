/**
 * A build's log on its way to the API (docs/builds.md, "Logs"): plain text, sent about once a
 * second. The first part of a long log and its end are kept and the middle is left out, because
 * the end says why a build failed. A log that can't be sent never fails the build.
 */
import { MAX_LOG_BYTES, MAX_LOG_PART_BYTES, plainText } from "@lorehub/builds";

/** Sends `bytes` at `offset`; resolves to how many bytes the API has then. */
export type SendPart = (offset: number, bytes: Buffer) => Promise<number>;

const TAIL_BYTES = 512 * 1024;
/** Room for the line that says how much was left out. */
const NOTE_BYTES = 200;

export class BuildLog {
  readonly #send: SendPart;
  readonly #head: number;
  readonly #tail: number;
  /** Bytes the API has, and the bytes that follow them. */
  #sent = 0;
  #pending: Buffer = Buffer.alloc(0);
  /** Set once the head is full: the newest bytes, and how many were dropped before them. */
  #end: Buffer | null = null;
  #dropped = 0;
  #sending: Promise<void> | null = null;
  readonly #timer: NodeJS.Timeout;

  constructor(send: SendPart, intervalMs = 1000, limits = { total: MAX_LOG_BYTES, tail: TAIL_BYTES }) {
    this.#send = send;
    this.#tail = limits.tail;
    this.#head = limits.total - limits.tail - NOTE_BYTES;
    this.#timer = setInterval(() => void this.#flush(), intervalMs);
  }

  add(text: string): void {
    const bytes = Buffer.from(plainText(text), "utf8");
    if (this.#end === null) {
      const room = this.#head - this.#sent - this.#pending.length;
      // The head ends with a whole line.
      const cut = bytes.length <= room ? bytes.length : bytes.lastIndexOf(0x0a, Math.max(0, room - 1)) + 1;
      this.#pending = Buffer.concat([this.#pending, bytes.subarray(0, cut)]);
      if (cut === bytes.length) return;
      this.#end = Buffer.from(bytes.subarray(cut));
    } else {
      this.#end = Buffer.concat([this.#end, bytes]);
    }
    // Cut back only now and then, so that a long log is not copied for every line.
    if (this.#end.length > 2 * this.#tail) this.#cut();
  }

  /** Keeps the newest bytes of the end, from the start of a line. */
  #cut(): void {
    const end = this.#end!;
    if (end.length <= this.#tail) return;
    const line = end.indexOf(0x0a, end.length - this.#tail - 1) + 1;
    const from = line > 0 && line < end.length ? line : end.length - this.#tail;
    this.#dropped += from;
    this.#end = Buffer.from(end.subarray(from));
  }

  /** Sends the rest. Nothing may be added after it. */
  async close(): Promise<void> {
    clearInterval(this.#timer);
    await this.#sending;
    if (this.#end !== null) {
      this.#cut();
      const note = this.#dropped ? `\n[... ${this.#dropped} bytes left out ...]\n\n` : "";
      this.#pending = Buffer.concat([this.#pending, Buffer.from(note), this.#end]);
      this.#end = null;
    }
    await this.#flush();
  }

  /** Sends what there is, one part at a time. */
  #flush(): Promise<void> {
    return this.#sending ?? (this.#sending = this.#sendPending().finally(() => { this.#sending = null; }));
  }

  async #sendPending(): Promise<void> {
    try {
      while (this.#pending.length) {
        const part = this.#pending.subarray(0, MAX_LOG_PART_BYTES);
        const size = await this.#send(this.#sent, part);
        const taken = Math.min(size - this.#sent, this.#pending.length);
        if (taken <= 0) return; // the API has less than it said before: this log can't go on
        this.#sent += taken;
        this.#pending = this.#pending.subarray(taken);
      }
    } catch { /* the build's other calls find out why */ }
  }
}
