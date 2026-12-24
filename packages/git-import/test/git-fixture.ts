// Builds small Git repositories for the importer's tests: commits with fixed authors and dates,
// LFS pointers whose objects are or are not in the local store. Needs `git` on PATH.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export let hasGit = true;
try {
  execFileSync("git", ["--version"], { stdio: "ignore" });
} catch {
  hasGit = false;
}

export const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

export function lfsPointer(oid: string, size: number, extra: string[] = []): string {
  return ["version https://git-lfs.github.com/spec/v1", ...extra, `oid sha256:${oid}`, `size ${size}`].join("\n") + "\n";
}

export class GitFixture {
  readonly dir: string;
  #env: NodeJS.ProcessEnv;
  #clock = 1712944800;
  /** The author and committer name of the next commits (the email is derived from it). */
  author = "Alex Example";

  constructor(root: string, name = "repo") {
    this.dir = join(root, name);
    mkdirSync(this.dir, { recursive: true });
    const config = join(root, `${name}.gitconfig`);
    writeFileSync(config, "");
    this.#env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
    this.git("init", "-q", "-b", "main");
  }

  git(...a: string[]): string {
    return execFileSync("git", ["-c", "core.autocrlf=false", ...a], { cwd: this.dir, env: this.#env, encoding: "utf8" }).trim();
  }

  put(path: string, body: string | Buffer): void {
    mkdirSync(join(this.dir, path, ".."), { recursive: true });
    writeFileSync(join(this.dir, path), body);
    this.git("add", "--", path);
  }

  /** Stages exactly `files` (path → text) in the index alone: a file system may not hold, or tell apart, names that differ only in case. */
  stage(files: Record<string, string>): void {
    const run = (args: string[], lines: string[]) => execFileSync("git", ["-c", "core.ignorecase=false", ...args], { cwd: this.dir, env: this.#env, encoding: "utf8", input: `${lines.join("\n")}\n` }).trim().split("\n");
    const bodies = join(this.dir, ".git", "stage");
    mkdirSync(bodies, { recursive: true });
    const paths = Object.keys(files);
    const oids = run(["hash-object", "-w", "--stdin-paths", "--no-filters"], paths.map((p, i) => { writeFileSync(join(bodies, String(i)), files[p]!); return `.git/stage/${i}`; }));
    this.git("read-tree", "--empty");
    run(["update-index", "--index-info"], paths.map((p, i) => `100644 ${oids[i]}\t${p}`));
  }

  remove(path: string): void {
    this.git("rm", "-q", "--", path);
  }

  /** Commits a pointer for `data`; with `store`, also puts the object into the local LFS store. */
  putLfs(path: string, data: Buffer, store = true): string {
    const oid = sha256(data);
    this.put(path, lfsPointer(oid, data.length));
    if (store) this.storeLfs(data);
    return oid;
  }

  storeLfs(data: Buffer): void {
    const oid = sha256(data);
    const d = join(this.dir, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4));
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, oid), data);
  }

  unstoreLfs(data: Buffer): void {
    const oid = sha256(data);
    rmSync(join(this.dir, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid), { force: true });
  }

  commit(message: string, ...extra: string[]): string {
    this.#clock += 3600;
    const date = `${this.#clock} +0200`;
    execFileSync("git", ["commit", "-q", "-m", message, ...extra], {
      cwd: this.dir,
      env: { ...this.#env, GIT_AUTHOR_NAME: this.author, GIT_AUTHOR_EMAIL: `${this.author.split(" ")[0]!.toLowerCase()}@example.test`, GIT_COMMITTER_NAME: this.author, GIT_COMMITTER_EMAIL: `${this.author.split(" ")[0]!.toLowerCase()}@example.test`, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    return this.git("rev-parse", "HEAD");
  }
}
