// Processor version 7 (docs/design/replay-findings-bulk-plan.md, sections 6 and 7.1): typed
// limitations and change records, value by value, on editor-saved pairs and derived edits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ChangeRecord, HandlerOutput } from "@lorehub/core";
import { diffBytes, unityHandler } from "../src/index.ts";
import { PARTIAL_CAUSES, PARTIAL_CODE } from "../src/diff.ts";

const fx = (step: string, file: string) => readFileSync(fileURLToPath(new URL(`./fixtures/unity-6000.3.19f1/${step}/${file}`, import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);
const doc = (body: string, id = 1) => text(`%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!114 &${id}\nMonoBehaviour:\n${body}`);
const derive = (step: string, file: string, from: string, to: string) => {
  const s = new TextDecoder().decode(fx(step, file));
  assert.ok(s.includes(from), from);
  return text(s.replace(from, to));
};
const run = async (a: Uint8Array, b: Uint8Array, path: string) => (await unityHandler.diff(a, b, path)) as HandlerOutput & { records: ChangeRecord[] };

test("records: a component property is GameObject → component, by fileID, with exact vector values", async () => {
  const o = await run(fx("03-reparent", "Main.unity"), fx("04-props", "Main.unity"), "Main.unity");
  assert.equal(o.records.length, o.summary.length);
  assert.deepEqual(o.records[1], {
    op: "changed", kind: "property",
    section: [{ label: "Player", id: "240908505" }, { label: "Transform", id: "240908508" }],
    field: ["m_LocalPosition"],
    before: { type: "vector", text: "{x: 0, y: 0, z: 0}", exact: true },
    after: { type: "vector", text: "{x: 1, y: 2, z: 3}", exact: true },
  });
  assert.equal(o.limitations, undefined, "ok: no limitations");
  assert.equal("limitations" in (o.result as object) || "records" in (o.result as object), false, "both are passed beside the result, not in it");
});

test("records: a Material colour, an override chain and a value not stored on one side", async () => {
  const mat = await run(fx("03-reparent", "Red.mat"), fx("04-props", "Red.mat"), "Red.mat");
  assert.deepEqual(mat.records[0], {
    op: "changed", kind: "property", section: [{ label: "Material Red", id: "2100000" }],
    field: ["m_SavedProperties", "m_Colors", "_Color"],
    before: { type: "color", text: "{r: 1, g: 0, b: 0, a: 1}", exact: true },
    after: { type: "color", text: "{r: 0, g: 1, b: 0, a: 1}", exact: true },
  });

  const target = "{fileID: 2301090245094999387, guid: 704f4cb2e17c4a34bbcefcfaffe6172d, type: 3}";
  const ov = await run(fx("12-reorder", "Main.unity"), fx("13-revert-rename-instance", "Main.unity"), "Main.unity");
  assert.deepEqual(ov.records[1], {
    op: "removed", kind: "override", section: [{ label: "Crate", id: "918500363" }],
    field: ["m_Modification", "m_Modifications", target, "m_LocalPosition.x"],
    before: { type: "int", text: "5", exact: true },
  }, "removed: no after value (not saved on that side)");

  const added = await run(fx("04-props", "Red.mat"), derive("04-props", "Red.mat", "    - PixelSnap: 0\n", "    - _Glossiness: 0.5\n"), "Red.mat");
  assert.equal(added.summary[0], "Material Red: m_SavedProperties.m_Floats._Glossiness (not stored) → 0.5");
  assert.deepEqual([added.records[0]!.before, added.records[0]!.after], [undefined, { type: "float", text: "0.5", exact: true }]);
});

test("records: membership rows carry the list field and no values", async () => {
  const o = await run(fx("04-props", "Main.unity"), fx("05-components", "Main.unity"), "Main.unity");
  assert.deepEqual(o.records[0], { op: "membership", kind: "list", section: [{ label: "Player", id: "240908505" }], field: ["m_Component"] });
  assert.deepEqual(o.records[1], { op: "removed", kind: "object", section: [{ label: "Player", id: "240908505" }, { label: "BoxCollider", id: "240908507" }] });
});

test("records: one per change, op and kind equal, summary line i is change i's text, on every editor pair", async () => {
  const steps = ["00-created", "03-reparent", "04-props", "05-components", "12-reorder", "13-revert-rename-instance", "14-delete"];
  for (const file of ["Main.unity", "Crate.prefab", "Red.mat", "Data.asset"]) {
    for (let i = 1; i < steps.length; i++) {
      const o = await run(fx(steps[i - 1]!, file), fx(steps[i]!, file), file);
      const changes = (o.result as { changes: { op: string; kind: string; text: string }[] }).changes;
      assert.equal(o.records.length, changes.length, `${file} ${steps[i]}`);
      changes.forEach((c, j) => {
        assert.deepEqual([o.records[j]!.op, o.records[j]!.kind, o.summary[j]], [c.op, c.kind, c.text]);
        for (const s of o.records[j]!.section) if (s.id !== undefined) assert.match(s.id, /^-?[0-9]{1,20}$/);
      });
    }
  }
});

test("limitations: every partial cause has a code; codes are set where the reason is, never from its text", () => {
  for (const cause of PARTIAL_CAUSES) assert.ok(PARTIAL_CODE[cause], cause);
  assert.deepEqual(Object.keys(PARTIAL_CODE).sort(), [...PARTIAL_CAUSES].sort());

  const repeated = diffBytes(doc("  a: 1\n  a: 2\n  b: 1\n"), doc("  a: 3\n  a: 4\n  b: 2\n"));
  assert.deepEqual([repeated.status, repeated.limitations], ["partial", [{ code: "duplicate_identity", count: 2 }]], "one repeated key on each side");

  const dupKey = diffBytes(fx("04-props", "Red.mat"), derive("04-props", "Red.mat", "    - PixelSnap: 0\n", "    - PixelSnap: 0\n    - PixelSnap: 1\n"));
  assert.deepEqual([dupKey.status, dupKey.limitations], ["partial", [{ code: "duplicate_identity", count: 2 }]], "two entries share the key (the reason counts entries)");

  const ok = diffBytes(fx("03-reparent", "Main.unity"), fx("04-props", "Main.unity"));
  assert.deepEqual([ok.status, ok.limitations], ["ok", undefined]);
});

test("limitations: changes beyond the cap are changes_truncated, counted", () => {
  const many = (v: number) => doc(Array.from({ length: 1100 }, (_, i) => `  k${i}: ${v}\n`).join(""));
  const r = diffBytes(many(1), many(2));
  assert.equal(r.status, "partial");
  assert.deepEqual(r.limitations, [{ code: "changes_truncated", count: r.omittedChanges }]);
});
