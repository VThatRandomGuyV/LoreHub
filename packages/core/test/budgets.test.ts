/**
 * Processing budgets and outcome codes (SD-11; docs/design/semantic-diff-integration.md,
 * sections 5.4 and 5.5; acceptance criterion 4). Budgets must stop content from being read,
 * not reject content after it was read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCommitReport, ContentTooLargeError, PROCESSING_CODES,
  type FileChange, type FileHandler, type FileVersion, type ReadOptions, type RevisionChanges,
} from "../src/index.ts";

const bytes = (s: string) => new TextEncoder().encode(s);

type Size = number | (() => Promise<number>) | "none";

/** A version that counts reads and size queries. `size` "none": the source gives no size. */
function counted(path: string, content: string, size: Size = content.length) {
  const calls = { reads: 0, sizes: 0, readOptions: [] as (ReadOptions | undefined)[] };
  const version: FileVersion = {
    path,
    read: async (options?: ReadOptions) => {
      calls.reads++;
      calls.readOptions.push(options);
      return bytes(content);
    },
    ...(size !== "none" && {
      size: async () => {
        calls.sizes++;
        return typeof size === "function" ? size() : size;
      },
    }),
  };
  return { version, calls };
}

const modified = (path: string, before: FileVersion, after: FileVersion): FileChange =>
  ({ path, kind: "modified", contentChanged: true, before, after });
const input = (changes: FileChange[]): RevisionChanges => ({
  source: { system: "test" }, repository: {}, revision: { id: "r2", parents: ["r1"], base: "r1" }, changes, warnings: [],
});
const text: FileHandler = {
  id: "text",
  accepts: p => p.endsWith(".txt"),
  diff: (a, b) => ({ status: "ok", summary: [`${a.length} → ${b.length}`], warnings: [], result: null }),
};
const outcome = (r: Awaited<ReturnType<typeof buildCommitReport>>) =>
  r.files.map(f => [f.path, f.processing.status, f.processing.code ?? null]);

test("criterion 4: with maxHandledFiles 1, the second handled file is file_limit and neither side is read", async () => {
  const a = [counted("a.txt", "1"), counted("a.txt", "2")];
  const b = [counted("b.txt", "1"), counted("b.txt", "2")];
  const skippedFiles: FileChange[] = [
    { path: "0-added.txt", kind: "added", contentChanged: true, after: counted("0-added.txt", "x").version },
    { path: "c.bin", kind: "modified", contentChanged: true, before: counted("c.bin", "1").version, after: counted("c.bin", "2").version },
  ];
  const r = await buildCommitReport(input([
    modified("b.txt", b[0].version, b[1].version),
    modified("a.txt", a[0].version, a[1].version),
    ...skippedFiles,
  ]), [text], { maxHandledFiles: 1 });
  // Path order decides which file gets the budget; skipped and unsupported files don't use it.
  assert.deepEqual(outcome(r), [
    ["0-added.txt", "skipped", "added"],
    ["a.txt", "diffed", null],
    ["b.txt", "error", "file_limit"],
    ["c.bin", "unsupported", "no_handler"],
  ]);
  assert.equal(r.status, "partial");
  assert.deepEqual(b.map(s => s.calls.reads + s.calls.sizes), [0, 0], "nothing about b.txt is read");
  assert.deepEqual(a.map(s => s.calls.reads), [1, 1]);
  assert.equal(r.files[2].processing.handler, "text");
});

test("criterion 4: maxHandledFiles 0 compares nothing", async () => {
  const s = [counted("a.txt", "1"), counted("a.txt", "2")];
  const r = await buildCommitReport(input([modified("a.txt", s[0].version, s[1].version)]), [text], { maxHandledFiles: 0 });
  assert.deepEqual(outcome(r), [["a.txt", "error", "file_limit"]]);
  assert.equal(s[0].calls.reads + s[1].calls.reads, 0);
});

test("criterion 4: a side over maxFileBytes by its size() is size_limit and read() is never called", async () => {
  for (const [beforeSize, afterSize] of [[11, 5], [5, 11]]) {
    const before = counted("a.txt", "1", beforeSize), after = counted("a.txt", "2", afterSize);
    const r = await buildCommitReport(input([modified("a.txt", before.version, after.version)]), [text], { maxFileBytes: 10 });
    assert.deepEqual(outcome(r), [["a.txt", "error", "size_limit"]]);
    assert.equal(before.calls.reads + after.calls.reads, 0);
    assert.match(r.files[0].processing.reason!, /11 bytes, more than the limit of 10/);
  }
});

test("a side exactly at maxFileBytes is read, and read() gets the limit", async () => {
  const before = counted("a.txt", "0123456789", 10), after = counted("a.txt", "x", 1);
  const r = await buildCommitReport(input([modified("a.txt", before.version, after.version)]), [text], { maxFileBytes: 10 });
  assert.deepEqual(outcome(r), [["a.txt", "diffed", null]]);
  assert.deepEqual(before.calls.readOptions, [{ maxBytes: 10 }]);
});

test("missing, failing or invalid size metadata is size_unknown and nothing is read", async () => {
  const cases: [string, Size][] = [
    ["no size()", "none"],
    ["size() rejects", () => Promise.reject(new Error("tree unavailable"))],
    ["negative", -1],
    ["fraction", 1.5],
    ["NaN", Number.NaN],
    ["not a number", (() => Promise.resolve("12" as unknown as number))],
  ];
  for (const [label, size] of cases) {
    const before = counted("a.txt", "1", size), after = counted("a.txt", "2");
    const r = await buildCommitReport(input([modified("a.txt", before.version, after.version)]), [text], { maxFileBytes: 10 });
    assert.deepEqual(outcome(r), [["a.txt", "error", "size_unknown"]], label);
    assert.equal(before.calls.reads + after.calls.reads, 0, label);
  }
});

test("without maxFileBytes, size() is never asked and read() gets no options (behaviour as before budgets)", async () => {
  const before = counted("a.txt", "1", 999), after = counted("a.txt", "2", 999);
  const r = await buildCommitReport(input([modified("a.txt", before.version, after.version)]), [text]);
  assert.deepEqual(outcome(r), [["a.txt", "diffed", null]]);
  assert.equal(before.calls.sizes + after.calls.sizes, 0);
  assert.deepEqual(before.calls.readOptions, [undefined]);
});

test("a source's ContentTooLargeError from read() is size_limit; content longer than the limit is size_limit too", async () => {
  const thrower: FileVersion = { path: "a.txt", size: async () => 1, read: async () => { throw new ContentTooLargeError(50, 10); } };
  const liar: FileVersion = { path: "b.txt", size: async () => 1, read: async () => bytes("x".repeat(50)) };
  const ok = (p: string) => counted(p, "1").version;
  const r = await buildCommitReport(input([modified("a.txt", thrower, ok("a.txt")), modified("b.txt", ok("b.txt"), liar)]), [text], { maxFileBytes: 10 });
  assert.deepEqual(outcome(r), [["a.txt", "error", "size_limit"], ["b.txt", "error", "size_limit"]]);
  assert.match(r.files[0].processing.reason!, /previous version is 50 bytes/);
  assert.match(r.files[1].processing.reason!, /current version is 50 bytes/);
});

test("every outcome other than diffed carries a code that matches its status", async () => {
  const v = (p: string, c: string | Error) => ({ path: p, size: async () => 1, read: async () => { if (c instanceof Error) throw c; return bytes(c); } });
  const handlers: FileHandler[] = [
    { id: "boom", accepts: p => p.endsWith(".boom"), diff: () => { throw new Error("kaput"); } },
    { id: "err", accepts: p => p.endsWith(".err"), diff: () => ({ status: "error", summary: ["Error: bad"], warnings: [], result: null }) },
    { id: "uns", accepts: p => p.endsWith(".uns"), diff: () => ({ status: "unsupported", summary: ["Unsupported"], warnings: [], result: null }) },
    text,
  ];
  const r = await buildCommitReport(input([
    { path: "a.txt", kind: "added", contentChanged: true, after: v("a.txt", "x") },
    { path: "b.txt", kind: "removed", contentChanged: true, before: v("b.txt", "x") },
    { path: "c.txt", kind: "moved", previousPath: "old.txt", contentChanged: false, before: v("old.txt", "x"), after: v("c.txt", "x") },
    { path: "d.bin", kind: "modified", contentChanged: true, before: v("d.bin", "x"), after: v("d.bin", "y") },
    { path: "e.uns", kind: "modified", contentChanged: true, before: v("e.uns", "x"), after: v("e.uns", "y") },
    { path: "f.txt", kind: "modified", contentChanged: true, after: v("f.txt", "y") },
    { path: "g.txt", kind: "modified", contentChanged: true, before: v("g.txt", new Error("offline")), after: v("g.txt", "y") },
    { path: "h.boom", kind: "modified", contentChanged: true, before: v("h.boom", "x"), after: v("h.boom", "y") },
    { path: "i.err", kind: "modified", contentChanged: true, before: v("i.err", "x"), after: v("i.err", "y") },
    { path: "j.txt", kind: "modified", contentChanged: true, before: v("j.txt", "x"), after: v("j.txt", "y") },
  ]), handlers, { maxFileBytes: 10, maxHandledFiles: 100 });
  assert.deepEqual(outcome(r), [
    ["a.txt", "skipped", "added"],
    ["b.txt", "skipped", "removed"],
    ["c.txt", "skipped", "unchanged"],
    ["d.bin", "unsupported", "no_handler"],
    ["e.uns", "unsupported", "handler_unsupported"],
    ["f.txt", "error", "no_content"],
    ["g.txt", "error", "read_failed"],
    ["h.boom", "error", "handler_threw"],
    ["i.err", "error", "handler_error"],
    ["j.txt", "diffed", null],
  ]);
  for (const f of r.files) {
    if (f.processing.code) assert.equal(PROCESSING_CODES[f.processing.code], f.processing.status, f.path);
  }
});

test("budgets must be non-negative integers", async () => {
  for (const bad of [{ maxHandledFiles: -1 }, { maxFileBytes: 1.5 }, { maxFileBytes: Number.NaN }]) {
    await assert.rejects(buildCommitReport(input([]), [text], bad), RangeError);
  }
});

test("onProgress (stage 5): 0 of n before the first file, then once per processed file; a throw changes nothing", async () => {
  const files = ["c.txt", "a.txt", "b.bin"].map(p => modified(p, counted(p, "1").version, counted(p, "2").version));
  const seen: Array<[number, number]> = [];
  const order: string[] = [];
  const handler: FileHandler = { ...text, diff: (a, b, path) => { order.push(`diff ${path}`); return text.diff(a, b, path); } };
  const r = await buildCommitReport(input(files), [handler], { onProgress: p => { seen.push([p.filesDone, p.filesTotal]); order.push(`progress ${p.filesDone}`); } });
  assert.deepEqual(seen, [[0, 3], [1, 3], [2, 3], [3, 3]]);
  // Each count is reported after its file, in the report's path order.
  assert.deepEqual(order, ["progress 0", "diff a.txt", "progress 1", "progress 2", "diff c.txt", "progress 3"]);

  const throwing = await buildCommitReport(input(files), [text], { onProgress: () => { throw new Error("sink failed"); } });
  assert.deepEqual(outcome(throwing), outcome(r));
  const none = await buildCommitReport(input([]), [text], { onProgress: p => { seen.push([p.filesDone, p.filesTotal]); } });
  assert.equal(none.files.length, 0);
  assert.deepEqual(seen.at(-1), [0, 0]);
  await assert.rejects(buildCommitReport(input(files), [text], { onProgress: 1 as never }), TypeError);
});

test("PD-10: maxDownloadBytes stops reading a file whose sides don't fit, and later files that fit are still compared", async () => {
  const a = [counted("a.txt", "aaaa"), counted("a.txt", "aaaa")]; // 8 bytes
  const b = [counted("b.txt", "bbbbbbbb"), counted("b.txt", "bbbbbbbb")]; // 16 bytes: over what is left
  const c = [counted("c.txt", "c"), counted("c.txt", "cc")]; // 3 bytes: fits
  const r = await buildCommitReport(input([
    modified("c.txt", c[0].version, c[1].version),
    modified("b.txt", b[0].version, b[1].version),
    modified("a.txt", a[0].version, a[1].version),
  ]), [text], { maxDownloadBytes: 12 });
  assert.deepEqual(outcome(r), [["a.txt", "diffed", null], ["b.txt", "error", "download_limit"], ["c.txt", "diffed", null]]);
  assert.equal(b[0].calls.reads + b[1].calls.reads, 0);
  assert.equal(r.status, "partial");
  assert.equal(PROCESSING_CODES.download_limit, "error");
  const unknown = counted("d.txt", "d", "none");
  const r2 = await buildCommitReport(input([modified("d.txt", unknown.version, counted("d.txt", "d").version)]), [text], { maxDownloadBytes: 12 });
  assert.deepEqual(outcome(r2), [["d.txt", "error", "size_unknown"]]);
  await assert.rejects(buildCommitReport(input([]), [text], { maxDownloadBytes: -1 }), RangeError);
});
