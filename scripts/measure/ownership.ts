/**
 * Cleanup rules for the measurement scripts (review finding F037).
 *
 * A script removes a directory it made only when no process can still own anything in it.
 * The report generator keeps its key lock and work directory, and exits 4, when its worker
 * may have survived termination (PR #12: fail closed). So a report store is kept, never
 * deleted, when a run ended with exit 4 or an exception, or when its `.locks` or `.work`
 * folder is not empty. Kept directories are listed on stderr and in the result, and the
 * script exits 4, like the generator: delete them once the processes named there are gone.
 */
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

export interface Owned {
  path: string;
  /** Set when the caller knows the directory must be kept (for example an exit 4). */
  keep?: string | null;
  /** A report store: also kept while `.locks` or `.work` holds anything. */
  reportStore?: boolean;
}

export interface Kept { path: string; reason: string }

/** Why a report store must be kept, or null. */
export function reportStoreHolds(store: string): string | null {
  for (const sub of [".locks", ".work"]) {
    let entries: string[];
    try {
      entries = readdirSync(join(store, sub));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      return `${sub} could not be listed (${(e as NodeJS.ErrnoException).code ?? "error"})`;
    }
    if (entries.length) return `${sub} holds ${entries.join(", ")}`;
  }
  return null;
}

/** Removes what is safe to remove; returns what was kept and why. Never throws. */
export function releaseOwned(dirs: Owned[], log: (line: string) => void = line => console.error(line)): Kept[] {
  const kept: Kept[] = [];
  for (const d of dirs) {
    const reason = d.keep ?? (d.reportStore ? reportStoreHolds(d.path) : null);
    if (reason) {
      kept.push({ path: d.path, reason });
      continue;
    }
    try {
      rmSync(d.path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (e) {
      kept.push({ path: d.path, reason: `removal failed (${(e as NodeJS.ErrnoException).code ?? "error"})` });
    }
  }
  for (const k of kept) log(`[measure] kept ${k.path}: ${k.reason}. Delete it once no generator or worker process uses it.`);
  if (kept.length) process.exitCode = 4;
  return kept;
}
