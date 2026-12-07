/**
 * lorehub-restore: puts a backup made by scripts/ops/backup.sh back into a LoreHub state
 * directory (docs/operations.md, "Backup and restore"). Run as the API's user.
 *
 *   lorehub-restore <backup directory> <state directory>
 *
 * The state directory holds `data/` (the API's data directory) and `reports/` (its report
 * store). In order:
 *   1. Refuses a state directory that is not a LoreHub one: a non-empty directory without
 *      `data/`, or a link.
 *   2. Takes the data directory's ownership lock (`data/lorehub.lock`, the API's own exclusive
 *      lock, D016) for the whole restore. A running API holds it, so the restore refuses; and
 *      an API started during the restore refuses to start. A stale lock is never removed here:
 *      the error says how to check it.
 *   3. Stages: copies `jobs.db` and `reports.tar` into a private staging directory inside the
 *      state directory, checks both against SHA256SUMS, checks the job store (integrity,
 *      foreign keys, LoreHub schema), lists the archive (only `reports/`, no `..`, no absolute
 *      names) and extracts it, then refuses links or special files in what was extracted.
 *      Nothing current has been touched until here.
 *   4. Moves the current `data/jobs.db` (with its -wal and -shm) and `reports/` into a new,
 *      uniquely named rollback directory (`pre-restore-<UTC time>-<random>`, created
 *      exclusively), then renames the staged files into place. Renames only: one filesystem.
 *   5. On any failure in 4, puts the originals back and removes what was installed. If even
 *      that fails (F077), it keeps the staging directory, the rollback directory and the lock,
 *      and the error names all three: the API cannot start until an operator has repaired the
 *      state and deleted the lock by hand.
 *
 * The rollback directory is kept on success (delete it once the restore is confirmed). Start
 * the API afterwards: start-up recovery (R0) ends every lease the backup held and
 * reconciliation repairs job/report drift. The report store's publisher registration (PD-15)
 * is never removed here; if it names another API, the output says so.
 *
 * Exit codes: 0 restored; 1 refused or failed (the originals are in place, unless the message
 * says otherwise); 2 usage.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, readSync, renameSync, rmSync,
} from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkJobStoreFile } from "@lorehub/jobs-sqlite";
import { DataDirLock } from "@lorehub/lore-client";

export const EXIT = { restored: 0, failed: 1, usage: 2 } as const;
const USAGE = "usage: lorehub-restore <backup directory> <state directory>";
const POSIX = process.platform !== "win32";
/** What is replaced, relative to the state directory; the job store's files move together. */
const REPLACED = ["data/jobs.db", "data/jobs.db-wal", "data/jobs.db-shm", "reports"] as const;

export class RestoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestoreError";
  }
}

export interface RestoreOptions {
  backup: string;
  state: string;
  log?: (line: string) => void;
  /** Test seam: runs after the originals were moved aside, before the staged files go in. */
  afterMoveAside?: () => void;
}

export interface RestoreResult {
  /** Where the replaced files are, or null when there was nothing to replace. */
  rollback: string | null;
  jobs: number;
  reportFiles: number;
}

function sha256(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(1 << 20);
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** The two checksums SHA256SUMS must hold (sha256sum's format). */
function expectedSums(backup: string): Map<string, string> {
  let text: string;
  try {
    text = readFileSync(join(backup, "SHA256SUMS"), "utf8");
  } catch (e) {
    throw new RestoreError(`not a LoreHub backup: cannot read ${join(backup, "SHA256SUMS")} (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
  const sums = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (m) sums.set(m[2]!, m[1]!);
  }
  for (const name of ["jobs.db", "reports.tar"]) if (!sums.has(name)) throw new RestoreError(`not a LoreHub backup: SHA256SUMS has no checksum for ${name}`);
  return sums;
}

function tar(args: string[], archive: string, cwd: string): string {
  // The archive on stdin and a relative cwd: no path is given to tar (GNU and BSD tar alike).
  const fd = openSync(archive, "r");
  try {
    const r = spawnSync("tar", args, { cwd, stdio: [fd, "pipe", "pipe"], encoding: "utf8", maxBuffer: 64 << 20 });
    if (r.error) throw new RestoreError(`tar could not run: ${r.error.message}`);
    if (r.status !== 0) throw new RestoreError(`tar ${args.join(" ")} failed (${r.status}): ${r.stderr.trim().slice(0, 500)}`);
    return r.stdout;
  } finally {
    closeSync(fd);
  }
}

/** Every archive member is `reports` or under it: relative, no `..`. */
function checkMembers(listing: string): void {
  for (const raw of listing.split("\n")) {
    const name = raw.replace(/\r$/, "");
    if (!name) continue;
    const parts = name.replace(/^\.\//, "").split("/").filter(p => p !== "");
    if (name.startsWith("/") || /^[A-Za-z]:/.test(name) || parts[0] !== "reports" || parts.includes("..") || name.includes("\\")) {
      throw new RestoreError(`reports.tar holds an entry outside reports/: ${JSON.stringify(name.slice(0, 200))}`);
    }
  }
}

/** Counts regular files; refuses links and special files. */
function checkTree(dir: string): number {
  let files = 0;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const st = lstatSync(path);
    if (st.isDirectory()) files += checkTree(path);
    else if (st.isFile()) files++;
    else throw new RestoreError(`reports.tar holds a link or special file: ${entry}`);
  }
  return files;
}

function syncFile(path: string): void {
  const fd = openSync(path, "r+");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function syncDir(dir: string): void {
  if (!POSIX) return; // no directory sync on Windows
  try {
    const fd = openSync(dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch {
    // Best effort: the renames are done; a power loss could still undo them.
  }
}

/** Refuses a state directory that is not a LoreHub one (a wrong path), or a link. */
function checkStateDirectory(state: string): void {
  if (!existsSync(state)) {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    return;
  }
  const st = lstatSync(state);
  if (!st.isDirectory()) throw new RestoreError(`the state directory is not a directory (or is a link): ${state}`);
  const entries = readdirSync(state);
  if (entries.length > 0 && !entries.includes("data")) {
    throw new RestoreError(`not a LoreHub state directory (it is not empty and has no data/): ${state}`);
  }
  for (const name of ["data", "reports"]) {
    const path = join(state, name);
    if (existsSync(path) && !lstatSync(path).isDirectory()) throw new RestoreError(`${name} in the state directory is not a directory (or is a link): ${path}`);
  }
}

/** A new, exclusively created directory in `parent` named `<prefix><random>`. */
function uniqueDir(parent: string, prefix: string): string {
  const dir = mkdtempSync(join(parent, prefix));
  if (POSIX) chmodSync(dir, 0o700);
  return dir;
}

export function restoreState(options: RestoreOptions): RestoreResult {
  const log = options.log ?? (line => console.error(line));
  const backup = resolve(options.backup);
  const state = resolve(options.state);
  const sums = expectedSums(backup);
  checkStateDirectory(state);
  const dataDir = join(state, "data");

  // The API's own exclusive lock on its data directory, for the whole restore.
  let lock: DataDirLock;
  try {
    lock = DataDirLock.acquire(dataDir);
  } catch (e) {
    throw new RestoreError(`refused: the data directory is in use. ${(e as Error).message}`);
  }
  // F077: set when the originals could not all be put back. The state is then inconsistent, so
  // the staging directory, the rollback directory and the lock are all kept: no API can start on
  // it until an operator has repaired it and removed the lock by hand (docs/operations.md).
  let incomplete = false;
  try {
    if (POSIX) chmodSync(dataDir, 0o700);

    // 3. Stage and check everything before anything current is touched.
    const staging = uniqueDir(state, ".restore-staging-");
    try {
      mkdirSync(join(staging, "data"), { mode: 0o700 });
      const stagedDb = join(staging, "data", "jobs.db");
      const stagedTar = join(staging, "reports.tar");
      copyFileSync(join(backup, "jobs.db"), stagedDb, constants.COPYFILE_EXCL);
      copyFileSync(join(backup, "reports.tar"), stagedTar, constants.COPYFILE_EXCL);
      if (POSIX) for (const f of [stagedDb, stagedTar]) chmodSync(f, 0o600);
      syncFile(stagedDb);
      for (const [name, path] of [["jobs.db", stagedDb], ["reports.tar", stagedTar]] as const) {
        if (sha256(path) !== sums.get(name)) throw new RestoreError(`${name} does not match SHA256SUMS: the backup is damaged`);
      }
      let counts;
      try {
        counts = checkJobStoreFile(stagedDb);
      } catch (e) {
        throw new RestoreError(`the backup's job store is unusable: ${(e as Error).message}`);
      }
      for (const extra of ["jobs.db-wal", "jobs.db-shm"]) {
        if (existsSync(join(staging, "data", extra))) throw new RestoreError(`checking the staged job store left ${extra} behind`);
      }
      checkMembers(tar(["-tf", "-"], stagedTar, staging));
      tar(["-xf", "-"], stagedTar, staging);
      const stagedReports = join(staging, "reports");
      if (!existsSync(stagedReports) || !lstatSync(stagedReports).isDirectory()) throw new RestoreError("reports.tar holds no reports/ directory");
      const reportFiles = checkTree(stagedReports);
      if (POSIX) chmodSync(stagedReports, 0o700);
      rmSync(stagedTar);
      log(`restore: backup checked: ${counts.jobs} jobs (schema ${counts.schemaVersion}), ${reportFiles} report store files`);

      // 4. Swap: originals aside into a new rollback directory, staged files in.
      const present = REPLACED.filter(f => existsSync(join(state, f)));
      const rollback = present.length ? uniqueDir(state, `pre-restore-${new Date().toISOString().replace(/[-:]|\.\d+/g, "")}-`) : null;
      const movedAside: string[] = [];
      const installed: string[] = [];
      try {
        if (rollback) {
          mkdirSync(join(rollback, "data"), { mode: 0o700 });
          for (const f of present) {
            renameSync(join(state, f), join(rollback, f));
            movedAside.push(f);
          }
        }
        options.afterMoveAside?.();
        renameSync(stagedDb, join(state, "data/jobs.db"));
        installed.push("data/jobs.db");
        renameSync(stagedReports, join(state, "reports"));
        installed.push("reports");
      } catch (e) {
        // 5. Put everything back as it was.
        const problems: string[] = [];
        for (const f of installed.reverse()) {
          try { renameSync(join(state, f), join(staging, f)); } catch (u) { problems.push(`could not take back the restored ${f}: ${(u as Error).message}`); }
        }
        for (const f of movedAside.reverse()) {
          try { renameSync(join(rollback!, f), join(state, f)); } catch (u) { problems.push(`could not put back ${f}: ${(u as Error).message}`); }
        }
        if (problems.length) {
          incomplete = true;
          throw new RestoreError(`the restore failed (${(e as Error).message}) and the originals could not all be put back: ${problems.join("; ")}. `
            + `The originals still missing are in ${rollback}; the staged backup is in ${staging}. Both are kept, and so is the data directory's lock `
            + `(${join(dataDir, "lorehub.lock")}), so the API cannot start. Put the originals back by hand, check them, then delete the lock `
            + `(docs/operations.md, "Backup and restore").`);
        }
        if (rollback) rmSync(rollback, { recursive: true, force: true });
        throw new RestoreError(`the restore failed and nothing was changed (the originals are back in place): ${(e as Error).message}`);
      }
      syncDir(join(state, "data"));
      syncDir(state);
      if (rollback) log(`restore: the replaced files are in ${rollback}; delete it once the restore is confirmed`);
      publisherNote(state, dataDir, log);
      return { rollback, jobs: counts.jobs, reportFiles };
    } finally {
      if (!incomplete) rmSync(staging, { recursive: true, force: true });
    }
  } finally {
    if (!incomplete) lock.release();
  }
}

/** PD-15: says so when the restored report store names another API as its publisher. Never removes it. */
function publisherNote(state: string, dataDir: string, log: (line: string) => void): void {
  const path = join(state, "reports", ".locks", "api-publisher.json");
  let reg: { dataDir?: unknown; hostname?: unknown };
  try {
    reg = JSON.parse(readFileSync(path, "utf8")) as typeof reg;
  } catch {
    return; // none (or unreadable: the API says so at start)
  }
  if (reg.dataDir === dataDir && reg.hostname === hostname()) return;
  log(`restore: the restored report store is registered to the API with data directory ${String(reg.dataDir)} on ${String(reg.hostname)}, not this one, `
    + `so an API on this state directory refuses to start (PD-15). Once that API no longer uses this report store, delete ${path} (docs/operations.md).`);
}

export function main(argv: string[]): number {
  if (argv.length !== 2 || argv.some(a => a.startsWith("-"))) {
    console.error(USAGE);
    return EXIT.usage;
  }
  try {
    restoreState({ backup: argv[0]!, state: argv[1]! });
  } catch (e) {
    console.error(`restore: ${(e as Error).message}`);
    return EXIT.failed;
  }
  console.error("restore: done; start the API (start-up recovery ends the backup's leases)");
  return EXIT.restored;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
