/**
 * The worker's progress file (stage 5; docs/design/report-processing-pipeline.md, section 16).
 *
 * The worker never sends anything over IPC (protocol.ts). It writes how far it is into
 * `progress.json` in its work directory; a runner reads that file when it sends a heartbeat and
 * passes it on to the API. A generator run from the CLI ignores it (the file goes with the work
 * directory).
 *
 * The content is one of two shapes, from the worker's own counts:
 *   { "phase": "cloning" }                                    opening the revision
 *   { "phase": "comparing", "filesDone": n, "filesTotal": m }  n of the revision's m changed files processed
 *
 * Writing is best effort and never fails the worker: a temporary file, then a rename over
 * `progress.json`, so a reader sees a whole file or the previous one. On Windows the rename
 * fails while the runner has the file open; that write is skipped and the next one goes
 * through. Counts are written at most once per `intervalMs`, except the last of a phase.
 */
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBounded } from "@lorehub/report-store";

export const PROGRESS_FILE = "progress.json";
/** More than either shape can take with any count a revision can have. */
export const MAX_PROGRESS_FILE_BYTES = 256;
/** The most files a progress may count (the API's limit too). */
export const MAX_PROGRESS_FILES = 10_000_000;

export type WorkerProgress =
  | { phase: "cloning" }
  | { phase: "comparing"; filesDone: number; filesTotal: number };

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= MAX_PROGRESS_FILES;

/** `value` if it is exactly one of the two shapes, otherwise null. */
export function checkProgress(value: unknown): WorkerProgress | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).sort().join(",");
  if (v.phase === "cloning" && keys === "phase") return { phase: "cloning" };
  if (v.phase === "comparing" && keys === "filesDone,filesTotal,phase" && isCount(v.filesDone) && isCount(v.filesTotal) && v.filesDone <= v.filesTotal) {
    return { phase: "comparing", filesDone: v.filesDone, filesTotal: v.filesTotal };
  }
  return null;
}

export interface ProgressWriterOptions {
  /** The least time between two writes of file counts. Default 1 s. */
  intervalMs?: number;
  now?: () => number;
}

/** Writes the worker's progress file. Never throws. */
export class ProgressWriter {
  readonly #path: string;
  readonly #temporary: string;
  readonly #intervalMs: number;
  readonly #now: () => number;
  #lastWrite = -Infinity;
  /** Writes that failed (ignored). */
  failures = 0;
  writes = 0;

  constructor(workDir: string, options: ProgressWriterOptions = {}) {
    this.#path = join(workDir, PROGRESS_FILE);
    this.#temporary = join(workDir, `${PROGRESS_FILE}.tmp`);
    this.#intervalMs = options.intervalMs ?? 1000;
    this.#now = options.now ?? Date.now;
  }

  cloning(): void {
    this.#write({ phase: "cloning" });
  }

  /** The first and the last count are always written; others at most once per interval. */
  comparing(filesDone: number, filesTotal: number): void {
    const edge = filesDone === 0 || filesDone === filesTotal;
    if (!edge && this.#now() - this.#lastWrite < this.#intervalMs) return;
    this.#write({ phase: "comparing", filesDone, filesTotal });
  }

  #write(progress: WorkerProgress): void {
    try {
      writeFileSync(this.#temporary, JSON.stringify(progress));
      renameSync(this.#temporary, this.#path);
      this.#lastWrite = this.#now();
      this.writes++;
    } catch {
      this.failures++;
    }
  }
}

/**
 * The progress in `workDir`, read boundedly (not through a link; a regular file of at most
 * MAX_PROGRESS_FILE_BYTES) and checked. Null when there is none yet or it is not exactly one of
 * the two shapes. Never throws.
 */
export function readProgress(workDir: string): WorkerProgress | null {
  try {
    const read = readBounded(join(workDir, PROGRESS_FILE), MAX_PROGRESS_FILE_BYTES);
    if (read.kind !== "ok") return null;
    return checkProgress(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.bytes)));
  } catch {
    return null;
  }
}
