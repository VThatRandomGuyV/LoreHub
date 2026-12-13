// The importer's state directory (F157, F158): ownership, isolation from the source, newline-
// terminated records, non-mutating readers, the lock, and nothing left behind by a failed start.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { openRepository } from "../src/git.ts";
import { ImportRefused, runImport } from "../src/importer.ts";
import { canonicalPath, overlapProblems, within } from "../src/paths.ts";
import { ImportState, StateError, type Manifest, type MappingRecord } from "../src/state.ts";
import { GitFixture, hasGit } from "./git-fixture.ts";

const P1 = "1".repeat(40), P2 = "2".repeat(40);
const manifest = (): Manifest => ({
  version: 1, importId: "a".repeat(32), createdAt: "", policy: { omitUnsupported: false, omitMissingLfs: false },
  source: { path: "/repo", branch: "main", head: P1, objectFormat: "sha1", commits: 2 },
  target: { serverUrl: "lore://127.0.0.1:1", repository: "r", repositoryId: "0".repeat(32), branchId: "0".repeat(32), branchName: "main" },
});
const record = (index: number) => ({ index, git: index === 1 ? P2 : P1, lore: String(index).repeat(64) }) as unknown as MappingRecord;

function tmp(t: { after(fn: () => void): void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function newState(dir: string): { state: ImportState; unlock: () => void } {
  const state = new ImportState(dir);
  const unlock = state.acquire(true);
  state.create(manifest(), [P2, P1]);
  return { state, unlock };
}

test("F158: a complete record without its newline is an unterminated tail: readers ignore it and change nothing; only repair cuts it", t => {
  const { state, unlock } = newState(join(tmp(t, "lorehub-gi-state-"), "s"));
  t.after(unlock);
  const path = join(state.dir, "mapping.jsonl");
  state.appendMapping(record(1));
  const intact = readFileSync(path, "utf8");
  appendFileSync(path, JSON.stringify(record(2))); // valid JSON, no newline: the append was interrupted
  assert.deepEqual(state.mapping().map(r => r.index), [1], "the unterminated record does not count");
  assert.equal(readFileSync(path, "utf8"), intact + JSON.stringify(record(2)), "a reader never changes the file");
  assert.ok(Object.values(state.tornTails())[0]! > 0);
  assert.throws(() => state.appendMapping(record(2)), /unterminated record: not appending/, "no append after an unterminated record (it would join two records)");
  assert.equal(state.repair().length, 1);
  assert.equal(readFileSync(path, "utf8"), intact);
  state.appendMapping(record(2));
  assert.deepEqual(state.mapping().map(r => r.index), [1, 2], "both records intact after repair and append");
  assert.deepEqual(state.repair(), []);
});

test("F158: a terminated line that does not parse is damage, refused and left alone", t => {
  const { state, unlock } = newState(join(tmp(t, "lorehub-gi-state-"), "s"));
  t.after(unlock);
  const path = join(state.dir, "mapping.jsonl");
  writeFileSync(path, "{broken\n" + JSON.stringify(record(2)) + "\n");
  assert.throws(() => state.mapping(), /line 1 is damaged/);
  assert.throws(() => state.repair(), StateError);
  assert.match(readFileSync(path, "utf8"), /^\{broken\n/);
});

test("F158: the lock is exclusive, never taken over automatically, and released once", t => {
  const dir = join(tmp(t, "lorehub-gi-state-"), "s");
  const { state, unlock } = newState(dir);
  assert.match(readFileSync(state.lockPath, "utf8"), new RegExp(`^${process.pid} ${hostname()} `));
  assert.throws(() => new ImportState(dir).acquire(false), /is in use \(lock: process \d+ on .*, running\)/);
  unlock();
  unlock(); // idempotent
  assert.equal(existsSync(state.lockPath), false);
  // A lock left by a process that no longer runs: refused with the manual recovery, not removed.
  writeFileSync(state.lockPath, `999999999 ${hostname()} 2026-01-01T00:00:00.000Z\n`);
  assert.throws(() => new ImportState(dir).acquire(false), /which no longer runs\)\. If no importer or verify is using this state, delete .*lock and run again/);
  assert.equal(existsSync(state.lockPath), true);
  rmSync(state.lockPath);
  new ImportState(dir).acquire(false)();
});

test("F157: a new import needs a new or empty directory; others are refused and left untouched", t => {
  const root = tmp(t, "lorehub-gi-state-");
  const busy = join(root, "busy");
  mkdirSync(busy);
  writeFileSync(join(busy, "keep.txt"), "mine");
  mkdirSync(join(busy, "lore"));
  writeFileSync(join(busy, "lore", "keep.txt"), "mine too");
  assert.throws(() => new ImportState(busy).acquire(true), /is not empty and holds no import/);
  assert.throws(() => new ImportState(busy).acquire(false), /holds no import/);
  assert.deepEqual(readdirSync(busy).sort(), ["keep.txt", "lore"]);
  assert.equal(readFileSync(join(busy, "lore", "keep.txt"), "utf8"), "mine too");
  const empty = join(root, "empty");
  mkdirSync(empty);
  new ImportState(empty).acquire(true)();
});

test("F157: only lore/ and verify/ are ever deleted, and never through a link", t => {
  const root = tmp(t, "lorehub-gi-state-");
  const { state, unlock } = newState(join(root, "s"));
  t.after(unlock);
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "precious.txt"), "x");
  symlinkSync(outside, state.lorePath, "junction");
  assert.throws(() => state.resetOwnedDir(state.lorePath), /not a plain directory/);
  assert.equal(readFileSync(join(outside, "precious.txt"), "utf8"), "x");
  assert.throws(() => state.removeOwnedDir(state.dir), /not one of the state's own directories/);
  assert.throws(() => state.removeOwnedDir(join(state.dir, "mapping.jsonl")), /not one of the state's own directories/);
  rmSync(state.lorePath, { recursive: false, force: true });
  state.resetOwnedDir(state.lorePath);
  writeFileSync(join(state.lorePath, "x"), "");
  state.resetOwnedDir(state.lorePath);
  assert.deepEqual(readdirSync(state.lorePath), []);
});

test("F157: the state directory may not overlap the repository, directly or through a link", { skip: !hasGit && "git is not on PATH" }, async t => {
  const root = tmp(t, "lorehub-gi-paths-");
  const g = new GitFixture(root);
  g.put("a.txt", "a\n");
  g.commit("one");
  const repo = await openRepository(g.dir);
  const alias = join(root, "alias");
  symlinkSync(g.dir, alias, "junction");
  for (const inside of [g.dir, join(g.dir, "state"), join(g.dir, ".git", "importer"), join(g.dir, ".git", "lfs", "s"), join(alias, "new", "state")]) {
    assert.ok(overlapProblems(inside, repo).length > 0, `refused: ${inside}`);
  }
  assert.ok(overlapProblems(root, repo).length > 0, "a state directory holding the repository");
  assert.deepEqual(overlapProblems(join(root, "state"), repo), []);
  assert.equal(canonicalPath(join(alias, "x", "y")).toLowerCase(), canonicalPath(join(g.dir, "x", "y")).toLowerCase());
  // A repository given by a subdirectory still protects the whole working tree.
  mkdirSync(join(g.dir, "sub"));
  assert.ok(overlapProblems(join(g.dir, "other"), await openRepository(join(g.dir, "sub"))).length > 0);

  // runImport refuses before writing anything: no state directory appears in the source.
  await assert.rejects(runImport({ repoPath: g.dir, branch: "main", targetUrl: "lore://127.0.0.1:9/x", stateDir: join(alias, "state"), policy: { unsupported: false, missingLfs: false } }),
    (e: unknown) => e instanceof ImportRefused && /inside/.test(e.message));
  assert.equal(existsSync(join(g.dir, "state")), false);
});

test("F158: a run that fails before or after taking the lock leaves no lock and no state behind", { skip: !hasGit && "git is not on PATH" }, async t => {
  const root = tmp(t, "lorehub-gi-fail-");
  const policy = { unsupported: false, missingLfs: false };
  // Before: the repository does not open; nothing is created.
  const s1 = join(root, "s1");
  await assert.rejects(runImport({ repoPath: join(root, "not-a-repo"), branch: "main", targetUrl: "lore://127.0.0.1:9/x", stateDir: s1, policy }));
  assert.equal(existsSync(s1), false);
  // After: the inventory has a blocker (a missing LFS object). The lock is released and the
  // directory is left empty, ready for a retry.
  const g = new GitFixture(root);
  g.putLfs("art/x.bin", Buffer.from("never fetched"), false);
  g.commit("one");
  const s2 = join(root, "s2");
  await assert.rejects(runImport({ repoPath: g.dir, branch: "main", targetUrl: "lore://127.0.0.1:9/x", stateDir: s2, policy }),
    (e: unknown) => e instanceof ImportRefused && /not in the local LFS store/.test(e.message));
  assert.deepEqual(readdirSync(s2), []);
});

test("F157: a child whose name begins with two dots is inside; a real parent step is not", () => {
  const sep = process.platform === "win32" ? "\\" : "/";
  const repo = process.platform === "win32" ? "C:\\work\\repo" : "/work/repo";
  assert.equal(within(`${repo}${sep}..state`, repo), true);
  assert.equal(within(`${repo}${sep}..state${sep}sub`, repo), true);
  assert.equal(within(`${repo}${sep}...`, repo), true);
  assert.equal(within(`${repo}${sep}child`, repo), true);
  assert.equal(within(repo, repo), true);
  assert.equal(within(`${repo}${sep}..${sep}sibling`, repo), false);
  assert.equal(within(`${repo}-other`, repo), false);
  assert.equal(within(process.platform === "win32" ? "C:\\work" : "/work", repo), false);
});

/** Links `path` to `target`: a symbolic link where this account may make one, else a hard link. Both must be refused. */
function linkTo(target: string, path: string, kind: "symbolic" | "hard"): boolean {
  if (kind === "hard") { linkSync(target, path); return true; }
  try {
    symlinkSync(target, path, "file");
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") return false; // Windows without the symlink privilege
    throw e;
  }
}

for (const kind of ["hard", "symbolic"] as const) {
  test(`F157: a state file that is a ${kind} link is refused before any repair or append; the outside file is unchanged`, t => {
    const root = tmp(t, "lorehub-gi-state-");
    const dir = join(root, "s");
    const { state, unlock } = newState(dir);
    state.appendMapping(record(1));
    unlock();
    const outside = join(root, "outside.jsonl");
    writeFileSync(outside, '{"sentinel":true}'); // unterminated: a repair would cut it, an append would extend it
    rmSync(join(dir, "mapping.jsonl"));
    if (!linkTo(outside, join(dir, "mapping.jsonl"), kind)) return t.skip("this account cannot make symbolic links");
    assert.throws(() => new ImportState(dir).acquire(false), /mapping\.jsonl (is not a plain file|has other hard links)/);
    assert.equal(readFileSync(outside, "utf8"), '{"sentinel":true}');
    // Linked after the state was taken: repair and append check again.
    rmSync(join(dir, "mapping.jsonl"));
    writeFileSync(join(dir, "mapping.jsonl"), JSON.stringify(record(1)) + "\n");
    const s2 = new ImportState(dir);
    const unlock2 = s2.acquire(false);
    t.after(unlock2);
    rmSync(join(dir, "mapping.jsonl"));
    linkTo(outside, join(dir, "mapping.jsonl"), kind);
    assert.throws(() => s2.repair(), /not a plain file|other hard links/);
    assert.throws(() => s2.appendMapping(record(2)), /not a plain file|other hard links/);
    assert.equal(readFileSync(outside, "utf8"), '{"sentinel":true}');
  });
}

test("F157: a malformed manifest is refused before anything is changed or deleted", t => {
  const root = tmp(t, "lorehub-gi-state-");
  const dir = join(root, "s");
  newState(dir).unlock();
  mkdirSync(join(dir, "lore"));
  writeFileSync(join(dir, "lore", "keep"), "x");
  writeFileSync(join(dir, "mapping.jsonl"), JSON.stringify(record(1)) + "\n" + '{"partial"'); // a tail a repair would cut
  const before = readFileSync(join(dir, "mapping.jsonl"), "utf8");
  for (const bad of ["not json", JSON.stringify({ ...manifest(), importId: "x" }), JSON.stringify({ ...manifest(), target: null })]) {
    writeFileSync(join(dir, "import.json"), bad);
    assert.throws(() => new ImportState(dir).acquire(false), StateError);
    assert.throws(() => new ImportState(dir).acquire(true), StateError);
  }
  assert.equal(existsSync(join(dir, "lock")), false);
  assert.equal(readFileSync(join(dir, "mapping.jsonl"), "utf8"), before);
  assert.equal(readFileSync(join(dir, "lore", "keep"), "utf8"), "x");
  // And nothing deletes without the state taken.
  assert.throws(() => new ImportState(dir).removeOwnedDir(join(dir, "lore")), /needs the state taken/);
});

test("F161: a manifest for a TLS (lores://) target is taken on resume; non-canonical or other server URLs are refused", t => {
  const root = tmp(t, "lorehub-gi-state-");
  const withServer = (name: string, serverUrl: string) => {
    const dir = join(root, name);
    const state = new ImportState(dir);
    state.acquire(true)();
    writeFileSync(join(dir, "import.json"), JSON.stringify({ ...manifest(), target: { ...manifest().target, serverUrl } }));
    writeFileSync(join(dir, "commits.txt"), `${P2}\n${P1}\n`);
    return dir;
  };
  for (const ok of ["lores://lore.example.test:41337", "lore://127.0.0.1:41337"]) {
    const dir = withServer(`ok-${ok.split(":")[0]}`, ok);
    const state = new ImportState(dir);
    const unlock = state.acquire(false);
    assert.equal(state.manifest().target.serverUrl, ok);
    unlock();
  }
  for (const bad of ["https://lore.example.test:41337", "lores://user:pw@lore.example.test:1", "lores://lore.example.test:1/repo", "lores://Lore.Example.test:1", "lores://"]) {
    const dir = withServer(`bad-${bad.length}-${bad.split(":")[0]}`, bad);
    assert.throws(() => new ImportState(dir).acquire(false), /not a valid import manifest/, bad);
    assert.equal(existsSync(join(dir, "lock")), false);
  }
});
