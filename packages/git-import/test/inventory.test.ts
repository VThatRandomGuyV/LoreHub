// The dry run (inventory) on a small Git repository built here: first-parent order, a flattened
// merge, an empty commit, LFS objects present and missing, unsupported entries, and the
// source repository left exactly as it was. Needs `git` on PATH; skipped otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { firstParentChain, openRepository, resolveBranch } from "../src/git.ts";
import { inventory } from "../src/inventory.ts";

let hasGit = true;
try {
  execFileSync("git", ["--version"], { stdio: "ignore" });
} catch {
  hasGit = false;
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const pointer = (data: Buffer) => `version https://git-lfs.github.com/spec/v1\noid sha256:${sha256(data)}\nsize ${data.length}\n`;

/** Builds the repository; returns its path and the commits in first-parent order. */
function build(root: string): { dir: string; firstParent: string[]; merged: string } {
  const dir = join(root, "repo");
  mkdirSync(dir);
  const config = join(root, "gitconfig");
  writeFileSync(config, "");
  let clock = 1712944800;
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...a: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", ...a], { cwd: dir, env, encoding: "utf8" }).trim();
  const commit = (message: string, ...extra: string[]) => {
    clock += 3600;
    const who = { GIT_AUTHOR_NAME: "Alex Example", GIT_AUTHOR_EMAIL: "alex@example.test", GIT_COMMITTER_NAME: "Alex Example", GIT_COMMITTER_EMAIL: "alex@example.test", GIT_AUTHOR_DATE: `${clock} +0200`, GIT_COMMITTER_DATE: `${clock} +0200` };
    execFileSync("git", ["commit", "-q", "-m", message, ...extra], { cwd: dir, env: { ...env, ...who } });
    return git("rev-parse", "HEAD");
  };
  const put = (path: string, body: string | Buffer) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
    git("add", "--", path);
  };
  const hero = Buffer.from("hero texture bytes");
  git("init", "-q", "-b", "main");
  put("a.txt", "one\n");
  put("tools/run.sh", "#!/bin/sh\n");
  git("update-index", "--chmod=+x", "tools/run.sh");
  put("art/hero.png", pointer(hero));
  const lfsDir = join(dir, ".git", "lfs", "objects", sha256(hero).slice(0, 2), sha256(hero).slice(2, 4));
  mkdirSync(lfsDir, { recursive: true });
  writeFileSync(join(lfsDir, sha256(hero)), hero);
  const c1 = commit("root");
  git("checkout", "-q", "-b", "feature");
  put("a.txt", "one\ntwo\n");
  const side = commit("feature edit");
  git("checkout", "-q", "main");
  put("b.txt", "b\n");
  const c2 = commit("main edit");
  clock += 3600;
  execFileSync("git", ["merge", "-q", "--no-ff", "--no-edit", "-m", "Merge feature", "feature"], {
    cwd: dir, env: { ...env, GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.test", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.test", GIT_AUTHOR_DATE: `${clock} +0200`, GIT_COMMITTER_DATE: `${clock} +0200` },
  });
  const c3 = git("rev-parse", "HEAD");
  const c4 = commit("nothing changes", "--allow-empty");
  // A missing LFS object, a symlink and a submodule entry, staged straight into the index.
  put("art/missing.png", pointer(Buffer.from("never fetched")));
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, env, input: "a.txt" }).toString().trim();
  git("update-index", "--add", "--cacheinfo", `120000,${blob},link`);
  git("update-index", "--add", "--cacheinfo", `160000,${c1},vendor/lib`);
  const c5 = commit("unsupported entries");
  return { dir, firstParent: [c1, c2, c3, c4, c5], merged: side };
}

/** Every file under the directory, with its size, mtime and content hash. */
function fingerprint(dir: string): string {
  const lines: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else lines.push(`${relative(dir, p)} ${st.size} ${st.mtimeMs} ${sha256(readFileSync(p))}`);
    }
  };
  walk(dir);
  return lines.sort().join("\n");
}

test("inventory: first-parent order, a flattened merge, LFS, unsupported entries, and nothing written to the source", { skip: !hasGit && "git is not on PATH" }, async t => {
  const root = mkdtempSync(join(tmpdir(), "lorehub-git-import-inv-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { dir, firstParent, merged } = build(root);
  const before = fingerprint(dir);

  const repo = await openRepository(dir);
  const head = await resolveBranch(repo, "main");
  assert.deepEqual(await firstParentChain(repo, head), firstParent, "oldest first, first parents only");
  assert.ok(!firstParent.includes(merged), "the merged branch's own commit is not imported");
  await assert.rejects(resolveBranch(repo, "nope"), /nope/);
  await assert.rejects(resolveBranch(repo, "--upload-pack=x"), /branch/i);

  const strict = await inventory(dir, "main", { unsupported: false, missingLfs: false });
  assert.equal(strict.commits, 5);
  assert.equal(strict.merges, 1);
  assert.equal(strict.emptyCommits, 1);
  assert.equal(strict.lfs.distinctObjects, 2);
  assert.deepEqual(strict.lfs.missing.map(m => [m.firstPath, m.firstCommit]), [["art/missing.png", firstParent[4]]]);
  assert.deepEqual(strict.unsupported.symlink.map(u => u.path), ["link"]);
  assert.deepEqual(strict.unsupported.submodule.map(u => u.path), ["vendor/lib"]);
  assert.equal(strict.blockers.length, 2, strict.blockers.join("\n"));
  assert.match(strict.blockers.join("\n"), /LFS object\(s\) are not in the local LFS store/);
  assert.match(strict.blockers.join("\n"), /1 symlink, 1 submodule/);

  const lenient = await inventory(dir, "main", { unsupported: true, missingLfs: true });
  assert.deepEqual(lenient.blockers, []);

  assert.equal(fingerprint(dir), before, "the source repository is unchanged");
});
