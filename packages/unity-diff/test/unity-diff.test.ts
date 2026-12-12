// unity-diff semantics: editor-saved pairs (Unity 6000.3.19f1, fixtures/README.md) and
// hand-derived cases for the Y1 acceptance criteria (docs/design/unity-diff-research.md, 9.10).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HandlerOutput } from "@lorehub/core";
import { diffBytes, formatText, MAX_CHANGES, readUnityBytes, unityHandler, type UnityDiffResult } from "../src/index.ts";
import { tupleKey } from "../src/values.ts";

const fx = (step: string, file: string) => readFileSync(fileURLToPath(new URL(`./fixtures/unity-6000.3.19f1/${step}/${file}`, import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);
const str = (b: Uint8Array) => new TextDecoder().decode(b);
const diff = (from: string, to: string, file: string) => diffBytes(fx(from, file), fx(to, file), { path: file });
const lines = (r: UnityDiffResult) => r.changes.map(c => c.text);
/** An editor file with a textual edit (each `[from, to]` must occur). */
function derive(step: string, file: string, ...edits: [string | RegExp, string][]): Uint8Array {
  let s = str(fx(step, file));
  for (const [from, to] of edits) {
    const next = s.replace(from, to);
    assert.notEqual(next, s, `edit not applied: ${from}`);
    s = next;
  }
  return text(s);
}
const HEAD = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";
const unity = (...docs: string[]) => text(HEAD + docs.join(""));
const GUID = "704f4cb2e17c4a34bbcefcfaffe6172d";
const go = (id: string, name: string, components: string[]) =>
  `--- !u!1 &${id}\nGameObject:\n  m_Component:\n${components.map(c => `  - component: {fileID: ${c}}\n`).join("")}  m_Name: ${name}\n`;
const tr = (id: string, goId: string, father: string, children: string[] = []) =>
  `--- !u!4 &${id}\nTransform:\n  m_GameObject: {fileID: ${goId}}\n  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}\n  m_Children:${children.length ? "\n" + children.map(c => `  - {fileID: ${c}}\n`).join("") : " []\n"}  m_Father: {fileID: ${father}}\n`;

// ---- Editor-saved pairs ------------------------------------------------------------------------

test("criterion 2: unchanged resaves (same session, second session, after a source-prefab edit) are identical", () => {
  for (const file of ["Main.unity", "Crate.prefab", "Red.mat", "Data.asset"]) {
    for (const [a, b] of [["00-created", "01-resave"], ["14-delete", "20-session2-resave"]]) {
      const r = diff(a, b, file);
      assert.deepEqual([r.status, r.identical, r.changes, r.warnings], ["ok", true, [], []], `${file} ${a} → ${b}`);
    }
  }
  const r = diff("11a-source-edit", "11b-scene-resave-after-source-edit", "Main.unity");
  assert.deepEqual([r.identical, formatText(r)], [true, ["No changes"]]);
});

test("criterion 1: fileIDs beyond 2^53 and 2^63−1 are kept and matched as text", () => {
  const { docs } = readUnityBytes(fx("14-delete", "Main.unity"));
  assert.equal(docs.at(-1)!.fileId, "9223372036854775807");
  assert.equal(docs.at(-1)!.type, "SceneRoots");
  const crate = readUnityBytes(fx("14-delete", "Crate.prefab")).docs;
  assert.ok(crate.some(d => d.fileId === "549410728460453990"), "a fileID beyond 2^53, exact");
  // 549410728460453990 and ...991 are one apart, beyond the precision of a JavaScript number.
  assert.equal(Number("549410728460453990"), Number("549410728460453991"));
  const r = diffBytes(fx("14-delete", "Crate.prefab"), derive("14-delete", "Crate.prefab", [/&549410728460453990\n/, "&549410728460453991\n"]), { path: "Crate.prefab" });
  assert.deepEqual(r.changes.filter(c => c.kind === "object").map(c => c.op), ["removed", "added"], "a one-apart id is another object");
});

test("criterion 1: a negative fileID (derived: an editor id rewritten everywhere) is matched exactly", () => {
  const neg = (step: string) => derive(step, "Main.unity", [/1869575922/g, "-8679921383154817045"]);
  const r = diffBytes(neg("01-resave"), neg("02-rename"), { path: "Main.unity" });
  assert.deepEqual(lines(r), ["Boss: m_Name Enemy → Boss"]);
  assert.ok(readUnityBytes(neg("02-rename")).docs.some(d => d.fileId === "-8679921383154817045"));
});

test("criterion 3: a rename is one m_Name line", () => {
  const r = diff("01-resave", "02-rename", "Main.unity");
  assert.deepEqual([r.status, lines(r)], ["ok", ["Boss: m_Name Enemy → Boss"]]);
  assert.equal(r.after!.class, "Scene");
});

test("criterion 2 and 3: a reparent gives m_Father, m_Children and m_Roots changes with labels, and no rotation lines", () => {
  const r = diff("02-rename", "03-reparent", "Main.unity");
  assert.equal(r.status, "ok");
  assert.deepEqual(lines(r), [
    "Player/Transform: m_Children added Player/Boss/Transform; removed Player/Eye/Transform",
    "Eye/Transform: m_Father Player/Transform → none",
    "Player/Boss/Transform: m_Father none → Player/Transform",
    "SceneRoots: m_Roots added Eye/Transform; removed Boss/Transform",
  ]);
  assert.deepEqual(r.warnings, ["6 values differ only in the sign of zero and are treated as equal (Transform m_LocalRotation)"]);
});

test("criterion 3: property edits in a scene, a material and a ScriptableObject give one line each", () => {
  assert.deepEqual(lines(diff("03-reparent", "04-props", "Main.unity")), [
    "Player/BoxCollider: m_Size {x: 1, y: 1, z: 1} → {x: 2, y: 1, z: 1}",
    "Player/Transform: m_LocalPosition {x: 0, y: 0, z: 0} → {x: 1, y: 2, z: 3}",
  ]);
  const mat = diff("03-reparent", "04-props", "Red.mat");
  assert.deepEqual([mat.after!.class, lines(mat)], ["Material", ["Material Red: m_SavedProperties.m_Colors._Color {r: 1, g: 0, b: 0, a: 1} → {r: 0, g: 1, b: 0, a: 1}"]]);
  const data = diff("03-reparent", "04-props", "Data.asset");
  assert.deepEqual([data.after!.class, lines(data)], ["MonoBehaviour LoreHubY1Data", [
    "MonoBehaviour LoreHubY1Data Data: count 3 → 4",
    "MonoBehaviour LoreHubY1Data Data: label start → World Pass Contract #2",
  ]], "World Pass Contract #2 is written plain and kept whole (Unity has no comments)");
});

test("criterion 3: a component add or remove is one object line plus one m_Component membership line", () => {
  assert.deepEqual(lines(diff("04-props", "05-components", "Main.unity")), [
    "Player: m_Component removed Player/BoxCollider",
    "Player/BoxCollider: removed (BoxCollider)",
    "Player/Boss: m_Component added Player/Boss/Rigidbody",
    "Player/Boss/Rigidbody: added (Rigidbody)",
  ]);
});

test("criterion 3 and 11: a reorder gives order lines and no membership line", () => {
  assert.deepEqual(lines(diff("11b-scene-resave-after-source-edit", "12-reorder", "Main.unity")), [
    "Player/Boss: m_Component order changed (moved Player/Boss/Rigidbody)",
    "SceneRoots: m_Roots order changed (moved Eye/Transform)",
  ]);
});

test("criterion 5 and Y-D5: added prefab instances are one line each with their override count; two instances stay separate", () => {
  const r = diff("05-components", "06-instances", "Main.unity");
  assert.deepEqual(lines(r), [
    `CrateB: added (prefab instance of {fileID: 100100000, guid: ${GUID}, type: 3}, 12 overrides)`,
    `Crate: added (prefab instance of {fileID: 100100000, guid: ${GUID}, type: 3}, 11 overrides)`,
    "SceneRoots: m_Roots added Crate, CrateB",
  ]);
  assert.deepEqual([r.coverage!.prefabInstances.before, r.coverage!.prefabInstances.after], [0, 2]);
});

test("criterion 6 and 9: instance edits give set and added-record lines; placeholders and added objects are their own lines", () => {
  const r = diff("06-instances", "07-instance-edits", "Main.unity");
  assert.equal(r.status, "ok");
  assert.deepEqual(lines(r), [
    `CrateB: m_Modification.m_RemovedComponents added {fileID: 1868532534564593914, guid: ${GUID}, type: 3}`,
    `CrateB: m_Modification.m_RemovedGameObjects added {fileID: 5450106969674288145, guid: ${GUID}, type: 3}`,
    `Crate: m_Modification.m_AddedGameObjects added Crate[7418284652805137825]/Extra/Transform (target {fileID: 7418284652805137825, guid: ${GUID}, type: 3}, insertIndex -1)`,
    `Crate: m_Modification.m_AddedComponents added Crate[549410728460453990]/Rigidbody (target {fileID: 549410728460453990, guid: ${GUID}, type: 3}, insertIndex -1)`,
    "placeholder for 549410728460453990 in Crate: added",
    "placeholder for 7418284652805137825 in Crate: added",
    "Crate[549410728460453990]/Rigidbody: added (Rigidbody)",
    "Crate[7418284652805137825]/Extra: added (GameObject)",
    "Crate[7418284652805137825]/Extra/Transform: added (Transform)",
  ]);
  assert.deepEqual([r.coverage!.placeholders.before, r.coverage!.placeholders.after], [0, 2]);
});

test("criterion 9: a reference to an existing placeholder is one line", () => {
  assert.deepEqual(lines(diff("07-instance-edits", "08-stripped", "Main.unity")), [
    "Player/MonoBehaviour LoreHubY1Ref: target none → placeholder for 7418284652805137825 in Crate",
  ]);
});

test("criterion 10: variant edits (override, added component, added child) give the expected lines", () => {
  const r = diff("09-variant", "10-variant-edit", "CrateVariant.prefab");
  assert.equal(r.after!.class, "Prefab variant");
  assert.equal(r.status, "ok");
  const I = "&4971807602309760853";
  assert.deepEqual(lines(r), [
    `placeholder for 549410728460453990 in ${I}: added`,
    ...["x", "y", "z"].map(c => `${I}: override m_LocalScale.${c} on {fileID: 7418284652805137825, guid: ${GUID}, type: 3}: 2 → 3`),
    `${I}: m_Modification.m_AddedGameObjects added ${I}[2301090245094999387]/Handle/Transform (target {fileID: 2301090245094999387, guid: ${GUID}, type: 3}, insertIndex -1)`,
    `${I}: m_Modification.m_AddedComponents added ${I}[549410728460453990]/Rigidbody (target {fileID: 549410728460453990, guid: ${GUID}, type: 3}, insertIndex -1)`,
    `${I}[2301090245094999387]/Handle: added (GameObject)`,
    `${I}[549410728460453990]/Rigidbody: added (Rigidbody)`,
    `placeholder for 2301090245094999387 in ${I}: added`,
    `${I}[2301090245094999387]/Handle/Transform: added (Transform)`,
  ]);
});

test("criterion 5: an override change, an instance rename and a revert (override removed) each give one line", () => {
  assert.deepEqual(lines(diff("12-reorder", "13-revert-rename-instance", "Main.unity")), [
    `CrateC: override m_Name on {fileID: 549410728460453990, guid: ${GUID}, type: 3}: CrateB → CrateC`,
    ...["x", "y", "z"].map((c, i) => `Crate: override removed: m_LocalPosition.${c} on {fileID: 2301090245094999387, guid: ${GUID}, type: 3} (was ${i ? 0 : 5})`),
  ]);
});

test("deleting an instance and a GameObject removes their objects and roots", () => {
  assert.deepEqual(lines(diff("13-revert-rename-instance", "14-delete", "Main.unity")), [
    `CrateC: removed (prefab instance of {fileID: 100100000, guid: ${GUID}, type: 3}, 12 overrides)`,
    "Eye: removed (GameObject)",
    "Eye/Transform: removed (Transform)",
    "SceneRoots: m_Roots removed Eye/Transform, CrateC",
  ]);
});

test("the reader decodes every probe string exactly as the C# generator assigned it", () => {
  const data = readUnityBytes(fx("04-props", "Data.asset")).docs[0].body;
  const value = (k: string) => data.values[data.keys.indexOf(k)];
  const probes = value("probes");
  assert.equal(probes.k, "q");
  const repeat = (s: string, n: number) => Array(n).fill(s).join(" ");
  // Must match LoreHubY1Generator.ProbeStrings (scripts/unity-y1/generator). Non-ASCII built from code points.
  const expected = [
    "World Pass Contract #1", "#hash first", "010", "No", "yes", "y", "~", "null", "true",
    "- dash", "a: b", ": colon first", " leading space", "trailing space ", "tab\there",
    "line1\nline2", `${String.fromCodePoint(0xfc, 0xf1, 0xed)} ${String.fromCodePoint(0x65e5, 0x672c)}`, "'single'", "\"double\"", "{brace}",
    "[bracket]", "*star", "&amp", "!bang", "%pct", "@at", "`tick", "", "---",
    "--- !u!1 &5", "0x3F800000", "1e5", "0e000000000000000", "back\\slash",
    repeat("long words wrap", 30),
    `emoji ${String.fromCodePoint(0x1f600)} here`, "cr\rhere", "x".repeat(300),
    " quoted " + repeat("long words wrap", 20),
    "key: value # not a comment", "ends with colon:",
  ];
  assert.deepEqual(probes.k === "q" && probes.items.map(i => (i.k === "s" ? i.text : "<not a scalar>")), expected);
  const bigValue = value("bigValue");
  assert.deepEqual(bigValue, { k: "s", text: "9007199254740993", plain: true }, "never converted to a number");
  const longs = [2n ** 63n - 1n, -(2n ** 63n), 9007199254740993n, -1n].map(v => {
    const b = Buffer.alloc(8);
    b.writeBigInt64LE(v);
    return b.toString("hex");
  }).join("");
  assert.equal(value("longs").k === "s" && (value("longs") as { text: string }).text, longs);
});

// ---- Zero sign and byte identity (criterion 2, F129) ------------------------------------------

test("criterion 2: a file whose only differences are normalized zeros is not identical, has no lines, and warns with a count", () => {
  const before = fx("04-props", "Main.unity");
  const after = derive("04-props", "Main.unity", ["m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}\n  m_LocalPosition: {x: 1, y: 2, z: 3}", "m_LocalRotation: {x: -0, y: -0, z: 0, w: 1}\n  m_LocalPosition: {x: 1, y: 2, z: 3}"]);
  const r = diffBytes(before, after);
  assert.deepEqual([r.status, r.identical, r.changes, r.warnings], ["ok", false, [], ["2 values differ only in the sign of zero and are treated as equal (Transform m_LocalRotation)"]]);
  assert.match(formatText(r)[0], /^No semantic changes/);
});

test("criterion 2: -0 → 0 in a MonoBehaviour float, a quoted scalar, an override value, or another Transform field is a change", () => {
  const data = diffBytes(fx("04-props", "Data.asset"), derive("04-props", "Data.asset", ["  - -0\n", "  - 0\n"]));
  assert.equal(data.changes.length, 1);
  assert.match(data.changes[0].text, /: floats \[/);
  const rot = "m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}\n  m_LocalPosition: {x: 1, y: 2, z: 3}";
  const quoted = diffBytes(fx("04-props", "Main.unity"), derive("04-props", "Main.unity", [rot, rot.replace("x: 0", "x: '-0'")]));
  assert.deepEqual(lines(quoted), ["Player/Transform: m_LocalRotation {x: 0, y: 0, z: 0, w: 1} → {x: -0, y: 0, z: 0, w: 1}"]);
  const position = diffBytes(fx("04-props", "Main.unity"), derive("04-props", "Main.unity", ["m_LocalScale: {x: 1, y: 1, z: 1}\n  m_ConstrainProportionsScale: 0\n  m_Children:\n  - {fileID: 1869575924}", "m_LocalScale: {x: 1, y: 1, z: -0}\n  m_ConstrainProportionsScale: 0\n  m_Children:\n  - {fileID: 1869575924}"]));
  assert.equal(position.changes.length, 1, "m_LocalScale is not in the evidenced table");
  const override = (v: string) => derive("07-instance-edits", "Main.unity", ["propertyPath: m_LocalRotation.x\n      value: 0", `propertyPath: m_LocalRotation.x\n      value: ${v}`]);
  const ov = diffBytes(fx("07-instance-edits", "Main.unity"), override("-0"));
  assert.deepEqual(ov.changes.map(c => [c.kind, c.before, c.after]), [["override", "0", "-0"]]);
});

test("criterion 2: a fileID, guid or propertyPath differing only by -0 against 0 is not one identity", () => {
  // A -0 fileID is not canonical: the reference is malformed (compared generically, partial), never a match.
  const m = diffBytes(fx("04-props", "Main.unity"), derive("04-props", "Main.unity", ["m_Father: {fileID: 0}\n  m_LocalEulerAnglesHint", "m_Father: {fileID: -0}\n  m_LocalEulerAnglesHint"]));
  assert.equal(m.status, "partial");
  // The malformed father also breaks the hierarchy walk: the label falls back to the fileID.
  assert.deepEqual(lines(m), ["&240908505/Transform: m_Father none → {fileID: -0}"]);
  assert.match(m.partialReasons![0], /current version: 1 mapping has a fileID key but is not an exact reference/);
  // In a header, -0 is an error, never a document id.
  assert.equal(diffBytes(fx("04-props", "Main.unity"), derive("04-props", "Main.unity", ["--- !u!29 &1\n", "--- !u!29 &-0\n"])).status, "error");
  // A propertyPath "-0" and "0" are two overrides.
  const p = (v: string) => derive("07-instance-edits", "Main.unity", ["propertyPath: m_LocalRotation.x\n", `propertyPath: ${v}\n`]);
  assert.deepEqual(diffBytes(p("0"), p("-0")).changes.map(c => [c.op, c.field]), [["added", "-0"], ["removed", "0"]]);
});

// ---- References (criterion 4, F131) -----------------------------------------------------------

test("criterion 4: a reference differing only in guid or only in type is one change; key order is no change", () => {
  const ref = "m_Script: {fileID: 11500000, guid: 5c18b0b12fc33ea4f9f4fed397e30eb1, type: 3}";
  const base = fx("04-props", "Main.unity");
  const guid = diffBytes(base, derive("04-props", "Main.unity", [ref, ref.replace("5c18", "5c19")]));
  assert.deepEqual([guid.status, guid.changes.length, guid.changes[0].field], ["ok", 1, "m_Script"]);
  const type = diffBytes(base, derive("04-props", "Main.unity", [ref, ref.replace("type: 3", "type: 2")]));
  assert.deepEqual([type.status, type.changes.length], ["ok", 1]);
  const order = diffBytes(base, derive("04-props", "Main.unity", [ref, "m_Script: {type: 3, guid: 5c18b0b12fc33ea4f9f4fed397e30eb1, fileID: 11500000}"]));
  assert.deepEqual([order.status, order.identical, order.changes], ["ok", false, []]);
});

test("criterion 4: malformed references are compared generically and partial; a user mapping with only guid is ordinary data", () => {
  const ref = "m_Script: {fileID: 11500000, guid: 5c18b0b12fc33ea4f9f4fed397e30eb1, type: 3}";
  for (const bad of [
    "m_Script: {fileID: 011500000, guid: 5c18b0b12fc33ea4f9f4fed397e30eb1, type: 3}",
    "m_Script: {fileID: 11500000, guid: 5C18B0B12FC33EA4F9F4FED397E30EB1, type: 3}",
    "m_Script: {fileID: 11500000, GUID: 5c18b0b12fc33ea4f9f4fed397e30eb1, type: 3}",
    "m_Script: {fileID: 11500000, guid: 5c18b0b12fc33ea4f9f4fed397e30eb1}",
    "m_Script: {fileID: 11500000, guid: 5c18b0b12fc33ea4f9f4fed397e30eb1, type: 3, extra: 1}",
    "m_Script: {fileID: '11500000', guid: 5c18b0b12fc33ea4f9f4fed397e30eb1, type: 3}",
  ]) {
    const r = diffBytes(fx("04-props", "Main.unity"), derive("04-props", "Main.unity", [ref, bad]));
    assert.equal(r.status, "partial", bad);
    assert.deepEqual(r.changes.map(c => c.field), ["m_Script"], bad);
    assert.match(r.partialReasons![0], /not an exact reference/);
  }
  const user = diffBytes(fx("04-props", "Data.asset"), derive("04-props", "Data.asset", ["  offset: {x: 1, y: 2, z: 3}", "  offset: {guid: 1, type: 2}"]));
  assert.deepEqual([user.status, user.changes.length], ["ok", 1]);
});

test("an unresolved local reference gives a counted warning", () => {
  const r = diffBytes(fx("04-props", "Main.unity"), derive("04-props", "Main.unity", ["other: {fileID: 1869575922}", "other: {fileID: 42}"]));
  assert.deepEqual(lines(r), ["Player/MonoBehaviour LoreHubY1Ref: other Player/Boss → {fileID: 42}"]);
  assert.deepEqual(r.warnings, ["current version: 1 reference points to an object not in this file"]);
});

// ---- Overrides and sets (criteria 5, 6) --------------------------------------------------------

test("criterion 5: a repeated override key leaves all its entries out on both sides", () => {
  const name = `    - target: {fileID: 549410728460453990, guid: ${GUID}, type: 3}\n      propertyPath: m_Name\n      value: CrateB\n      objectReference: {fileID: 0}\n`;
  const twice = derive("07-instance-edits", "Main.unity", [name, name + name.replace("CrateB", "Other")]);
  const r = diffBytes(fx("07-instance-edits", "Main.unity"), twice);
  assert.equal(r.status, "partial");
  assert.deepEqual(r.changes, [], "neither the kept nor the repeated entry is claimed");
  assert.match(r.partialReasons!.join(), /3 entries of overrides, sets or Material property lists share a key and were left out on both sides \(for example &586358337: m_Modifications\)/);
});

test("criterion 5: override keys built from texts with |, /, spaces or . do not collide", () => {
  assert.notEqual(tupleKey(["a|b", "c"]), tupleKey(["a", "b|c"]));
  assert.notEqual(tupleKey(["a/b", "c"]), tupleKey(["a", "b/c"]));
  assert.notEqual(tupleKey(["a b", "c"]), tupleKey(["a", "b c"]));
  assert.notEqual(tupleKey(["a.b", "c"]), tupleKey(["a", "b.c"]));
  const edit = (path: string) => derive("07-instance-edits", "Main.unity", ["propertyPath: m_LocalRotation.x\n", `propertyPath: ${path}\n`], ["propertyPath: m_LocalRotation.y\n", `propertyPath: ${path}.y\n`]);
  // "a.b" + ".y" against "a" + ".b.y": distinct paths, each compared by its exact text.
  const r = diffBytes(edit("a.b"), edit("a.b"));
  assert.deepEqual([r.identical, r.status], [true, "ok"]);
});

test("criterion 6: a repeated set key is partial with its entries left out", () => {
  const removed = `    m_RemovedComponents:\n    - {fileID: 1868532534564593914, guid: ${GUID}, type: 3}\n`;
  const twice = derive("07-instance-edits", "Main.unity", [removed, removed + `    - {fileID: 1868532534564593914, guid: ${GUID}, type: 3}\n`]);
  const r = diffBytes(fx("06-instances", "Main.unity"), twice);
  assert.equal(r.status, "partial");
  assert.ok(!lines(r).some(l => l.includes("m_RemovedComponents")), "the repeated member is not claimed");
  assert.match(r.partialReasons!.join(), /2 entries .* share a key/);
});

test("criterion 7: lists with keyed names elsewhere stay ordered (a MonoBehaviour m_Floats or m_Modifications, a nested m_SavedProperties)", () => {
  const field = (body: string) => unity(`--- !u!114 &1\nMonoBehaviour:\n  m_EditorClassIdentifier: Assembly-CSharp::Probe\n${body}`);
  for (const [name, a, b] of [
    ["m_Floats", "  m_Floats:\n  - a: 1\n  - b: 2\n", "  m_Floats:\n  - b: 2\n  - a: 1\n"],
    ["m_Modifications", "  m_Modifications:\n  - a: 1\n  - b: 2\n", "  m_Modifications:\n  - b: 2\n  - a: 1\n"],
    ["nested.m_SavedProperties.m_Colors", "  nested:\n    m_SavedProperties:\n      m_Colors:\n      - a: 1\n      - b: 2\n", "  nested:\n    m_SavedProperties:\n      m_Colors:\n      - b: 2\n      - a: 1\n"],
  ]) {
    const r = diffBytes(field(a), field(b));
    assert.deepEqual([r.status, r.changes.length, r.changes[0].field], ["ok", 1, name], name);
    assert.match(r.changes[0].text, /\[\{a: 1\}, \{b: 2\}\] → \[\{b: 2\}, \{a: 1\}\]/, "an ordered sequence, compared whole");
  }
  // The real Material list is keyed: moving an entry is no change.
  const mat = derive("04-props", "Red.mat", ["    - PixelSnap: 0\n    - _EnableExternalAlpha: 0\n", "    - _EnableExternalAlpha: 0\n    - PixelSnap: 0\n"]);
  assert.deepEqual(diffBytes(fx("04-props", "Red.mat"), mat).changes, []);
});

test("Material keyed lists: an added, removed or changed property is one line; a repeated key is partial", () => {
  const r = diffBytes(fx("04-props", "Red.mat"), derive("04-props", "Red.mat", ["    - PixelSnap: 0\n", "    - _Glossiness: 0.5\n"], ["    - _EnableExternalAlpha: 0\n", "    - _EnableExternalAlpha: 1\n"]));
  assert.deepEqual(lines(r), [
    "Material Red: m_SavedProperties.m_Floats._Glossiness (not stored) → 0.5",
    "Material Red: m_SavedProperties.m_Floats._EnableExternalAlpha 0 → 1",
    "Material Red: m_SavedProperties.m_Floats.PixelSnap 0 → (not stored)",
  ]);
  const dup = diffBytes(fx("04-props", "Red.mat"), derive("04-props", "Red.mat", ["    - PixelSnap: 0\n", "    - PixelSnap: 0\n    - PixelSnap: 1\n"]));
  assert.equal(dup.status, "partial");
  assert.deepEqual(dup.changes, []);
});

// ---- Fail-closed coverage (criterion 8, 9.5.1) ------------------------------------------------

const inst = (body: string) => unity(`--- !u!1001 &5\nPrefabInstance:\n  m_ObjectHideFlags: 0\n${body}`);
const MOD = `  m_Modification:\n    serializedVersion: 3\n    m_TransformParent: {fileID: 0}\n    m_Modifications:\n    - target: {fileID: 7, guid: ${GUID}, type: 3}\n      propertyPath: m_Name\n      value: Crate\n      objectReference: {fileID: 0}\n`;
const SETS = "    m_RemovedComponents: []\n    m_RemovedGameObjects: []\n    m_AddedGameObjects: []\n    m_AddedComponents: []\n";
const SRC = `  m_SourcePrefab: {fileID: 100100000, guid: ${GUID}, type: 3}\n`;

test("criterion 8: an unknown key in PrefabInstance or m_Modification is compared generically, partial", () => {
  const r = diffBytes(inst(MOD + SETS + SRC + "  m_Extra: 1\n"), inst(MOD.replace("value: Crate", "value: Box") + SETS + "    m_Mystery: 2\n" + SRC + "  m_Extra: 2\n"));
  assert.equal(r.status, "partial");
  assert.deepEqual(lines(r), [
    `Crate: override m_Name on {fileID: 7, guid: ${GUID}, type: 3}: Crate → Box`,
    "Box: m_Modification.m_Mystery (not stored) → 2",
    "Box: m_Extra 1 → 2",
  ].map(l => l.replace(/^Crate:/, "Box:")));
  assert.match(r.partialReasons!.join(), /2 unrecognized fields in modelled structures were compared as ordinary data/);
});

test("criterion 8: a missing required key or an override without propertyPath leaves that instance's overrides and sets out", () => {
  const noParent = inst(MOD.replace("    m_TransformParent: {fileID: 0}\n", "") + SETS + SRC);
  const noPath = inst(MOD.replace("      propertyPath: m_Name\n", "") + SETS + SRC);
  for (const broken of [noParent, noPath]) {
    const r = diffBytes(inst(MOD.replace("value: Crate", "value: Box") + SETS + SRC), broken);
    assert.equal(r.status, "partial");
    assert.deepEqual(r.changes, []);
    assert.match(r.partialReasons!.join(), /1 prefab instance has an unrecognized prefab modification structure; its overrides and sets were not compared/);
    assert.equal(r.coverage!.prefabInstances.notCompared, 1);
  }
  // m_Modifications as a scalar.
  const scalar = inst(MOD.replace(/    m_Modifications:\n[\s\S]*$/, "    m_Modifications: 3\n") + SETS + SRC);
  assert.equal(diffBytes(inst(MOD + SETS + SRC), scalar).status, "partial");
});

test("criterion 8: a set present on one side only is not compared; absent on both is nothing", () => {
  const r = diffBytes(inst(MOD + SETS + SRC), inst(MOD + SETS.replace("    m_AddedComponents: []\n", "") + SRC));
  assert.equal(r.status, "partial");
  assert.deepEqual(r.changes, []);
  assert.match(r.partialReasons!.join(), /1 added or removed set is present on one side only and was not compared \(for example Crate: m_AddedComponents\)/);
  const none = SETS.replace("    m_AddedComponents: []\n", "");
  const ok = diffBytes(inst(MOD + none + SRC), inst(MOD.replace("value: Crate", "value: Box") + none + SRC));
  assert.equal(ok.status, "ok");
});

test("criterion 8: the legacy prefab format (Prefab: type line, or legacy engine fields) is unsupported; same names in user data are not", () => {
  const legacy = unity("--- !u!1001 &100100000\nPrefab:\n  m_ObjectHideFlags: 1\n");
  assert.deepEqual([diffBytes(legacy, unity("--- !u!1 &1\nGameObject:\n  m_Name: A\n")).status], ["unsupported"]);
  const legacyField = unity("--- !u!1 &1\nGameObject:\n  m_ObjectHideFlags: 0\n  m_PrefabParentObject: {fileID: 0}\n  m_PrefabInternal: {fileID: 0}\n  m_Name: A\n");
  const r = diffBytes(legacyField, legacyField);
  assert.deepEqual([r.status, r.reason], ["unsupported", "legacy prefab format, before Unity 2018.3"]);
  const legacyScript = unity("--- !u!114 &1\nMonoBehaviour:\n  m_ObjectHideFlags: 0\n  m_PrefabParentObject: {fileID: 0}\n  m_Script: {fileID: 0}\n");
  assert.equal(diffBytes(legacyScript, legacyScript).status, "unsupported");
  // A script's own field, a nested key and a user field after the engine header are user data.
  const user = (v: string) => unity(`--- !u!114 &1\nMonoBehaviour:\n  m_ObjectHideFlags: 0\n  m_Script: {fileID: 0}\n  m_EditorClassIdentifier: Assembly-CSharp::Probe\n  m_PrefabInternal: ${v}\n  data:\n    m_PrefabParentObject: 1\n`);
  assert.deepEqual(lines(diffBytes(user("1"), user("2"))), ["MonoBehaviour Probe: m_PrefabInternal 1 → 2"]);
});

test("criterion 8 and 9: placeholder transitions, extra and missing placeholder fields, and type-line mismatches are partial", () => {
  const ph = (body: string) => `--- !u!1 &9 stripped\nGameObject:\n${body}`;
  const fields = `  m_CorrespondingSourceObject: {fileID: 7, guid: ${GUID}, type: 3}\n  m_PrefabInstance: {fileID: 5}\n  m_PrefabAsset: {fileID: 0}\n`;
  const full = "--- !u!1 &9\nGameObject:\n  m_Name: Lid\n";
  const t = diffBytes(unity(ph(fields)), unity(full));
  assert.deepEqual([t.status, lines(t)], ["partial", ["Lid: no longer a placeholder"]]);
  const extra = diffBytes(unity(ph(fields)), unity(ph(fields + "  m_Name: shown?\n")));
  assert.deepEqual([extra.status, extra.changes], ["partial", []], "placeholders never show properties");
  const missing = diffBytes(unity(ph(fields)), unity(ph(fields.replace("  m_PrefabAsset: {fileID: 0}\n", ""))));
  assert.deepEqual([missing.status, missing.changes], ["partial", []]);
  assert.match(missing.partialReasons!.join(), /1 placeholder lacks one of its three references/);
  const changed = diffBytes(unity(ph(fields)), unity(ph(fields.replace("fileID: 7,", "fileID: 8,"))));
  assert.deepEqual([changed.status, changed.changes.map(c => c.field)], ["ok", ["m_CorrespondingSourceObject"]]);
  const mismatch = diffBytes(unity("--- !u!4 &1\nTransform:\n  m_Children: []\n"), unity("--- !u!4 &1\nGameObject:\n  m_Children: []\n"));
  assert.equal(mismatch.status, "partial");
  assert.deepEqual(lines(mismatch), ["Transform &1: type Transform → GameObject"].map(() => mismatch.changes[0].text));
  assert.match(mismatch.partialReasons!.join(), /1 object has a type line that does not match its class/);
});

// ---- Identity, order lists and bounds ---------------------------------------------------------

test("criterion 12: a duplicate fileID leaves every document with it out on both sides, partial", () => {
  const dup = derive("04-props", "Main.unity", ["--- !u!4 &1382683142\n", "--- !u!4 &240908508\n"]);
  const r = diffBytes(fx("04-props", "Main.unity"), dup);
  assert.equal(r.status, "partial");
  // Both documents with 240908508 are left out; 1382683142 no longer exists, so its document was removed.
  assert.deepEqual(lines(r), ["Eye/Transform: removed (Transform)"]);
  assert.match(r.partialReasons![0], /^current version: 1 fileID is used by more than one document/);
  assert.equal(r.coverage!.documents.leftOut, 3);
});

test("criterion 11: insertion gives membership only, a move gives order only, both give both; duplicates and the cap", () => {
  const roots = (ids: string[]) => unity(`--- !u!1660057539 &9223372036854775807\nSceneRoots:\n  m_ObjectHideFlags: 0\n  m_Roots:\n${ids.map(i => `  - {fileID: ${i}}\n`).join("")}`);
  assert.deepEqual(lines(diffBytes(roots(["1", "2", "3"]), roots(["1", "4", "2", "3"]))), ["SceneRoots: m_Roots added {fileID: 4}"]);
  assert.deepEqual(lines(diffBytes(roots(["1", "2", "3"]), roots(["3", "1", "2"]))), ["SceneRoots: m_Roots order changed (moved {fileID: 3})"]);
  assert.deepEqual(lines(diffBytes(roots(["1", "2", "3"]), roots(["3", "4", "1"]))), [
    "SceneRoots: m_Roots added {fileID: 4}; removed {fileID: 2}",
    "SceneRoots: m_Roots order changed (moved {fileID: 3})",
  ]);
  const dup = diffBytes(roots(["1", "2"]), roots(["1", "2", "1"]));
  assert.equal(dup.status, "partial");
  assert.equal(dup.changes.length, 1);
  assert.match(dup.partialReasons!.join(), /1 ordered list has a repeated member/);
  const many = Array.from({ length: 2001 }, (_, i) => String(i + 1));
  const big = diffBytes(roots(many), roots([...many].reverse()));
  assert.deepEqual([big.status, lines(big)], ["ok", ["SceneRoots: m_Roots order changed"]]);
  assert.equal(big.warnings[0], "1 order change was too large to name the moved members");
});

test("criterion 13: over MAX_CHANGES changes are counted and partial; labels and values are cut", () => {
  const props = (v: string) => unity(`--- !u!114 &1\nMonoBehaviour:\n${Array.from({ length: MAX_CHANGES + 5 }, (_, i) => `  f${i}: ${v}\n`).join("")}`);
  const r = diffBytes(props("1"), props("2"));
  assert.deepEqual([r.status, r.changes.length, r.omittedChanges], ["partial", MAX_CHANGES, 5]);
  assert.match(r.partialReasons!.at(-1)!, /^5 more changes were found than are kept \(limit 1000\)$/);
  const long = (v: string) => unity(`--- !u!1 &1\nGameObject:\n  m_Name: ${"n".repeat(500)}\n  value: ${v.repeat(500)}\n`);
  const c = diffBytes(long("a"), long("b")).changes[0];
  assert.ok(c.target.length <= 201 && c.before!.length <= 201 && c.after!.length <= 201 && c.text.length <= 1001);
});

test("criterion 13: a hierarchy cycle or a chain over the depth cap falls back to fileIDs, with the counted warning", () => {
  const cycle = (name: string) => unity(go("1", "A", ["2"]), tr("2", "1", "4"), go("3", name, ["4"]), tr("4", "3", "2"));
  const r = diffBytes(cycle("B"), cycle("C"));
  assert.deepEqual(lines(r), ["&3: m_Name B → C"]);
  assert.match(r.warnings.join(), /labels? fell back to fileIDs/);
  const depth = 2000;
  const chain = (leaf: string) => {
    const docs: string[] = [];
    for (let i = 0; i < depth; i++) docs.push(go(String(2 * i + 1), i === depth - 1 ? leaf : `N${i}`, [String(2 * i + 2)]), tr(String(2 * i + 2), String(2 * i + 1), i ? String(2 * i) : "0"));
    return unity(...docs);
  };
  const started = performance.now();
  const d = diffBytes(chain("Leaf"), chain("Tip"));
  assert.ok(performance.now() - started < 10_000);
  assert.deepEqual(lines(d), [`&${2 * depth - 1}: m_Name Leaf → Tip`]);
  assert.match(d.warnings.join(), /labels? fell back to fileIDs/);
});

test("hierarchy labels: a nested GameObject reads as its path", () => {
  const scene = (name: string) => unity(go("1", "Root", ["2"]), tr("2", "1", "0", ["4"]), go("3", name, ["4"]), tr("4", "3", "2"));
  assert.deepEqual(lines(diffBytes(scene("Old"), scene("New"))), ["Root/New: m_Name Old → New"]);
});

// ---- Handler contract -------------------------------------------------------------------------

test("the handler returns the shared engine-handler contract", () => {
  const out = unityHandler.diff(fx("01-resave", "Main.unity"), fx("02-rename", "Main.unity"), "Assets/Main.unity") as HandlerOutput;
  const result = out.result as UnityDiffResult;
  assert.deepEqual([out.status, out.summary, result.identical, result.changes.length, result.before!.class], ["ok", ["Boss: m_Name Enemy → Boss"], false, 1, "Scene"]);
  assert.equal(unityHandler.id, "unity-diff");
  for (const [path, accepted] of [["a.unity", true], ["b/c.PREFAB", true], ["d.asset", true], ["e.mat", true], ["a.uasset", false], ["a.unity.meta", false], ["a.controller", false], ["a.anim", false]] as const) {
    assert.equal(unityHandler.accepts(path), accepted, path);
  }
});
