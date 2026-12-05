// Run: node --experimental-strip-types --no-warnings --test scripts/measure/ownership.test.ts
// (scripts/ is outside `npm test`'s globs).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { releaseOwned, reportStoreHolds } from "./ownership.ts";

function store(t: { after(fn: () => void): void }, with_: { lock?: boolean; work?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "lorehub-ownership-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".locks"));
  mkdirSync(join(dir, ".work"));
  if (with_.lock) writeFileSync(join(dir, ".locks", "k.lock"), "{}");
  if (with_.work) mkdirSync(join(dir, ".work", "0".repeat(32)));
  return dir;
}

const quiet = () => {};

test("a clean report store is removed", t => {
  const dir = store(t);
  assert.equal(reportStoreHolds(dir), null);
  const before = process.exitCode;
  assert.deepEqual(releaseOwned([{ path: dir, reportStore: true }], quiet), []);
  assert.equal(existsSync(dir), false);
  process.exitCode = before;
});

for (const kind of ["lock", "work"] as const) {
  test(`a report store with a leftover ${kind} is kept and the exit code is 4`, t => {
    const dir = store(t, { [kind]: true });
    const before = process.exitCode;
    const kept = releaseOwned([{ path: dir, reportStore: true }], quiet);
    assert.equal(kept.length, 1);
    assert.match(kept[0]!.reason, kind === "lock" ? /\.locks holds/ : /\.work holds/);
    assert.equal(existsSync(join(dir, kind === "lock" ? ".locks" : ".work")), true);
    assert.equal(process.exitCode, 4);
    process.exitCode = before;
  });
}

test("a store the caller marks as kept (exit 4) is kept even when it looks clean", t => {
  const dir = store(t);
  const before = process.exitCode;
  const kept = releaseOwned([{ path: dir, reportStore: true, keep: "run 1 exited 4" }], quiet);
  assert.deepEqual(kept, [{ path: dir, reason: "run 1 exited 4" }]);
  assert.equal(existsSync(dir), true);
  process.exitCode = before;
});

test("a plain directory is removed whatever it holds", t => {
  const dir = store(t, { lock: true });
  const before = process.exitCode;
  assert.deepEqual(releaseOwned([{ path: dir }], quiet), []);
  assert.equal(existsSync(dir), false);
  process.exitCode = before;
});
