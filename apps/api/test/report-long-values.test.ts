// Reports from before processor version 15 (#73): one is served as current unless it holds a long
// value that is cut elsewhere now, or a list that is compared entry by entry now.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { COMPATIBLE_PROCESSOR_VERSIONS, servableAsCurrent } from "@lorehub/report-store";
import { cutPair } from "../../../packages/godot-diff/src/values.ts";
import { ID, KEY, REV, available, diffed, envelope, setup } from "./report-fixtures.ts";

const LIMIT = 200;
const HANDLERS = ["unity-diff", "godot-diff", "unreal-config-diff", "uasset-diff"];
const one = { class: "MonoBehaviour Data", documents: 1 };
const x = (n: number, c = "x") => c.repeat(n);

/** A value as those versions stored it: too long, it was cut from its start. */
const stored = (t: string) => (t.length > LIMIT ? { type: "string", text: `${t.slice(0, LIMIT - 1)}…`, cut: true } : { type: "string", text: t });
interface Options { handler?: string; field?: string; records?: boolean }
/** A file with one changed value. uasset-diff keeps the decoded value in the change; the others the text shown. */
function file(before: string | undefined, after: string | undefined, { handler = "unity-diff", field = "m_Value", records = true }: Options = {}) {
  const kept = (t: string | undefined) => (t === undefined || handler === "uasset-diff" ? t : stored(t).text);
  const change = { op: "changed", kind: "property", field, before: kept(before), after: kept(after), text: "a row" };
  return {
    path: "Assets/Data.asset",
    processing: { handler, output: { status: "ok", summary: ["a row"], warnings: [], result: { identical: false, changes: [change], before: one, after: one } } },
    ...(records && { records: [{ op: "changed", kind: "property", section: [{ label: "Data" }], ...(before !== undefined && { before: stored(before) }), ...(after !== undefined && { after: stored(after) }) }] }),
  };
}
const served = (f: ReturnType<typeof file>, version = "11") => servableAsCurrent({ files: [file("1", "2"), f] }, version);

describe("reports from before processor version 15 (#73)", () => {
  test("not served where the two sides of a value are cut elsewhere now, exactly as the differs decide it", () => {
    const pairs: [string, string][] = [["", x(500)], [x(40), x(500)], [x(150), x(151)], [x(99), x(300)], [x(100), x(300)], [x(101), x(300)], [x(300), x(500)]];
    for (const at of [0, 60, 98, 100, 101, 150, 198, 199, 200, 201, 260]) pairs.push([`${x(at)}a${x(100)}`, `${x(at)}b${x(100)}`], [`${x(at)}a${x(500)}`, `${x(at)}b${x(500)}`]);
    let refused = 0;
    for (const [a, b] of pairs) {
      const same = cutPair(a, b, LIMIT) === undefined, what = `${a.length} and ${b.length} characters`;
      for (const handler of HANDLERS) assert.equal(served(file(a, b, { handler })), same, `${handler}: ${what}`);
      if (!same) refused++;
    }
    assert.ok(refused > 8 && refused < pairs.length - 8, "both answers are covered");
    // A text of exactly 200 characters may be a whole value or a cut one, so it counts as cut.
    assert.equal(served(file(x(200), x(199))), false);
  });

  test("the changes' own texts decide where a file has no records; an Unreal asset's rows are unchanged then", () => {
    const [a, b] = [`${x(300)}a`, `${x(300)}b`];
    for (const handler of HANDLERS) assert.equal(served(file(a, b, { handler, records: false })), handler === "uasset-diff", handler);
    for (const version of COMPATIBLE_PROCESSOR_VERSIONS) {
      assert.equal(served(file(a, b, { records: false }), version), false, version);
      assert.equal(served(file(x(50), b, { records: false }), version), true, version);
      // A value on one side only is cut from its start, as ever.
      assert.equal(served(file(undefined, b), version), true, version);
      assert.equal(served(file(a, undefined), version), true, version);
    }
  });

  test("not served where only one side of a value is quoted, or a config entry was edited", () => {
    const quoted = (t: string) => JSON.stringify(t), a = `${x(150, 'say "x" ')}End`;
    for (const handler of ["unity-diff", "unreal-config-diff"]) {
      const records = handler === "unreal-config-diff" ? undefined : false; // a config record holds the values without quotes
      assert.equal(served(file(a, quoted(`${a}Fin `), { handler, ...(records === false && { records }) })), false, handler);
      assert.equal(served(file(x(300), quoted(`y${x(300)} `), { handler })), true, `${handler}: differs near the start`);
    }
    const entries = (rows: [op: string, value: string, field?: string][], status = "ok") => {
      const f = file("1", "2", { handler: "unreal-config-diff", records: false });
      const changes = rows.map(([op, value, field = "Paths"]) => ({ op, kind: "entry", target: "/Script/A", field, [op === "added" ? "after" : "before"]: `+${field}=${stored(value).text}`, text: "a row" }));
      return { ...f, processing: { ...f.processing, output: { ...f.processing.output, status, result: { ...f.processing.output.result, changes } } } } as unknown as ReturnType<typeof file>;
    };
    const [old, now] = [`${x(150)}a${x(100)}`, `${x(150)}b${x(100)}`];
    assert.equal(served(entries([["removed", old], ["added", now]])), false);
    assert.equal(served(entries([["removed", old], ["added", quoted(`${now} `)]])), false);
    assert.equal(served(entries([["removed", old], ["added", now, "Other"]])), true, "another key");
    assert.equal(served(entries([["removed", old], ["added", `y${now}`]])), true, "differs near the start");
    assert.equal(served(entries([["removed", `${x(150)}a`], ["added", `${x(150)}b`]])), true, "both shown whole");
    assert.equal(served(entries([["removed", old]])), true, "removed only");
    assert.equal(served(entries([["removed", old]], "partial")), false, "the entry added there may be one of the rows left out");
  });

  test("not served with a changed list of quality levels or Godot 3 script classes", () => {
    for (const [handler, field] of [["unity-diff", "m_QualitySettings"], ["godot-diff", "_global_script_classes"]] as const) {
      assert.equal(served(file("[]", "[{}]", { handler, field })), false, field);
      assert.equal(served(file(undefined, "[{}]", { handler, field })), true, `${field}: set, so still one value`);
      assert.equal(served(file("[]", "[{}]", { handler: "unreal-config-diff", field })), true, `${field} of another engine`);
    }
  });

  test("through the store: the page gets the older report, or is told that one of another version exists", async t => {
    const { lookup, publish } = setup(t);
    const key = { ...KEY, processorVersion: "11" };
    const value = (text: string) => ({ op: "changed", kind: "property", name: "Code", text: "Property changed: Code", before: text, after: text });
    const withRecord = (before: string, after: string) => {
      const f = diffed("Content/M.uasset", [value(before)]);
      const { before: b, after: a } = file(before, after).records![0]!;
      return { ...f, records: [{ op: "changed", kind: "property", section: [{ id: "object:M", label: "M" }], field: ["Code"], before: b, after: a }] } as typeof f;
    };
    await publish(envelope([withRecord("a", "b")], { key }), key);
    assert.equal(available(await lookup()).files[0]!.semantic!.records!.items.length, 1);
    await publish(envelope([withRecord(`${x(300)}a`, `${x(300)}b`)], { key, generation: "2".repeat(32) }), key);
    assert.deepEqual(await lookup(), { state: "missing", repositoryId: ID, revision: REV, otherProcessorVersions: ["11"] });
  });
});
