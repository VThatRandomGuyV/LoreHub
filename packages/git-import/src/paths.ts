/**
 * Keeps the importer's state directory apart from the Git repository it reads: neither may lie
 * inside the other, compared as canonical paths (links resolved, also for a state directory that
 * does not exist yet), so the importer never writes or deletes anything in the source.
 */
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { GitRepository } from "./git.ts";

/** The canonical form of a path that may not exist: its nearest existing ancestor resolved, then the rest. */
export function canonicalPath(path: string): string {
  let p = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(p);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" && (e as NodeJS.ErrnoException).code !== "ENOTDIR") throw e;
      const up = dirname(p);
      if (up === p) return resolve(path);
      rest.push(basename(p));
      p = up;
    }
  }
}

const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
const norm = (p: string) => (caseInsensitive ? p.toLowerCase() : p);

/** True when `inner` is `outer` or lies inside it. Both canonical. */
export function within(inner: string, outer: string): boolean {
  const rel = relative(norm(outer), norm(inner));
  // Outside means a first component of exactly "..": a child named "..state" is inside.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The reasons the state directory may not be used with this repository; empty when it may. */
export function overlapProblems(stateDir: string, repo: GitRepository): string[] {
  const state = canonicalPath(stateDir);
  const source: Array<[string, string]> = [
    ["the path given as the repository", repo.path],
    ["the working tree", repo.worktree ?? ""],
    ["the git directory", repo.gitDir],
    ["the common git directory", repo.commonDir],
    ["the Git LFS store", repo.lfsDir],
  ];
  const problems: string[] = [];
  for (const [what, p] of source) {
    if (!p) continue;
    const c = canonicalPath(p);
    if (within(state, c)) problems.push(`the state directory ${state} is inside ${what} (${c})`);
    else if (within(c, state)) problems.push(`${what} (${c}) is inside the state directory ${state}`);
  }
  return problems;
}
