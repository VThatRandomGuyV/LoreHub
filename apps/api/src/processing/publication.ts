/**
 * The file side of durable processing (docs/design/report-processing-pipeline.md, sections
 * 10.1–10.3; notes in docs/processing.md): what the API reads and changes in the report store.
 *
 * Shared by the publisher thread (validation, publication, in-process recovery, the periodic
 * reconciliation's reads) and by start-up recovery, which runs on the main thread before any
 * listener opens. Every function is about one key; none touches the job store.
 *
 * Ownership. The API changes only files that name a generation of a job its job store has in
 * `publishing` (section 10.3): its own temporary file, lock staging file and lock. Each removal
 * checks again, right before it, that the file still names that generation; anything else has an
 * unknown owner and is never touched.
 *
 * Directory durability. After each removal the directory is synced on POSIX; a failed sync
 * fails the action, so its completion is not committed (fail closed: the next start plans again
 * from disk). Windows has no directory sync through Node: a removal may be undone by a power
 * loss. A removed file that comes back then names a generation whose job is no longer
 * `publishing`, so it has an unknown owner from then on: a lock blocks the key (`store_locked`),
 * nothing removes it automatically, and `admin status` lists it (fail closed, documented).
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, openSync, opendirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { reportKeyOf, type JobKey, type LockObservation, type LockStagingObservation, type PublicationObservation, type RecoveryAction, type RecoveryDecision, type RecoveryDirectory, type ReportObservation, type ResultVerdict, type ValidationCode } from "@lorehub/jobs";
import {
  KeyLock, LOCKS_DIR, LockHeldError, LockReleaseError, LockUnsupportedError, MAX_STORED_BYTES, PUBLISHER_FILE, ReportExistsError, ReportStore, StoreError, WORK_DIR,
  findForbidden, isReportKey, keyDirSegments, lockFileName, lockStagingName, publishReport, readBounded, readLock,
  reportFileName, validateStoredReport, type LockEnvironment, type LockHooks, type PublishResult, type ReportKey, type StoredReport,
} from "@lorehub/report-store";

const POSIX = process.platform !== "win32";
const errno = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code;

/** The store could not be reached or trusted as a whole: the caller stops (start-up) or retries later. */
export class StoreUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreUnavailableError";
  }
}

/** Makes a removal or rename in `dir` durable: fsync of the directory on POSIX; nothing on Windows (see above). Throws on failure. */
export function syncDirectory(dir: string): void {
  if (!POSIX) return;
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Opens the report store, creating it (0700) if missing. */
export function openReportStore(reportsDir: string): ReportStore {
  return ReportStore.open(reportsDir, { create: true });
}

function rootOrThrow(store: ReportStore): void {
  let ok: boolean;
  try {
    ok = store.checkRoot();
  } catch (e) {
    throw new StoreUnavailableError(`the report store is not trusted: ${(e as Error).message}`);
  }
  if (!ok) throw new StoreUnavailableError(`the report store's directory is gone: ${store.root}`);
}

// ---------------------------------------------------------------- reading

/** The key's report: missing, valid with its generation, or invalid (unreadable included). Read-only, bounded. */
export function observeReport(store: ReportStore, key: ReportKey): ReportObservation {
  rootOrThrow(store);
  try {
    const dirs = keyDirSegments(key);
    if (store.checkExisting(dirs) !== join(store.root, ...dirs)) return { kind: "missing" };
    const read = readBounded(store.reportPath(key), MAX_STORED_BYTES);
    if (read.kind === "missing") return { kind: "missing" };
    if (read.kind !== "ok") return { kind: "invalid" };
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.bytes));
    } catch {
      return { kind: "invalid" };
    }
    // The reader's mode: a report the page shows as available is valid here too.
    if (!validateStoredReport(value, key, { malformedOutput: "list" }).ok) return { kind: "invalid" };
    return { kind: "valid", generation: (value as StoredReport).generation };
  } catch (e) {
    if (e instanceof StoreError || errno(e) !== undefined) return { kind: "invalid" };
    throw e;
  }
}

function observeLock(path: string): LockObservation {
  const lock = readLock(path);
  if (lock === "missing") return { kind: "missing" };
  if (lock === "unreadable") return { kind: "unreadable" };
  return { kind: "record", generation: lock.generation, hostname: lock.hostname, pid: lock.pid };
}

/** Entries of a directory of the store (at most `max`), or [] when it does not exist. */
function entries(path: string, max = 10_000): { names: string[]; truncated: boolean } {
  let dir;
  try {
    dir = opendirSync(path);
  } catch (e) {
    if (errno(e) === "ENOENT") return { names: [], truncated: false };
    throw e;
  }
  const names: string[] = [];
  try {
    for (;;) {
      const entry = dir.readSync();
      if (!entry) return { names, truncated: false };
      if (names.length >= max) return { names, truncated: true };
      names.push(entry.name);
    }
  } finally {
    dir.closeSync();
  }
}

export function lockPathOf(store: ReportStore, key: ReportKey): string {
  return join(store.root, LOCKS_DIR, lockFileName(key));
}

function keyDirOf(store: ReportStore, key: ReportKey): string {
  return join(store.root, ...keyDirSegments(key));
}

function temporaryPrefix(key: ReportKey): string {
  return `${reportFileName(key)}.tmp-`;
}

/**
 * Everything recovery needs to know about one key and one generation G (section 10.3).
 * Read-only. G's temporary and lock staging files are looked up by their exact names, never by
 * listing a directory: a listing is bounded and could miss them in a large directory (F054).
 * Only G's files enter the decisions (R1, R2), so `temporaries` and `lockStaging` hold at most
 * G's. A filesystem error other than "not found" throws: the caller then changes nothing.
 */
export function observePublication(store: ReportStore, key: ReportKey, generation: string): PublicationObservation {
  const report = observeReport(store, key);
  const lockPath = lockPathOf(store, key);
  const locksDir = join(store.root, LOCKS_DIR);
  const hasLocks = store.checkExisting([LOCKS_DIR]) === locksDir;
  const lock = hasLocks ? observeLock(lockPath) : { kind: "missing" as const };
  const temporaries: string[] = [];
  const keyDir = keyDirOf(store, key);
  if (store.checkExisting(keyDirSegments(key)) === keyDir && lstatOrNull(join(keyDir, `${temporaryPrefix(key)}${generation}`)) !== null) temporaries.push(generation);
  const lockStaging: LockStagingObservation[] = [];
  const stagingPath = join(locksDir, lockStagingName(key, generation));
  if (hasLocks && lstatOrNull(stagingPath) !== null) lockStaging.push({ generation, path: stagingPath, lock: observeLock(stagingPath) });
  return { report, lock, lockPath, temporaries, lockStaging };
}

// ---------------------------------------------------------------- recovery actions

/**
 * What `performActions` did: the actions performed, in order; the barrier directories synced, in
 * order (F053); and why it stopped early (if it did). `completeRecovery` commits only when both
 * lists are exactly the plan's.
 */
export interface Performed {
  performed: RecoveryAction[];
  synced: RecoveryDirectory[];
  error: string | null;
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (e) {
    if (errno(e) === "ENOENT") return null;
    throw e;
  }
}

/**
 * Removes `path` (a regular file) and syncs its directory. A missing file counts as removed, but
 * the directory is synced anyway: an earlier attempt may have removed it and then failed to sync
 * (F053), and only a successful sync makes the removal durable.
 */
function removeFile(path: string, dir: string, sync: (dir: string) => void): void {
  const st = lstatOrNull(path);
  if (st !== null) {
    if (!st.isFile()) throw new Error(`not a regular file, left in place: ${path}`);
    rmSync(path);
  }
  sync(dir);
}

/**
 * Performs a recovery plan: its actions in order, each only while its file still names the
 * action's generation (the ownership check), then its durability barrier (F053): a sync of each
 * barrier directory, in order, whatever the actions were (also none: an earlier attempt may have
 * removed a file of G and failed to sync, and a fresh plan has no action for a missing file).
 * A barrier directory that does not exist counts as synced (nothing can have been removed from
 * it). Only directories are synced; no file is touched. Stops at the first action or sync it
 * cannot perform; the caller then commits nothing (`completeRecovery` sees fewer than planned).
 */
export function performActions(store: ReportStore, key: ReportKey, plan: Pick<RecoveryDecision, "actions" | "barrier">, sync: (dir: string) => void = syncDirectory): Performed {
  const performed: RecoveryAction[] = [];
  const synced: RecoveryDirectory[] = [];
  try {
    rootOrThrow(store);
    for (const action of plan.actions) {
      switch (action.kind) {
        case "remove_temporary": {
          const dir = keyDirOf(store, key);
          if (store.checkExisting(keyDirSegments(key)) === dir) removeFile(join(dir, `${temporaryPrefix(key)}${action.generation}`), dir, sync);
          break;
        }
        case "remove_lock_staging": {
          const dir = join(store.root, LOCKS_DIR);
          const expected = join(dir, lockStagingName(key, action.generation));
          if (action.path !== expected) throw new Error(`not this key's staging file of generation ${action.generation}: ${action.path}`);
          if (store.checkExisting([LOCKS_DIR]) !== dir) break;
          const record = readLock(expected);
          if (typeof record === "object" && record.generation !== action.generation) throw new Error(`the staging file now names another generation, left in place: ${expected}`);
          removeFile(expected, dir, sync);
          break;
        }
        case "remove_lock": {
          const dir = join(store.root, LOCKS_DIR);
          if (action.lockPath !== lockPathOf(store, key)) throw new Error(`not this key's lock: ${action.lockPath}`);
          if (store.checkExisting([LOCKS_DIR]) !== dir) break;
          const record = readLock(action.lockPath);
          if (record !== "missing" && (record === "unreadable" || record.generation !== action.generation)) {
            throw new Error(`the lock no longer names generation ${action.generation}, left in place: ${action.lockPath}`);
          }
          removeFile(action.lockPath, dir, sync); // missing: synced anyway (an earlier removal may not be durable)
          break;
        }
      }
      performed.push(action);
    }
    for (const directory of plan.barrier) {
      const [segments, dir] = directory === "key" ? [keyDirSegments(key), keyDirOf(store, key)] : [[LOCKS_DIR], join(store.root, LOCKS_DIR)];
      if (store.checkExisting(segments) === dir) sync(dir);
      synced.push(directory);
    }
    return { performed, synced, error: null };
  } catch (e) {
    return { performed, synced, error: (e as Error).message };
  }
}

// ---------------------------------------------------------------- validation (section 10.4)

export interface ValidationInput {
  /** The job's key. */
  key: JobKey;
  /** Strings that must not appear: the API's own directories and server URLs. */
  forbidden: string[];
}

const verdict = (code: ValidationCode): ResultVerdict => ({ kind: "refused", code });

/**
 * Validates an uploaded result in its spool file with the shared functions: size, digest of the
 * file, UTF-8 JSON, `validateStoredReport` for the job's key (publishing mode), forbidden
 * strings. The identity it returns (key, generation, baseline) is checked against the job by
 * T6's guard. Throws only when the API itself failed to read its spool file (then 503).
 */
export function validateResult(spoolPath: string, input: ValidationInput): ResultVerdict {
  const read = readBounded(spoolPath, MAX_STORED_BYTES);
  if (read.kind === "invalid" && read.reason === "too_large") return verdict("report_too_large");
  if (read.kind !== "ok") throw new Error(`the spool file could not be read: ${read.kind}`);
  const computedDigest = createHash("sha256").update(read.bytes).digest("hex");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.bytes));
  } catch {
    return verdict("invalid_report");
  }
  const checked = validateStoredReport(value, reportKeyOf(input.key), { malformedOutput: "refuse" });
  if (!checked.ok) return verdict(checked.reason === "baseline_mismatch" ? "baseline_mismatch" : "invalid_report");
  if (findForbidden(value, input.forbidden) !== null) return verdict("forbidden_content");
  const stored = value as StoredReport;
  if (!isReportKey(stored.key)) return verdict("invalid_report");
  const base = (stored.report.revision as { base?: string | null }).base ?? null;
  return {
    kind: "valid",
    computedDigest,
    envelope: {
      key: { server: stored.key.server, repositoryId: stored.key.repositoryId, revision: stored.key.revision, processorVersion: stored.key.processorVersion },
      generation: stored.generation,
      baseline: base === null ? "root" : `first-parent:${base}`,
    },
  };
}

// ---------------------------------------------------------------- publication (sections 10.1, 10.2)

export interface PublishInput {
  key: JobKey;
  generation: string;
  spoolPath: string;
  /** The accepted digest (T6): the spool file must still have it. */
  digest: string;
  replace: boolean;
  replaceGeneration: string | null;
  env: LockEnvironment;
}

/** Test fault points inside publication (section 10.1's P2 and P3), and test-only filesystem seams. */
export interface PublishHooks {
  lock?: LockHooks;
  /** P2: the lock is held, nothing published yet. */
  afterLock?: () => void;
  /** P3, before the rename: the temporary file G is complete. */
  afterTemporary?: (temporary: string) => void;
  /** P3, after the rename, before the cleanup (lock release). */
  afterRename?: () => void;
  /** Tests only: replaces the lock and staging file removal (inject a filesystem error). */
  remove?: (path: string) => void;
  /** Tests only: replaces the directory sync of the cleanup (inject a filesystem error). */
  syncDirectory?: (dir: string) => void;
}

/**
 * Whether G's files other than the report are durably gone: the lock released (or not ours any
 * more), no staging or temporary file of G left, their directories synced (POSIX). Only then may
 * P5 end `publishing`; otherwise the job stays `publishing` and recovery, which owns G's files
 * while it does, removes them (F053).
 */
export type Cleanup = { ok: true } | { ok: false; error: string };

/** The event P5 commits, with what the log needs, and the cleanup that must be ok before it is committed. */
export type PublishOutcome =
  | { event: { kind: "published"; generation: string }; directorySync: { ok: true } | { ok: false; error: string }; cleanup: Cleanup }
  | { event: { kind: "kept_existing"; generation: string }; cleanup: Cleanup }
  | { event: { kind: "deferred"; code: "store_locked" | "store_busy" }; detail: string; cleanup: Cleanup }
  | { event: { kind: "publication_refused"; code: "store_error" | "store_conflict" }; detail: string; cleanup: Cleanup };

/** The lock file stopped naming G before the rename (removed or replaced by someone else). */
class LockLostError extends Error {}

const isStoreFailure = (e: unknown) => e instanceof StoreError || e instanceof LockReleaseError || e instanceof StoreUnavailableError || errno(e) !== undefined;
const describe = (e: unknown) => errno(e) ? `${errno(e)}: ${(e as Error).message}` : (e as Error).message;

/**
 * After G's lock is released (or was never taken): G's staging and temporary files must be
 * absent, and their directories are synced so that the removals survive a power loss. The key
 * directory is not synced again after a publication: `publishReport` did, and reports a failure
 * of that sync as a warning (the approved contract).
 */
function settle(store: ReportStore, key: ReportKey, generation: string, sync: (dir: string) => void, syncKeyDir: boolean): Cleanup {
  try {
    rootOrThrow(store);
    const locksDir = join(store.root, LOCKS_DIR);
    const keyDir = keyDirOf(store, key);
    const hasLocks = store.checkExisting([LOCKS_DIR]) === locksDir;
    const hasKeyDir = store.checkExisting(keyDirSegments(key)) === keyDir;
    if (hasLocks && lstatOrNull(join(locksDir, lockStagingName(key, generation))) !== null) return { ok: false, error: `the lock staging file of generation ${generation} is still there` };
    if (hasKeyDir && lstatOrNull(join(keyDir, `${temporaryPrefix(key)}${generation}`)) !== null) return { ok: false, error: `the temporary file of generation ${generation} is still there` };
    if (hasLocks) sync(locksDir);
    if (hasKeyDir && syncKeyDir) sync(keyDir);
    return { ok: true };
  } catch (e) {
    if (isStoreFailure(e)) return { ok: false, error: describe(e) };
    throw e;
  }
}

/**
 * P2–P4: takes the key's lock for the generation, decides under it (section 10.2), publishes,
 * then cleans up: releases the lock only while it still names the generation, checks that no
 * other file of G is left and syncs the directories. Never throws for a store problem: every
 * outcome is an event for P5 plus the cleanup's verdict. A bug, an injected fault or the thread's
 * death leaves the files as they are, for recovery.
 *
 * The rename is the point of no return: once it happened the outcome is `published`, whatever
 * the cleanup does; a failed cleanup never turns it into a deferral or a refusal (F053).
 */
export async function publishResult(store: ReportStore, input: PublishInput, hooks: PublishHooks = {}): Promise<PublishOutcome> {
  const key = reportKeyOf(input.key);
  const sync = hooks.syncDirectory ?? syncDirectory;
  const read = readBounded(input.spoolPath, MAX_STORED_BYTES);
  if (read.kind !== "ok") return { event: { kind: "publication_refused", code: "store_error" }, detail: `the accepted result could not be read again: ${read.kind}`, cleanup: { ok: true } };
  const bytes = read.bytes;
  if (createHash("sha256").update(bytes).digest("hex") !== input.digest) {
    return { event: { kind: "publication_refused", code: "store_error" }, detail: "the accepted result changed on disk", cleanup: { ok: true } };
  }

  let lock: KeyLock;
  try {
    rootOrThrow(store);
    lock = KeyLock.acquire(store, key, input.generation, input.env, hooks.lock ?? {});
  } catch (e) {
    // Not taken: acquire removed its staging file G; settle checks that and makes it durable.
    if (e instanceof LockHeldError) return { event: { kind: "deferred", code: "store_locked" }, detail: e.message, cleanup: settle(store, key, input.generation, sync, false) };
    if (!(e instanceof LockUnsupportedError || isStoreFailure(e))) throw e;
    const detail = e instanceof LockUnsupportedError || e instanceof StoreError || e instanceof StoreUnavailableError ? e.message : `the key lock could not be taken: ${errno(e) ?? (e as Error).message}`;
    return { event: { kind: "publication_refused", code: "store_error" }, detail, cleanup: settle(store, key, input.generation, sync, false) };
  }
  hooks.afterLock?.();

  /** Releases the lock (only while it names G), then settles G's other files. */
  const cleanup = (syncKeyDir: boolean): Cleanup => {
    try {
      lock.release({ syncDirectory: sync, ...(hooks.remove && { remove: hooks.remove }) });
    } catch (e) {
      if (isStoreFailure(e)) return { ok: false, error: `the lock could not be released: ${describe(e)}` };
      throw e;
    }
    return settle(store, key, input.generation, sync, syncKeyDir);
  };

  // Section 10.2, under the lock: the existing report decides, read with the reader's rules.
  let replace = false;
  let exists: boolean;
  try {
    exists = store.reportExists(key);
  } catch (e) {
    if (!isStoreFailure(e)) throw e;
    return { event: { kind: "publication_refused", code: "store_conflict" }, detail: (e as Error).message, cleanup: cleanup(false) };
  }
  if (exists) {
    const existing = observeReport(store, key);
    if (existing.kind === "missing") {
      exists = false; // removed since the check: publish as new
    } else if (existing.kind === "invalid") {
      return { event: { kind: "publication_refused", code: "store_conflict" }, detail: "an existing report is unreadable or invalid; it was left untouched", cleanup: cleanup(false) };
    } else if (!input.replace || existing.generation !== input.replaceGeneration) {
      return { event: { kind: "kept_existing", generation: existing.generation }, cleanup: cleanup(false) };
    } else {
      replace = true;
    }
  }

  let published: PublishResult;
  try {
    published = await publishReport(store, key, input.generation, bytes, {
      replace,
      afterTemporary: temporary => {
        hooks.afterTemporary?.(temporary);
        // The ownership check right before the rename, under the trusted-directory contract: the
        // lock file must still name G (an operator or another writer may have removed it).
        if (!lock.isHeld()) throw new LockLostError(`the key lock no longer names generation ${input.generation}: ${lock.path}`);
      },
    });
  } catch (e) {
    // Before the rename: nothing was published; publishReport removed the temporary file G.
    if (e instanceof LockLostError) return { event: { kind: "deferred", code: "store_locked" }, detail: e.message, cleanup: cleanup(true) };
    if (e instanceof ReportExistsError) {
      // Only a writer that ignores the lock gets here.
      const now = observeReport(store, key);
      return now.kind === "valid"
        ? { event: { kind: "kept_existing", generation: now.generation }, cleanup: cleanup(true) }
        : { event: { kind: "publication_refused", code: "store_conflict" }, detail: "a report appeared without the key lock and is not valid", cleanup: cleanup(true) };
    }
    if (errno(e) === "EPERM" || errno(e) === "EBUSY") return { event: { kind: "deferred", code: "store_busy" }, detail: `the old report is held open (${errno(e)})`, cleanup: cleanup(true) };
    if (isStoreFailure(e)) return { event: { kind: "publication_refused", code: "store_error" }, detail: errno(e) ?? (e as Error).message, cleanup: cleanup(true) };
    throw e;
  }
  // After the rename: published, whatever happens next.
  hooks.afterRename?.();
  return { event: { kind: "published", generation: input.generation }, directorySync: published.directorySync, cleanup: cleanup(false) };
}

// ---------------------------------------------------------------- admin status (section 10.3: listed, never removed)

export interface StoreScan {
  locks: Array<{ name: string; generation: string | null; pid: number | null; hostname: string | null; unreadable: boolean }>;
  lockStaging: string[];
  temporaries: Array<{ path: string; generation: string }>;
  work: string[];
  publisher: boolean;
  truncated: boolean;
}

/**
 * Lists what may need an operator: every lock and staging file in `.locks`, every temporary file
 * in the key directories, every `.work` entry. Bounded: at most `maxEntries` directory entries
 * are looked at; `truncated` says the list may be incomplete. Paths are relative to the store.
 */
export function scanStore(store: ReportStore, maxEntries = 50_000): StoreScan {
  rootOrThrow(store);
  const scan: StoreScan = { locks: [], lockStaging: [], temporaries: [], work: [], publisher: false, truncated: false };
  let budget = maxEntries;
  const list = (path: string) => {
    const got = entries(path, Math.max(0, budget));
    budget -= got.names.length;
    if (got.truncated) scan.truncated = true;
    return got.names;
  };
  const locksDir = join(store.root, LOCKS_DIR);
  if (store.checkExisting([LOCKS_DIR]) === locksDir) {
    for (const name of list(locksDir)) {
      if (name === PUBLISHER_FILE) scan.publisher = true;
      else if (/\.lock$/.test(name)) {
        const lock = readLock(join(locksDir, name));
        scan.locks.push(typeof lock === "object"
          ? { name, generation: lock.generation, pid: lock.pid, hostname: lock.hostname, unreadable: false }
          : { name, generation: null, pid: null, hostname: null, unreadable: true });
      } else scan.lockStaging.push(name);
    }
  }
  const workDir = join(store.root, WORK_DIR);
  if (store.checkExisting([WORK_DIR]) === workDir) scan.work = list(workDir);
  const temp = /^[1-9][0-9]{0,5}\.json\.tmp-([0-9a-f]{32})$/;
  for (const server of list(store.root)) {
    if (!/^[0-9a-f]{16}$/.test(server) || budget <= 0) continue;
    for (const repository of list(join(store.root, server))) {
      if (!/^[0-9a-f]{32}$/.test(repository) || budget <= 0) continue;
      for (const revision of list(join(store.root, server, repository))) {
        if (!/^[0-9a-f]{64}$/.test(revision) || budget <= 0) continue;
        try {
          store.checkExisting([server, repository, revision]);
        } catch {
          continue; // an untrusted directory is the reader's problem; nothing is listed below it
        }
        for (const name of list(join(store.root, server, repository, revision))) {
          const m = temp.exec(name);
          if (m) scan.temporaries.push({ path: [server, repository, revision, name].join("/"), generation: m[1]! });
        }
      }
    }
  }
  return scan;
}
