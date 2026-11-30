import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCommitReport, errorReport, type FileChange, type FileHandler, type RevisionChanges } from "../src/index.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const version = (path: string, content: string | Error) => ({
  path,
  contentId: `id:${path}`,
  read: async () => {
    if (content instanceof Error) throw content;
    return bytes(content);
  },
});
const input = (changes: FileChange[], extra: Partial<RevisionChanges> = {}): RevisionChanges => ({
  source: { system: "test" },
  repository: { name: "repo" },
  revision: { id: "r2", parents: ["r1"], base: "r1" },
  changes,
  warnings: [],
  ...extra,
});
/** Accepts *.txt; reports how many characters changed, or "error" for content "bad". */
const textHandler: FileHandler = {
  id: "text",
  accepts: p => p.endsWith(".txt"),
  diff: (a, b) => {
    const [x, y] = [new TextDecoder().decode(a), new TextDecoder().decode(b)];
    if (y === "bad") return { status: "error", summary: ["Error: bad content"], warnings: [], result: null };
    if (y === "unknown") return { status: "unsupported", summary: ["Unsupported content"], warnings: [], result: null };
    if (y === "half") return { status: "partial", summary: ["Partial"], warnings: ["left something out"], result: null };
    return { status: "ok", summary: [`${x} → ${y}`], warnings: [], result: { x, y } };
  },
};

test("each change gets one processing status, and the report status follows from them", async () => {
  const r = await buildCommitReport(input([
    { path: "b.txt", kind: "modified", contentChanged: true, before: version("b.txt", "one"), after: version("b.txt", "two") },
    { path: "a.txt", kind: "added", contentChanged: true, after: version("a.txt", "new") },
    { path: "c.txt", kind: "removed", contentChanged: true, before: version("c.txt", "old") },
    { path: "d.txt", previousPath: "old/d.txt", kind: "moved", contentChanged: false, before: version("old/d.txt", "x"), after: version("d.txt", "x") },
    { path: "e.bin", kind: "modified", contentChanged: true, before: version("e.bin", "1"), after: version("e.bin", "2") },
    { path: "f.txt", kind: "modified", contentChanged: true, before: version("f.txt", "1"), after: version("f.txt", "unknown") },
  ]), [textHandler]);
  assert.equal(r.schema, "lorehub.commit-report/v1");
  assert.equal(r.status, "ok");
  assert.deepEqual(r.files.map(f => [f.path, f.kind, f.processing.status, f.processing.reason ?? f.processing.output?.summary[0]]), [
    ["a.txt", "added", "skipped", "added: no previous version to compare"],
    ["b.txt", "modified", "diffed", "one → two"],
    ["c.txt", "removed", "skipped", "removed: no current version to compare"],
    ["d.txt", "moved", "skipped", "content unchanged"],
    ["e.bin", "modified", "unsupported", "no handler for this file type"],
    ["f.txt", "modified", "unsupported", "Unsupported content"],
  ]);
  assert.deepEqual(r.files[3].before, { path: "old/d.txt", contentId: "id:old/d.txt" });
  assert.equal(r.files[3].previousPath, "old/d.txt");
});

test("a read failure, a handler error, a thrown handler or a partial handler result makes the report partial", async () => {
  const thrower: FileHandler = { id: "boom", accepts: p => p.endsWith(".boom"), diff: () => { throw new Error("kaput"); } };
  const r = await buildCommitReport(input([
    { path: "a.txt", kind: "modified", contentChanged: true, before: version("a.txt", new Error("offline")), after: version("a.txt", "x") },
    { path: "b.txt", kind: "modified", contentChanged: true, before: version("b.txt", "x"), after: version("b.txt", "bad") },
    { path: "c.boom", kind: "modified", contentChanged: true, before: version("c.boom", "x"), after: version("c.boom", "y") },
    { path: "d.txt", kind: "modified", contentChanged: true, before: version("d.txt", "x"), after: version("d.txt", "half") },
  ]), [textHandler, thrower]);
  assert.equal(r.status, "partial");
  assert.deepEqual(r.files.map(f => [f.processing.status, f.processing.handler, f.processing.reason]), [
    ["error", "text", "could not read the previous version: offline"],
    ["error", "text", "Error: bad content"],
    ["error", "boom", "handler failed: kaput"],
    ["diffed", "text", undefined],
  ]);
});

test("a source that could not account for every entry makes the report partial, even with no files", async () => {
  const r = await buildCommitReport(input([], { incomplete: true, warnings: ["x: unknown action"] }), [textHandler]);
  assert.equal(r.status, "partial");
  assert.deepEqual(r.warnings, ["x: unknown action"]);
});

test("content is read only for files a handler takes", async () => {
  let reads = 0;
  const counted = (path: string) => ({ path, read: async () => { reads++; return bytes("x"); } });
  await buildCommitReport(input([
    { path: "a.bin", kind: "modified", contentChanged: true, before: counted("a.bin"), after: counted("a.bin") },
    { path: "b.txt", kind: "added", contentChanged: true, after: counted("b.txt") },
    { path: "c.txt", kind: "modified", contentChanged: false, before: counted("c.txt"), after: counted("c.txt") },
  ]), [textHandler]);
  assert.equal(reads, 0);
});

test("an error report has no files and says why", () => {
  const r = errorReport({ system: "lore" }, "main@99", new Error("revision not found"));
  assert.deepEqual([r.status, r.files, r.error, r.revision.id], ["error", [], "revision not found", "main@99"]);
});
