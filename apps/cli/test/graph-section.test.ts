/**
 * Graph views at the producer boundary (docs/design/blueprint-graph-visualization.md 5.4 and
 * criteria 3, 4, 10): the view budget, the sanitizer, the forbidden checks, the final size check
 * and the semantic-only fallback. Synthetic uasset-diff output; the fake worker for whole runs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCommitReport, type CommitReport, type FileChange, type FileHandler, type HandlerOutput } from "@lorehub/core";
import * as differ from "@lorehub/uasset-diff";
import {
  GRAPH_VIEW_LIMITS, PROCESSOR_VERSION, STORED_REPORT_SCHEMA, graphHighlights, validateGraphViewSection, validateStoredReport,
  type ReportKey, type StoredGraphViewSection, type StoredReport,
} from "@lorehub/report-store";
import * as store from "@lorehub/report-store";
import { serverKey } from "@lorehub/lore-client/server-url";
import { attachGraphViews, viewBudget } from "../src/report/graph-section.ts";
import { storedCommitReport } from "../src/report/sanitize.ts";
import { HANDLERS, reportHandlers } from "../src/report/handlers.ts";
import { boundedViewHandlers, workerReportText } from "../src/report/worker-views.ts";
import { produceEnvelope, type ProduceOptions, type ProduceRequest } from "../src/report/produce.ts";
import { blueprint, viewOutput } from "./fixtures/graph-fixture.ts";

type Ctx = { after(fn: () => void | Promise<void>): void };
const KEY: ReportKey = { server: serverKey("lore://127.0.0.1:41337"), repositoryId: "a".repeat(32), revision: "b".repeat(64), processorVersion: PROCESSOR_VERSION };
const BASE = "c".repeat(64);
const M = 16 << 20;
const sectionOf = (f: unknown) => (f as { graphViews?: StoredGraphViewSection }).graphViews;
const strip = (e: StoredReport): StoredReport => ({ ...e, report: { ...e.report, files: e.report.files.map(f => { const { graphViews: _g, ...rest } = f as typeof f & { graphViews?: unknown }; return rest; }) } });

/** A worker report with one uasset-diff entry per output, as the worker writes it. */
async function workerReport(outputs: HandlerOutput[]): Promise<CommitReport> {
  const handler: FileHandler = { id: "uasset-diff", accepts: p => p.endsWith(".uasset"), diff: (_a, b) => structuredClone(outputs[Number(new TextDecoder().decode(b))]!) };
  const version = (path: string, content: string) => ({ path, contentId: `${"9".repeat(64)}-ctx`, size: async () => 1, read: async () => new TextEncoder().encode(content) });
  return buildCommitReport({
    source: { system: "lore", client: "test" },
    repository: { id: KEY.repositoryId, name: "r" },
    revision: { id: KEY.revision, number: 2, parents: [BASE], base: BASE },
    warnings: [],
    changes: outputs.map((_, i) => {
      const path = `Content/BP_${i}.uasset`;
      return { path, kind: "modified", contentChanged: true, before: version(path, "x"), after: version(path, String(i)) };
    }) as FileChange[],
  }, [handler], { maxHandledFiles: 100, maxFileBytes: 1 << 20 });
}
/** E0 exactly as the producer builds it. */
function semantic(worker: CommitReport): StoredReport {
  const e0: StoredReport = {
    schema: STORED_REPORT_SCHEMA, key: KEY, generation: "f".repeat(32),
    processor: { version: PROCESSOR_VERSION, handlers: ["uasset-diff"], client: "test" },
    limits: { maxHandledFiles: 100, maxFileBytes: 1 << 20, timeoutMs: 1000, heapMiB: 64 }, generatedAt: 1, durationMs: 1, report: storedCommitReport(worker),
  };
  assert.deepEqual(validateStoredReport(e0, KEY), { ok: true, malformed: [] });
  return e0;
}
const three = () => workerReport([0, 1, 2].map(file => viewOutput({ graphs: 2, nodes: 4, file })));

// ── the differ and the store agree ─────────────────────────────────────────

test("uasset-diff and report-store share their view constants", () => {
  assert.deepEqual(differ.GRAPH_KINDS, store.GRAPH_KINDS);
  assert.deepEqual(differ.OMIT_REASONS, store.OMIT_REASONS);
  assert.deepEqual(differ.VIEW_TEXT, store.VIEW_TEXT);
  assert.equal(differ.MAX_COORDINATE, store.MAX_COORDINATE);
  assert.equal(differ.GUID_FORM.source, store.GUID_FORM.source);
  const { viewBudget: b, nodesPerSide, bytesPerSide, viewsPerFile } = differ.GRAPH_VIEW_CAPS;
  assert.deepEqual({ b, nodesPerSide, bytesPerSide, viewsPerFile }, {
    b: GRAPH_VIEW_LIMITS.viewBudget, nodesPerSide: GRAPH_VIEW_LIMITS.nodesPerSide, bytesPerSide: GRAPH_VIEW_LIMITS.bytesPerSide, viewsPerFile: GRAPH_VIEW_LIMITS.viewsPerFile,
  });
});

test("the differ's sections validate in the store, focused ones included", () => {
  for (const opts of [{ graphs: 3, nodes: 5 }, { graphs: 1, nodes: 1500 }]) {
    const s = viewOutput(opts).graphViews;
    assert.deepEqual(validateGraphViewSection(s), { ok: true });
  }
});

test("1,500 changed nodes of 2,000: changed nodes past the cap list as not_stored", () => {
  const a = blueprint({ graphs: 1, nodes: 2000, changed: false }), b = blueprint({ graphs: 1, nodes: 2000, changed: false });
  for (const n of b.blueprint!.graphs[0]!.nodes.slice(0, 1500)) n.comment = "changed";
  const result = differ.compareSnapshots(a, b, false);
  const s = differ.buildGraphViews(a, b, result.changes)!;
  assert.deepEqual(validateGraphViewSection(s), { ok: true });
  const h = graphHighlights(result.changes, s.views[0]! as never);
  assert.equal(h.events.length, 1500);
  assert.deepEqual(h.events.slice(0, 1000).map(e => e.located), Array(1000).fill("located"));
  assert.deepEqual(h.events.slice(1000).map(e => e.located), Array(500).fill("not_stored"));
});

// ── E1 and E0 ──────────────────────────────────────────────────────────────

test("E1 carries each entry's section; without them it is E0; two runs are byte-identical", async () => {
  const worker = await three();
  const e0 = semantic(worker);
  const out = attachGraphViews(e0, worker, M, []);
  assert.equal(out.kind, "views");
  if (out.kind !== "views") return;
  assert.equal(out.sections, 3);
  assert.equal(out.views, 6);
  assert.deepEqual(strip(out.envelope), e0);
  assert.deepEqual(validateStoredReport(out.envelope, KEY), { ok: true, malformed: [] });
  for (const f of out.envelope.report.files) assert.deepEqual(validateGraphViewSection(sectionOf(f)), { ok: true });
  // The worker's copy (inside handler output) is never stored.
  for (const f of out.envelope.report.files) assert.equal((f.processing.output as { graphViews?: unknown }).graphViews, undefined);
  const again = attachGraphViews(semantic(await three()), await three(), M, []);
  assert.ok(again.kind === "views" && again.bytes.equals(out.bytes));
});

test("budget: B follows the effective maxStoredBytes, clamped at 0", async () => {
  const worker = await three();
  const e0 = semantic(worker);
  const widest = Buffer.byteLength(JSON.stringify({ ...e0, generatedAt: Number.MAX_SAFE_INTEGER, durationMs: Number.MAX_SAFE_INTEGER }));
  assert.equal(viewBudget(e0, M), GRAPH_VIEW_LIMITS.viewBudget);
  assert.equal(viewBudget(e0, 1 << 20), (1 << 20) - widest - GRAPH_VIEW_LIMITS.reserve);
  assert.equal(viewBudget(e0, widest + GRAPH_VIEW_LIMITS.reserve - 1), 0);
  // Clamped to 0: no sections at all, E0 stands.
  assert.deepEqual(attachGraphViews(e0, worker, widest + GRAPH_VIEW_LIMITS.reserve, []), { kind: "semantic_only", reason: "no_views" });
});

test("budget: views stop at the first that doesn't fit; the rest count report_budget; metadata that doesn't fit drops the section", async () => {
  const worker = await three();
  const e0 = semantic(worker);
  const e0Bytes = Buffer.byteLength(JSON.stringify(e0));
  const full = attachGraphViews(e0, worker, M, []);
  assert.ok(full.kind === "views");
  const viewBytes = full.bytes.length - e0Bytes;
  let sawPartial = false, sawDrop = false;
  for (let budget = 0; budget <= viewBytes + 50; budget += 37) {
    const out = attachGraphViews(e0, worker, M, [], budget);
    if (out.kind !== "views") { assert.deepEqual(out, { kind: "semantic_only", reason: "no_views" }); continue; }
    assert.ok(out.bytes.length - e0Bytes <= budget, `charged within B at ${budget}`);
    const sections = out.envelope.report.files.map(sectionOf);
    // Sections form a prefix of the entries; views form a prefix in report order.
    const firstMissing = sections.findIndex(s => !s);
    if (firstMissing >= 0) { sawDrop = true; assert.ok(sections.slice(firstMissing).every(s => !s)); }
    let stopped = false;
    for (const s of sections) {
      if (!s) continue;
      assert.deepEqual(validateGraphViewSection(s), { ok: true });
      const cut = s.omitted.find(o => o.reason === "report_budget")?.count ?? 0;
      assert.equal(s.views.length + cut, 2);
      if (stopped) assert.equal(s.views.length, 0);
      if (cut) { stopped = true; sawPartial = true; }
    }
  }
  assert.ok(sawPartial && sawDrop);
});

test("final size check: views that pass every per-view check but overflow M leave E0", async () => {
  const worker = await three();
  const e0 = semantic(worker);
  const m = Buffer.byteLength(JSON.stringify(e0)) + 200;
  assert.deepEqual(attachGraphViews(e0, worker, m, [], GRAPH_VIEW_LIMITS.viewBudget), { kind: "semantic_only", reason: "too_large" });
});

// ── sanitizer and forbidden content ────────────────────────────────────────

test("sanitizer: unknown fields the worker adds never reach the stored envelope; storedCommitReport is unchanged", async () => {
  const outputs = [0, 1].map(file => viewOutput({ graphs: 1, nodes: 3, file }));
  const plain = await workerReport(outputs.map(o => { const { graphViews: _g, ...rest } = o; return rest; }));
  const dirty = structuredClone(outputs) as unknown as Record<string, any>[];
  dirty[0]!.graphViews.secret = "SECTION-EXTRA";
  dirty[0]!.graphViews.views[0].extra = "VIEW-EXTRA";
  dirty[0]!.graphViews.views[0].after.nodes[0].path = "/Game/NODE-EXTRA";
  dirty[0]!.graphViews.views[0].after.nodes[0].pins[0].raw = "PIN-EXTRA";
  const worker = await workerReport(dirty as never);
  assert.deepEqual(storedCommitReport(worker), storedCommitReport(plain));
  const out = attachGraphViews(semantic(worker), worker, M, []);
  assert.ok(out.kind === "views");
  for (const marker of ["SECTION-EXTRA", "VIEW-EXTRA", "NODE-EXTRA", "PIN-EXTRA"]) assert.equal(out.bytes.includes(marker), false, marker);
  assert.equal(out.views, 2);
});

test("a view holding a forbidden string is withheld; a malformed or repeated view is invalid_view; the report still publishes", async () => {
  const leak = viewOutput({ graphs: 2, nodes: 3, value: "C:/work/root/Saved/x.txt", file: 0 });
  const bad = viewOutput({ graphs: 2, nodes: 3, file: 1 }) as Record<string, any>;
  bad.graphViews.views[0].after.nodes[0].pos = ["x", 0];
  bad.graphViews.views[1] = structuredClone(bad.graphViews.views[0]);
  const worker = await workerReport([leak, bad as HandlerOutput]);
  const out = attachGraphViews(semantic(worker), worker, M, ["C:\\work\\root"]);
  assert.ok(out.kind === "views");
  const [first, second] = out.envelope.report.files.map(sectionOf);
  assert.deepEqual(first!.views, []);
  assert.deepEqual(first!.omitted, [{ reason: "withheld", count: 2 }]);
  assert.deepEqual(second!.views, []);
  assert.deepEqual(second!.omitted, [{ reason: "invalid_view", count: 2 }]);
  assert.equal(out.bytes.includes("C:/work/root"), false);
});

// ── the worker's own bounds ────────────────────────────────────────────────

test("worker: views off drops every candidate; the worker trims to its budget and never exceeds M", async () => {
  const output = viewOutput({ graphs: 2, nodes: 4 });
  const handler: FileHandler = { id: "uasset-diff", accepts: () => true, diff: () => structuredClone(output) };
  const [off] = boundedViewHandlers([handler], false);
  assert.equal((await off!.diff(new Uint8Array(), new Uint8Array(), "x")).graphViews, undefined);
  const one = Buffer.byteLength(JSON.stringify((output.graphViews as { views: unknown[] }).views[0])) + 1;
  const [tight] = boundedViewHandlers([handler], true, one);
  const s = (await tight!.diff(new Uint8Array(), new Uint8Array(), "x")).graphViews as StoredGraphViewSection;
  assert.equal(s.views.length, 1);
  assert.deepEqual(s.omitted, [{ reason: "report_budget", count: 1 }]);

  const worker = await three();
  const semanticText = JSON.stringify(await workerReport([0, 1, 2].map(file => { const { graphViews: _g, ...r } = viewOutput({ graphs: 2, nodes: 4, file }); return r; })));
  const m = Buffer.byteLength(semanticText) + GRAPH_VIEW_LIMITS.reserve + 10;
  const text = workerReportText(structuredClone(worker), m)!;
  assert.ok(Buffer.byteLength(text) <= m);
  assert.equal(workerReportText(structuredClone(worker), Buffer.byteLength(semanticText) - 1), null);
});

// ── whole runs with the fake worker ─────────────────────────────────────────

const FAKE = fileURLToPath(new URL("./fixtures/fake-worker.ts", import.meta.url));
function request(t: Ctx, overrides: Partial<ProduceRequest> = {}): ProduceRequest {
  const root = mkdtempSync(join(tmpdir(), "lorehub-views-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const workDir = join(root, "work");
  mkdirSync(workDir);
  return {
    url: "lore://127.0.0.1:41337/fake", key: KEY, generation: "f".repeat(32), workDir,
    limits: { maxHandledFiles: 10, maxFileBytes: 1024, timeoutMs: 30_000, heapMiB: 128 }, maxStoredBytes: 1 << 20, ...overrides,
  };
}
const options = (mode: string, env: Record<string, string> = {}): ProduceOptions & { logs: string[] } => {
  const logs: string[] = [];
  return { workerScript: FAKE, workerEnv: { LOREHUB_FAKE_WORKER: mode, ...env }, workerOutput: () => {}, log: l => logs.push(l), killWaitMs: 15_000, logs };
};

test("producer: views are published; graphViews false publishes E0, equal apart from run fields", async t => {
  const on = await produceEnvelope(request(t), options("views"));
  const off = await produceEnvelope(request(t, { graphViews: false }), options("views"));
  assert.ok(on.ok && off.ok);
  if (!on.ok || !off.ok) return;
  assert.equal(on.envelope.report.files.filter(f => sectionOf(f)).length, 3);
  assert.equal(off.envelope.report.files.filter(f => sectionOf(f)).length, 0);
  const runFields = (e: StoredReport) => ({ ...e, generatedAt: 0, durationMs: 0 });
  assert.deepEqual(runFields(strip(on.envelope)), runFields(off.envelope));
});

test("producer: a view with the work directory is withheld; so is one with a string only the caller forbids", async t => {
  const workdir = await produceEnvelope(request(t), options("views", { LOREHUB_FAKE_VIEW_VALUE: "workdir" }));
  assert.ok(workdir.ok);
  if (workdir.ok) for (const f of workdir.envelope.report.files) assert.deepEqual(sectionOf(f)!.omitted, [{ reason: "withheld", count: 2 }]);
  const secret = "/srv/api-only/data";
  const allowed = await produceEnvelope(request(t), options("views", { LOREHUB_FAKE_VIEW_VALUE: secret }));
  assert.ok(allowed.ok && allowed.bytes.includes(secret));
  const withheld = await produceEnvelope(request(t, { forbiddenStrings: [secret] }), options("views", { LOREHUB_FAKE_VIEW_VALUE: secret }));
  assert.ok(withheld.ok && !withheld.bytes.includes(secret));
});

test("producer: forbidden content in semantic data still fails forbidden_content", async t => {
  const production = await produceEnvelope(request(t), options("views-leak"));
  assert.equal(production.ok, false);
  assert.equal(!production.ok && production.message, "the report contains a server URL or a local directory; nothing was published");
});

// ── review F114, F115, F116 ─────────────────────────────────────────────────

test("F115: the worker's bound is one prefix of the report: after a view that doesn't fit, a later smaller one is left out too", async () => {
  const outputs = [viewOutput({ graphs: 1, nodes: 3, file: 0 }), viewOutput({ graphs: 1, nodes: 60, file: 1 }), viewOutput({ graphs: 1, nodes: 3, file: 2 })];
  const size = (o: HandlerOutput) => Buffer.byteLength(JSON.stringify((o.graphViews as { views: unknown[] }).views[0])) + 1;
  const budget = size(outputs[0]!) + size(outputs[2]!) + 10; // room for both small views, not the large one
  assert.ok(size(outputs[1]!) > budget - size(outputs[0]!));
  const handler: FileHandler = { id: "uasset-diff", accepts: () => true, diff: (_a, b) => structuredClone(outputs[Number(new TextDecoder().decode(b))]!) };
  const [bounded] = boundedViewHandlers([handler], true, budget);
  const sections: StoredGraphViewSection[] = [];
  for (const i of [0, 1, 2]) sections.push((await bounded!.diff(new Uint8Array(), new TextEncoder().encode(String(i)), "x")).graphViews as StoredGraphViewSection);
  assert.deepEqual(sections.map(s => s.views.length), [1, 0, 0]);
  assert.deepEqual(sections.map(s => s.omitted), [[], [{ reason: "report_budget", count: 1 }], [{ reason: "report_budget", count: 1 }]]);
});

test("F114: differ output with a PinId shared by two pins validates in the store, with that link outside", () => {
  const a = blueprint({ graphs: 1, nodes: 3, changed: false }), b = blueprint({ graphs: 1, nodes: 3, changed: true });
  for (const s of [a, b]) {
    const middle = s.blueprint!.graphs[0]!.nodes[1]!;
    middle.pins[2]!.id = middle.pins[0]!.id; // "Value" now shares "execute"'s PinId
  }
  const section = differ.buildGraphViews(a, b, differ.compareSnapshots(a, b, false).changes)!;
  assert.deepEqual(validateGraphViewSection(section), { ok: true });
  assert.deepEqual(section.views[0]!.after!.coverage.links, { total: 2, stored: 1, outside: 1 });
});

test("F116: the worker's handlers without views have the same ids and build none", () => {
  assert.equal(reportHandlers(true), HANDLERS);
  const off = reportHandlers(false);
  assert.deepEqual(off.map(h => h.id), HANDLERS.map(h => h.id));
  assert.notEqual(off[0], HANDLERS[0]);
});
