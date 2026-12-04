/**
 * The report store on disk (docs/design/semantic-diff-integration.md, sections 5.2 step 12,
 * 5.7 and 7.2).
 *
 * Trust model: the store is written only by the generator, running as the same OS user as
 * the API. Both refuse a store whose root, or any directory below it on a path they use, is
 * a link (Windows junctions included: Node reports them as symbolic links). On POSIX they
 * also refuse a directory that is not owned by the current user or is group- or
 * world-writable. On Windows, ownership and ACLs are not checked: the store must be under a
 * directory only that user can write (documented, not verified). A local attacker who can
 * write the store can still race these checks; that is outside this model (risk R4).
 */
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync,
  rmSync, writeSync, type BigIntStats,
} from "node:fs";
import { join, resolve } from "node:path";
import { checkGeneration, checkKey, checkSegments, keyDirSegments, reportFileName, type ReportKey } from "./key.ts";

export type StoreProblem = "store_link" | "store_untrusted";

/** The store, or a path in it, failed the trust checks. */
export class StoreError extends Error {
  readonly reason: StoreProblem;
  readonly path: string;
  constructor(reason: StoreProblem, path: string, message: string) {
    super(`${message}: ${path}`);
    this.name = "StoreError";
    this.reason = reason;
    this.path = path;
  }
}

/** A report already exists for the key and replacement was not asked for. */
export class ReportExistsError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`a report already exists: ${path}`);
    this.name = "ReportExistsError";
    this.path = path;
  }
}

const POSIX = process.platform !== "win32";
const errno = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;

/** Directory checks: not a link, a directory, and on POSIX owned by us and not group/world-writable. */
function checkDirStats(path: string, st: BigIntStats | ReturnType<typeof lstatSync>): void {
  if (!st) throw new StoreError("store_untrusted", path, "cannot read");
  if (st.isSymbolicLink()) throw new StoreError("store_link", path, "the report store contains a link");
  if (!st.isDirectory()) throw new StoreError("store_untrusted", path, "not a directory");
  if (POSIX) {
    const uid = process.getuid!();
    if (Number(st.uid) !== uid) throw new StoreError("store_untrusted", path, "not owned by the current user");
    if ((Number(st.mode) & 0o022) !== 0) throw new StoreError("store_untrusted", path, "group- or world-writable");
  }
}

export class ReportStore {
  /** The root, resolved with realpath once when the store is opened. */
  readonly root: string;

  private constructor(root: string) {
    this.root = root;
  }

  /**
   * Opens the store at `path`. With `create`, a missing root is created (mode 0700). The
   * given path itself must not be a link; it is then resolved with realpath once.
   */
  static open(path: string, options: { create?: boolean } = {}): ReportStore {
    const given = resolve(path);
    let st;
    try {
      st = lstatSync(given);
    } catch (e) {
      if (errno(e) !== "ENOENT" || !options.create) throw e;
      mkdirSync(given, { recursive: true, mode: 0o700 });
      st = lstatSync(given);
    }
    if (st.isSymbolicLink()) throw new StoreError("store_link", given, "the report store root is a link");
    const root = realpathSync(given);
    checkDirStats(root, lstatSync(root));
    return new ReportStore(root);
  }

  /**
   * Checks each existing directory on the way from the root along `segments`; stops at the
   * first missing one. Returns the path of the deepest one checked. `segments` must be one of
   * the store's directories (InvalidKeyError).
   */
  checkExisting(segments: string[]): string {
    checkSegments(segments);
    let current = this.root;
    for (const segment of segments) {
      const next = join(current, segment);
      let st;
      try {
        st = lstatSync(next);
      } catch (e) {
        if (errno(e) === "ENOENT") return current;
        throw e;
      }
      checkDirStats(next, st);
      current = next;
    }
    return current;
  }

  /**
   * Creates (mode 0700) and checks each directory along `segments`, one level at a time.
   * `segments` must be one of the store's directories (InvalidKeyError).
   */
  ensureDir(segments: string[]): string {
    checkSegments(segments);
    let current = this.root;
    for (const segment of segments) {
      current = join(current, segment);
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (e) {
        if (errno(e) !== "EEXIST") throw e;
      }
      checkDirStats(current, lstatSync(current));
    }
    return current;
  }

  reportPath(key: ReportKey): string {
    return join(this.root, ...keyDirSegments(key), reportFileName(key));
  }

  /**
   * Whether the key's report file exists. A link or non-regular file there is refused
   * (StoreError), as are links on the way to it.
   */
  reportExists(key: ReportKey): boolean {
    const dirs = keyDirSegments(key);
    if (this.checkExisting(dirs) !== join(this.root, ...dirs)) return false;
    return checkReportEntry(this.reportPath(key));
  }
}

/** true when a regular file is at `path`, false when nothing is; StoreError for anything else. */
function checkReportEntry(path: string): boolean {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if (errno(e) === "ENOENT") return false;
    throw e;
  }
  if (st.isSymbolicLink()) throw new StoreError("store_link", path, "the report file is a link");
  if (!st.isFile()) throw new StoreError("store_untrusted", path, "the report path is not a regular file");
  return true;
}

// ---------------------------------------------------------------- bounded read (7.2)

export type BoundedReadFailure = "store_link" | "not_regular_file" | "too_large" | "changed_while_reading" | "unreadable";

export type BoundedRead =
  | { kind: "ok"; bytes: Buffer; identity: { dev: bigint; ino: bigint; size: number; mtimeMs: number } }
  | { kind: "missing" }
  | { kind: "invalid"; reason: BoundedReadFailure; detail: string };

/**
 * Reads a regular file of at most `maxBytes` through one descriptor: lstat (not a link, a
 * regular file), open (with O_NOFOLLOW where the platform has it), fstat (the same dev/ino
 * as the lstat, else the file was replaced in between: one retry), then read up to EOF into
 * a buffer of size + 1. More bytes than fstat said: changed_while_reading. Never reads by path.
 */
export function readBounded(path: string, maxBytes: number): BoundedRead {
  const invalid = (reason: BoundedReadFailure, detail: string): BoundedRead => ({ kind: "invalid", reason, detail });
  for (let attempt = 0; ; attempt++) {
    let l: BigIntStats;
    try {
      l = lstatSync(path, { bigint: true });
    } catch (e) {
      if (errno(e) === "ENOENT") return { kind: "missing" };
      return invalid("unreadable", `lstat: ${errno(e) ?? "error"}`);
    }
    if (l.isSymbolicLink()) return invalid("store_link", "the file is a link");
    if (!l.isFile()) return invalid("not_regular_file", "not a regular file");
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (e) {
      if (errno(e) === "ELOOP") return invalid("store_link", "the file is a link");
      if (errno(e) === "ENOENT" && attempt === 0) continue;
      return invalid("unreadable", `open: ${errno(e) ?? "error"}`);
    }
    try {
      const f = fstatSync(fd, { bigint: true });
      // Windows: lstat reports dev 0 while fstat reports the volume serial (Node 22.12), so
      // only the file index (ino) is compared there.
      if (f.ino !== l.ino || (POSIX && f.dev !== l.dev)) {
        if (attempt === 0) continue;
        return invalid("changed_while_reading", "replaced between lstat and open");
      }
      if (!f.isFile()) return invalid("not_regular_file", "not a regular file");
      if (f.size > BigInt(maxBytes)) return invalid("too_large", `${f.size} bytes, more than ${maxBytes}`);
      const size = Number(f.size);
      const buffer = Buffer.alloc(size + 1);
      let length = 0;
      for (;;) {
        const n = readSync(fd, buffer, length, buffer.length - length, null);
        if (n === 0) break;
        length += n;
        if (length > size) return invalid("changed_while_reading", "the file grew while it was read");
      }
      if (length !== size) return invalid("changed_while_reading", "the file shrank while it was read");
      return { kind: "ok", bytes: buffer.subarray(0, size), identity: { dev: f.dev, ino: f.ino, size, mtimeMs: Number(f.mtimeMs) } };
    } finally {
      closeSync(fd);
    }
  }
}

// ---------------------------------------------------------------- publication (5.2 step 12)

export interface PublishOptions {
  /** Replace an existing report. Without it, an existing report is never overwritten. */
  replace: boolean;
  /** Rename retries on EPERM/EBUSY (Windows: a reader has the old file open). Default 10, 100 ms apart. */
  renameRetries?: number;
  retryDelayMs?: number;
  /** Makes the rename durable. Default: fsync of the directory on POSIX, nothing on Windows (Node can't sync a directory there). */
  syncDirectory?: (dir: string) => void;
}

/**
 * The report is published: it is visible at `path`, and any older report is gone.
 * `directorySync` says whether the sync that makes the rename survive a power loss worked.
 */
export interface PublishResult {
  path: string;
  directorySync: { ok: true } | { ok: false; /** An error code, for the operator. */ error: string };
}

function syncDirectory(dir: string): void {
  if (!POSIX) return;
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Publishes `bytes` as the key's report: a temporary file next to the target
 * (`<version>.json.tmp-<generation>`, created exclusively, fsynced), then a rename onto the
 * target. Must be called while holding the key's lock: the "no report yet" check for
 * publication without `replace` is safe against other generators only because of that lock.
 *
 * The rename is the point of no return (F029). Throws only before it: then the temporary file
 * is removed and any old report stays. After it, this never throws: a directory sync that
 * fails is part of the result, because the new report is already visible.
 */
export async function publishReport(store: ReportStore, key: ReportKey, generation: string, bytes: Uint8Array, options: PublishOptions): Promise<PublishResult> {
  checkKey(key);
  checkGeneration(generation);
  const dir = store.ensureDir(keyDirSegments(key));
  const target = join(dir, reportFileName(key));
  const temp = join(dir, `${reportFileName(key)}.tmp-${generation}`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      let written = 0;
      while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Checked under the key's lock, right before the rename.
    if (checkReportEntry(target) && !options.replace) throw new ReportExistsError(target);
    const retries = options.renameRetries ?? 10;
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temp, target);
        break;
      } catch (e) {
        if (attempt >= retries || (errno(e) !== "EPERM" && errno(e) !== "EBUSY")) throw e;
        await sleep(options.retryDelayMs ?? 100);
      }
    }
  } catch (e) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // The reason publication failed matters more than the leftover.
    }
    throw e;
  }
  try {
    (options.syncDirectory ?? syncDirectory)(dir);
  } catch (e) {
    return { path: target, directorySync: { ok: false, error: errno(e) ?? "error" } };
  }
  return { path: target, directorySync: { ok: true } };
}
