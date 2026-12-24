// Why a file could not be compared, as typed codes (#77): from the real handlers, through the
// projection, for new reports (typed) and for reports before processor version 15 (fixed sentence only).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ReportLookup } from "@lorehub/api-types";
import type { FileHandler, FileReport, HandlerOutput, Unreadable } from "@lorehub/core";
import { godotHandler } from "@lorehub/godot-diff";
import { unityHandler } from "@lorehub/unity-diff";
import { checkFormat, UnsupportedPackageError } from "../../../packages/uasset-diff/src/uasset/package.ts";
import { fileOut } from "../src/mcp/evidence.ts";
import { projectReport, unreadableOf } from "../src/report-projection.ts";
import { envelope } from "./report-fixtures.ts";

const text = (s: string) => new TextEncoder().encode(s);
const HEAD = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";
const unity = (name: string) => text(`${HEAD}--- !u!1 &1\nGameObject:\n  m_Name: ${name}\n`);
const oldPrefab = (n: number) => text(`${HEAD}--- !u!1001 &100100000\nPrefab:\n  m_ObjectHideFlags: ${n}\n`);
const binary = (n: number) => new Uint8Array([0, 0, n]);
const godot3 = (n: number) => text(`[gd_scene format=2]\n\n[node name="A${n}" type="Node"]\n`);
const godot4 = text("[gd_scene format=3]\n\n[node name=\"A\" type=\"Node\"]\n");

const CASES: [string, FileHandler, string, Uint8Array, Uint8Array, Unreadable][] = [
  ["Unity binary", unityHandler, "a.mat", binary(1), binary(2), { before: "unity_binary", after: "unity_binary" }],
  ["Unity binary, the same bytes", unityHandler, "a.mat", binary(1), binary(1), { before: "unity_binary", after: "unity_binary" }],
  ["Unity, changed to text", unityHandler, "a.mat", binary(1), unity("A"), { before: "unity_binary" }],
  ["Unity, changed to binary", unityHandler, "a.mat", unity("A"), binary(1), { after: "unity_binary" }],
  ["Unity's old prefab format, then a newer one", unityHandler, "a.unity", oldPrefab(1), unity("A"), { before: "unity_old_prefab" }],
  ["Unity's old prefab format, then binary", unityHandler, "a.prefab", oldPrefab(1), binary(1), { before: "unity_old_prefab", after: "unity_binary" }],
  ["an .asset that is not Unity's", unityHandler, "a.asset", text("{}"), text("[]"), { before: "other", after: "other" }],
  ["Godot 3", godotHandler, "a.tscn", godot3(1), godot3(2), { before: "godot_3", after: "godot_3" }],
  ["Godot 3 to 4", godotHandler, "a.tscn", godot3(1), godot4, { before: "godot_3" }],
  ["Godot 3, then a file nobody can read", godotHandler, "a.tscn", godot3(1), text("[gd_scene"), { before: "godot_3", after: "other" }],
  ["a Godot format from the future", godotHandler, "a.tres", godot4, text("[gd_resource format=9]\n"), { after: "other" }],
];

/** The entry the API sends for one handler output. */
function sent(handler: string, path: string, output: HandlerOutput) {
  const file: FileReport = {
    path, kind: "modified", contentChanged: true, before: { path }, after: { path },
    processing: { status: "unsupported", code: "handler_unsupported", handler, output },
  };
  const body = projectReport(envelope([file]), [], { maxResponseBytes: 1 << 20, maxEventsPerFile: 100, maxDisplayChars: 2000 })!;
  return (JSON.parse(body.toString("utf8")) as Extract<ReportLookup, { state: "available" }>).report.files[0]!;
}

test("each reason is sent as a code per side, also from an older report that holds only the sentence", async () => {
  for (const [name, handler, path, before, after, expected] of CASES) {
    const output = await handler.diff(before, after, path);
    assert.equal(output.status, "unsupported", name);
    const entry = sent(handler.id, path, output);
    assert.deepEqual(entry.semantic!.unreadable, expected, name);
    assert.deepEqual(fileOut(entry, 0).unreadable, expected, `${name}: MCP`);
    const { unreadable: _, ...older } = output.result as Record<string, unknown>;
    assert.deepEqual(sent(handler.id, path, { ...output, result: older }).semantic!.unreadable, expected, `${name}: older report`);
  }
});

test("an Unreal package from before 5.4 has its own code; one from the future, or cooked, does not", () => {
  const thrown = (header: Parameters<typeof checkFormat>[0]) => {
    try { checkFormat(header); } catch (e) { return e as UnsupportedPackageError; }
    throw new Error("nothing was thrown");
  };
  for (const [header, code] of [
    [{ fileVersionUE5: 0, packageFlags: 0, savedEngineVersionStr: "4.25.3-13942748+++UE4+Release-4.25" }, "unreal_before_5_4"],
    [{ fileVersionUE5: 1009, packageFlags: 0 }, "unreal_before_5_4"],
    [{ fileVersionUE5: 1019, packageFlags: 0, savedEngineVersionStr: "5.9.0" }, "other"],
    [{ fileVersionUE5: 1012, packageFlags: 0x2000 }, "other"],
  ] as const) {
    const e = thrown(header);
    assert.ok(e instanceof UnsupportedPackageError);
    assert.equal(e.code, code);
    assert.deepEqual(unreadableOf({ reason: `before: ${e.message}; after: ${e.message}` }), { before: code, after: code }, e.message);
    if (code !== "other") assert.deepEqual(unreadableOf({ reason: `before: ${e.message}` }), { before: code }, "saved again in a newer version");
  }
});

test("only codes are sent, whatever a stored report holds", () => {
  const binarySentence = "binary file (a NUL byte in the first 8 KiB)";
  for (const [result, expected] of [
    [{}, undefined], [{ reason: 7 }, undefined], [{ reason: "" }, {}],
    [{ unreadable: { before: "<b>", after: ["godot_3"] } }, { before: "other", after: "other" }],
    [{ unreadable: { before: "constructor" }, reason: `after: ${binarySentence}` }, { before: "other" }],
    [{ reason: `x ${binarySentence}` }, { before: "other", after: "other" }],
    [{ reason: `current version: ${binarySentence}; previous version: ${binarySentence}` }, { before: "other", after: "other" }],
    // A project's own text inside a sentence can't pass for a side.
    [{ reason: "previous version: config_version on line 1 is \"x; current version: Godot 3 text format 2; current version: \", not a whole number" }, { before: "other", after: "other" }],
  ] as const) assert.deepEqual(unreadableOf(result), expected, JSON.stringify(result));
});
