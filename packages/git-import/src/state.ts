/**
 * The importer's durable state, in one directory the operator chooses (never inside the Git
 * repository):
 *
 *   import.json     the import: source, pinned head, target identity, policy (written once)
 *   commits.txt     the pinned first-parent chain, oldest first (written once)
 *   mapping.jsonl   one line per imported commit: Git SHA → Lore revision, with its provenance
 *   contents.jsonl  one line per content uploaded: content key → Lore content hash and size
 *   lock            the running importer's process id
 *   lore/           the importer's own Lore instance, recreated on every run
 *
 * The JSONL files are append-only and each line is synced before the next step, so an
 * interruption can only leave a torn last line, which loading drops. mapping.jsonl holds author
 * and committer email addresses: keep the directory private.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, truncateSync, writeSync } from "node:fs";
import { join } from "node:path";

export const STATE_VERSION = 1;

export interface Manifest {
  version: number;
  /** Random id of this import, recorded on every revision it creates. */
  importId: string;
  createdAt: string;
  source: { path: string; branch: string; head: string; objectFormat: string; commits: number };
  target: { serverUrl: string; repository: string; repositoryId: string; branchId: string; branchName: string };
  policy: { omitUnsupported: boolean; omitMissingLfs: boolean };
}

export interface PersonRecord { name: string; email: string; seconds: number; offset: string; raw?: string }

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
  omitted: Array<{ path: string; reason: string; detail?: string }>;
  /** True when this run found the revision already published by an interrupted run and adopted it. */
  recovered?: boolean;
  importedAt: string;
}

export interface ContentRecord { key: string; hash: string; size: number }

export class StateError extends Error {}

export class ImportState {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  get manifestPath(): string { return join(this.dir, "import.json"); }
  get lorePath(): string { return join(this.dir, "lore"); }

  exists(): boolean {
    return existsSync(this.manifestPath);
  }

  /** Creates the state for a new import. Refuses a directory that already holds one. */
  create(manifest: Manifest, chain: string[]): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (this.exists()) throw new StateError(`${this.dir} already holds an import`);
    writeAtomic(join(this.dir, "commits.txt"), chain.join("\n") + "\n");
    writeAtomic(this.manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  }

  manifest(): Manifest {
    const m = JSON.parse(readFileSync(this.manifestPath, "utf8")) as Manifest;
    if (m.version !== STATE_VERSION) throw new StateError(`${this.manifestPath} has version ${m.version}; this importer reads version ${STATE_VERSION}`);
    return m;
  }

  chain(): string[] {
    return readFileSync(join(this.dir, "commits.txt"), "utf8").split("\n").filter(Boolean);
  }

  mapping(): MappingRecord[] {
    return readJsonl<MappingRecord>(join(this.dir, "mapping.jsonl"));
  }

  appendMapping(r: MappingRecord): void {
    appendJsonl(join(this.dir, "mapping.jsonl"), r);
  }

  contents(): Map<string, ContentRecord> {
    return new Map(readJsonl<ContentRecord>(join(this.dir, "contents.jsonl")).map(r => [r.key, r]));
  }

  appendContents(records: ContentRecord[]): void {
    if (records.length) appendJsonl(join(this.dir, "contents.jsonl"), ...records);
  }

  /** Takes the state's lock; a lock left by a process that no longer runs is taken over. */
  lock(): () => void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const path = join(this.dir, "lock");
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, "wx", 0o600);
        writeSync(fd, String(process.pid));
        closeSync(fd);
        return () => rmSync(path, { force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const pid = Number(readFileSync(path, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0 && alive(pid)) throw new StateError(`another importer (process ${pid}) is using ${this.dir}`);
        rmSync(path, { force: true });
      }
    }
    throw new StateError(`could not lock ${this.dir}`);
  }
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

function appendJsonl(path: string, ...records: unknown[]): void {
  const fd = openSync(path, "a", 0o600);
  try {
    writeSync(fd, records.map(r => JSON.stringify(r)).join("\n") + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Reads a JSONL file; a torn last line (an interrupted append) is dropped and cut off the file. */
function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n");
  const out: T[] = [];
  let offset = 0; // bytes before the current line
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim()) {
      try {
        out.push(JSON.parse(line) as T);
      } catch {
        if (lines.slice(i + 1).some(l => l.trim())) throw new StateError(`${path} has a damaged line that is not its last; it was not left by an interrupted append`);
        truncateSync(path, offset);
        break;
      }
    }
    offset += Buffer.byteLength(line) + 1;
  }
  return out;
}
