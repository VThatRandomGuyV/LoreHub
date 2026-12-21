/**
 * The importer's durable state, in one directory the operator chooses for this import alone
 * (never inside the Git repository, and never one that holds anything else):
 *
 *   import.json     the import: source, pinned head, target identity, policy (written once)
 *   commits.txt     the pinned first-parent chain, oldest first (written once)
 *   mapping.jsonl   one line per imported commit: Git SHA → Lore revision, with its provenance
 *   contents.jsonl  one line per content uploaded: content key → Lore content hash and size
 *   lock            the process using the state (import or verify)
 *   lore/           the importer's own Lore instance, recreated on every run
 *   verify/         verify's own Lore instance, removed after each check
 *
 * Ownership: a new import needs a directory that does not exist or is empty; from then on
 * `import.json` marks it as the importer's. Only `lore/` and `verify/` are ever deleted, and only
 * as real directories inside an owned state directory (never a link).
 *
 * Records: a JSONL record counts only once its terminating newline is on disk. Each append is
 * synced before the next step, so an interruption can only leave an unterminated tail. Readers
 * ignore that tail and never change the files; the one writer, holding the lock, cuts it off
 * (`repair`) before appending. A damaged line that is terminated is never repaired automatically.
 *
 * mapping.jsonl holds author and committer email addresses: keep the directory private.
 */
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, truncateSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { canonicalServerUrl } from "@lorehub/lore-client";

export const STATE_VERSION = 1;

export interface Manifest {
  version: number;
  /** Random id of this import, recorded on every revision it creates. */
  importId: string;
  createdAt: string;
  source: { path: string; branch: string; head: string; objectFormat: string; commits: number };
  target: { serverUrl: string; repository: string; repositoryId: string; branchId: string; branchName: string };
  policy: { omitUnsupported: boolean; omitMissingLfs: boolean };
  /**
   * 1: merge revisions record their merged commits (`git.merged`, docs/git-import.md). Absent in
   * imports started before LoreHub recorded them: they are continued and verified without it.
   */
  provenance?: 1;
}

export interface PersonRecord { name: string; email: string; seconds: number; offset: string; raw?: string }

export interface OmittedRecord { path: string; reason: string; detail?: string }

export interface MappingRecord {
  /** 1-based position in the pinned chain. */
  index: number;
  git: string;
  lore: string;
  /** The Lore revision this one was built on (the previous record's), or null for the first. */
  loreParent: string | null;
  gitParents: string[];
  gitTree: string;
  author: PersonRecord;
  committer: PersonRecord;
  subject: string;
  /** The files left out of this revision: fixed when it was imported, never recomputed. */
  omitted: OmittedRecord[];
  /** True when this run found the revision already published by an interrupted run and adopted it. */
  recovered?: boolean;
  importedAt: string;
}

export interface ContentRecord { key: string; hash: string; size: number }

export class StateError extends Error {}

/** The complete records of a JSONL file, and how many bytes of an unterminated tail follow them. */
interface JsonlRead<T> { records: T[]; validBytes: number; tornBytes: number }

export class ImportState {
  readonly dir: string;
  /** Set when this process found the directory new or empty and took it for a new import. */
  #claimedEmpty = false;
  /** Set by `acquire`: the directory was checked as this import's (or claimed empty) and is locked. */
  #owned = false;

  constructor(dir: string) {
    this.dir = resolve(dir);
  }

  get manifestPath(): string { return join(this.dir, "import.json"); }
  get lorePath(): string { return join(this.dir, "lore"); }
  get verifyPath(): string { return join(this.dir, "verify"); }
  get lockPath(): string { return join(this.dir, "lock"); }
  get #mappingPath(): string { return join(this.dir, "mapping.jsonl"); }
  get #contentsPath(): string { return join(this.dir, "contents.jsonl"); }

  exists(): boolean {
    return existsSync(this.manifestPath);
  }

  /**
   * Takes the state for this process, before anything is written: a directory holding an import
   * (`import.json`), or, when `forNew`, a directory that does not exist or is empty. Then takes
   * the lock. Returns the function that releases it.
   */
  acquire(forNew: boolean): () => void {
    this.#checkFiles();
    if (this.exists()) {
      // Ownership before anything that changes or deletes: a manifest this importer wrote.
      validateManifest(this.manifest(), this.manifestPath);
    } else {
      if (!forNew) throw new StateError(`${this.dir} holds no import (no import.json)`);
      if (existsSync(this.dir)) {
        if (!statSync(this.dir).isDirectory()) throw new StateError(`${this.dir} is not a directory`);
        const entries = readdirSync(this.dir);
        if (entries.length) {
          throw new StateError(`${this.dir} is not empty and holds no import: give a new or empty directory for the import's state (found ${entries.slice(0, 5).join(", ")}${entries.length > 5 ? ", …" : ""})`);
        }
      }
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.#claimedEmpty = true;
    }
    const unlock = this.#lock();
    this.#owned = true;
    return () => {
      this.#owned = false;
      unlock();
    };
  }

  /**
   * The state's files must be plain files with one name, not symbolic or hard links (a link would
   * let a repair or an append write outside the state directory) and not anything else. Checked when the state is taken
   * and again before each write.
   */
  #checkFiles(): void {
    for (const name of STATE_FILES) {
      const p = join(this.dir, name);
      let st;
      try {
        st = lstatSync(p);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") continue;
        throw e;
      }
      if (st.isSymbolicLink() || !st.isFile()) throw new StateError(`${p} is not a plain file (a link?): the state is refused`);
      if (st.nlink > 1) throw new StateError(`${p} has other hard links (it is also a file elsewhere): the state is refused`);
    }
  }

  /** Creates the state for a new import, in a directory taken with `acquire(true)`. */
  create(manifest: Manifest, chain: string[]): void {
    if (this.exists()) throw new StateError(`${this.dir} already holds an import`);
    if (!this.#claimedEmpty || !this.#owned) throw new StateError(`${this.dir} was not taken for a new import`);
    writeAtomic(join(this.dir, "commits.txt"), chain.join("\n") + "\n");
    writeAtomic(this.manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  }

  manifest(): Manifest {
    let m: Manifest;
    try {
      m = JSON.parse(readFileSync(this.manifestPath, "utf8")) as Manifest;
    } catch (e) {
      throw new StateError(`${this.manifestPath} cannot be read as an import manifest: ${(e as Error).message}`);
    }
    if (m?.version !== STATE_VERSION) throw new StateError(`${this.manifestPath} has version ${m?.version}; this importer reads version ${STATE_VERSION}`);
    return m;
  }

  chain(): string[] {
    return readFileSync(join(this.dir, "commits.txt"), "utf8").split("\n").filter(Boolean);
  }

  /** The complete mapping records. Never changes the file: an unterminated tail is ignored. */
  mapping(): MappingRecord[] {
    return readJsonl<MappingRecord>(this.#mappingPath).records;
  }

  contents(): Map<string, ContentRecord> {
    return new Map(readJsonl<ContentRecord>(this.#contentsPath).records.map(r => [r.key, r]));
  }

  /** Bytes of unterminated tails that `repair` would cut off, by file. For readers to report. */
  tornTails(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const p of [this.#mappingPath, this.#contentsPath]) {
      const n = readJsonl(p).tornBytes;
      if (n) out[p] = n;
    }
    return out;
  }

  /** The writer only, holding the lock: cuts unterminated tails off. Returns what it cut. */
  repair(): string[] {
    this.#requireOwned("repair");
    this.#checkFiles();
    const notes: string[] = [];
    for (const p of [this.#mappingPath, this.#contentsPath]) {
      const r = readJsonl(p);
      if (r.tornBytes) {
        truncateSync(p, r.validBytes);
        notes.push(`${p}: removed an unterminated last record (${r.tornBytes} bytes) left by an interrupted run`);
      }
    }
    return notes;
  }

  appendMapping(r: MappingRecord): void {
    this.#requireOwned("append");
    this.#checkFiles();
    appendJsonl(this.#mappingPath, r);
  }

  appendContents(records: ContentRecord[]): void {
    if (!records.length) return;
    this.#requireOwned("append");
    this.#checkFiles();
    appendJsonl(this.#contentsPath, ...records);
  }

  #requireOwned(what: string): void {
    if (!this.#owned) throw new StateError(`${this.dir}: ${what} needs the state taken with acquire()`);
  }

  /**
   * Empties one of the state's own instance directories (`lore/`, `verify/`), creating it. Only
   * in a directory this process owns (an import's, or one it took empty), and never through a link.
   */
  resetOwnedDir(path: string): void {
    this.removeOwnedDir(path);
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }

  removeOwnedDir(path: string): void {
    if (path !== this.lorePath && path !== this.verifyPath) throw new StateError(`${path} is not one of the state's own directories`);
    this.#requireOwned("deleting");
    let st;
    try {
      st = lstatSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new StateError(`${path} is not a plain directory (a link?): not deleting it`);
    rmSync(path, { recursive: true, force: true });
  }

  /**
   * The lock: created exclusively, holding this process's id and host. A lock that is already
   * there is never taken over automatically, whether or not its process still runs: the operator
   * checks that no importer uses the state, deletes the file, and runs again.
   */
  #lock(): () => void {
    const path = this.lockPath;
    let fd: number;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let holder = "";
      try { holder = readFileSync(path, "utf8").trim(); } catch { /* removed meanwhile */ }
      const pid = Number(holder.split(" ")[0]);
      const host = holder.split(" ")[1] ?? "";
      const running = host === hostname() && Number.isInteger(pid) && pid > 0 && alive(pid);
      throw new StateError(`${this.dir} is in use${holder ? ` (lock: process ${pid} on ${host || "?"}${running ? ", running" : host === hostname() ? ", which no longer runs" : ""})` : ""}. `
        + `If no importer or verify is using this state, delete ${path} and run again.`);
    }
    try {
      writeSync(fd, `${process.pid} ${hostname()} ${new Date().toISOString()}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      rmSync(path, { force: true });
    };
  }
}

/** The files of a state directory (lore/ and verify/ are directories, checked when deleted). */
const STATE_FILES = ["import.json", "commits.txt", "mapping.jsonl", "contents.jsonl", "lock", "import.json.tmp", "commits.txt.tmp"];

const HEX = (n: number) => new RegExp(`^[0-9a-f]{${n}}$`);

/**
 * The importer stores the target's server in canonical form (parseRepositoryUrl): lore:// or
 * lores:// (TLS), a host and port, nothing else. Which servers may receive a token is decided
 * separately, by the credential policy (checkTokenServers), when a token is used.
 */
function isCanonicalServerUrl(url: string): boolean {
  try {
    return canonicalServerUrl(url) === url;
  } catch {
    return false;
  }
}

/** A manifest this importer wrote: every field present, of the expected form. */
function validateManifest(m: Manifest, path: string): void {
  const ok = typeof m === "object" && m !== null
    && typeof m.importId === "string" && HEX(32).test(m.importId)
    && typeof m.source === "object" && m.source !== null
    && typeof m.source.path === "string" && typeof m.source.branch === "string"
    && typeof m.source.head === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(m.source.head)
    && (m.source.objectFormat === "sha1" || m.source.objectFormat === "sha256")
    && Number.isInteger(m.source.commits) && m.source.commits > 0
    && typeof m.target === "object" && m.target !== null
    && typeof m.target.serverUrl === "string" && isCanonicalServerUrl(m.target.serverUrl)
    && typeof m.target.repository === "string" && m.target.repository.length > 0
    && typeof m.target.repositoryId === "string" && HEX(32).test(m.target.repositoryId)
    && typeof m.target.branchId === "string" && HEX(32).test(m.target.branchId)
    && typeof m.target.branchName === "string"
    && typeof m.policy === "object" && m.policy !== null
    && typeof m.policy.omitUnsupported === "boolean" && typeof m.policy.omitMissingLfs === "boolean"
    && (m.provenance === undefined || m.provenance === 1);
  if (!ok) throw new StateError(`${path} is not a valid import manifest: the state is refused and nothing in it is changed`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

/** Appends whole records. Refuses a file whose last record is not terminated (repair first). */
function appendJsonl(path: string, ...records: unknown[]): void {
  const fd = openSync(path, "a+", 0o600);
  try {
    const size = statSync(path).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) throw new StateError(`${path} ends in an unterminated record: not appending to it`);
    }
    writeSync(fd, records.map(r => JSON.stringify(r)).join("\n") + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads a JSONL file without changing it. Only newline-terminated lines are records; whatever
 * follows the last newline is an unterminated tail (an interrupted append), reported in
 * `tornBytes`. A terminated line that does not parse is damage, not an interruption: refused.
 */
function readJsonl<T>(path: string): JsonlRead<T> {
  if (!existsSync(path)) return { records: [], validBytes: 0, tornBytes: 0 };
  const data = readFileSync(path);
  const end = data.lastIndexOf(0x0a) + 1;
  const records: T[] = [];
  const lines = data.subarray(0, end).toString("utf8").split("\n");
  lines.pop(); // after the last newline
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try {
      records.push(JSON.parse(line) as T);
    } catch {
      throw new StateError(`${path} line ${i + 1} is damaged (a complete line that is not valid JSON); it was not left by an interrupted append. Restore the file from a copy, or start a new import into a new repository`);
    }
  });
  return { records, validBytes: end, tornBytes: data.length - end };
}
