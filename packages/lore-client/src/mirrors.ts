/**
 * The browser's server-owned bare clones ("mirrors"). See
 * docs/design/repository-browser.md, section 3, rules 1 to 6.
 *
 * - One process owns the data directory, under an exclusive lock file. A lock
 *   left by a process that no longer runs on this host is recovered.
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
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
  /** Whether a process with this id runs on this host. */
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

/** How old an unreadable lock file must be before it is treated as left by a crash during its creation. */
const UNREADABLE_LOCK_GRACE_MS = 10_000;

/**
 * Exclusive ownership of a data directory by one process, through `lorehub.lock`
 * (created with O_EXCL). A lock whose process is gone from this host is stale and
 * is recovered. A lock from another host, or from a live process, is never taken over.
 *
 * Residual race: two processes recovering the same stale lock at the same moment can
 * both pass. Recovery renames the stale file aside and re-checks it to make this
 * unlikely; and should it happen, Lore's own claims on each clone's stores make the
 * second process wait rather than corrupt data (docs/lore-sdk-browsing.md, experiment 5).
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
    for (let attempt = 0; attempt < 2; attempt++) {
      if (tryCreate(path, content)) return new DataDirLock(path, content.token);
      const existing = readLock(path);
      if (existing === "missing") continue; // released meanwhile: try again
      const stale = staleReason(path, existing, env);
      if (!stale) throw lockHeld(existing);
      // Rename the stale lock aside, then confirm what was renamed is what was judged stale.
      const aside = `${path}.stale-${env.pid}-${randomBytes(4).toString("hex")}`;
      try {
        renameSync(path, aside);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; // someone else recovered it
        throw e;
      }
      const renamed = readLock(aside);
      if (JSON.stringify(renamed) !== JSON.stringify(existing)) {
        // A fresh lock replaced the stale one in between: put it back and give up.
        if (!existsSync(path)) renameSync(aside, path);
        throw lockHeld(renamed === "missing" || renamed === "unreadable" ? existing : renamed);
      }
      rmSync(aside, { force: true });
      if (tryCreate(path, content)) return new DataDirLock(path, content.token);
      throw lockHeld(readLock(path));
    }
    throw lockHeld(readLock(path));
  }

  /** Releases the lock if this process still holds it. Safe to call more than once. */
  release(): void {
    if (this.released) return;
    this.released = true;
    const current = readLock(this.path);
    if (typeof current === "object" && current.token === this.token) rmSync(this.path, { force: true });
  }
}

function tryCreate(path: string, content: LockContent): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
  try {
    writeFileSync(fd, JSON.stringify(content));
  } finally {
    closeSync(fd);
  }
  return true;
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

function staleReason(path: string, lock: LockContent | "unreadable", env: LockEnvironment): string | null {
  if (lock === "unreadable") {
    // Created but not yet written, or a crash in between. Only old enough files are stale.
    try {
      return Date.now() - statSync(path).mtimeMs > UNREADABLE_LOCK_GRACE_MS ? "unreadable lock file" : null;
    } catch {
      return null;
    }
  }
  if (lock.hostname !== env.hostname) return null; // can't tell whether a process on another host runs
  if (lock.pid === env.pid) return null; // this process already holds it
  return env.isAlive(lock.pid) ? null : `process ${lock.pid} no longer runs`;
}

function lockHeld(lock: LockContent | "missing" | "unreadable"): Error {
  const who = typeof lock === "object" ? `process ${lock.pid} on ${lock.hostname}, since ${lock.startedAt}` : "another process";
  return new Error(`the LoreHub data directory is in use by ${who}. Only one LoreHub server may use a data directory. ` +
    `If that process is gone, delete ${LOCK_FILE} in the data directory.`);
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

  /** Releases the data directory lock. Clones stay on disk for the next start. */
  close(): void {
    this.lock.release();
  }

  /** Operations currently using each clone, by `<serverKey>/<repositoryId>`. */
  usage(): Record<string, { state: string; inFlight: number }> {
    return Object.fromEntries([...this.entries.values()].map(e => [e.key, { state: e.state, inFlight: e.inFlight }]));
  }

  /**
   * Run `fn` with the ready clone of `repository` on `server`, creating it on first use.
   * The clone's in-flight count covers all of `fn`, including its cleanup.
   */
  async use<T>(server: ServerTarget, repository: { id: string; name: string }, fn: (mirror: Mirror) => Promise<T>): Promise<T> {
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
      entry = { key, path, state: "creating", inFlight: 0 };
      const created = entry;
      created.creation = this.create(created, canonical, repository).then(
        () => { created.state = "ready"; created.creation = undefined; },
        e => { if (this.entries.get(key) === created) this.entries.delete(key); throw e; },
      );
      this.entries.set(key, created);
    }
    if (entry.creation) await entry.creation;
    if (entry.state !== "ready") throw new BrowseError("lore_error", "this repository's clone is being recovered after a failed release; try again later", { detail: entry.suspectDetail });

    const used = entry;
    used.inFlight++;
    try {
      return await fn({
        path: used.path,
        repositoryId: repository.id,
        markSuspect: detail => this.markSuspect(used, detail),
      });
    } finally {
      used.inFlight--;
      if (used.state === "suspect") this.tryRemoveSuspect(used);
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
