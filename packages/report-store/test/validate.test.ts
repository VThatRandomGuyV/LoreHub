/**
 * Stored-report validation (section 7.3). The generator validates its worker's report with
 * this before publishing (criterion 12); the API PR reuses it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { CommitReport, FileReport } from "@lorehub/core";
import { STORED_REPORT_SCHEMA, isRepositoryPath, validateCommitReport, validateStoredReport, type ReportKey, type StoredReport } from "../src/index.ts";

const KEY: ReportKey = { server: "0123456789abcdef", repositoryId: "a".repeat(32), revision: "b".repeat(64), processorVersion: "1" };
const BASE = "c".repeat(64);
const uassetOutput = (status: "ok" | "partial" | "unsupported" | "error", changes: unknown[] = []) =>
  ({ status, summary: ["s"], warnings: [], result: { status, changes, warnings: [], identical: false } });

function report(files: FileReport[], extra: Partial<CommitReport> = {}): CommitReport {
  return {
    schema: "lorehub.commit-report/v1",
    source: { system: "lore" },
    repository: { id: KEY.repositoryId, name: "r" },
    revision: { id: KEY.revision, number: 2, parents: [BASE], base: BASE },
    status: "partial",
    files,
    warnings: [],
    ...extra,
  };
}
const good = (): FileReport[] => [
  { path: "a.uasset", kind: "added", contentChanged: true, after: { path: "a.uasset" }, processing: { status: "skipped", code: "added" } },
  { path: "b.uasset", kind: "modified", contentChanged: true, before: { path: "b.uasset" }, after: { path: "b.uasset" },
    processing: { status: "diffed", handler: "uasset-diff", output: uassetOutput("ok", [{ op: "added", kind: "variable", name: "X", text: "Variable added: X", graph: { id: "g", name: "G" } }]) } },
  { path: "c.uasset", kind: "modified", contentChanged: true, before: { path: "c.uasset" }, after: { path: "c.uasset" },
    processing: { status: "error", code: "size_limit", handler: "uasset-diff" } },
  { path: "d.uasset", kind: "moved", previousPath: "old/d.uasset", contentChanged: false, before: { path: "old/d.uasset" }, after: { path: "d.uasset" },
    processing: { status: "skipped", code: "unchanged" } },
  { path: "e.txt", kind: "modified", contentChanged: true, before: { path: "e.txt" }, after: { path: "e.txt" }, processing: { status: "unsupported", code: "no_handler" } },
  { path: "f.uasset", kind: "modified", contentChanged: true, before: { path: "f.uasset" }, after: { path: "f.uasset" },
    processing: { status: "error", code: "handler_error", handler: "uasset-diff", output: uassetOutput("error") } },
  { path: "f.uasset", kind: "removed", contentChanged: true, before: { path: "f.uasset" }, processing: { status: "skipped", code: "removed" } },
];
const reason = (v: ReturnType<typeof validateCommitReport>) => (v.ok ? (v.malformed.length ? "malformed" : "ok") : v.reason);
const withFile = (i: number, change: (f: FileReport) => void) => {
  const files = good();
  change(files[i]);
  return report(files);
};

test("a coherent report is valid", () => {
  assert.deepEqual(validateCommitReport(report(good()), KEY), { ok: true, malformed: [] });
});

test("criterion 12: repository, revision or base that disagree with the key are refused", () => {
  assert.equal(reason(validateCommitReport(report(good(), { repository: { id: "d".repeat(32) } }), KEY)), "key_mismatch");
  assert.equal(reason(validateCommitReport(report(good(), { revision: { id: "e".repeat(64), parents: [BASE], base: BASE } }), KEY)), "key_mismatch");
  assert.equal(reason(validateCommitReport(report(good(), { revision: { id: KEY.revision, parents: [BASE], base: null } }), KEY)), "baseline_mismatch");
  assert.equal(reason(validateCommitReport(report(good(), { revision: { id: KEY.revision, parents: [BASE, BASE], base: BASE } }), KEY)), "baseline_mismatch");
  assert.equal(reason(validateCommitReport(report(good(), { revision: { id: KEY.revision, parents: ["short"], base: "short" } }), KEY)), "baseline_mismatch");
});

test("status error, or ok with an error file, is not storable", () => {
  assert.equal(reason(validateCommitReport(report([], { status: "error" }), KEY)), "status_not_storable");
  assert.equal(reason(validateCommitReport(report(good(), { status: "ok" }), KEY)), "inconsistent_entries");
  assert.equal(reason(validateCommitReport(report(good().slice(0, 2), { status: "ok" }), KEY)), "ok");
});

test("incoherent entries are inconsistent_entries", () => {
  const cases: [string, CommitReport][] = [
    ["duplicate key", report([...good(), good()[6]])],
    ["unsorted", report([good()[1], good()[0]])],
    ["added with previousPath", withFile(0, f => { f.previousPath = "x"; })],
    ["added without changed content", withFile(0, f => { f.contentChanged = false; })],
    ["moved without previousPath", withFile(3, f => { delete f.previousPath; })],
    ["moved onto itself", withFile(3, f => { f.previousPath = f.path; })],
    ["unchanged with changed content", withFile(3, f => { f.contentChanged = true; })],
    ["diffed without a handler", withFile(1, f => { delete f.processing.handler; })],
    ["diffed with a code", withFile(1, f => { f.processing.code = "added"; })],
    ["unknown code", withFile(2, f => { f.processing.code = "nope" as never; })],
    ["code of another status", withFile(2, f => { f.processing.code = "no_handler"; })],
    ["no_handler with a handler", withFile(4, f => { f.processing.handler = "uasset-diff"; })],
    ["size_limit with output", withFile(2, f => { f.processing.output = uassetOutput("ok"); })],
    ["handler_error without output", withFile(5, f => { delete f.processing.output; })],
    ["invalid path", withFile(4, f => { f.path = "../e.txt"; })],
    ["over-long path", withFile(4, f => { f.path = `z/${"x".repeat(4100)}`; })],
    ["side does not match the kind", withFile(0, f => { f.before = { path: "a.uasset" }; })],
  ];
  for (const [label, r] of cases) assert.equal(reason(validateCommitReport(r, KEY)), "inconsistent_entries", label);
});

test("malformed handler output is listed per file, not a whole-report failure", () => {
  const r = withFile(1, f => { (f.processing.output!.result as { changes: unknown[] }).changes = [{ op: "added", kind: "x", name: "n", text: "t", graph: { id: "g".repeat(129), name: "G" } }]; });
  assert.deepEqual(validateCommitReport(r, KEY), { ok: true, malformed: ["b.uasset"] });
});

test("the envelope must match the key exactly", () => {
  const envelope = (): StoredReport => ({
    schema: STORED_REPORT_SCHEMA, key: { ...KEY }, generation: "f".repeat(32),
    processor: { version: "1", handlers: ["uasset-diff"], client: "@lore-vcs/sdk 0.14.0" },
    limits: { maxHandledFiles: 500, maxFileBytes: 1, timeoutMs: 1, heapMiB: 1 }, generatedAt: 1, durationMs: 1, report: report(good()),
  });
  assert.equal(reason(validateStoredReport(envelope(), KEY)), "ok");
  assert.equal(reason(validateStoredReport({ ...envelope(), schema: "x" }, KEY)), "wrong_schema");
  assert.equal(reason(validateStoredReport({ ...envelope(), key: { ...KEY, revision: "d".repeat(64) } }, KEY)), "key_mismatch");
  assert.equal(reason(validateStoredReport({ ...envelope(), processor: { version: "2", handlers: [], client: "" } }, KEY)), "key_mismatch");
  assert.equal(reason(validateStoredReport({ ...envelope(), generation: "short" }, KEY)), "wrong_schema");
});

test("repository paths follow the browser's rule", () => {
  for (const ok of ["a", "a/b.uasset", "Content/Ünïcode ✓.txt"]) assert.equal(isRepositoryPath(ok), true, ok);
  for (const bad of ["", "/a", "a//b", "a/./b", "a/../b", "a\\b", "a\0b", "a/"]) assert.equal(isRepositoryPath(bad), false, JSON.stringify(bad));
});
