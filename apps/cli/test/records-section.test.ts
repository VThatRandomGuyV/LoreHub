/**
 * Limitations and change records at the producer boundary (docs/design/replay-findings-bulk-plan.md,
 * section 7.1, "Producer and publisher"): E0 keeps validated limitations, records are attached
 * last (E2) within their budget, a failed file or check leaves E1 standing, and the worker's text
 * drops records before views. Real handler output from the engine fixtures.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildCommitReport, type CommitReport, type FileChange, type FileHandler, type HandlerOutput } from "@lorehub/core";
import { godotHandler } from "@lorehub/godot-diff";
import { unityHandler } from "@lorehub/unity-diff";
import { PROCESSOR_VERSION, RECORD_LIMITS, STORED_REPORT_SCHEMA, validateRecords, validateStoredReport, type ReportKey, type StoredReport } from "@lorehub/report-store";
import { serverKey } from "@lorehub/lore-client/server-url";
import { attachRecords, recordsBudget } from "../src/report/records-section.ts";
import { storedCommitReport } from "../src/report/sanitize.ts";
import { boundedViewHandlers, noRecordOmissions, recordOmissionsLine, workerReportText } from "../src/report/worker-views.ts";

const KEY: ReportKey = { server: serverKey("lore://127.0.0.1:41337"), repositoryId: "a".repeat(32), revision: "b".repeat(64), processorVersion: PROCESSOR_VERSION };
const BASE = "c".repeat(64);
const M = 16 << 20;
const godot = (name: string) => readFileSync(fileURLToPath(new URL(`../../../packages/godot-diff/test/fixtures/${name}`, import.meta.url)));
const unity = (step: string, file: string) => readFileSync(fileURLToPath(new URL(`../../../packages/unity-diff/test/fixtures/unity-6000.3.19f1/${step}/${file}`, import.meta.url)));

interface Entry { path: string; before: Uint8Array; after: Uint8Array }
/** The worker's report for these entries, through `handlers` (the real ones unless a test wraps them). */
async function workerReport(entries: Entry[], handlers: FileHandler[] = [godotHandler, unityHandler]): Promise<CommitReport> {
  const version = (path: string, bytes: Uint8Array) => ({ path, contentId: `${"9".repeat(64)}-ctx`, size: async () => bytes.length, read: async () => bytes });
  return buildCommitReport({
    source: { system: "lore", client: "test" },
    repository: { id: KEY.repositoryId, name: "r" },
    revision: { id: KEY.revision, number: 2, parents: [BASE], base: BASE },
    warnings: [],
    changes: entries.map(e => ({ path: e.path, kind: "modified", contentChanged: true, before: version(e.path, e.before), after: version(e.path, e.after) })) as FileChange[],
  }, handlers, { maxHandledFiles: 100, maxFileBytes: 1 << 20 });
}
/** E0 (here also E1: no graph views) exactly as the producer builds it. */
function semantic(worker: CommitReport): StoredReport {
  const e0: StoredReport = {
    schema: STORED_REPORT_SCHEMA, key: KEY, generation: "f".repeat(32),
    processor: { version: PROCESSOR_VERSION, handlers: ["godot-diff", "unity-diff"], client: "test" },
    limits: { maxHandledFiles: 100, maxFileBytes: 1 << 20, timeoutMs: 1000, heapMiB: 64 }, generatedAt: 1, durationMs: 1, report: storedCommitReport(worker),
  };
  assert.deepEqual(validateStoredReport(e0, KEY), { ok: true, malformed: [] });
  return e0;
}
const ENTRIES: Entry[] = [
  { path: "Assets/Main.unity", before: unity("03-reparent", "Main.unity"), after: unity("04-props", "Main.unity") },
  { path: "levels/dup.tscn", before: godot("godot-4.6.3/main-01.tscn"), after: godot("derived/main-duplicate-ids.tscn") },
  { path: "levels/main.tscn", before: godot("godot-4.6.3/main-04-reorder.tscn"), after: godot("godot-4.6.3/main-05-props-signal.tscn") },
];
const recordsOf = (f: unknown) => (f as { records?: unknown[] }).records;
const strip = (e: StoredReport): StoredReport => ({ ...e, report: { ...e.report, files: e.report.files.map(f => { const { records: _r, ...rest } = f as typeof f & { records?: unknown }; return rest; }) } });

test("E0 keeps a partial file's validated limitations in its output, and never records", async () => {
  const worker = await workerReport(ENTRIES);
  const e0 = semantic(worker);
  const outputs = e0.report.files.map(f => f.processing.output!);
  assert.deepEqual(outputs.map(o => [o.status, o.limitations]), [
    ["ok", undefined],
    ["partial", [{ code: "duplicate_identity", count: 2 }, { code: "identity_unresolved", count: 2 }]],
    ["ok", undefined],
  ]);
  for (const o of outputs) assert.equal(o.records, undefined);
  for (const f of e0.report.files) assert.equal(recordsOf(f), undefined);
});

test("E0 drops an invalid limitations list whole; the rest of the output stands", async () => {
  const bad: FileHandler = {
    id: "godot-diff", accepts: p => p.endsWith(".tscn"),
    async diff(a, b, p) {
      const out = await godotHandler.diff(a, b, p);
      return { ...out, limitations: [...out.limitations!, { code: "not_a_code" as never, count: 1 }] };
    },
  };
  const e0 = semantic(await workerReport([ENTRIES[1]!], [bad]));
  const output = e0.report.files[0]!.processing.output!;
  assert.deepEqual([output.status, output.limitations, output.summary.length > 0], ["partial", undefined, true]);
});

test("E2 attaches each file's records whole; without them it is E1; they validate against the stored output", async () => {
  const worker = await workerReport(ENTRIES);
  const e1 = semantic(worker);
  const out = attachRecords(e1, worker, M, []);
  assert.equal(out.kind, "records");
  if (out.kind !== "records") return;
  assert.equal(out.files, 3);
  assert.deepEqual(out.leftOut, { budget: 0, invalid: 0, withheld: 0 });
  assert.deepEqual(strip(out.envelope), e1, "E1 is unchanged underneath");
  assert.deepEqual(validateStoredReport(out.envelope, KEY), { ok: true, malformed: [] });
  out.envelope.report.files.forEach((f, i) => {
    assert.ok(validateRecords(recordsOf(f), f.processing), f.path);
    assert.deepEqual(recordsOf(f), worker.files[i]!.processing.output!.records, "the handler's records, rebuilt");
  });
  assert.equal(recordsOf(out.envelope.report.files[1]!)!.length, 0, "a partial file with no change rows has an empty section");
  assert.equal(out.bytes.toString("utf8"), JSON.stringify(out.envelope));
});

test("the budget: the first file that doesn't fit gets none, and neither does any later file", async () => {
  const worker = await workerReport(ENTRIES);
  const e1 = semantic(worker);
  const first = Buffer.byteLength(',"records":' + JSON.stringify(worker.files[0]!.processing.output!.records));
  const out = attachRecords(e1, worker, M, [], first);
  assert.equal(out.kind, "records");
  if (out.kind !== "records") return;
  assert.deepEqual(out.envelope.report.files.map(f => recordsOf(f) !== undefined), [true, false, false], "the empty section of file 2 would fit, but follows the first that doesn't");
  assert.deepEqual(out.leftOut, { budget: 2, invalid: 0, withheld: 0 });
  assert.deepEqual(attachRecords(e1, worker, M, [], first - 1), { kind: "without_records", reason: "no_records", leftOut: { budget: 3, invalid: 0, withheld: 0 } });
  // B is min(4 MiB, M − widest E1 − 64 KiB), never negative.
  assert.equal(recordsBudget(e1, M), 4 << 20);
  assert.equal(recordsBudget(e1, 1000), 0);
});

test("a file whose records fail validation or hold a forbidden string gets none; the others are kept", async () => {
  const tamper: FileHandler = {
    id: "unity-diff", accepts: p => p.endsWith(".unity"),
    async diff(a, b, p) {
      const out = await unityHandler.diff(a, b, p);
      return { ...out, records: (out.records as { op: string }[]).map(r => ({ ...r, op: "added" })) };
    },
  };
  const worker = await workerReport(ENTRIES, [godotHandler, tamper]);
  const out = attachRecords(semantic(worker), worker, M, []);
  assert.ok(out.kind === "records");
  assert.deepEqual(out.envelope.report.files.map(f => recordsOf(f) !== undefined), [false, true, true]);
  assert.deepEqual(out.leftOut, { budget: 0, invalid: 1, withheld: 0 });

  const clean = await workerReport(ENTRIES);
  // A string only in a record id (a node path segment), never in the summary text.
  const withheld = attachRecords(semantic(clean), clean, M, ["node:Enemy"]);
  assert.ok(withheld.kind === "records");
  assert.deepEqual(withheld.envelope.report.files.map(f => recordsOf(f) !== undefined), [true, true, false]);
  assert.deepEqual(withheld.leftOut, { budget: 0, invalid: 0, withheld: 1 });
});

test("E2 over M is not published: E1 stands, and the job does not fail", async () => {
  const worker = await workerReport(ENTRIES);
  const e1 = semantic(worker);
  const size = Buffer.byteLength(JSON.stringify(e1));
  const out = attachRecords(e1, worker, size + 10, [], 1 << 20);
  assert.deepEqual(out, { kind: "without_records", reason: "too_large", leftOut: { budget: 0, invalid: 0, withheld: 0 } });
});

test("the worker: records are bounded as one prefix while comparing, and dropped before views in its text", async () => {
  const full = await workerReport(ENTRIES, boundedViewHandlers([godotHandler, unityHandler], true));
  // Core calls handlers one file at a time in report order: a budget of exactly the first file's
  // records keeps them, and the second file's (an empty section, 2 bytes) is past the prefix.
  const first = Buffer.byteLength(JSON.stringify(full.files[0]!.processing.output!.records));
  const prefix = await workerReport(ENTRIES, boundedViewHandlers([godotHandler, unityHandler], true, undefined, first));
  assert.deepEqual(prefix.files.map(f => f.processing.output!.records !== undefined), [true, false, false]);

  const withRecords = workerReportText(structuredClone(full), M)!;
  assert.ok(JSON.parse(withRecords).files.every((f: { processing: { output: HandlerOutput } }) => Array.isArray(f.processing.output.records)));
  const semanticOnly = JSON.stringify((() => {
    const c = structuredClone(full);
    for (const f of c.files) delete f.processing.output!.records;
    return c;
  })());
  const tight = workerReportText(structuredClone(full), Buffer.byteLength(semanticOnly) + 100)!;
  assert.equal(tight, semanticOnly, "no room for records: the text without them");
  assert.equal(workerReportText(structuredClone(full), Buffer.byteLength(semanticOnly) - 1), null, "too large even without records");
});

test("F173: the worker counts files whose records it leaves out, by reason, in one operator log line", async () => {
  // While comparing: a budget of exactly the first file's records leaves the other two out.
  const full = await workerReport(ENTRIES, boundedViewHandlers([godotHandler, unityHandler], true));
  const first = Buffer.byteLength(JSON.stringify(full.files[0]!.processing.output!.records));
  const compare = noRecordOmissions();
  await workerReport(ENTRIES, boundedViewHandlers([godotHandler, unityHandler], true, undefined, first, compare));
  assert.deepEqual(compare, { ...noRecordOmissions(), compareBudget: 2 });

  // A file over the per-file limit and a handler's non-list records: counted apart; neither ends the prefix.
  const huge = [{ op: "changed", kind: "property", section: [{ label: "x".repeat(RECORD_LIMITS.fileBytes) }] }];
  // Report order is Assets/Main.unity, levels/dup.tscn, levels/main.tscn.
  const odd = (h: FileHandler): FileHandler => ({
    id: h.id, accepts: p => h.accepts(p),
    async diff(a, b, path) {
      const out = await h.diff(a, b, path);
      if (path === "Assets/Main.unity") return { ...out, records: huge as unknown as HandlerOutput["records"] };
      if (path === "levels/dup.tscn") return { ...out, records: "nope" as unknown as HandlerOutput["records"] };
      return out;
    },
  });
  const mixed = noRecordOmissions();
  const r = await workerReport(ENTRIES, boundedViewHandlers([odd(godotHandler), odd(unityHandler)], true, undefined, undefined, mixed));
  assert.deepEqual(mixed, { ...noRecordOmissions(), fileLimit: 1, notAList: 1 });
  assert.deepEqual(r.files.map(f => [f.path, Array.isArray(f.processing.output?.records)]), [
    ["Assets/Main.unity", false], ["levels/dup.tscn", false], ["levels/main.tscn", true],
  ], "the later file keeps its records");

  // At the end: no room for records in the stored report leaves every file's out.
  const semanticOnly = JSON.stringify((() => {
    const c = structuredClone(full);
    for (const f of c.files) delete f.processing.output!.records;
    return c;
  })());
  const stored = noRecordOmissions();
  workerReportText(structuredClone(full), Buffer.byteLength(semanticOnly) + 100, stored);
  assert.deepEqual(stored, { ...noRecordOmissions(), storedBudget: 3 });
  const roomy = noRecordOmissions();
  workerReportText(structuredClone(full), M, roomy);
  assert.deepEqual(roomy, noRecordOmissions(), "nothing left out, nothing counted");

  assert.equal(recordOmissionsLine(noRecordOmissions()), null, "nothing to log");
  assert.equal(
    recordOmissionsLine({ notAList: 1, fileLimit: 2, compareBudget: 3, storedBudget: 4, stillTooLarge: 5 }),
    "worker: change records left out for 1 not a list, 2 over the per-file limit, 3 past the records budget while comparing, 4 past the room left in the stored report, 5 because the report was still too large file(s)",
  );
});
