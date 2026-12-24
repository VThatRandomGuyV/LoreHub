// Stored limitations and change records (docs/design/replay-findings-bulk-plan.md, sections 6 and
// 7.1): each validation rule accepted and rejected, all or none.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { LimitationCode } from "@lorehub/core";
import { LIMITATION_CODES, RECORD_LIMITS, rebuildRecords, validateLimitations, validateRecords } from "../src/index.ts";

test("limitation codes: the runtime list is exactly core's LimitationCode union", () => {
  // Fails to compile when a code is missing here; the runtime check catches an extra one.
  const all: Record<LimitationCode, true> = {
    unverified_class: true, undecoded_properties: true, failed_objects: true, changes_truncated: true, field_not_compared: true,
    opaque_data_changed: true, unclaimed_bytes: true, class_changed: true, duplicate_identity: true, placeholder_unrecognized: true,
    tile_data_not_decoded: true, compared_as_whole: true, identity_unresolved: true,
  };
  assert.deepEqual([...LIMITATION_CODES].sort(), Object.keys(all).sort());
});

test("limitations: all or none; non-empty for partial, absent or empty otherwise", () => {
  const ok = [{ code: "unverified_class", count: 1 }, { code: "failed_objects", count: 1_000_000 }];
  assert.deepEqual(validateLimitations(ok, "partial"), ok);
  assert.deepEqual(validateLimitations(undefined, "ok"), []);
  assert.deepEqual(validateLimitations([], "ok"), []);
  const rejected: [unknown, string][] = [
    [undefined, "partial"],
    [[], "partial"],
    [ok, "ok"],
    [[{ code: "unknown_code", count: 1 }], "partial"],
    [[{ code: "failed_objects", count: 1 }, { code: "failed_objects", count: 2 }], "partial"],
    [[{ code: "failed_objects", count: 0 }], "partial"],
    [[{ code: "failed_objects", count: 1_000_001 }], "partial"],
    [[{ code: "failed_objects", count: 1.5 }], "partial"],
    [[{ code: "failed_objects", count: 1, note: "x" }], "partial"],
    [LIMITATION_CODES.slice(0, 13).map(code => ({ code, count: 1 })).concat(Array.from({ length: 4 }, () => ({ code: "x" as LimitationCode, count: 1 }))), "partial"],
    ["unverified_class", "partial"],
  ];
  for (const [value, status] of rejected) assert.equal(validateLimitations(value, status), null, JSON.stringify(value));
  // At most 16 entries (13 codes exist, so 17 always repeats or is unknown; the cap still holds on its own).
  assert.equal(validateLimitations(Array.from({ length: 17 }, (_, i) => ({ code: LIMITATION_CODES[i % 13], count: 1 })), "partial"), null);
});

const unityOutput = (changes: object[], extra: string[] = []) => ({
  status: "ok", summary: [...changes.map(c => (c as { text: string }).text), ...extra], warnings: [], result: { changes, identical: false },
});
const unity = (changes: object[]) => ({ status: "diffed", handler: "unity-diff", output: unityOutput(changes) });
const change = { op: "changed", kind: "property", target: "Player/Transform", field: "m_LocalPosition", text: "Player/Transform: m_LocalPosition {x: 0} → {x: 1}" };
const record = {
  op: "changed", kind: "property",
  section: [{ id: "240908505", label: "Player" }, { id: "240908508", label: "Transform" }],
  field: ["m_LocalPosition"],
  before: { type: "vector", text: "{x: 0}", exact: true }, after: { type: "vector", text: "{x: 1}", exact: true },
};

test("records: a valid section is accepted, notes after the change lines included", () => {
  assert.equal(validateRecords([record], unity([change])), true);
  assert.equal(validateRecords([record], { ...unity([change]), output: unityOutput([change], ["Partial comparison: x"]) }), true);
  assert.equal(validateRecords([], unity([])), true);
});

test("records: each rule of section 7.1 rejects the whole file", () => {
  const bad = (r: object, why: string, processing: object = unity([change])) => assert.equal(validateRecords([r], processing as never), false, why);
  assert.equal(validateRecords([record, record], unity([change])), false, "count");
  bad({ ...record, op: "added" }, "op differs from the change's");
  bad({ ...record, kind: "object" }, "kind differs");
  bad(record, "row text differs", { ...unity([change]), output: { ...unityOutput([change]), summary: ["another line"] } });
  bad({ ...record, section: [{ id: "Player", label: "Player" }] }, "unity id grammar");
  bad({ ...record, section: [{ id: "1\u0007", label: "Player" }] }, "control character in id");
  bad({ ...record, section: [] }, "no segment");
  bad({ ...record, section: Array.from({ length: 9 }, () => ({ label: "x" })) }, "more than 8 segments");
  bad({ ...record, section: [{ label: "x".repeat(201) }] }, "label over 200");
  bad({ ...record, section: [{ label: "x", cut: false }] }, "cut is true or absent");
  bad({ ...record, field: Array.from({ length: 17 }, () => "f") }, "more than 16 field segments");
  bad({ ...record, field: ["f".repeat(201)] }, "field segment over 200");
  bad({ ...record, field: Array.from({ length: 6 }, () => "f".repeat(200)) }, "field over 1,024 in all");
  bad({ ...record, field: undefined, fieldCut: true }, "fieldCut without a field");
  bad({ ...record, before: { type: "quaternion", text: "x" } }, "closed type set");
  bad({ ...record, before: { type: "int", text: "1".repeat(201) } }, "value text over 200");
  bad({ ...record, before: { type: "int", text: "1", exact: true, cut: true } }, "exact and cut together");
  bad({ ...record, editorOnly: "yes" }, "flags are true or absent");
  bad({ ...record, summaryIndex: 0 }, "an unknown field");
  // Within every other bound, but 8 labels of 200 three-byte characters are over 4 KiB serialized.
  bad({ ...record, section: Array.from({ length: 8 }, () => ({ label: "\u4e00".repeat(200) })) }, "one record over 4 KiB");
  assert.equal(validateRecords([record], { ...unity([change]), handler: "other" }), false, "only semantic handlers have a grammar");
  assert.equal(validateRecords([record], { ...unity([change]), output: { ...unityOutput([change]), status: "error" } }), false, "only a comparison");
});

test("records: each handler's id grammar", () => {
  const godotChange = { op: "changed", kind: "node", target: "Player", text: "node Player: position 1 → 2" };
  const godot = (id: string) => validateRecords([{ op: "changed", kind: "node", section: [{ id, label: "x" }] }],
    { status: "diffed", handler: "godot-diff", output: { status: "ok", summary: [godotChange.text], warnings: [], result: { changes: [godotChange], identical: false } } });
  for (const id of ["file", "resource", "node:Player/Sprite", "node:.", "sub:Rect_1", "ext:uid:uid://abc", "ext:path:res://a.png", "conn:[\"a\",\"b\",\".\",\"m\"]"]) assert.equal(godot(id), true, id);
  for (const id of ["Player", "node:", "240908505", "object:X"]) assert.equal(godot(id), false, id);

  const event = { op: "changed", kind: "property", name: "Depth", text: "Object MI: Depth 1 → 2" };
  const uasset = (id: string) => validateRecords([{ op: "changed", kind: "property", section: [{ id, label: "x" }] }],
    { status: "diffed", handler: "uasset-diff", output: { status: "ok", summary: ["anything"], warnings: [], result: { status: "ok", changes: [event] } } });
  for (const id of ["asset", "blueprint", "blackboard", "defaults", "package", "object:MI_Rock.Sub", "graph:GG", "node:N1", "variable:G1", "component:C1", "key:K1", "interface:I", "compiled", "widget:Title", "animation:FadeIn"]) assert.equal(uasset(id), true, id);
  for (const id of ["MI_Rock", "file", "graph:", "level:X", "widget:", "compiled:X"]) assert.equal(uasset(id), false, id);
});

test("records: one file's section over 1 MiB is refused", () => {
  const changes = Array.from({ length: 300 }, (_, i) => ({ ...change, text: `line ${i}` }));
  // Each record under 4 KiB (6 labels of 200 three-byte characters), 300 of them over 1 MiB.
  const big = { ...record, section: Array.from({ length: 6 }, () => ({ label: "\u4e00".repeat(200) })) };
  assert.ok(validateRecords([big], unity([change])), "one such record is valid");
  assert.ok(Buffer.byteLength(JSON.stringify(Array.from({ length: 300 }, () => big))) > RECORD_LIMITS.fileBytes);
  assert.equal(validateRecords(changes.map(() => big), unity(changes)), false);
});

test("records: the parent of a whole object is optional, and one id in the handler's grammar (version 13)", () => {
  const added = { op: "added", kind: "object", target: "Canvas/Text", text: "Canvas/Text: added (GameObject)" };
  const row = { op: "added", kind: "object", section: [{ id: "40", label: "Canvas/Text" }] };
  const valid = (r: object) => validateRecords([r], unity([added]));
  assert.equal(valid(row), true, "optional");
  assert.equal(valid({ ...row, parent: "-8679921383154817045" }), true);
  for (const [parent, why] of [["Canvas", "a name"], ["", "empty"], ["30\n", "a control character"], [30, "a number"], [null, "null"], [["30"], "a list"], ["3".repeat(RECORD_LIMITS.id + 1), "over the id limit"]] as const) {
    assert.equal(valid({ ...row, parent }), false, why);
  }
  assert.deepEqual(rebuildRecords([{ ...row, parent: "30", extra: 1 }, row]), [{ ...row, parent: "30" }, row], "kept when stored, absent when not");
});

test("rebuildRecords keeps only the allow-listed fields", () => {
  const rebuilt = rebuildRecords([{ ...record, extra: "x", section: [{ id: "1", label: "P", secret: "s" }], before: { type: "int", text: "1", exact: true, raw: "r" } }]);
  assert.deepEqual(rebuilt, [{ op: "changed", kind: "property", section: [{ id: "1", label: "P" }], field: ["m_LocalPosition"], before: { type: "int", text: "1", exact: true }, after: record.after }]);
});
