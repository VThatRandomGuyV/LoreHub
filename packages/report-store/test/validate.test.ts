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

test("F030: a status that can't be converted to text is refused, not thrown, in both modes", () => {
  for (const json of ['{"toString":null,"valueOf":null}', '{"__proto__":null}', "{}", "[]", "null", "1"]) {
    const r = report(good(), { status: JSON.parse(json) as never });
    for (const malformedOutput of ["refuse", "list"] as const) assert.equal(reason(validateCommitReport(r, KEY, { malformedOutput })), "status_not_storable", json);
  }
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

test("F092: the differ's omitted-change count is a count when present; anything else is malformed output", () => {
  const omitted = (v: unknown) => withFile(1, f => { (f.processing.output!.result as Record<string, unknown>).omittedChanges = v; });
  for (const v of [0, 1, 10_669]) assert.deepEqual(validateCommitReport(omitted(v), KEY), { ok: true, malformed: [] }, String(v));
  for (const v of [-1, 1.5, "3", null, Number.NaN, 2 ** 53]) assert.deepEqual(validateCommitReport(omitted(v), KEY), { ok: true, malformed: ["b.uasset"] }, String(v));
});

test("what was left out by kind (version 14) is bounded and adds up to the omitted count, or the output is malformed", () => {
  const kinds = (omittedByKind: unknown, omitted: object = { omittedChanges: 5 }) => withFile(1, f => { Object.assign(f.processing.output!.result as object, { omittedByKind, ...omitted }); });
  const added = { op: "added", kind: "object", class: "Light", count: 3 }, edits = { op: "changed", kind: "property", count: 2 };
  assert.deepEqual(validateCommitReport(kinds([added, edits]), KEY), { ok: true, malformed: [] });
  const bad: Array<[unknown, object?]> = [
    [[added]], [[added, { ...edits, count: 0 }], { omittedChanges: 3 }], [[added, { ...edits, count: "2" }]], [[{ ...added, class: 7 }, edits]], [[{ ...added, class: "L".repeat(201) }, edits]], ["x"],
    [[added, edits], {}], [Array(51).fill({ ...edits, count: 1 }), { omittedChanges: 51 }],
  ];
  for (const [value, omitted] of bad) assert.deepEqual(validateCommitReport(kinds(value, omitted), KEY), { ok: true, malformed: ["b.uasset"] }, JSON.stringify([value, omitted]).slice(0, 80));
});

test("status ok with malformed output: refused by default (the generator), only listed for a reader", () => {
  const files = good().slice(0, 2);
  files[1].processing.output!.summary = "x" as never;
  const r = report(files, { status: "ok" });
  assert.equal(reason(validateCommitReport(r, KEY)), "inconsistent_entries");
  assert.equal(reason(validateCommitReport(r, KEY, { malformedOutput: "refuse" })), "inconsistent_entries");
  assert.deepEqual(validateCommitReport(r, KEY, { malformedOutput: "list" }), { ok: true, malformed: ["b.uasset"] });
  // Nothing else is relaxed: an error file, or a partial comparison, still needs status partial.
  assert.equal(reason(validateCommitReport(report(good(), { status: "ok" }), KEY, { malformedOutput: "list" })), "inconsistent_entries");
  const partial = good().slice(0, 2);
  partial[1].processing.output = uassetOutput("partial");
  assert.equal(reason(validateCommitReport(report(partial, { status: "ok" }), KEY, { malformedOutput: "list" })), "inconsistent_entries");
});

test("F028: source, repository and revision metadata of the wrong shape is wrong_schema", () => {
  const base = () => report(good());
  const cases: [string, unknown][] = [
    ...[undefined, null, "lore", [], {}, { system: "" }, { system: 1 }, { system: null },
      { system: "lore", client: 1 }, { system: "lore", client: null }, { system: "lore", access: {} }, { system: "lore", access: ["x"] },
    ].map((source): [string, unknown] => [`source ${JSON.stringify(source)}`, { ...base(), source }]),
    ...[{ name: 1 }, { name: null }, { name: {} }, { defaultBranch: 1 }, { defaultBranch: null }, { defaultBranch: ["main"] },
    ].map((extra): [string, unknown] => [`repository ${JSON.stringify(extra)}`, { ...base(), repository: { ...base().repository, ...extra } }]),
    ...["2", null, -1, 1.5, Number.NaN, 2 ** 53, {}, []
    ].map((number): [string, unknown] => [`revision.number ${String(number)}`, { ...base(), revision: { ...base().revision, number } }]),
  ];
  for (const [label, value] of cases) assert.equal(reason(validateCommitReport(value, KEY)), "wrong_schema", label);
});

test("F028: optional metadata may be missing, and unknown fields are ignored", () => {
  assert.equal(reason(validateCommitReport(report(good(), {
    source: { system: "lore", client: "c", access: "a", other: 1 },
    repository: { id: KEY.repositoryId, name: "n", defaultBranch: "main", other: 1 },
    revision: { id: KEY.revision, number: 0, parents: [BASE], base: BASE, requested: "x" },
  }), KEY)), "ok");
  assert.equal(reason(validateCommitReport(report(good(), { repository: { id: KEY.repositoryId }, revision: { id: KEY.revision, parents: [], base: null } }), KEY)), "ok");
});

test("F028: a uasset result whose status or consumed fields disagree is malformed for that file only", () => {
  const result = (change: (r: Record<string, unknown>) => void, i = 1) =>
    withFile(i, f => change(f.processing.output!.result as Record<string, unknown>));
  const cases: [string, CommitReport, string][] = [
    ["ok output, partial result", result(r => { r.status = "partial"; }), "b.uasset"],
    ["ok output, error result", result(r => { r.status = "error"; }), "b.uasset"],
    ["ok output, unknown result status", result(r => { r.status = "fine"; }), "b.uasset"],
    ["no result status", result(r => { delete r.status; }), "b.uasset"],
    ["error output, ok result", result(r => { r.status = "ok"; }, 5), "f.uasset"],
    ["before is not an object", result(r => { r.before = "x"; }), "b.uasset"],
    ["after.class is not a string", result(r => { r.after = { class: 7 }; }), "b.uasset"],
    ["identical is not a boolean", result(r => { r.identical = "no"; }), "b.uasset"],
    ["result is null", withFile(1, f => { f.processing.output!.result = null; }), "b.uasset"],
    ["unsupported output, ok result", withFile(4, f => {
      f.processing = { status: "unsupported", code: "handler_unsupported", handler: "uasset-diff", output: { ...uassetOutput("unsupported"), result: uassetOutput("ok").result } };
    }), "e.txt"],
    ["partial output, ok result", withFile(1, f => { f.processing.output!.status = "partial"; }), "b.uasset"],
  ];
  for (const [label, r, path] of cases) assert.deepEqual(validateCommitReport(r, KEY), { ok: true, malformed: [path] }, label);
  const sides = result(r => { r.before = null; r.after = { class: "Blueprint", path: "/Game/B", engine: "5.5" }; });
  assert.deepEqual(validateCommitReport(sides, KEY), { ok: true, malformed: [] });
});

test("engine-neutral contract: godot-diff and unity-diff results are checked for the shared fields, other handlers are not", () => {
  // Synthetic results in the shared shape (engine-support-proposal.md section 3); the change
  // elements are engine-specific and only counted.
  const neutral = (status: "ok" | "partial" | "unsupported" | "error", changes: unknown[], summary: string[], extra: Record<string, unknown> = {}) =>
    ({ status, summary, warnings: [], result: { changes, identical: false, before: { class: "Node3D" }, after: { class: "Node3D" }, ...extra } });
  const withOutput = (handler: string, output: unknown) => withFile(1, f => {
    f.processing = { status: output && (output as { status: string }).status === "unsupported" ? "unsupported" : "diffed", handler, output: output as never };
    if (f.processing.status === "unsupported") f.processing.code = "handler_unsupported";
  });
  const change = { type: "property_changed", node: "Player", property: "speed" };
  for (const handler of ["godot-diff", "unity-diff"]) {
    const valid: [string, unknown][] = [
      ["one change, one line", neutral("ok", [change], ["Player: speed changed"])],
      ["a note after the change lines", neutral("partial", [change], ["Player: speed changed", "Partial comparison"])],
      ["no changes, identical", neutral("ok", [], [], { identical: true })],
      ["no sides", neutral("ok", [change], ["l"], { before: null, after: undefined })],
      ["unsupported, identical not said", neutral("unsupported", [], ["Unsupported"], { identical: undefined })],
      ["changes not stored, counted (F125)", neutral("partial", [change], ["l", "Partial comparison"], { omittedChanges: 5 })],
    ];
    for (const [label, output] of valid) assert.deepEqual(validateCommitReport(withOutput(handler, output), KEY), { ok: true, malformed: [] }, `${handler}: ${label}`);
    const malformed: [string, unknown][] = [
      ["no result", { status: "ok", summary: [], warnings: [] }],
      ["changes is not a list", neutral("ok", {} as never, [])],
      ["a change is not an object", neutral("ok", ["Player: speed changed"], ["Player: speed changed"])],
      ["more changes than summary lines", neutral("ok", [change, change], ["one line"])],
      ["identical not said for a comparison", neutral("ok", [change], ["l"], { identical: undefined })],
      ["identical is not a boolean", neutral("ok", [change], ["l"], { identical: "no" })],
      ["class is not a string", neutral("ok", [change], ["l"], { after: { class: 3 } })],
      ["changes without a comparison", neutral("unsupported", [change], ["l"])],
      ["omittedChanges is not a count", neutral("partial", [change], ["l"], { omittedChanges: -1 })],
      ["omittedChanges is not an integer", neutral("partial", [change], ["l"], { omittedChanges: "5" })],
    ];
    for (const [label, output] of malformed) assert.deepEqual(validateCommitReport(withOutput(handler, output), KEY), { ok: true, malformed: ["b.uasset"] }, `${handler}: ${label}`);
    // The generator's default refuses a report whose status is ok with such a file.
    const ok = report(withOutput(handler, malformed[3]![1]).files.slice(0, 2), { status: "ok" });
    assert.equal(reason(validateCommitReport(ok, KEY)), "inconsistent_entries", handler);
  }
  // An id that is not allow-listed: its result is never read, so never checked.
  assert.deepEqual(validateCommitReport(withOutput("other", { status: "ok", summary: ["s"], warnings: [], result: "anything" }), KEY), { ok: true, malformed: [] });
});

test("an input pin's connection change (version 14) is a default on one side and bounded, typed sources on the other; a link's source is typed", () => {
  const source = { node: "N2", nodeName: "Get Limit", pin: "Limit", only: true };
  const linked = { links: 1, from: [source], default: "0.0" };
  const pinEvent = (over: Record<string, unknown>) => validateCommitReport(withFile(1, f => {
    (f.processing.output!.result as { changes: unknown[] }).changes = [{ op: "changed", kind: "pin", name: "Max", text: "t", graph: { id: "g", name: "G" }, ...over }];
  }), KEY);
  const good = [
    { field: "value", before: "10", after: linked }, { field: "value", before: linked, after: "" },
    { field: "value", before: "10", after: { links: 7, from: [source, source, source, { ...source, only: undefined, reroutes: 2 }], default: "" } },
    { field: "value", before: "10", after: { links: 1, from: [], default: "" } },
    { field: "default", before: "1", after: "2", unused: true }, { field: "default", before: "1", after: "2" },
  ];
  for (const e of good) assert.deepEqual(pinEvent(e), { ok: true, malformed: [] }, JSON.stringify(e));
  const bad = [
    { field: "value", before: "10", after: "0" }, { field: "value", before: linked, after: linked }, { field: "value", before: "10" },
    { field: "value", before: "10", after: { ...linked, from: Array(5).fill(source) } }, { field: "value", before: "10", after: { ...linked, links: -1 } },
    { field: "value", before: "10", after: { ...linked, from: [{ ...source, nodeName: 5 }] } }, { field: "value", before: "10", after: { links: 1, from: [source] } },
    { field: "default", before: "1", after: "2", unused: "yes" },
  ];
  for (const e of bad) assert.deepEqual(pinEvent(e), { ok: true, malformed: ["b.uasset"] }, JSON.stringify(e));
  const link = (over: object) => pinEvent({ op: "rewired", kind: "link", ...over });
  for (const e of [{}, { source: { ...source, reroutes: 2 } }, { source, sourceBefore: source }]) assert.deepEqual(link(e), { ok: true, malformed: [] }, JSON.stringify(e));
  for (const e of [{ source: "Get Limit" }, { sourceBefore: { ...source, reroutes: -1 } }]) assert.deepEqual(link(e), { ok: true, malformed: ["b.uasset"] }, JSON.stringify(e));
});

test("a Widget Blueprint's compiled copy (version 14): a count that adds up, and marks that are only true", () => {
  const stored = (event: Record<string, unknown>) => validateCommitReport(withFile(1, f => {
    (f.processing.output!.result as { changes: unknown[] }).changes = [{ op: "changed", name: "Compiled copy", text: "t", ...event }];
  }), KEY);
  for (const e of [{ kind: "compiled", same: 3, of: 3 }, { kind: "compiled", same: 1, of: 3 }, { kind: "widget", compiled: true }, { kind: "widget", compiled: true, differs: true }, { kind: "widget" }, { kind: "widget", previous: null }, { kind: "widget", previous: "Title" }]) {
    assert.deepEqual(stored(e), { ok: true, malformed: [] }, JSON.stringify(e));
  }
  for (const e of [{ kind: "compiled" }, { kind: "compiled", same: 4, of: 3 }, { kind: "compiled", same: 0, of: 3 }, { kind: "compiled", same: "3", of: 3 }, { kind: "widget", compiled: false }, { kind: "widget", compiled: true, differs: "x" }, { kind: "widget", previous: 3 }]) {
    assert.deepEqual(stored(e), { ok: true, malformed: ["b.uasset"] }, JSON.stringify(e));
  }
});

test("F107: godot-diff and unity-diff results that say identical bytes and list changes are malformed; uasset-diff is unchanged", () => {
  const change = { type: "property_changed", node: "Player", property: "speed" };
  const contradictory = (status: "ok" | "partial") =>
    ({ status, summary: ["Player: speed changed", "a note"], warnings: [], result: { changes: [change], identical: true } });
  const withOutput = (handler: string, output: unknown) => withFile(1, f => { f.processing = { status: "diffed", handler, output: output as never }; });
  for (const handler of ["godot-diff", "unity-diff"]) {
    for (const status of ["ok", "partial"] as const) {
      const label = `${handler} ${status}`;
      // Listed as malformed: the producer refuses to publish any report with a malformed file (produce.ts).
      assert.deepEqual(validateCommitReport(withOutput(handler, contradictory(status)), KEY), { ok: true, malformed: ["b.uasset"] }, label);
    }
    // And the default "refuse" mode refuses a report of status ok with one (an ok output, so
    // nothing but the contradiction makes the file a problem).
    const ok = report(withOutput(handler, contradictory("ok")).files.slice(0, 2), { status: "ok" });
    assert.equal(reason(validateCommitReport(ok, KEY)), "inconsistent_entries", handler);
    assert.equal(reason(validateCommitReport(report(withOutput(handler, { ...contradictory("ok"), result: { changes: [change], identical: false } }).files.slice(0, 2), { status: "ok" }), KEY)), "ok", `${handler}: without the contradiction`);
  }
  // The legacy Unreal rules are kept exactly: identical with changes was, and stays, accepted there.
  const unreal = withFile(1, f => { (f.processing.output!.result as Record<string, unknown>).identical = true; });
  assert.deepEqual(validateCommitReport(unreal, KEY), { ok: true, malformed: [] });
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
