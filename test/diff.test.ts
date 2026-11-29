import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { diffFiles, snapshotFile } from "../src/cli.ts";
import { diffSnapshots } from "../src/diff.ts";
import type { GraphNode, Snapshot } from "../src/snapshot.ts";
import { parsePackageTables } from "../vendor/uassets/src/parser/parser.ts";

const sample = (name: string) => fileURLToPath(new URL(`../samples/${name}`, import.meta.url));
const ALL = [
  "BB_AI_Base-Before", "BB_AI_Base-After",
  "BP_AIBaseController-Before", "BP_AIBaseController-After", "BP_AIBaseController-AfterAdvanced",
];

// ── Real samples ───────────────────────────────────────────────────────────
// samples/ is local-only (git-ignored). Without it these tests are skipped.

const missing = ALL.filter(n => !existsSync(sample(`${n}.uasset`)));
const sampleTest = (name: string, fn: () => void) =>
  test(name, { skip: missing.length > 0 && `local samples missing: ${missing.join(", ")}` }, fn);

sampleTest("Blackboard: renamed key is reported as a rename", () => {
  const { changes, warnings } = diffFiles(sample("BB_AI_Base-Before.uasset"), sample("BB_AI_Base-After.uasset"));
  assert.deepEqual(changes, ["Key renamed: HasLineOfSight → JohnPORK (Bool)"]);
  assert.deepEqual(warnings, []);
});

sampleTest("Blackboard: the export payload is byte-identical, so only name resolution can see the rename", () => {
  // Why header- or byte-level tools say "No changes": EntryName is an index into
  // the name table, and that index did not move. Only the name table changed.
  const payload = (file: string) => {
    const bytes = readFileSync(sample(file));
    const t = parsePackageTables(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const asset = t.exports.find(e => t.names[e.objectName] === "BB_AI_Base")!;
    const start = Number(asset.serialOffset);
    return Buffer.from(bytes.subarray(start, start + Number(asset.serialSize)));
  };
  assert.ok(payload("BB_AI_Base-Before.uasset").equals(payload("BB_AI_Base-After.uasset")));
});

sampleTest("Blueprint: removed Branch node, with its links folded into one line", () => {
  const { changes, warnings } = diffFiles(
    sample("BP_AIBaseController-Before.uasset"),
    sample("BP_AIBaseController-After.uasset"),
  );
  assert.deepEqual(changes, ["Node removed: Branch [1408,480] (EventGraph, 3 links)"]);
  assert.deepEqual(warnings, []);
});

sampleTest("Blueprint: rewired exec pin is one line; ticked bool default is inferred", () => {
  // Edit made in the editor: Branch [1408,480] now drives Branch [992,800] from
  // "else" instead of "then", and Debug Target Player was ticked. Ticking it
  // made the value equal the parent class's, so Unreal stopped saving it.
  const { changes, warnings } = diffFiles(
    sample("BP_AIBaseController-Before.uasset"),
    sample("BP_AIBaseController-AfterAdvanced.uasset"),
  );
  assert.deepEqual(changes, [
    "Link rewired: Branch [992,800].execute ← Branch [1408,480].else (was Branch [1408,480].then) (EventGraph)",
    "Default changed: bDebugTargetPlayer false → true (now the parent class value)",
  ]);
  assert.deepEqual(warnings, []);
});

sampleTest("every sample decodes fully and has no changes against itself", () => {
  for (const name of ALL) {
    const file = sample(`${name}.uasset`);
    assert.deepEqual(snapshotFile(file).warnings, [], name);
    assert.deepEqual(diffFiles(file, file).changes, [], name);
  }
});

sampleTest("Blueprint snapshot exposes nodes, pins and links", () => {
  const bp = snapshotFile(sample("BP_AIBaseController-Before.uasset")).blueprint!;
  const graph = bp.graphs.find(g => g.name === "EventGraph")!;
  assert.equal(graph.nodes.length, 12);
  const literal = graph.nodes.find(n => n.title === "MakeLiteralName")!;
  assert.equal(literal.pins.find(p => p.name === "Value")!.defaultValue, "TargetActor");
  assert.deepEqual(bp.components.map(c => c.name), ["DefaultSceneRoot", "SightPerception"]);
});

// ── Synthetic snapshots (cases the samples don't cover) ───────────────────

function blueprint(over: Partial<NonNullable<Snapshot["blueprint"]>>): Snapshot {
  return {
    asset: { path: "/Game/BP_Test", class: "Blueprint", engine: "5.8.4" },
    blueprint: { parentClass: "Actor", interfaces: [], variables: [], components: [], graphs: [], defaults: {}, ...over },
    warnings: [],
  };
}

const node = (id: string, title: string, pins: GraphNode["pins"] = []): GraphNode =>
  ({ id, class: "K2Node_CallFunction", title, pos: [0, 0], comment: "", enabled: true, pins });

test("variable rename is matched by VarGuid, not by name", () => {
  const a = blueprint({ variables: [{ id: "G1", name: "Health", type: "float", category: "", defaultValue: "" }] });
  const b = blueprint({ variables: [{ id: "G1", name: "HP", type: "float", category: "", defaultValue: "" }] });
  assert.deepEqual(diffSnapshots(a, b), ["Variable renamed: Health → HP (float)"]);
});

test("same name with a new GUID is a remove + add, not a rename", () => {
  const a = blueprint({ variables: [{ id: "G1", name: "Health", type: "float", category: "", defaultValue: "" }] });
  const b = blueprint({ variables: [{ id: "G2", name: "Health", type: "int", category: "", defaultValue: "" }] });
  assert.deepEqual(diffSnapshots(a, b), ["Variable removed: Health (float)", "Variable added: Health (int)"]);
});

test("Blackboard key rename is matched by its key-type subobject", () => {
  const key = (keyName: string) => ({
    id: "BlackboardKeyType_Object_1", index: 1, keyName, keyType: "Object", baseClass: "Actor",
    enumType: null, isInstanceSynced: false, category: "", description: "",
  });
  const bb = (keyName: string): Snapshot => ({
    asset: { path: "/Game/BB", class: "BlackboardData", engine: "5.8.4" },
    blackboard: { parent: null, keys: [key(keyName)] },
    warnings: [],
  });
  assert.deepEqual(diffSnapshots(bb("TargetActor"), bb("TargetEnemy")), ["Key renamed: TargetActor → TargetEnemy (Object)"]);
});

test("class defaults: only a vanished bool can be resolved; other types say parent value", () => {
  const a = blueprint({ defaults: { Speed: 600, Mode: "Walk", Flag: "true" } });
  const b = blueprint({ defaults: { bCanFly: false } });
  assert.deepEqual(diffSnapshots(a, b), [
    "Default reset to the parent class value: Flag (was true)", // a string "true", not a bool
    "Default reset to the parent class value: Mode (was Walk)",
    "Default reset to the parent class value: Speed (was 600)",
    "Default changed: bCanFly true → false (was the parent class value)",
  ]);
});

test("component and graph renames, pin defaults and links", () => {
  const graph = (name: string, nodes: GraphNode[]) => ({ id: "GG", name, kind: "function", nodes });
  const a = blueprint({
    components: [{ id: "C1", name: "Mesh", class: "StaticMeshComponent", parent: null }],
    graphs: [graph("Fire", [
      node("N1", "MakeLiteralName", [{ name: "Value", direction: "in", type: "name", defaultValue: "TargetActor", links: [] },
                                     { name: "ReturnValue", direction: "out", type: "name", defaultValue: "", links: ["N2/KeyName"] }]),
      node("N2", "SetValueAsObject", [{ name: "KeyName", direction: "in", type: "name", defaultValue: "", links: ["N1/ReturnValue"] }]),
    ])],
  });
  const b = blueprint({
    components: [{ id: "C1", name: "Body", class: "StaticMeshComponent", parent: null }],
    graphs: [graph("FireWeapon", [
      node("N1", "MakeLiteralName", [{ name: "Value", direction: "in", type: "name", defaultValue: "TargetEnemy", links: [] },
                                     { name: "ReturnValue", direction: "out", type: "name", defaultValue: "", links: [] }]),
      node("N2", "SetValueAsObject", [{ name: "KeyName", direction: "in", type: "name", defaultValue: "", links: [] }]),
    ])],
  });
  assert.deepEqual(diffSnapshots(a, b), [
    "Component renamed: Mesh → Body (StaticMeshComponent)",
    "Graph renamed: Fire → FireWeapon (function)",
    'Pin default changed: MakeLiteralName.Value "TargetActor" → "TargetEnemy" (FireWeapon)',
    "Link removed: MakeLiteralName.ReturnValue → SetValueAsObject.KeyName (FireWeapon)",
  ]);
});
