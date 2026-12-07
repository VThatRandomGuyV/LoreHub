// Stage 5: the worker's progress file (apps/cli/src/report/progress.ts). The writer is best effort
// and throttled; the reader is bounded and strict, because a runner passes what it reads to the API.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkProgress, MAX_PROGRESS_FILE_BYTES, MAX_PROGRESS_FILES, PROGRESS_FILE, ProgressWriter, readProgress } from "../src/report/progress.ts";

function dir(t: { after(fn: () => unknown): void }): string {
  const d = mkdtempSync(join(tmpdir(), "lorehub-progress-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

test("the writer: cloning, then counts at most once per interval, the first and the last always; whole files only", t => {
  const d = dir(t);
  let now = 1000;
  const w = new ProgressWriter(d, { intervalMs: 1000, now: () => now });
  const read = () => JSON.parse(readFileSync(join(d, PROGRESS_FILE), "utf8"));
  w.cloning();
  assert.deepEqual(read(), { phase: "cloning" });
  w.comparing(0, 10);
  assert.deepEqual(read(), { phase: "comparing", filesDone: 0, filesTotal: 10 });
  now += 400;
  w.comparing(1, 10); // within the interval: skipped
  assert.deepEqual(read(), { phase: "comparing", filesDone: 0, filesTotal: 10 });
  now += 700;
  w.comparing(2, 10);
  assert.deepEqual(read(), { phase: "comparing", filesDone: 2, filesTotal: 10 });
  now += 1;
  w.comparing(10, 10); // the last: always
  assert.deepEqual(read(), { phase: "comparing", filesDone: 10, filesTotal: 10 });
  assert.deepEqual([w.writes, w.failures], [4, 0]);
  assert.deepEqual(readdirSync(d), [PROGRESS_FILE], "the temporary file is renamed, never left");
});

test("the writer never throws: a missing directory only counts failures", t => {
  const d = join(dir(t), "gone");
  const w = new ProgressWriter(d, { intervalMs: 0 });
  w.cloning();
  w.comparing(1, 2);
  assert.deepEqual([w.writes, w.failures], [0, 2]);
});

test("checkProgress accepts exactly the two shapes", () => {
  assert.deepEqual(checkProgress({ phase: "cloning" }), { phase: "cloning" });
  assert.deepEqual(checkProgress({ phase: "comparing", filesDone: 0, filesTotal: 0 }), { phase: "comparing", filesDone: 0, filesTotal: 0 });
  assert.deepEqual(checkProgress({ filesTotal: 9, phase: "comparing", filesDone: 3 }), { phase: "comparing", filesDone: 3, filesTotal: 9 });
  for (const bad of [
    null, [], "cloning", 1, {}, { phase: "publishing" }, { phase: "cloning", filesDone: 1 }, { phase: "comparing" },
    { phase: "comparing", filesDone: 4, filesTotal: 3 }, { phase: "comparing", filesDone: -1, filesTotal: 3 },
    { phase: "comparing", filesDone: 1.5, filesTotal: 3 }, { phase: "comparing", filesDone: "1", filesTotal: 3 },
    { phase: "comparing", filesDone: 0, filesTotal: MAX_PROGRESS_FILES + 1 }, { phase: "comparing", filesDone: 1, filesTotal: 3, note: "x" },
  ]) {
    assert.equal(checkProgress(bad), null, JSON.stringify(bad));
  }
});

test("readProgress: bounded, not through a link, checked; null for anything else, never a throw", t => {
  const d = dir(t);
  const path = join(d, PROGRESS_FILE);
  assert.equal(readProgress(d), null, "none yet");
  writeFileSync(path, JSON.stringify({ phase: "comparing", filesDone: 1, filesTotal: 2 }));
  assert.deepEqual(readProgress(d), { phase: "comparing", filesDone: 1, filesTotal: 2 });
  writeFileSync(path, "{not json");
  assert.equal(readProgress(d), null);
  writeFileSync(path, JSON.stringify({ phase: "comparing", filesDone: 3, filesTotal: 2 }));
  assert.equal(readProgress(d), null);
  writeFileSync(path, `{"phase":"cloning"}${" ".repeat(MAX_PROGRESS_FILE_BYTES)}`);
  assert.equal(readProgress(d), null, "larger than the bound");
  writeFileSync(path, Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('{"phase":"cloning"}')]));
  assert.equal(readProgress(d), null, "a byte order mark is not JSON");
  rmSync(path);
  mkdirSync(path);
  assert.equal(readProgress(d), null, "a directory");
  rmSync(path, { recursive: true });

  const elsewhere = join(dir(t), "other.json");
  writeFileSync(elsewhere, JSON.stringify({ phase: "cloning" }));
  try {
    symlinkSync(elsewhere, path);
  } catch (e) {
    if (process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EPERM") return t.skip("creating a symbolic link needs a privilege on this Windows account");
    throw e;
  }
  assert.equal(readProgress(d), null, "a link is not followed");
});
