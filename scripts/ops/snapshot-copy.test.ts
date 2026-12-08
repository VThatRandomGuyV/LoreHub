// Run: node --experimental-strip-types --no-warnings --test scripts/ops/snapshot-copy.test.ts
// (scripts/ is outside `npm test`'s globs).
import assert from "node:assert/strict";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { copySnapshot } from "./snapshot-copy.ts";

// Directory links work unprivileged on Windows as junctions; elsewhere they are symbolic links.
const dirLink = (target: string, path: string) => symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");

test("a snapshot named through a `latest` link is copied as an independent directory; interior links are refused", t => {
  const root = mkdtempSync(join(tmpdir(), "lorehub-snapshot-copy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Two nightly snapshots sharing a file by hard link, as rsync --link-dest leaves them, and
  // `latest` pointing at the newer one.
  const older = join(root, "backup", "2026-12-06_0300");
  const newer = join(root, "backup", "2026-12-07_0300");
  mkdirSync(join(older, "immutable"), { recursive: true });
  mkdirSync(join(newer, "immutable"), { recursive: true });
  writeFileSync(join(older, "immutable", "blob"), "original");
  linkSync(join(older, "immutable", "blob"), join(newer, "immutable", "blob"));
  writeFileSync(join(newer, "head"), "r7");
  dirLink(newer, join(root, "backup", "latest"));

  const store = join(root, "work", "store");
  mkdirSync(join(root, "work"));
  const copied = copySnapshot(join(root, "backup", "latest"), store);

  assert.equal(copied.source, realpathSync(newer), "the link is resolved");
  assert.equal(copied.files, 2);
  assert.ok(!lstatSync(store).isSymbolicLink() && lstatSync(store).isDirectory(), "the store is a real directory");
  assert.notEqual(statSync(store).ino, statSync(newer).ino);
  assert.equal(readFileSync(join(store, "immutable", "blob"), "utf8"), "original");

  // What the disposable server writes stays in the copy.
  writeFileSync(join(store, "immutable", "blob"), "changed by the drill");
  writeFileSync(join(store, "new-file"), "x");
  rmSync(join(store, "head"));
  assert.equal(readFileSync(join(newer, "immutable", "blob"), "utf8"), "original");
  assert.equal(readFileSync(join(older, "immutable", "blob"), "utf8"), "original");
  assert.equal(readFileSync(join(newer, "head"), "utf8"), "r7");
  assert.ok(!existsSync(join(newer, "new-file")));

  // A link inside the snapshot (here, to the live store) is refused, not followed or kept.
  const live = join(root, "live-store");
  mkdirSync(live);
  dirLink(live, join(newer, "mutable"));
  assert.throws(() => copySnapshot(join(root, "backup", "latest"), join(root, "work", "store2")), /symbolic link inside the snapshot: mutable/);

  // A copy inside the snapshot is refused before anything is written.
  assert.throws(() => copySnapshot(older, join(older, "store")), /overlap/);
  assert.ok(!existsSync(join(older, "store")));
});
