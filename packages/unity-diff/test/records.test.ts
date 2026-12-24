// Processor version 7 (docs/design/replay-findings-bulk-plan.md, sections 6 and 7.1): typed
// limitations and change records, value by value, on editor-saved pairs and derived edits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ChangeRecord, HandlerOutput } from "@lorehub/core";
import { diffBytes, unityHandler } from "../src/index.ts";
import type { Ref } from "../src/read.ts";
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

test("F170: a component's GameObject is an id only when it is one valid GameObject on both sides", async () => {
  const head = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";
  const player = "--- !u!1 &10\nGameObject:\n  m_Component:\n  - component: {fileID: 11}\n  m_Name: Player\n";
  const transform = (x: number) => `--- !u!4 &11\nTransform:\n  m_GameObject: {fileID: 10}\n  m_LocalPosition: {x: ${x}, y: 0, z: 0}\n  m_Children: []\n  m_Father: {fileID: 0}\n`;
  const duplicate = "--- !u!1 &10\nGameObject:\n  m_Component: []\n  m_Name: Other\n";
  const scene = (x: number, ...docs: string[]) => text(head + docs.join("") + transform(x));
  const sectionOf = async (a: Uint8Array, b: Uint8Array) => {
    const o = await run(a, b, "S.unity");
    const r = o.records.find(r => r.kind === "property" && r.field?.[0] === "m_LocalPosition");
    assert.ok(r, o.summary.join("\n"));
    return r.section;
  };
  assert.deepEqual(await sectionOf(scene(0, player), scene(1, player)), [{ label: "Player", id: "10" }, { label: "Transform", id: "11" }], "unique on both sides: an id");
  for (const [name, a, b] of [
    ["duplicated in the earlier version", scene(0, player, duplicate), scene(1, player)],
    ["duplicated in the current version", scene(0, player), scene(1, player, duplicate)],
    ["missing in the earlier version", scene(0), scene(1, player)],
    ["missing in the current version", scene(0, player), scene(1)],
  ] as const) {
    const section = await sectionOf(a, b);
    assert.equal(section[0]!.id, undefined, `${name}: the GameObject segment has no id`);
    assert.equal(section[1]!.id, "11", `${name}: the component itself is still matched by its fileID`);
  }
});

test("F171, #81: an added or removed override shows the reference it sets as its value; one with a value and a reference shows both, never exact", async () => {
  const G = "0123456789abcdef0123456789abcdef", M = "fedcba9876543210fedcba9876543210";
  const entry = (path: string, value: string, ref: string) => `    - target: {fileID: 7, guid: ${G}, type: 3}\n      propertyPath: ${path}\n      value: ${value}\n      objectReference: ${ref}\n`;
  const name = entry("m_Name", "Crate", "{fileID: 0}");
  const inst = (...mods: string[]) => text(`%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!1001 &5\nPrefabInstance:\n  m_ObjectHideFlags: 0\n  m_Modification:\n    serializedVersion: 3\n    m_TransformParent: {fileID: 0}\n    m_Modifications:\n${mods.join("")}    m_RemovedComponents: []\n    m_RemovedGameObjects: []\n    m_AddedGameObjects: []\n    m_AddedComponents: []\n  m_SourcePrefab: {fileID: 100100000, guid: ${G}, type: 3}\n`);
  const ref = `{fileID: 2100000, guid: ${M}, type: 2}`;
  const material = entry("m_Materials.Array.data[0]", "", ref);
  const plain = entry("m_LocalPosition.x", "5", "{fileID: 0}");

  const added = await run(inst(name), inst(name, material, plain), "S.unity");
  assert.equal(added.records.length, added.summary.length, "one record per row");
  assert.equal(added.summary.length, 2, added.summary.join("\n"));
  assert.match(added.summary[0]!, new RegExp(`override added: m_Materials\\.Array\\.data\\[0\\] on .* = \\{fileID: 2100000, guid: ${M}, type: 2\\} \\(objectReference\\)$`));
  assert.deepEqual(added.records[0]!.after, { type: "ref", text: ref, exact: true }, "the reference it sets, as the row shows it");
  assert.deepEqual(added.records[1]!.after, { type: "int", text: "5", exact: true }, "without a reference: unchanged");

  const removed = await run(inst(name, material, plain), inst(name), "S.unity");
  assert.equal(removed.records.length, removed.summary.length);
  assert.match(removed.summary[0]!, new RegExp(`override removed: m_Materials\\.Array\\.data\\[0\\] on .* \\(was \\{fileID: 2100000, guid: ${M}, type: 2\\} \\(objectReference\\)\\)$`));
  assert.deepEqual(removed.records[0]!.before, { type: "ref", text: ref, exact: true });
  assert.deepEqual(removed.records[1]!.before, { type: "int", text: "5", exact: true });

  // Two additions with one value and different references: distinct record texts, neither exact (never folded).
  const [a1, a2] = [await run(inst(name), inst(name, entry("m_Slot", "3", ref)), "S.unity"), await run(inst(name), inst(name, entry("m_Slot", "3", `{fileID: 2100000, guid: ${G}, type: 2}`)), "S.unity")];
  assert.deepEqual(a1.records[0]!.after, { type: "other", text: `3 (objectReference ${ref})` }, "value and reference, as the row shows them; not exact");
  assert.notEqual(a1.records[0]!.after!.text, a2.records[0]!.after!.text);
  assert.ok(!a1.records[0]!.after!.exact && !a2.records[0]!.after!.exact);

  // A long value: cut, never shown as complete.
  const long = await run(inst(name), inst(name, entry("m_Text", "x".repeat(300), ref)), "S.unity");
  assert.equal(long.records[0]!.after!.cut, true);
  assert.equal(long.records[0]!.after!.exact, undefined);
  assert.ok(long.records[0]!.after!.text.length <= 200);
});

test("F171: a large reference-valued override needing escapes is cut from bounded rendering, never escaped whole", async () => {
  const G = "0123456789abcdef0123456789abcdef", M = "fedcba9876543210fedcba9876543210";
  const ref = `{fileID: 2100000, guid: ${M}, type: 2}`;
  const N = 1_000_000;
  // A double-quoted value: a leading tab, then a million control characters (each \u0001 in JSON).
  const big = `    - target: {fileID: 7, guid: ${G}, type: 3}\n      propertyPath: m_Text\n      value: "\\t${"\\x01".repeat(N)}"\n      objectReference: ${ref}\n`;
  const name = `    - target: {fileID: 7, guid: ${G}, type: 3}\n      propertyPath: m_Name\n      value: Crate\n      objectReference: {fileID: 0}\n`;
  const inst = (...mods: string[]) => text(`%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!1001 &5\nPrefabInstance:\n  m_ObjectHideFlags: 0\n  m_Modification:\n    serializedVersion: 3\n    m_TransformParent: {fileID: 0}\n    m_Modifications:\n${mods.join("")}    m_RemovedComponents: []\n    m_RemovedGameObjects: []\n    m_AddedGameObjects: []\n    m_AddedComponents: []\n  m_SourcePrefab: {fileID: 100100000, guid: ${G}, type: 3}\n`);

  // Every string escaped while diffing is bounded by the display limit (200), plus the cut mark.
  const stringify = JSON.stringify;
  let longest = 0;
  JSON.stringify = ((v: unknown, ...rest: unknown[]) => {
    if (typeof v === "string") longest = Math.max(longest, v.length);
    return (stringify as (...a: unknown[]) => string)(v, ...rest);
  }) as typeof JSON.stringify;
  let added: Awaited<ReturnType<typeof run>>, removed: Awaited<ReturnType<typeof run>>;
  try {
    added = await run(inst(name), inst(name, big), "S.unity");
    removed = await run(inst(name, big), inst(name), "S.unity");
  } finally {
    JSON.stringify = stringify;
  }
  assert.ok(longest <= 201, `a string of ${longest} characters was escaped`);

  for (const [o, side] of [[added, "after"], [removed, "before"]] as const) {
    assert.equal(o.records.length, o.summary.length, "one record per row");
    assert.equal(o.summary.length, 1, o.summary.join("\n"));
    const v = o.records[0]![side]!;
    assert.equal(v.type, "other");
    assert.equal(v.cut, true, "the value was cut");
    assert.equal(v.exact, undefined, "never exact");
    assert.ok(v.text.length <= 200 && v.text.startsWith(`"\\t\\u0001\\u0001`), v.text.slice(0, 40));
    assert.ok(v.text.includes(`(objectReference ${ref})`), "the reference is still shown");
  }
  assert.match(added.summary[0]!, /override added: m_Text on .* = "\\t\\u0001.*… \(objectReference \{fileID: 2100000, guid: fedcba9876543210fedcba9876543210, type: 2\}\)$/);
  assert.match(removed.summary[0]!, /override removed: m_Text on .* \(was "\\t\\u0001.*… \(objectReference \{fileID: 2100000, guid: fedcba9876543210fedcba9876543210, type: 2\}\)\)$/);
});

test("F171: bounded showRef and showScalar give the same text as cutting the whole rendering", async () => {
  const { cut, showRefBounded, showScalarBounded } = await import("../src/values.ts");
  const long = "7".repeat(500), pair = "a".repeat(198) + "😀" + "b".repeat(10);
  for (const r of [{ k: "r" as const, fileID: long }, { k: "r" as const, fileID: "5", guid: long, type: "3" }, { k: "r" as const, fileID: long, guid: "g", type: "2" }, { k: "r" as const, fileID: "1", guid: pair, type: "2" }, { k: "r" as const, fileID: "5", guid: "abc", type: "3" }] as Ref[]) {
    const whole = r.guid === undefined ? `{fileID: ${r.fileID}}` : `{fileID: ${r.fileID}, guid: ${r.guid}, type: ${r.type}}`;
    assert.deepEqual(showRefBounded(r, null), { text: cut(whole, 200), cut: whole.length > 200 }, whole.slice(0, 30));
  }
  for (const t of ["plain", "x".repeat(200), "x".repeat(201), "", " lead", "\t".repeat(40), "\t".repeat(30), "\u0001".repeat(250)]) {
    const whole = t === "" || /^\s|\s$|[\x00-\x1f]/.test(t) ? JSON.stringify(t) : t;
    const before = whole === t ? cut(t, 200) : cut(JSON.stringify(cut(t, 200)), 200); // showScalar before F171
    assert.deepEqual(showScalarBounded(t), { text: before, cut: whole.length > 200 }, JSON.stringify(t).slice(0, 20));
  }
});
