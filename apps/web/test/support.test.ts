// How far a file's changes are supported (lib/support.ts): from typed evidence only, and never words
// that could be read as "nothing changed" when something may be missing.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Limitation, ProjectedRecord, ReportFile, SemanticDiff } from "@lorehub/api-types";
import { incompleteReasons, reconcile } from "../src/lib/report.ts";
import { SUPPORT, supportOf } from "../src/lib/support.ts";
import { available, changeOf, coded, diffed, event, report } from "./report-data.ts";

const lim = (...codes: Limitation["code"][]): Limitation[] => codes.map(code => ({ code, count: 1 }));
const bytes = (n: number) => ({ type: "bytes" as const, text: JSON.stringify({ bytes: n, hash: "f00" }), exact: true as const });
const native: ProjectedRecord = { op: "changed", kind: "property", section: [{ id: "object:T", label: "T" }], field: ["$native"], before: bytes(10), after: bytes(12) };
const rows: ProjectedRecord = { op: "changed", kind: "property", section: [{ id: "object:T", label: "T" }], field: ["RowCount"], before: { type: "int", text: "1", exact: true }, after: { type: "int", text: "2", exact: true } };

/** An Unreal data table's file with one change per record. */
const table = (records: ProjectedRecord[], s: Partial<SemanticDiff> = {}): ReportFile => diffed("Content/DT.uasset", {
  status: "partial", assetClass: "DataTable", limitations: lim("opaque_data_changed"),
  events: records.map((_, i) => event(i, { op: "changed", kind: "property", name: "T", text: `Property changed ${i}` })),
  records: { state: "stored", shown: records.length, items: records }, ...s,
});

test("a file LoreHub does not read is not supported; one compared in full, or generically, has nothing to say", () => {
  assert.equal(supportOf(coded("a.mat", "handler_unsupported")), "none");
  assert.equal(supportOf(diffed("a", { events: [event(1)] })), null);
  assert.equal(supportOf(diffed("a", { status: "partial", events: [event(1)], limitations: lim("unverified_class") })), null, "compared generically: nothing is known to be missing");
  // Not compared for another reason: that has its own words (report.ts outcome).
  for (const code of ["no_handler", "size_limit", "handler_error", "added", "unchanged"] as const) assert.equal(supportOf(coded("a", code)), null, code);
});

test("some of the changes, none of them, or more than are kept", () => {
  assert.equal(supportOf(table([rows, native])), "partly");
  assert.equal(supportOf(table([native, native])), "none", "every change found is in data LoreHub can't read");
  assert.equal(supportOf(table([], { limitations: lim("undecoded_properties") })), "none", "parts were left out, and no change is known");
  // What was not sent could be readable, so it is never "none".
  assert.equal(supportOf(table([native], { eventCount: 2, eventsShown: 1 })), "partly");
  assert.equal(supportOf(table([native], { records: { state: "not_stored", shown: 0, items: [] } as unknown as NonNullable<SemanticDiff["records"]> })), "partly");
  // Too many changes is not the same as unsupported ones; both together are "partly".
  assert.equal(supportOf(table([rows], { limitations: lim("changes_truncated"), eventsNotStored: 5 })), "cut");
  assert.equal(supportOf(table([rows], { limitations: lim("changes_truncated", "unverified_class"), eventsNotStored: 5 })), "cut");
  assert.equal(supportOf(table([rows], { limitations: lim("changes_truncated", "opaque_data_changed"), eventsNotStored: 5 })), "partly");
  assert.equal(supportOf(diffed("a", { events: [event(1)], eventsNotStored: 5 })), "cut");
  // An older report without reasons: parts are missing, more is not known.
  assert.equal(supportOf(diffed("a", { status: "partial", events: [event(1)] })), "partly");
});

test("the plain words never say that nothing changed", () => {
  for (const { label, line } of Object.values(SUPPORT)) assert.doesNotMatch(`${label} ${line}`, /no changes|unchanged|identical|nothing/i);
});

test("the revision's reasons name each kind of gap with its files", () => {
  const files = [
    table([rows, native]), { ...table([native], { limitations: lim("opaque_data_changed", "undecoded_properties", "unverified_class") }), path: "Content/DT2.uasset" },
    diffed("Content/E.uasset", { status: "partial", events: [event(1)] }), diffed("Content/F.uasset", { events: [event(1)] }),
  ];
  const detail = { revision: "1".repeat(64), number: 2, parents: ["2".repeat(64)], message: "m", timestamp: null, author: null, repositoryId: "a".repeat(32), base: "2".repeat(64), changes: files.map(changeOf), warnings: [], incomplete: false };
  const r = reconcile(detail, available(detail.repositoryId, detail.revision, report(detail.base, files)));
  assert.ok(r.state === "available");
  assert.deepEqual(incompleteReasons(r, detail), [
    "2 files: some data that LoreHub can't read changed", "1 file: some properties could not be decoded", "1 file: the report does not say which parts were left out",
  ]);
});
