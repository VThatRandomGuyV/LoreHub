// Processor version 13 (#78, #81): the fields of a stripped MonoBehaviour, what an added or removed
// prefab override sets, and the object that holds a whole object added or removed. Hand-written
// documents in the form Unity 2019 to 6000 writes them, with made-up ids.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChangeRecord, HandlerOutput } from "@lorehub/core";
import { diffBytes, unityHandler, type UnityDiffResult } from "../src/index.ts";
import { MAX_HIERARCHY_DEPTH } from "../src/limits.ts";

const text = (s: string) => new TextEncoder().encode(s);
const unity = (...docs: string[]) => text(`%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n${docs.join("")}`);
const lines = (r: UnityDiffResult) => r.changes.map(c => c.text);
const run = async (a: Uint8Array, b: Uint8Array) => (await unityHandler.diff(a, b, "S.unity")) as HandlerOutput & { records: ChangeRecord[] };
const PREFAB = "0123456789abcdef0123456789abcdef", SCRIPT = "fedcba9876543210fedcba9876543210", OTHER = "00112233445566778899aabbccddeeff";
const src = (id: string) => `{fileID: ${id}, guid: ${PREFAB}, type: 3}`;

const go = (id: string, name: string, components: string[]) =>
  `--- !u!1 &${id}\nGameObject:\n  m_Component:\n${components.map(c => `  - component: {fileID: ${c}}\n`).join("")}  m_Name: ${name}\n`;
const tr = (id: string, goId: string, father: string) =>
  `--- !u!4 &${id}\nTransform:\n  m_GameObject: {fileID: ${goId}}\n  m_LocalPosition: {x: 0, y: 0, z: 0}\n  m_Children: []\n  m_Father: {fileID: ${father}}\n`;
/** One override of a prefab instance, as Unity writes it (an empty value leaves a trailing space). */
const entry = (path: string, value: string, ref = "{fileID: 0}", target = "7") =>
  `    - target: ${src(target)}\n      propertyPath: ${path}\n      value: ${value}\n      objectReference: ${ref}\n`;
const instance = (id: string, parent: string, ...mods: string[]) =>
  `--- !u!1001 &${id}\nPrefabInstance:\n  m_ObjectHideFlags: 0\n  serializedVersion: 2\n  m_Modification:\n    m_TransformParent: {fileID: ${parent}}\n    m_Modifications:\n${mods.join("")}    m_RemovedComponents: []\n  m_SourcePrefab: ${src("100100000")}\n`;
/** A placeholder: the three references, then `more`. */
const stripped = (classId: number, type: string, id: string, inst: string, more = "", from = "8") =>
  `--- !u!${classId} &${id} stripped\n${type}:\n  m_CorrespondingSourceObject: ${src(from)}\n  m_PrefabInstance: {fileID: ${inst}}\n  m_PrefabAsset: {fileID: 0}\n${more}`;

// ---- #78: a stripped MonoBehaviour ---------------------------------------------------------------

/** The six fields Unity writes on a stripped MonoBehaviour after the three references. */
const SCRIPT_FIELDS: Record<string, string> = {
  m_GameObject: "{fileID: 0}", m_Enabled: "1", m_EditorHideFlags: "0", m_Script: `{fileID: 11500000, guid: ${SCRIPT}, type: 3}`, m_Name: "", m_EditorClassIdentifier: "",
};
const scriptFields = (over: Record<string, string | null> = {}) =>
  Object.entries({ ...SCRIPT_FIELDS, ...over }).filter(([, v]) => v !== null).map(([k, v]) => `  ${k}: ${v}\n`).join("");
const crate = instance("5", "0", entry("m_Name", "Crate"));
/** A scene with an instance, a stripped script of it and an ordinary object whose layer is `layer`. */
const scene = (placeholder: string, layer = 0) => unity(`${go("1", "Player", ["2"])}  m_Layer: ${layer}\n`, tr("2", "1", "0"), crate, placeholder);
const LABEL = "placeholder for 8 in Crate";

test("#78: a stripped MonoBehaviour as Unity writes it is complete, and only the real change is listed", () => {
  const script = stripped(114, "MonoBehaviour", "9", "5", scriptFields());
  const r = diffBytes(scene(script, 0), scene(script, 3));
  assert.deepEqual([r.status, r.warnings, r.partialReasons, r.limitations, lines(r)], ["ok", [], undefined, undefined, ["Player: m_Layer 0 → 3"]]);
  assert.deepEqual([r.coverage!.documents.leftOut, diffBytes(scene(script), scene(script)).identical], [0, true]);
});

test("#78: each accepted field is compared, so one that differs, or is on one side only, is a row and never silent", async () => {
  const placeholder = (over: Record<string, string | null> = {}) => scene(stripped(114, "MonoBehaviour", "9", "5", scriptFields(over)));
  const component = stripped(1, "GameObject", "10", "5");
  for (const [field, after, shown] of [
    ["m_GameObject", "{fileID: 1}", "none → Player"],
    ["m_Enabled", "0", "1 → 0"],
    ["m_EditorHideFlags", "1", "0 → 1"],
    ["m_Script", `{fileID: 11500000, guid: ${OTHER}, type: 3}`, `{fileID: 11500000, guid: ${SCRIPT}, type: 3} → {fileID: 11500000, guid: ${OTHER}, type: 3}`],
    ["m_Name", "Door", '"" → Door'],
    ["m_EditorClassIdentifier", "Game::Door", '"" → Game::Door'],
  ] as const) {
    const o = await run(placeholder(), placeholder({ [field]: after }));
    assert.deepEqual([o.status, o.summary], ["ok", [`${LABEL}: ${field} ${shown}`]], field);
    assert.deepEqual([o.records[0]!.op, o.records[0]!.kind, o.records[0]!.section, o.records[0]!.field], ["changed", "placeholder", [{ label: LABEL, id: "9" }], [field]], field);
    // Absent on one side: shown as not stored there, in both directions.
    const gone = await run(placeholder(), placeholder({ [field]: null }));
    assert.deepEqual([gone.status, gone.summary.length, gone.records[0]!.field, gone.records[0]!.after], ["ok", 1, [field], undefined], field);
    assert.ok(gone.summary[0]!.startsWith(`${LABEL}: ${field} `) && gone.summary[0]!.endsWith(" → (not stored)"), gone.summary[0]);
    assert.ok((await run(placeholder({ [field]: null }), placeholder())).summary[0]!.startsWith(`${LABEL}: ${field} (not stored) → `), field);
  }
  // The reference Unity does set there: the stripped GameObject the script is on.
  const onIt = diffBytes(scene(component + stripped(114, "MonoBehaviour", "9", "5", scriptFields())), scene(component + stripped(114, "MonoBehaviour", "9", "5", scriptFields({ m_GameObject: "{fileID: 10}" }))));
  assert.deepEqual([onIt.status, onIt.changes.map(c => [c.field, c.before])], ["ok", [["m_GameObject", "none"]]]);
});

test("#78: an unknown field, or a known one on another class, still makes the file partial, and nothing of it is hidden", () => {
  const partial = (placeholder: string, why: string) => {
    for (const [a, b] of [[placeholder, placeholder], [placeholder, stripped(114, "MonoBehaviour", "9", "5", scriptFields())]]) {
      const r = diffBytes(scene(a!), scene(b!));
      assert.equal(r.status, "partial", why);
      assert.ok(r.limitations!.some(l => l.code === "placeholder_unrecognized"), `${why}: ${JSON.stringify(r.limitations)}`);
    }
  };
  partial(stripped(114, "MonoBehaviour", "9", "5", `${scriptFields()}  m_Speed: 3\n`), "a field Unity does not write there");
  for (const [k, v] of Object.entries(SCRIPT_FIELDS)) {
    const transform = stripped(4, "Transform", "9", "5", `  ${k}: ${v}\n`);
    const r = diffBytes(scene(transform, 0), scene(transform, 3));
    assert.deepEqual([r.status, r.limitations, lines(r)], ["partial", [{ code: "placeholder_unrecognized", count: 2 }], ["Player: m_Layer 0 → 3"]], `${k} on a Transform`);
  }
  // The class id decides, and the type line must agree with it.
  partial(stripped(114, "GameObject", "9", "5", scriptFields()), "a type line of another class");
  // Unity 6 writes scripts of other engine classes too: only class 114 is a MonoBehaviour.
  partial(stripped(95, "Animator", "9", "5", "  m_Enabled: 1\n"), "m_Enabled on an Animator");
});

test("#78: a field the type line hides on one side is still compared; a repeated one is a counted problem", () => {
  const good = stripped(114, "MonoBehaviour", "9", "5", scriptFields());
  const odd = stripped(114, "GameObject", "9", "5", scriptFields({ m_Enabled: "0" }));
  const r = diffBytes(scene(good), scene(odd));
  assert.equal(r.status, "partial");
  assert.ok(r.changes.some(c => c.field === "m_Enabled" && c.before === "1" && c.after === "0"), lines(r).join("\n"));
  const twice = stripped(114, "MonoBehaviour", "9", "5", `${scriptFields()}  m_Enabled: 0\n`);
  const d = diffBytes(scene(good), scene(twice));
  assert.deepEqual([d.status, d.changes, d.limitations], ["partial", [], [{ code: "duplicate_identity", count: 1 }]], "which of the two counts is unknown: neither is shown as the value");
});

test("#78: a stripped entry whose type line changes says so, on any class, beside the fields it gained or lost", async () => {
  const script = stripped(114, "MonoBehaviour", "9", "5", scriptFields()), bare = stripped(114, "Foo", "9", "5");
  const row = (from: string, to: string) => `${LABEL}: type ${from} → ${to}`;
  const lost = await run(scene(script), scene(bare)), gained = await run(scene(bare), scene(script));
  assert.deepEqual([lost.status, lost.summary[0], lost.summary.length], ["ok", row("MonoBehaviour", "Foo"), 7], "the type, then the six fields");
  assert.deepEqual([gained.status, gained.summary[0], gained.summary.length], ["ok", row("Foo", "MonoBehaviour"), 7]);
  assert.deepEqual(lost.records[0], {
    op: "changed", kind: "placeholder", section: [{ label: LABEL, id: "9" }], field: ["(type line)"],
    before: { type: "string", text: "MonoBehaviour", exact: true }, after: { type: "string", text: "Foo", exact: true },
  });
  const other = await run(scene(stripped(4, "Transform", "9", "5")), scene(stripped(4, "RectTransform", "9", "5")));
  assert.deepEqual([other.status, other.summary], ["ok", [row("Transform", "RectTransform")]]);
});

// ---- #81: what an added or removed override sets ---------------------------------------------------

const canvas = [go("20", "Canvas", ["21"]), tr("21", "20", "0"), go("30", "HealthBar", ["31"]), tr("31", "30", "21")];
const shop = (...mods: string[]) => unity(...canvas, instance("5", "0", entry("m_Name", "Shop"), ...mods));
const MATERIAL = `{fileID: 2100000, guid: ${OTHER}, type: 2}`;

test("#81: an added or removed override shows what it sets: a value, a reference by name, an asset, or neither", async () => {
  for (const [what, value, ref, shown, record] of [
    ["a value", "3", "{fileID: 0}", "3", { type: "int", text: "3", exact: true }],
    ["an object of the scene", "", "{fileID: 30}", "Canvas/HealthBar (objectReference)", { type: "ref", text: "Canvas/HealthBar" }],
    ["an asset", "", MATERIAL, `${MATERIAL} (objectReference)`, { type: "ref", text: MATERIAL, exact: true }],
    ["an object that is not in the file", "", "{fileID: 999}", "{fileID: 999} (objectReference)", { type: "ref", text: "{fileID: 999}", exact: true }],
    // An empty text and a reference set to None are written alike: the stored text says only that.
    ["neither", "", "{fileID: 0}", '""', { type: "string", text: '""' }],
    // Unity writes one or the other. A file with both still shows both, never exact.
    ["a value and a reference", "3", "{fileID: 30}", "3 (objectReference Canvas/HealthBar)", { type: "other", text: "3 (objectReference Canvas/HealthBar)" }],
  ] as const) {
    const path = "screenObjects.Array.data[0]", set = entry(path, value, ref);
    const added = await run(shop(), shop(set)), removed = await run(shop(set), shop());
    const at = `${path} on ${src("7")}`;
    assert.deepEqual([added.status, added.summary], ["ok", [`Shop: override added: ${at} = ${shown}`]], what);
    assert.deepEqual([removed.status, removed.summary], ["ok", [`Shop: override removed: ${at} (was ${shown})`]], what);
    assert.deepEqual([added.records[0]!.after, added.records[0]!.before], [record, undefined], what);
    assert.deepEqual([removed.records[0]!.before, removed.records[0]!.after], [record, undefined], what);
    const change = (added.result as UnityDiffResult).changes[0]!;
    assert.equal(change.after, ref !== "{fileID: 0}" && value === "" ? record.text : value === "" ? '""' : value, `${what}: the value field`);
  }
});

test("#81: a changed override is what it was: the value and the reference, each its own row when it changes", () => {
  const path = "target";
  const change = (a: [string, string], b: [string, string]) => lines(diffBytes(shop(entry(path, ...a)), shop(entry(path, ...b))));
  const at = `Shop: override ${path} on ${src("7")}`;
  assert.deepEqual(change(["1", "{fileID: 0}"], ["2", "{fileID: 0}"]), [`${at}: 1 → 2`]);
  assert.deepEqual(change(["", "{fileID: 20}"], ["", "{fileID: 30}"]).length, 1);
  assert.match(change(["", "{fileID: 20}"], ["", "{fileID: 30}"])[0]!, /Canvas → Canvas\/HealthBar$/);
  // Set to None, and from None: the reference's own row.
  assert.match(change(["", "{fileID: 30}"], ["", "{fileID: 0}"])[0]!, /Canvas\/HealthBar → none$/);
  assert.equal(change(["1", "{fileID: 0}"], ["", "{fileID: 30}"]).length, 2, "a value replaced by a reference: both rows");
});

// ---- #81: the object that holds a whole object added or removed -------------------------------------

/** Each whole-object row of a pair as `op id…` → parent. */
async function parents(a: Uint8Array, b: Uint8Array): Promise<Record<string, string | null>> {
  const o = await run(a, b);
  return Object.fromEntries(o.records.filter(r => r.field === undefined).map(r => [`${r.op} ${r.section.map(s => s.id).join("/")}`, r.parent ?? null]));
}

test("#81: a GameObject added or removed names the GameObject its Transform is under; components and tops name none", async () => {
  const tree = [go("20", "Volume", ["21"]), tr("21", "20", "0"), go("30", "Canvas", ["31"]), tr("31", "30", "21"), go("40", "Text", ["41"]), tr("41", "40", "31")];
  const keep = [go("1", "Player", ["2"]), tr("2", "1", "0")];
  const want = (op: string) => ({ [`${op} 20`]: null, [`${op} 20/21`]: null, [`${op} 30`]: "20", [`${op} 30/31`]: null, [`${op} 40`]: "30", [`${op} 40/41`]: null });
  assert.deepEqual(await parents(unity(...keep), unity(...keep, ...tree)), want("added"));
  assert.deepEqual(await parents(unity(...keep, ...tree), unity(...keep)), want("removed"));
  // An object that was there before is named too: the reader sees it has no row of its own.
  assert.deepEqual(await parents(unity(...tree.slice(0, 4)), unity(...tree)), { "added 40": "30", "added 40/41": null });
  // A change inside an object is no whole object: no parent.
  const moved = await run(unity(...tree), unity(...tree.slice(0, 5), tr("41", "40", "31").replace("x: 0", "x: 1")));
  assert.deepEqual(moved.records.map(r => [r.op, "parent" in r]), [["changed", false]]);
});

test("#81: prefab instances and placeholders name what holds them; an object inside an instance names the instance", async () => {
  const base = [go("1", "Player", ["2"]), tr("2", "1", "0")];
  const crateOf = (parent: string) => instance("5", parent, entry("m_Name", "Crate"));
  const inside = [crateOf("2"), stripped(4, "Transform", "6", "5"), go("40", "Label", ["41"]), tr("41", "40", "6"), instance("50", "6", entry("m_Name", "Lid"))];
  assert.deepEqual(await parents(unity(...base), unity(...base, ...inside)), { "added 5": "1", "added 6": "5", "added 40": "5", "added 40/41": null, "added 50": "5" });
  assert.deepEqual(await parents(unity(...base), unity(...base, crateOf("0"))), { "added 5": null }, "an instance at the top of the scene");
  // Other documents (a material, a scene setting) are held by nothing.
  assert.deepEqual(await parents(unity(...base), unity(...base, "--- !u!21 &60\nMaterial:\n  m_Name: Red\n")), { "added 60": null });
});

test("#81: a parent the file does not prove is left out", async () => {
  const base = [go("1", "Player", ["2"]), tr("2", "1", "0")];
  const of = async (...docs: string[]) => parents(unity(...base), unity(...base, ...docs));
  const child = go("40", "Child", ["41"]);
  assert.equal((await of(child, tr("41", "40", "999")))["added 40"], null, "a father that is not in the file");
  assert.equal((await of(child, tr("41", "40", "1")))["added 40"], null, "a father that is no Transform");
  assert.equal((await of(child, tr("41", "1", "2")))["added 40"], null, "a Transform that names another GameObject");
  assert.equal((await of(child, tr("41", "40", "2").replace("  m_Father: {fileID: 2}\n", "")))["added 40"], null, "no father stored");
  assert.equal((await of(child, tr("41", "40", "2") + "  m_Father: {fileID: 0}\n"))["added 40"], null, "a repeated father");
  assert.equal((await of(go("40", "Child", []).replace("  m_Component:\n", "  m_Component: []\n")))["added 40"], null, "no Transform");
  // Two objects under each other, and one below them.
  const loop = await of(go("40", "A", ["41"]), tr("41", "40", "43"), go("42", "B", ["43"]), tr("43", "42", "41"), go("44", "C", ["45"]), tr("45", "44", "41"));
  assert.deepEqual([loop["added 40"], loop["added 42"], loop["added 44"]], [null, null, null], "a loop has no top");
  // Two documents with one fileID: neither is matched, and nothing is inside one of them for certain.
  const twice = await of(go("40", "A", ["41"]), tr("41", "40", "0"), go("40", "B", ["41"]), go("42", "C", ["43"]), tr("43", "42", "41"));
  assert.equal(twice["added 42"], null, "a repeated id");
  // A chain below Player that is longer than the hierarchy limit, its deepest object first: a label
  // beyond the limit falls back to the fileID, and such an object names no parent.
  const id = (level: number) => String(10_000 - 2 * level), own = (level: number) => String(10_001 - 2 * level);
  const deep = Array.from({ length: MAX_HIERARCHY_DEPTH + 10 }, (_, i) => go(id(i + 1), `N${i + 1}`, [own(i + 1)]) + tr(own(i + 1), id(i + 1), i ? own(i) : "2"));
  const o = await of(...deep);
  assert.deepEqual([o[`added ${id(MAX_HIERARCHY_DEPTH)}`], o[`added ${id(MAX_HIERARCHY_DEPTH - 1)}`]], [null, id(MAX_HIERARCHY_DEPTH - 2)], "at the limit, and just within it");
});
