/**
 * Builds a small disposable Git repository with representative game-asset history, for trying
 * lorehub-git-import (docs/git-import.md). It uses the committed Godot and Unity test fixtures,
 * and, with --unreal <dir>, two local .uasset versions (BP_Exp-AddFunction-Before/After.uasset).
 *
 *   node --experimental-strip-types scripts/git-import-demo-repo.ts <new empty dir> [--unreal <dir>]
 *
 * History (main, first-parent): root (Godot scene, resource, script, empty file), scene edit,
 * Unity assets added, Unity rename + resource deleted + LFS texture added, feature branch merged
 * with --no-ff (scene edit and a new LFS texture), an empty commit, exec bit dropped and a
 * directory deleted, LFS texture updated. The LFS objects are written straight into
 * .git/lfs/objects, so git-lfs is not needed; filters are disabled while committing.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const args = process.argv.slice(2);
const dir = resolve(args[0] ?? "");
const unreal = args.includes("--unreal") ? resolve(args[args.indexOf("--unreal") + 1]!) : null;
if (!args[0] || (existsSync(dir) && readdirSync(dir).length)) throw new Error("give a new or empty directory");
const root = resolve(import.meta.dirname, "..");
const godot = join(root, "packages/godot-diff/test/fixtures/godot-4.6.3");
const unity = join(root, "packages/unity-diff/test/fixtures/unity-6000.3.19f1");

const NO_FILTERS = ["-c", "filter.lfs.clean=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false", "-c", "core.autocrlf=false", "-c", "core.hooksPath=/dev/null"];
let clock = Date.UTC(2024, 3, 12, 18, 0, 0) / 1000;
function git(...a: string[]): string {
  return execFileSync("git", [...NO_FILTERS, ...a], { cwd: dir, encoding: "utf8" });
}
function commit(message: string, who: "alex" | "sam" = "alex", ...extra: string[]): void {
  clock += 3 * 3600 + 17 * 60;
  const [name, email, tz] = who === "alex" ? ["Alex Example", "alex@example.test", "+0200"] : ["Sam Sample", "sam@example.test", "-0500"];
  const date = `${clock} ${tz}`;
  execFileSync("git", [...NO_FILTERS, "commit", "-q", "-m", message, ...extra], {
    cwd: dir,
    env: { ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date },
  });
}
function put(path: string, from: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  copyFileSync(from, join(dir, path));
}
function text(path: string, body: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), body);
}
/** Writes an LFS object into .git/lfs/objects and its pointer at `path`. */
function lfs(path: string, bytes: Buffer): void {
  const oid = createHash("sha256").update(bytes).digest("hex");
  const obj = join(dir, ".git/lfs/objects", oid.slice(0, 2), oid.slice(2, 4), oid);
  mkdirSync(dirname(obj), { recursive: true });
  writeFileSync(obj, bytes);
  text(path, `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${bytes.length}\n`);
}
function texture(seed: number, size: number): Buffer {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 31 + seed * 17 + (i >> 7)) & 0xff;
  return b;
}

mkdirSync(dir, { recursive: true });
git("init", "-q", "-b", "main");

// 1. root
text("README.md", "# Jam Demo\n\nA tiny jam game used to try LoreHub's Git import.\n");
text(".gitattributes", "*.png filter=lfs diff=lfs merge=lfs -text\n");
text("game/.gdignore", "");
put("game/scenes/main.tscn", join(godot, "main-01.tscn"));
put("game/data/stats.tres", join(godot, "stats-01.tres"));
put("game/scenes/enemy.tscn", join(godot, "enemy.tscn"));
text("tools/build.sh", "#!/bin/sh\necho build\n");
git("add", "-A");
git("update-index", "--chmod=+x", "tools/build.sh");
commit("Initial jam project\n\nGodot main scene, enemy scene and player stats.");

// 2. scene edit
put("game/scenes/main.tscn", join(godot, "main-02-rename.tscn"));
text("docs/notes/ideas.md", "- door puzzle\n- boss\n");
git("add", "-A");
commit("Rename the player node; jam notes");

// 3. Unity assets
for (const f of readdirSync(join(unity, "00-created"))) put(`unity/Assets/${f}`, join(unity, "00-created", f));
if (unreal) put("unreal/Content/BP_Exp.uasset", join(unreal, "BP_Exp-AddFunction-Before.uasset"));
git("add", "-A");
commit("Add the Unity prototype" + (unreal ? " and the Unreal blueprint" : ""), "sam");

// 4. Unity rename, resource deleted, LFS texture
for (const f of readdirSync(join(unity, "02-rename"))) put(`unity/Assets/${f}`, join(unity, "02-rename", f));
git("rm", "-q", "game/data/stats.tres");
lfs("art/player.png", texture(1, 300_000));
git("add", "-A");
commit("Rename the crate, drop old stats, add player art", "sam");

// 5. feature branch merged with --no-ff
git("checkout", "-q", "-b", "feature/boss");
put("game/scenes/main.tscn", join(godot, "main-05-props-signal.tscn"));
git("add", "-A");
commit("Wire the door signal");
lfs("art/boss.png", texture(2, 120_000));
if (unreal) put("unreal/Content/BP_Exp.uasset", join(unreal, "BP_Exp-AddFunction-After.uasset"));
git("add", "-A");
commit("Boss art" + (unreal ? " and blueprint function" : ""));
git("checkout", "-q", "main");
execFileSync("git", [...NO_FILTERS, "merge", "-q", "--no-ff", "--no-edit", "-m", "Merge feature/boss", "feature/boss"], {
  cwd: dir,
  env: { ...process.env, GIT_AUTHOR_NAME: "Alex Example", GIT_AUTHOR_EMAIL: "alex@example.test", GIT_AUTHOR_DATE: `${(clock += 3600)} +0200`,
    GIT_COMMITTER_NAME: "Alex Example", GIT_COMMITTER_EMAIL: "alex@example.test", GIT_COMMITTER_DATE: `${clock} +0200` },
});

// 6. empty commit
commit("Jam submission tag (no file change)", "alex", "--allow-empty");

// 7. exec bit dropped, a directory deleted
git("update-index", "--chmod=-x", "tools/build.sh");
git("rm", "-q", "-r", "docs");
rmSync(join(dir, "docs"), { recursive: true, force: true });
commit("build.sh is not executable; drop the notes", "sam");

// 8. LFS texture updated
lfs("art/player.png", texture(3, 310_000));
git("add", "-A");
commit("Repaint the player");

console.log(git("log", "--first-parent", "--format=%h %an %ad %s", "--date=iso").trim());
