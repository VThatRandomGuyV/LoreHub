/**
 * The browser's server-owned bare clones ("mirrors"). See
 * docs/design/repository-browser.md, section 3, rules 1 to 6.
 *
 * - One process owns the data directory, under an exclusive lock file. An
 *   existing lock is never taken over automatically (fail closed).
 * - A clone lives at `clones/<serverKey>/<repositoryId>/`: a hash of the
 *   canonical server URL and the Lore repository id (32 hex characters). Names
 *   and paths from requests never become filesystem paths.
 * - Creation is serialized per clone. A clone counts as complete only once
 *   `lorehub-clone.json` is written into it, and that happens only after the
 *   cloned repository's id was checked against the expected id: Lore clones by
 *   name, and a name can be deleted and recreated as a different repository.
 *   A directory without a valid completion file is left from an interrupted
 *   creation and is recreated.
 * - Clones are never synced (reads go by hash; see browse.ts) and never moved.
 * - A clone whose storage handle or tree failed to close is suspect: no new
 *   work starts on it, its completion file is removed (so a restart recreates
 *   it), and it is deleted and recreated once no operation is using it.
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve, sep } from "node:path";
import { BrowseError } from "./errors.ts";
import { LoreSession } from "./sdk.ts";

/** A configured Lore server. `id` is what clients name; `url` never comes from a client. */
export interface ServerTarget { id: string; url: string }

export const REPOSITORY_ID_PATTERN = /^[0-9a-f]{32}$/;
const COMPLETION_FILE = "lorehub-clone.json";
const COMPLETION_FORMAT = 1;
const LOCK_FILE = "lorehub.lock";

/**
 * The canonical form of a Lore server URL: `lore://host[:port]`, host lower-cased.
 * Credentials, paths, queries and fragments are refused: a server URL names a server only.
 */
export function canonicalServerUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`not a valid Lore server URL: ${url}`);
  }
  if (u.protocol !== "lore:") throw new Error(`a Lore server URL must start with lore:// (got ${u.protocol}//)`);
  if (!u.host) throw new Error("a Lore server URL needs a host");
  if (u.username || u.password) throw new Error("a Lore server URL must not contain credentials");
  if ((u.pathname && u.pathname !== "/") || u.search || u.hash) throw new Error("a Lore server URL must name only the server (lore://host:port), not a repository or path");
  return `lore://${u.host.toLowerCase()}`;
}

/** First 16 hex characters of the SHA-256 of the canonical server URL. */
export function serverKey(url: string): string {
  return createHash("sha256").update(canonicalServerUrl(url)).digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------- data directory lock

interface LockContent { pid: number; hostname: string; startedAt: string; token: string }

export interface LockEnvironment {
  pid: number;
  hostname: string;
  /** Whether a process with this id runs on this host. Used only to word the "in use" error. */
  isAlive(pid: number): boolean;
}

export const defaultLockEnvironment: LockEnvironment = {
  pid: process.pid,
  hostname: hostname(),
  isAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, but not ours to signal
    }
  },
};

/**
 * Exclusive ownership of a data directory by one process, through `lorehub.lock`,
 * created with O_EXCL. Fails closed: an existing lock file is never taken over
 * automatically, even when its process seems gone, because no cross-platform
 * primitive available here makes taking over a stale lock race-free. The error says
 * who holds the lock and whether that process still seems to run on this host; an
 * operator who has checked deletes the file by hand.
 */
export class DataDirLock {
  readonly path: string;
  private readonly token: string;
  private released = false;

  private constructor(path: string, token: string) {
    this.path = path;
    this.token = token;
  }

  static acquire(dataDir: string, env: LockEnvironment = defaultLockEnvironment): DataDirLock {
    mkdirSync(dataDir, { recursive: true });
    const path = join(dataDir, LOCK_FILE);
    const content: LockContent = { pid: env.pid, hostname: env.hostname, startedAt: new Date().toISOString(), token: randomBytes(16).toString("hex") };
    let fd: number;
    try {
      fd = openSync(path, "wx");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw lockHeld(path, readLock(path), env);
      throw e;
    }
    try {
      writeFileSync(fd, JSON.stringify(content));
    } catch (e) {
      closeSync(fd);
      rmSync(path, { force: true });
      throw e;
    }
    closeSync(fd);
    return new DataDirLock(path, content.token);
  }

  /** Releases the lock if this process still holds it. Safe to call more than once. */
  release(): void {
    if (this.released) return;
    this.released = true;
    const current = readLock(this.path);
    if (typeof current === "object" && current.token === this.token) rmSync(this.path, { force: true });
  }
}

function readLock(path: string): LockContent | "missing" | "unreadable" {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "unreadable";
  }
  try {
    const v = JSON.parse(text) as Partial<LockContent>;
    if (typeof v.pid === "number" && typeof v.hostname === "string" && typeof v.token === "string") return v as LockContent;
  } catch { /* fall through */ }
  return "unreadable";
}

function lockHeld(path: string, lock: LockContent | "missing" | "unreadable", env: LockEnvironment): Error {
  let who: string;
  let hint: string;
  if (typeof lock !== "object") {
    who = "another process (the lock file is unreadable)";
    hint = "If no LoreHub server is using this data directory, delete the lock file and start again.";
  } else {
    who = `process ${lock.pid} on ${lock.hostname}, since ${lock.startedAt}`;
    const sameHost = lock.hostname === env.hostname;
    hint = sameHost && lock.pid !== env.pid && !env.isAlive(lock.pid)
      ? `That process no longer seems to run on this host. If no LoreHub server is using this data directory, delete the lock file and start again.`
      : `Stop that server first. Delete the lock file only if you are sure no LoreHub server is using this data directory.`;
  }
  return new Error(`the LoreHub data directory is in use by ${who}. Only one LoreHub server may use a data directory. ${hint} Lock file: ${path}`);
}

// ---------------------------------------------------------------- clones

/** The clone's repository id did not match the id the name was mapped to: the name now belongs to another repository. */
export class MirrorIdentityError extends Error {
  readonly expected: string;
  readonly actual: string;
  constructor(expected: string, actual: string) {
    super(`cloned repository has id ${actual}, expected ${expected}`);
    this.name = "MirrorIdentityError";
    this.expected = expected;
    this.actual = actual;
  }
}

/** Makes a bare clone of `url` at `path` (which must not exist) and reports the cloned repository's id. */
export type Cloner = (url: string, path: string) => Promise<{ repositoryId: string }>;

export const loreCloner: Cloner = async (url, path) => {
  const session = await LoreSession.clone(url, path, true, { ownStore: true });
  const info = await session.repository();
  return { repositoryId: info.id };
};

interface CompletionRecord {
  format: number;
  serverUrl: string;
  repositoryId: string;
  repositoryName: string;
  createdAt: string;
  sdk: string;
}

/** A ready clone, handed to an operation for its duration. */
export interface Mirror {
  readonly path: string;
  readonly repositoryId: string;
  /** Marks the clone suspect (a handle failed to close): no new work starts on it until it is recreated. */
  markSuspect(detail: string): void;
}

interface Entry {
  key: string;
  path: string;
  state: "creating" | "ready" | "suspect";
  creation?: Promise<void>;
  inFlight: number;
  suspectDetail?: string;
}

export interface MirrorStoreOptions {
  cloner?: Cloner;
  lockEnvironment?: LockEnvironment;
  /** Recorded in completion files. */
  sdkVersion?: string;
  /** Diagnostics: suspect clones, failed removals. */
  log?: (message: string) => void;
}

export class MirrorStore {
  readonly dataDir: string;
  /** A directory for an operation's temporary files, emptied when the store opens. */
  readonly tempDir: string;
  private readonly clonesDir: string;
  private readonly lock: DataDirLock;
  private readonly cloner: Cloner;
  private readonly sdkVersion: string;
  private readonly log: (message: string) => void;
  private readonly entries = new Map<string, Entry>();
  private readonly creations = new Set<Promise<void>>();
  private active = 0;
  private closing: Promise<void> | null = null;
  private idle: (() => void) | null = null;

  private constructor(dataDir: string, lock: DataDirLock, options: MirrorStoreOptions) {
    this.dataDir = dataDir;
    this.lock = lock;
    this.clonesDir = join(dataDir, "clones");
    this.tempDir = join(dataDir, "tmp");
    this.cloner = options.cloner ?? loreCloner;
    this.sdkVersion = options.sdkVersion ?? "unknown";
    this.log = options.log ?? (() => {});
  }

  /** Takes the data directory lock (or throws) and empties the temp directory. */
  static open(dataDir: string, options: MirrorStoreOptions = {}): MirrorStore {
    const dir = resolve(dataDir);
    const lock = DataDirLock.acquire(dir, options.lockEnvironment);
    try {
      const store = new MirrorStore(dir, lock, options);
      rmSync(store.tempDir, { recursive: true, force: true });
      mkdirSync(store.tempDir, { recursive: true });
      mkdirSync(store.clonesDir, { recursive: true });
      return store;
    } catch (e) {
      lock.release();
      throw e;
    }
  }

  /**
   * Refuses new use at once, waits until no clone creation and no operation is using
   * a clone, then releases the data directory lock. Clones stay on disk for the next
   * start. Idempotent: every call returns the same promise.
   */
  close(): Promise<void> {
    if (!this.closing) {
      this.closing = (async () => {
        while (this.active > 0 || this.creations.size > 0) {
          await Promise.allSettled([...this.creations]);
          if (this.active > 0) await new Promise<void>(resolve => { this.idle = resolve; });
        }
        this.lock.release();
      })();
    }
    return this.closing;
  }

  get closed(): boolean {
    return this.closing !== null;
  }

  private release(): void {
    this.active--;
    if (this.active === 0 && this.idle) {
      const idle = this.idle;
      this.idle = null;
      idle();
    }
  }

  /** Operations currently using each clone, by `<serverKey>/<repositoryId>`. */
  usage(): Record<string, { state: string; inFlight: number }> {
    return Object.fromEntries([...this.entries.values()].map(e => [e.key, { state: e.state, inFlight: e.inFlight }]));
  }

  /**
   * Run `fn` with the ready clone of `repository` on `server`, creating it on first use.
   * The clone's in-flight count covers all of `fn`, including its cleanup.
   *
   * `check` is the requesting operation's guard. It runs before a new creation starts
   * and again before `fn`, so an operation whose caller timed out starts neither.
   *
   * Creation is shared and runs to completion once started: the clone call, the
   * identity check (`repositoryInfo` on the new clone, a local call) and the completion
   * record. It is not guarded by any one requester, because stopping between the clone
   * and the check would only leave a directory to delete and clone again, and other
   * requesters may be waiting for it. Its native work stays counted against the
   * limiter: the requester that started it waits for it to settle, holding its slot,
   * even after its own caller timed out. close() also waits for it.
   */
  async use<T>(server: ServerTarget, repository: { id: string; name: string }, fn: (mirror: Mirror) => Promise<T>, check: () => void = () => {}): Promise<T> {
    if (this.closing) throw new BrowseError("busy", "LoreHub is shutting down");
    if (!REPOSITORY_ID_PATTERN.test(repository.id)) throw new BrowseError("lore_error", "Lore returned an unexpected repository id", { detail: repository.id });
    const canonical = canonicalServerUrl(server.url);
    const key = `${serverKey(server.url)}/${repository.id}`;
    const path = this.clonePath(key);

    let entry = this.entries.get(key);
    if (entry?.state === "suspect") {
      this.tryRemoveSuspect(entry);
      entry = this.entries.get(key);
      if (entry) throw new BrowseError("lore_error", "this repository's clone is being recovered after a failed release; try again later", { detail: entry.suspectDetail });
    }
    if (!entry) {
      check();
      entry = { key, path, state: "creating", inFlight: 0 };
      const created = entry;
      const creation = this.create(created, canonical, repository).then(
        () => { created.state = "ready"; created.creation = undefined; },
        e => { if (this.entries.get(key) === created) this.entries.delete(key); throw e; },
      );
      created.creation = creation;
      this.creations.add(creation);
      creation.then(() => this.creations.delete(creation), () => this.creations.delete(creation));
      this.entries.set(key, created);
    }
    if (entry.creation) await entry.creation;
    if (entry.state !== "ready") throw new BrowseError("lore_error", "this repository's clone is being recovered after a failed release; try again later", { detail: entry.suspectDetail });
    check();

    const used = entry;
    used.inFlight++;
    this.active++;
    try {
      return await fn({
        path: used.path,
        repositoryId: repository.id,
        markSuspect: detail => this.markSuspect(used, detail),
      });
    } finally {
      used.inFlight--;
      if (used.state === "suspect") this.tryRemoveSuspect(used);
      this.release();
    }
  }

  private clonePath(key: string): string {
    const path = resolve(this.clonesDir, ...key.split("/"));
    if (!path.startsWith(resolve(this.clonesDir) + sep)) throw new Error("clone path escapes the data directory"); // unreachable for hex keys
    return path;
  }

  private async create(entry: Entry, serverUrl: string, repository: { id: string; name: string }): Promise<void> {
    const record = this.readCompletion(entry.path);
    if (record && record.serverUrl === serverUrl && record.repositoryId === repository.id) return; // complete from an earlier run

    // Missing or mismatched completion file: an interrupted creation, or a clone marked suspect before a restart.
    // The data directory lock guarantees no other process is using it.
    if (existsSync(entry.path)) {
      this.log(`recreating incomplete clone ${entry.key}`);
      this.remove(entry.path);
    }
    mkdirSync(join(entry.path, ".."), { recursive: true });
    try {
      const cloned = await this.cloner(`${serverUrl}/${repository.name}`, entry.path);
      if (cloned.repositoryId !== repository.id) throw new MirrorIdentityError(repository.id, cloned.repositoryId);
      const completion: CompletionRecord = {
        format: COMPLETION_FORMAT, serverUrl, repositoryId: repository.id, repositoryName: repository.name,
        createdAt: new Date().toISOString(), sdk: this.sdkVersion,
      };
      const temp = join(entry.path, `${COMPLETION_FILE}.tmp`);
      writeFileSync(temp, JSON.stringify(completion, null, 2));
      renameSync(temp, join(entry.path, COMPLETION_FILE));
    } catch (e) {
      try {
        this.remove(entry.path);
      } catch (removal) {
        this.log(`could not remove failed clone ${entry.key}: ${String(removal)}`);
      }
      throw e;
    }
  }

  private readCompletion(path: string): CompletionRecord | null {
    try {
      const v = JSON.parse(readFileSync(join(path, COMPLETION_FILE), "utf8")) as Partial<CompletionRecord>;
      return v.format === COMPLETION_FORMAT && typeof v.serverUrl === "string" && typeof v.repositoryId === "string" ? v as CompletionRecord : null;
    } catch {
      return null;
    }
  }

  private markSuspect(entry: Entry, detail: string): void {
    if (entry.state === "suspect") return;
    entry.state = "suspect";
    entry.suspectDetail = detail;
    this.log(`clone ${entry.key} is suspect: ${detail}`);
    // Without its completion file, the clone is recreated after a restart too.
    try {
      unlinkSync(join(entry.path, COMPLETION_FILE));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log(`could not remove completion file of ${entry.key}: ${String(e)}`);
    }
  }

  /** Deletes a suspect clone once nothing uses it, so the next use recreates it. Keeps it suspect if deletion fails. */
  private tryRemoveSuspect(entry: Entry): void {
    if (entry.inFlight > 0 || this.entries.get(entry.key) !== entry) return;
    try {
      this.remove(entry.path);
      this.entries.delete(entry.key);
      this.log(`removed suspect clone ${entry.key}; it is recreated on next use`);
    } catch (e) {
      this.log(`could not remove suspect clone ${entry.key} yet: ${String(e)}`);
    }
  }

  private remove(path: string): void {
    rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
  }
}
