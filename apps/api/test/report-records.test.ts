// Limitations and records in the projection (docs/design/replay-findings-bulk-plan.md, section
// 7.2): the identity part's two fields, the four records states, records only for rows sent, and
// the existing fields unchanged. Synthetic reports; projectReport is pure.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ReportLookup, RevisionReport } from "@lorehub/api-types";
import type { FileReport } from "@lorehub/core";
import type { StoredReport } from "@lorehub/report-store";
import { projectReport, type ProjectionLimits } from "../src/report-projection.ts";
import { KEY, diffed, envelope, event, outcome } from "./report-fixtures.ts";

const LIMITS: ProjectionLimits = { maxResponseBytes: 4 * 1024 * 1024, maxEventsPerFile: 1000, maxDisplayChars: 2000 };
const project = (stored: StoredReport, limits: ProjectionLimits = LIMITS): RevisionReport => {
  const body = projectReport(stored, [], limits);
  assert.ok(body, "the identity part fits");
  return (JSON.parse(body.toString("utf8")) as Extract<ReportLookup, { state: "available" }>).report;
};

const segment = (n: number) => ({ id: `node:N${n}`, label: `Node ${n}` });
const uassetRecord = (n: number) => ({
  op: "added", kind: "node", section: [{ id: "graph:G", label: "EventGraph" }, segment(n)],
  before: { type: "int" as const, text: `${n}`, exact: true as const },
});
/** A uasset-diff file with `n` events and, unless `records` is false, their records. */
function uasset(path: string, n: number, records: boolean | object[] = true, status: "ok" | "partial" = "ok", extra: Record<string, unknown> = {}): FileReport {
  const f = diffed(path, Array.from({ length: n }, (_, i) => event(i)), status);
  Object.assign(f.processing.output!, extra);
  if (records !== false) Object.assign(f, { records: records === true ? Array.from({ length: n }, (_, i) => uassetRecord(i)) : records });
  return f;
}
/** A unity-diff file: its summary starts with the change lines. */
function unityFile(path: string, texts: string[], records = true): FileReport {
  const changes = texts.map(text => ({ op: "changed", kind: "property", target: "Player/Transform", field: "m_LocalPosition", text }));
  const f: FileReport = {
    path, kind: "modified", contentChanged: true, before: { path }, after: { path },
    processing: { status: "diffed", handler: "unity-diff", output: { status: "ok", summary: [...texts], warnings: [], result: { changes, identical: false } } },
  };
  if (records) {
    Object.assign(f, {
      records: texts.map(() => ({
        op: "changed", kind: "property", section: [{ id: "1", label: "Player" }, { id: "2", label: "Transform" }], field: ["m_LocalPosition"],
        before: { type: "vector", text: "{x: 0, y: 0, z: 0}", exact: true }, after: { type: "vector", text: "{x: 1, y: 2, z: 3}", exact: true },
      })),
    });
  }
  return f;
}
const v = (version: string, files: FileReport[]) => envelope(files, { key: { ...KEY, processorVersion: version } });
const strip7 = (r: RevisionReport) => ({
  ...r, processor: { ...r.processor, version: "-" },
  files: r.files.map(f => {
    if (!f.semantic) return f;
    const { limitations: _l, records: _r, ...rest } = f.semantic;
    return { ...f, semantic: rest };
  }),
});

test("records state and limitations, from the stored data alone: legacy, stored, invalid, unavailable", () => {
  const limited = { limitations: [{ code: "unverified_class", count: 1 }] };
  const files = [
    uasset("Content/a.uasset", 2),
    uasset("Content/b.uasset", 2, [uassetRecord(0), { ...uassetRecord(1), op: "removed" }]), // op differs from event 1
    uasset("Content/c.uasset", 1, false, "partial", limited),
    uasset("Content/d.uasset", 1, true, "partial", { limitations: [{ code: "made_up", count: 1 }] }),
    outcome("Docs/e.txt", "no_handler"),
  ];
  const r7 = project(v("7", files));
  assert.deepEqual(r7.files.map(f => f.semantic && [f.semantic.records!.state, f.semantic.records!.shown, f.semantic.limitations]), [
    ["stored", 2, []],
    ["invalid", 0, []],
    ["unavailable", 0, limited.limitations],
    ["stored", 1, null], // an invalid list is dropped whole; the file reads incomplete
    null,
  ]);
  assert.deepEqual(r7.files[0]!.semantic!.records!.items, [uassetRecord(0), uassetRecord(1)], "sent as stored");

  const r6 = project(v("6", files));
  assert.deepEqual(r6.files.slice(0, 4).map(f => [f.semantic!.records, f.semantic!.limitations]),
    Array(4).fill([{ state: "legacy", shown: 0, items: [] }, null]), "before version 7, stored fields are not read");
});

test("when nothing is limited, the existing fields equal a version-6 projection of the same report", () => {
  const files = [uasset("Content/a.uasset", 3), unityFile("Assets/Main.unity", ["Player/Transform: m_LocalPosition a → b", "Player/Transform: m_LocalPosition c → d"]), uasset("Content/z.uasset", 0)];
  const r7 = project(v("7", files)), r6 = project(v("6", files));
  assert.equal(r7.limited, false);
  assert.deepEqual(strip7(r7), strip7(r6));
  assert.deepEqual(r7.files.map(f => f.semantic!.records!.shown), [3, 2, 0]);
});

test("records only for rows that were sent; rowCut when the row was cut; cut values lose exact", () => {
  const files = [uasset("Content/a.uasset", 3), unityFile("Assets/Main.unity", ["Player/Transform: m_LocalPosition a → b", "x".repeat(50)])];
  const r = project(v("7", files), { ...LIMITS, maxEventsPerFile: 2, maxDisplayChars: 12 });
  const [a, u] = r.files.map(f => f.semantic!);
  assert.deepEqual([a!.eventCount, a!.eventsShown, a!.records!.shown], [3, 2, 2], "record 2's row was not sent");
  assert.deepEqual(a!.records!.items.map(i => i.rowCut), [true, true], "\"Node added: Node 0\" is cut to 12 characters");
  assert.deepEqual(a!.records!.items[0]!.section, uassetRecord(0).section, "ids and short labels are not cut");
  assert.deepEqual(a!.records!.items[0]!.before, { type: "int", text: "0", exact: true });
  assert.deepEqual([u!.eventsShown, u!.records!.shown], [2, 2]);
  assert.deepEqual(u!.records!.items.map(i => i.rowCut), [true, true]);
  assert.deepEqual(u!.records!.items[0]!.before, { type: "vector", text: "{x: 0, y: 0…", cut: true }, "a cut value loses exact");
  assert.deepEqual(u!.records!.items[0]!.field, ["m_LocalPosi…"]);
  assert.equal(u!.records!.items[0]!.fieldCut, true);
  assert.equal(r.limited, true);
});

test("a whole object's parent is sent whole or, like an id too long to show, not at all (version 13)", () => {
  const changes = [{ op: "added", kind: "object", target: "A/B", text: "A/B: added (GameObject)" }];
  const row = { op: "added", kind: "object", section: [{ id: "40", label: "A/B" }], parent: "-8679921383154817045" };
  const file: FileReport = {
    path: "Assets/Main.unity", kind: "modified", contentChanged: true, before: { path: "Assets/Main.unity" }, after: { path: "Assets/Main.unity" },
    processing: { status: "diffed", handler: "unity-diff", output: { status: "ok", summary: [changes[0]!.text], warnings: [], result: { changes, identical: false } } },
  };
  Object.assign(file, { records: [row] });
  assert.deepEqual(project(v("13", [file])).files[0]!.semantic!.records!.items, [row]);
  const short = project(v("13", [file]), { ...LIMITS, maxDisplayChars: 12 });
  assert.deepEqual(short.files[0]!.semantic!.records!.items.map(r => ["parent" in r, r.section[0]!.id]), [[false, "40"]], "never a shortened id");
});

test("saturation: the same precedence; records come last, and identity fields are never cut", () => {
  const files = [uasset("Content/a.uasset", 40, true, "partial", { limitations: [{ code: "failed_objects", count: 3 }] }), uasset("Content/b.uasset", 40)];
  const full = projectReport(v("7", files), [], LIMITS)!.length;
  const noRecords = project(v("7", files.map(f => { const { records: _r, ...rest } = f as FileReport & { records?: unknown }; return rest; })));
  let sawPrefix = false;
  for (let budget = full; budget > 3000; budget -= 97) {
    const r = project(v("7", files), { ...LIMITS, maxResponseBytes: budget });
    const sem = r.files.map(f => f.semantic!);
    // Identity part: states and limitations whatever the budget.
    assert.deepEqual(sem.map(s => s.records!.state), ["stored", "stored"]);
    assert.deepEqual(sem[0]!.limitations, [{ code: "failed_objects", count: 3 }]);
    const textComplete = sem.every((s, i) => s.eventsShown === s.eventCount && s.summary.length === noRecords.files[i]!.semantic!.summary.length);
    if (!textComplete) assert.deepEqual(sem.map(s => s.records!.shown), [0, 0], `${budget}: display text ran out, so no records`);
    // Records are one prefix: a file short of its rows' records leaves every later file none.
    const short = sem.findIndex(s => s.records!.shown < s.eventsShown);
    if (short >= 0) for (const s of sem.slice(short + 1)) assert.equal(s.records!.shown, 0, `${budget}`);
    if (short >= 0) assert.equal(r.limited, true);
    if (textComplete && sem[0]!.records!.shown > 0 && sem[1]!.records!.shown === 0) sawPrefix = true;
    sem.forEach(s => assert.equal(s.records!.items.length, s.records!.shown));
  }
  assert.ok(sawPrefix, "some budget sends file a's records and not file b's");
});

test("the identity part, two new fields included, decides too_large_to_show", () => {
  const files = Array.from({ length: 20 }, (_, i) => uasset(`Content/${String(i).padStart(2, "0")}.uasset`, 2, true, "partial", { limitations: [{ code: "unverified_class", count: 1 }] }));
  const r = project(v("7", files));
  const identity = Buffer.byteLength(JSON.stringify(r)) - JSON.stringify(r.files.map(f => [f.semantic!.summary, f.semantic!.events, f.semantic!.records!.items])).length;
  assert.equal(projectReport(v("7", files), [], { ...LIMITS, maxResponseBytes: 2 * identity - 2000 }), null);
});
