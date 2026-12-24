// Unity prefab parts through the report pipeline (#78, #81, processor version 13): unity-diff builds
// a commit report from hand-written files, the report is stored, its records pass the store's
// validation and the API projects them; and the rule for older reports with such a file.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { buildCommitReport } from "@lorehub/core";
import { COMPATIBLE_PROCESSOR_VERSIONS, MAX_STORED_BYTES, servableAsCurrent, validateStoredReport } from "@lorehub/report-store";
import { HANDLERS } from "../../cli/src/report/handlers.ts";
import { attachRecords } from "../../cli/src/report/records-section.ts";
import { BASE, ID, KEY, REV, available, envelope, setup } from "./report-fixtures.ts";

const PATH = "Assets/Shop.unity";
const PREFAB = "0123456789abcdef0123456789abcdef", SCRIPT = "fedcba9876543210fedcba9876543210";
const go = (id: string, name: string, transform: string) => `--- !u!1 &${id}\nGameObject:\n  m_Component:\n  - component: {fileID: ${transform}}\n  m_Name: ${name}\n`;
const tr = (id: string, goId: string, father: string) => `--- !u!4 &${id}\nTransform:\n  m_GameObject: {fileID: ${goId}}\n  m_Children: []\n  m_Father: {fileID: ${father}}\n`;
const override = (path: string, value: string, ref: string) => `    - target: {fileID: 7, guid: ${PREFAB}, type: 3}\n      propertyPath: ${path}\n      value: ${value}\n      objectReference: ${ref}\n`;
/** A scene with a shop instance, a stripped script of it, and whatever `overrides` and `objects` add. */
const scene = (overrides: string, objects: string) => new TextEncoder().encode(`%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:
--- !u!1001 &5\nPrefabInstance:\n  m_ObjectHideFlags: 0\n  m_Modification:\n    m_TransformParent: {fileID: 0}\n    m_Modifications:
${override("m_Name", "Shop", "{fileID: 0}")}${overrides}    m_RemovedComponents: []\n  m_SourcePrefab: {fileID: 100100000, guid: ${PREFAB}, type: 3}
--- !u!114 &6 stripped\nMonoBehaviour:\n  m_CorrespondingSourceObject: {fileID: 8, guid: ${PREFAB}, type: 3}\n  m_PrefabInstance: {fileID: 5}\n  m_PrefabAsset: {fileID: 0}
  m_GameObject: {fileID: 0}\n  m_Enabled: 1\n  m_EditorHideFlags: 0\n  m_Script: {fileID: 11500000, guid: ${SCRIPT}, type: 3}\n  m_Name: \n  m_EditorClassIdentifier: \n${objects}`);

describe("Unity prefab parts (processor version 13, #78, #81)", () => {
  test("stored, validated and projected: complete, the reference an override sets, and what holds each new object", async t => {
    const before = scene("", ""), after = scene(override("screens.Array.data[0]", "", "{fileID: 30}"), go("20", "Canvas", "21") + tr("21", "20", "0") + go("30", "Bar", "31") + tr("31", "30", "21"));
    const side = (bytes: Uint8Array) => ({ path: PATH, read: async () => bytes, size: async () => bytes.length });
    const report = await buildCommitReport({
      source: { system: "lore", client: "@lore-vcs/sdk 0.15.0", access: "bare clone" },
      repository: { id: ID, name: "game" }, revision: { id: REV, number: 2, parents: [BASE], base: BASE }, warnings: [],
      changes: [{ path: PATH, kind: "modified", contentChanged: true, before: side(before), after: side(after) }],
    }, HANDLERS);
    const made = envelope(report.files, { processor: { version: KEY.processorVersion, handlers: HANDLERS.map(h => h.id), client: "@lore-vcs/sdk 0.15.0" } });
    assert.ok(validateStoredReport(made, KEY).ok);
    const attached = attachRecords(made, report, MAX_STORED_BYTES, []);
    assert.ok(attached.kind === "records" && attached.leftOut.invalid === 0);
    const { lookup, publish } = setup(t);
    await publish(attached.envelope);
    const semantic = available(await lookup()).files[0]!.semantic!;
    assert.deepEqual([semantic.status, semantic.limitations, semantic.warnings], ["ok", [], []], "the stripped script is no reason to call the file incomplete");
    assert.equal(semantic.summary[0], `Shop: override added: screens.Array.data[0] on {fileID: 7, guid: ${PREFAB}, type: 3} = Canvas/Bar (objectReference)`);
    assert.deepEqual(semantic.records!.items.map(r => [r!.section.map(s => s.id).join("/"), r!.parent ?? null, r!.after ?? null]), [
      ["5", null, { type: "ref", text: "Canvas/Bar" }], ["20", null, null], ["20/21", null, null], ["30", "20", null], ["30/31", null, null],
    ]);
  });

  test("an older report is served unless version 13 reports one of its files differently, from stored fields alone", () => {
    const info = { class: "Scene", documents: 3 };
    const file = (output: object, changes: object[] = [], handler = "unity-diff") =>
      ({ path: "Assets/A.unity", processing: { handler, output: { status: "ok", summary: [], warnings: [], result: { identical: false, changes, before: info, after: info }, ...output } } });
    const partial = (...codes: string[]) => ({ status: "partial", limitations: codes.map(code => ({ code, count: 1 })) });
    const change = (op: string, kind: string, before?: string, after?: string) => ({ op, kind, target: "Shop", field: "x", ...(before !== undefined && { before }), ...(after !== undefined && { after }), text: "any text" });
    const other = { path: "b.txt", processing: { code: "no_handler" } };
    const cases: Array<[what: string, file: Parameters<typeof servableAsCurrent>[0]["files"][number], served: boolean]> = [
      ["complete", file({}), true],
      ["partial for a placeholder's fields", file(partial("placeholder_unrecognized")), false],
      ["partial for them and another reason", file(partial("class_changed", "placeholder_unrecognized")), false],
      ["partial for another reason", file(partial("class_changed")), true],
      ["partial without its typed reasons", file({ status: "partial" }), false],
      ["partial with reasons that are no list", file({ status: "partial", limitations: "placeholder" }), false],
      ["partial, but not a Unity file", file({ status: "partial" }, [], "godot-diff"), true],
      ["an override added with an empty value", file({}, [change("added", "override", undefined, '""')]), false],
      ["an override removed with an empty value", file({}, [change("changed", "property", "1", "2"), change("removed", "override", '""')]), false],
      ["an override added with a value", file({}, [change("added", "override", undefined, "3")]), true],
      ["an override whose value was changed to empty", file({}, [change("changed", "override", "a", '""')]), true],
      ["a property that is empty", file({}, [change("added", "property", undefined, '""')]), true],
      ["a file that could not be read", { path: "Assets/A.unity", processing: { handler: "unity-diff", code: "handler_unsupported", output: { status: "unsupported", summary: [], warnings: [] } } }, true],
      ["an added file", { path: "Assets/A.unity", processing: { code: "added" } }, true],
    ];
    for (const [what, f, served] of cases) {
      assert.equal(servableAsCurrent({ files: [other, f] }, "11"), served, what);
      // Older versions have rules of their own; what version 13 changed rules a report out in all of them.
      if (!served) for (const version of COMPATIBLE_PROCESSOR_VERSIONS.filter(v => Number(v) < 13)) assert.equal(servableAsCurrent({ files: [other, f] }, version), false, `${what}, version ${version}`);
    }
  });
});
