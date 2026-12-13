/**
 * Read-only access to a local Git repository's objects, by running the `git` binary with plumbing
 * commands only (rev-parse, rev-list, cat-file, config --get). Nothing here checks out files,
 * touches the index, runs hooks, clean/smudge filters, text conversion or external diff programs,
 * or reaches the network:
 *
 * - arguments are passed as an array, never through a shell;
 * - every inherited GIT_* variable is dropped, so the caller's environment cannot redirect the
 *   object store or the configuration;
 * - GIT_NO_REPLACE_OBJECTS: replace refs cannot rewrite the history being imported;
 * - GIT_NO_LAZY_FETCH and protocol.allow=never: a partial clone's missing object is an error,
 *   never a fetch;
 * - GIT_OPTIONAL_LOCKS=0 and no porcelain: the repository is never written;
 * - core.fsmonitor=false: the one repository-configured program a read could otherwise start.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { isAbsolute, resolve } from "node:path";

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

const SAFE_CONFIG = ["-c", "core.fsmonitor=false", "-c", "protocol.allow=never", "-c", "core.quotePath=false"];

/** The environment every git process gets: this process's, without any GIT_* variable, plus the safety switches. */
export function gitEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!/^GIT_/i.test(k)) env[k] = v;
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    LC_ALL: "C",
  };
}

/** Runs one git command to completion; rejects with its stderr on a non-zero exit. */
export function runGit(cwd: string, args: string[], gitDir?: string): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const full = [...SAFE_CONFIG, ...(gitDir ? [`--git-dir=${gitDir}`] : []), ...args];
    const child = spawn("git", full, { cwd, env: gitEnvironment(), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", e => reject(new GitError(`git could not be started: ${e.message}`)));
    child.on("close", code => {
      if (code === 0) resolvePromise(Buffer.concat(out));
      else reject(new GitError(`git ${args[0]} failed (exit ${code}): ${Buffer.concat(err).toString("utf8").trim().slice(0, 2000)}`));
    });
  });
}

export interface GitObject { oid: string; type: string; size: number; data: Buffer }

/**
 * One long-running `git cat-file --batch-command` process: reads objects by id, in request
 * order. `info` gives type and size without the content.
 */
export class GitObjects {
  #child: ChildProcessWithoutNullStreams;
  #buffer: Buffer = Buffer.alloc(0);
  #queue: Array<{ contents: boolean; resolve: (o: GitObject | null) => void; reject: (e: Error) => void }> = [];
  #failed: Error | null = null;
  #stderr = "";

  constructor(cwd: string, gitDir: string) {
    this.#child = spawn("git", [...SAFE_CONFIG, `--git-dir=${gitDir}`, "cat-file", "--batch-command"], {
      cwd, env: gitEnvironment(), shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child.stdout.on("data", (b: Buffer) => {
      this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, b]) : b;
      this.#drain();
    });
    this.#child.stderr.on("data", (b: Buffer) => { this.#stderr = (this.#stderr + b.toString("utf8")).slice(-2000); });
    const fail = (e: Error) => {
      this.#failed ??= e;
      for (const q of this.#queue.splice(0)) q.reject(this.#failed);
    };
    this.#child.on("error", e => fail(new GitError(`git cat-file could not be started: ${e.message}`)));
    this.#child.on("close", code => fail(new GitError(`git cat-file ended (exit ${code})${this.#stderr ? `: ${this.#stderr.trim()}` : ""}`)));
    this.#child.stdin.on("error", () => { /* reported by close */ });
  }

  #drain(): void {
    while (this.#queue.length) {
      const nl = this.#buffer.indexOf(0x0a);
      if (nl < 0) return;
      const header = this.#buffer.subarray(0, nl).toString("utf8");
      const head = this.#queue[0]!;
      const parts = header.split(" ");
      if (parts[1] === "missing" || parts[1] === "ambiguous") {
        this.#buffer = this.#buffer.subarray(nl + 1);
        this.#queue.shift();
        head.resolve(null);
        continue;
      }
      if (parts.length !== 3) {
        this.#queue.shift();
        head.reject(new GitError(`unexpected cat-file answer: ${header.slice(0, 200)}`));
        this.#buffer = this.#buffer.subarray(nl + 1);
        continue;
      }
      const size = Number(parts[2]);
      if (!head.contents) {
        this.#buffer = this.#buffer.subarray(nl + 1);
        this.#queue.shift();
        head.resolve({ oid: parts[0]!, type: parts[1]!, size, data: Buffer.alloc(0) });
        continue;
      }
      if (this.#buffer.length < nl + 1 + size + 1) return; // wait for the whole object and its newline
      const data: Buffer = Buffer.from(this.#buffer.subarray(nl + 1, nl + 1 + size));
      this.#buffer = this.#buffer.subarray(nl + 1 + size + 1);
      this.#queue.shift();
      head.resolve({ oid: parts[0]!, type: parts[1]!, size, data });
    }
  }

  #request(command: "info" | "contents", oid: string): Promise<GitObject | null> {
    if (this.#failed) return Promise.reject(this.#failed);
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(oid)) return Promise.reject(new GitError(`not an object id: ${oid.slice(0, 80)}`));
    return new Promise((res, rej) => {
      this.#queue.push({ contents: command === "contents", resolve: res, reject: rej });
      this.#child.stdin.write(`${command} ${oid}\n`);
    });
  }

  /** The object's content, or null when the repository does not hold it. */
  read(oid: string): Promise<GitObject | null> {
    return this.#request("contents", oid);
  }

  /** The object's type and size, or null when the repository does not hold it. */
  info(oid: string): Promise<GitObject | null> {
    return this.#request("info", oid);
  }

  async close(): Promise<void> {
    if (this.#child.exitCode !== null) return;
    await new Promise<void>(res => {
      this.#child.once("close", () => res());
      this.#child.stdin.end();
    });
  }
}

/** A local repository, opened read-only. */
export interface GitRepository {
  /** The directory the user named (a working tree or a bare repository), absolute. */
  path: string;
  /** The repository's git directory, absolute. */
  gitDir: string;
  /** The common git directory (differs from gitDir in a linked worktree), absolute. */
  commonDir: string;
  /** The working tree's root, absolute; null for a bare repository. */
  worktree: string | null;
  shallow: boolean;
  objectFormat: "sha1" | "sha256";
  /** Where Git LFS keeps its objects (`lfs.storage`, else `<commonDir>/lfs`), absolute. */
  lfsDir: string;
}

export async function openRepository(path: string): Promise<GitRepository> {
  const dir = resolve(path);
  const lines = (await runGit(dir, ["rev-parse", "--absolute-git-dir", "--git-common-dir", "--is-shallow-repository", "--show-object-format", "--is-bare-repository"]))
    .toString("utf8").split(/\r?\n/).filter(Boolean);
  if (lines.length < 5) throw new GitError("git rev-parse gave an unexpected answer");
  const gitDir = lines[0]!;
  const commonDir = isAbsolute(lines[1]!) ? lines[1]! : resolve(dir, lines[1]!);
  const objectFormat = lines[3] === "sha256" ? "sha256" : "sha1";
  let lfsStorage = "";
  try {
    lfsStorage = (await runGit(dir, ["config", "--get", "lfs.storage"], gitDir)).toString("utf8").trim();
  } catch { /* not set: exit 1 */ }
  const lfsDir = lfsStorage ? (isAbsolute(lfsStorage) ? lfsStorage : resolve(commonDir, lfsStorage)) : resolve(commonDir, "lfs");
  const worktree = lines[4] === "true" ? null : (await runGit(dir, ["rev-parse", "--show-toplevel"])).toString("utf8").trim() || null;
  return { path: dir, gitDir, commonDir, worktree: worktree && resolve(worktree), shallow: lines[2] === "true", objectFormat, lfsDir };
}

/** The commit a branch names now (`refs/heads/<branch>`), refusing anything else. */
export async function resolveBranch(repo: GitRepository, branch: string): Promise<string> {
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith("-") || branch.includes("..")) throw new GitError(`not a branch name LoreHub accepts: ${branch}`);
  await runGit(repo.path, ["check-ref-format", "--branch", branch], repo.gitDir).catch(() => { throw new GitError(`not a valid branch name: ${branch}`); });
  const out = await runGit(repo.path, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${branch}^{commit}`], repo.gitDir)
    .catch(() => { throw new GitError(`the repository has no branch ${branch}`); });
  return out.toString("utf8").trim();
}

/** The first-parent chain ending at `head`, oldest first. */
export async function firstParentChain(repo: GitRepository, head: string): Promise<string[]> {
  const out = await runGit(repo.path, ["rev-list", "--first-parent", "--reverse", head, "--"], repo.gitDir);
  return out.toString("utf8").split(/\r?\n/).filter(Boolean);
}
