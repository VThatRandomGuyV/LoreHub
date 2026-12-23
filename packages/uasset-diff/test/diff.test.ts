import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareSnapshots, diffFiles, formatText, snapshotFile } from "../src/files.ts";
import { diffEvents, diffSnapshots } from "../src/diff.ts";
import { describe as describeEvent } from "../src/format.ts";
import { checkFormat, SUPPORTED_UE5_VERSIONS, type Package, type UObject } from "../src/uasset/package.ts";
import { readText, textHasDevNotes, type DecodeContext } from "../src/uasset/props.ts";
import { Cursor } from "../src/uasset/cursor.ts";
import { uassetHandler } from "../src/handler.ts";
import { eventRecord } from "../src/records.ts";
import { buildSnapshot, type Component, type GraphNode, type Snapshot } from "../src/snapshot.ts";
import type { Change, Kind } from "../src/events.ts";
import type { Props } from "../src/uasset/props.ts";
import { parsePackageTables } from "../vendor/uassets/src/parser/parser.ts";

const sample = (name: string) => fileURLToPath(new URL(`../../../samples/${name}`, import.meta.url));
const texts = (r: { changes: { text: string }[] }) => r.changes.map(c => c.text);
/** The change types whose kind can be K. */
type OfKind<K extends Kind, C = Change> = C extends { kind: infer CK } ? (K extends CK ? C : never) : never;
/** Narrow a change to one event kind, asserting it is that kind. */
function ofKind<K extends Kind>(c: Change, kind: K): OfKind<K> {
  assert.equal(c.kind, kind);
  return c as OfKind<K>;
}
const tables = (bytes: Buffer) =>
  parsePackageTables(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
const scratch = mkdtempSync(join(tmpdir(), "lorehub-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// ── Real samples ───────────────────────────────────────────────────────────
// samples/ is local-only (git-ignored). Without it these tests are skipped.

// Each test names the samples it needs and is skipped only when one of those is missing.

const samplesDir = fileURLToPath(new URL("../../../samples/", import.meta.url));
const present = existsSync(samplesDir) ? readdirSync(samplesDir).filter(n => n.endsWith(".uasset")) : [];
const sampleTest = (name: string, files: string[], fn: () => void) => {
  const missing = files.map(n => `${n}.uasset`).filter(n => !present.includes(n));
  test(name, { skip: missing.length > 0 && `local samples missing: ${missing.join(", ")}` }, fn);
};
const BB = ["BB_AI_Base-Before", "BB_AI_Base-After"];
const BP = ["BP_AIBaseController-Before"];

sampleTest("Blackboard: renamed key is reported as a rename", BB, () => {
  const r = diffFiles(sample("BB_AI_Base-Before.uasset"), sample("BB_AI_Base-After.uasset"));
  assert.equal(r.status, "ok");
  assert.deepEqual(r.changes, [{
    op: "renamed", kind: "key", id: "BlackboardKeyType_Bool_0", name: "JohnPORK", type: "Bool",
    before: "HasLineOfSight", after: "JohnPORK", text: "Key renamed: HasLineOfSight → JohnPORK (Bool)",
  }]);
  assert.deepEqual(r.warnings, []);
});

sampleTest("Blackboard: the export payload is byte-identical, so only name resolution can see the rename", BB, () => {
  // Why header- or byte-level tools say "No changes": EntryName is an index into
  // the name table, and that index did not move. Only the name table changed.
  const payload = (file: string) => {
    const bytes = readFileSync(sample(file));
    const t = tables(bytes);
    const asset = t.exports.find(e => t.names[e.objectName] === "BB_AI_Base")!;
    const start = Number(asset.serialOffset);
    return Buffer.from(bytes.subarray(start, start + Number(asset.serialSize)));
  };
  assert.ok(payload("BB_AI_Base-Before.uasset").equals(payload("BB_AI_Base-After.uasset")));
});

sampleTest("Blueprint: removed Branch node, with its links folded into one line", [...BP, "BP_AIBaseController-After"], () => {
  const r = diffFiles(sample("BP_AIBaseController-Before.uasset"), sample("BP_AIBaseController-After.uasset"));
  assert.deepEqual(texts(r), ["Node removed: Branch [1408,480] (EventGraph, 3 links)"]);
  assert.deepEqual(r.warnings, []);
});

sampleTest("Blueprint: rewired exec pin is one line; ticked bool default is inferred", [...BP, "BP_AIBaseController-AfterAdvanced"], () => {
  // Edit made in the editor: Branch [1408,480] now drives Branch [992,800] from
  // "else" instead of "then", and Debug Target Player was ticked. Ticking it
  // made the value equal the parent class's, so Unreal stopped saving it.
  const r = diffFiles(sample("BP_AIBaseController-Before.uasset"), sample("BP_AIBaseController-AfterAdvanced.uasset"));
  assert.deepEqual(texts(r), [
    "Link rewired: Branch [992,800].execute ← Branch [1408,480].else (was Branch [1408,480].then) (EventGraph)",
    "Default changed: bDebugTargetPlayer false → true (now the parent class value)",
  ]);
  const link = ofKind(r.changes[0], "link"), def = ofKind(r.changes[1], "default");
  assert.equal(link.op, "rewired");
  assert.deepEqual([link.from!.pin, link.to!.pin, (link.before as { pin: string }).pin], ["else", "execute", "then"]);
  assert.deepEqual({ before: def.before, after: def.after, inherited: def.inherited }, { before: false, after: true, inherited: "after" });
  assert.deepEqual(r.warnings, []);
});

/** Samples that are broken on purpose, with the problems their snapshot must report. */
const KNOWN_BAD: Record<string, string[]> = {
  "BB_Exp-SharedKeyType-After.uasset": ["duplicate Blackboard key id BlackboardKeyType_Bool_0 (IsSuspicious, HasLineOfSight): left out of the diff"],
};

/** Values the decoder can't read in a sample (still compared, as hashes): the Control Rig node's AlphaBoolBlend native struct in 5.8. */
const KNOWN_UNDECODED: Record<string, string[]> = Object.fromEntries(
  ["ABP_ExpSM-StateMachine-Before", "ABP_ExpSM-StateMachine-After", "ABP_Unarmed-UE56-After"].map(n => {
    const asset = n.split("-")[0];
    return [`${n}.uasset`, [`Default__${asset}_C: some properties not decoded`, `${asset}.AnimGraph.AnimGraphNode_ControlRig_0: some properties not decoded`]];
  }),
);

test("every sample decodes fully and has no changes against itself", { skip: present.length === 0 && "no local samples" }, () => {
  for (const name of present) {
    const file = sample(name);
    const s = snapshotFile(file);
    assert.deepEqual([s.errors, s.warnings], [KNOWN_BAD[name] ?? [], KNOWN_UNDECODED[name] ?? []], name);
    assert.deepEqual(diffFiles(file, file).changes, [], name);
  }
});

sampleTest("Blueprint snapshot exposes nodes, pins, links and component properties", BP, () => {
  const bp = snapshotFile(sample("BP_AIBaseController-Before.uasset")).blueprint!;
  const graph = bp.graphs.find(g => g.name === "EventGraph")!;
  assert.equal(graph.nodes.length, 12);
  const literal = graph.nodes.find(n => n.title === "MakeLiteralName")!;
  assert.equal(literal.pins.find(p => p.name === "Value")!.defaultValue, "TargetActor");
  assert.deepEqual(bp.components.map(c => c.name), ["DefaultSceneRoot", "SightPerception"]);
  // The component's sense config is a subobject: inlined where SensesConfig references it.
  const sight = bp.components.find(c => c.name === "SightPerception")!;
  assert.deepEqual((sight.props!.SensesConfig as { DetectionByAffiliation: unknown }[])[0].DetectionByAffiliation, { bDetectNeutrals: true });
});

// Experiments on throwaway assets in a UE 5.8.4 test project, edited through the
// Unreal MCP (EditorToolset) or by hand, saved, and copied as <Asset>-<Case>-Before/After.

const pair = (asset: string, kase: string) => [`${asset}-${kase}-Before`, `${asset}-${kase}-After`];
const diffPair = (asset: string, kase: string) => {
  const [a, b] = pair(asset, kase);
  return diffFiles(sample(`${a}.uasset`), sample(`${b}.uasset`));
};
const expectLines = (asset: string, kase: string, lines: string[]) => {
  const r = diffPair(asset, kase);
  assert.equal(r.status, "ok");
  assert.deepEqual(texts(r), lines);
  assert.deepEqual(r.warnings, []);
};

sampleTest("experiment: moving a node is not a change", pair("BP_Exp", "MoveNode"), () => {
  expectLines("BP_Exp", "MoveNode", []);
});

sampleTest("experiment: renaming a variable is one line, not Get/Set node, pin and link changes", pair("BP_Exp", "RenameVar"), () => {
  // Renamed in My Blueprint (F2). The Get and Set nodes' titles and value pins follow the
  // variable's name, and the editor also wrote the unset default as "0.000000".
  expectLines("BP_Exp", "RenameVar", ["Variable renamed: Health → HitPoints (float)"]);
});

sampleTest("pilot: UE 5.6 template resaved in 5.8 with a new variable is a complete diff", pair("BP_FirstPersonCharacter", "UE56"), () => {
  // Before: Epic's template as shipped (UE 5.6, FText Base without DevNotes). After: resaved
  // in 5.8.4 with a DoubleJump variable (default true), a Print String node and two movement
  // defaults. The 5.6 side used to be partial ("unexpected data after FText Base history", text
  // categories undecoded) and the new variable's default read "false → true (was the parent class value)".
  expectLines("BP_FirstPersonCharacter", "UE56", [
    "Variable added: DoubleJump (bool)",
    "Node added: PrintString (EventGraph, 1 link)",
    "Default set: CharacterMovement.JumpZVelocity = 500 (was the parent class value)",
    "Default set: CharacterMovement.MaxWalkSpeed = 1000 (was the parent class value)",
    "Default added: DoubleJump = true (new variable)",
  ]);
});

// Anim Blueprint state machines. A state machine, its states and transition rules are graphs
// owned by nodes; they used to be inlined into the owning node's properties, compared by array
// index, with their nodes' pins and links dropped.

sampleTest("experiment: anim state machine edits are graph changes, located by state machine and transition", pair("ABP_ExpSM", "StateMachine"), () => {
  // ABP_Unarmed duplicated (UE 5.8.4), then through the Unreal MCP: Idle → Walk / Run crossfade
  // 0.2 → 0.5; in the Walk / Run → Idle rule, Result fed by ShouldMove instead of NOT ShouldMove
  // and the NOT node deleted. Before: 41 lines of compiled property-access data and one opaque
  // "EditorStateMachineGraph.Nodes[4].BoundGraph.Nodes[2] removed"; the new link was not reported.
  // Version 14: Result was fed all along, so its new source is a move, not only a link added.
  const r = diffPair("ABP_ExpSM", "StateMachine");
  assert.equal(r.status, "ok");
  assert.deepEqual(texts(r), [
    "Node Transition Idle to Walk / Run: CrossfadeDuration = 0.5 (was the default) (AnimGraph > Locomotion)",
    "Node removed: Not_PreBool (AnimGraph > Locomotion > Transition Walk / Run to Idle, 2 links)",
    "Link rewired: AnimGraphNode_TransitionResult.bCanEnterTransition ← Get ShouldMove.ShouldMove (was Not_PreBool.ReturnValue) (AnimGraph > Locomotion > Transition Walk / Run to Idle)",
    "Default changed: undecoded native data changed",
  ]);
});

sampleTest("pilot: anim Blueprint resaved from UE 5.6 to 5.8 lists its state machines and drops compiler and pin-list noise", pair("ABP_Unarmed", "UE56"), () => {
  // Epic's template (pilot r3 → r4). Before: 72 lines, 41 of them the compiled property access
  // library (Extensions[2].Subsystem.Library...) and ShowPinForProperties compared by position.
  const r = diffPair("ABP_Unarmed", "UE56");
  assert.equal(r.status, "ok");
  const lines = texts(r);
  assert.equal(lines.filter(l => /Extensions\[|ShowPinForProperties\[\d+\]|AnimBlueprintGenerated/.test(l)).length, 0, lines.join("\n"));
  // The one optional pin the 5.8 node gained and the one it lost, by name.
  assert.ok(lines.includes('Node AnimGraphNode_ControlRig: ShowPinForProperties[ControlRigAssetReference] added: {"bShowPin":false,"bIsOverrideEnabled":true,"bIsSetValuePinVisible":true,"bIsOverridePinVisible":true} (AnimGraph)'));
  const bp = snapshotFile(sample("ABP_Unarmed-UE56-Before.uasset")).blueprint!;
  const labels = bp.graphs.map(g => `${g.kind}: ${g.label ?? g.name}`);
  assert.equal(bp.graphs.length, 18);
  for (const l of ["state_machine: AnimGraph > Locomotion", "state: AnimGraph > Locomotion > Idle",
                   "transition: AnimGraph > Locomotion > Transition Idle to Walk / Run", "transition: AnimGraph > Main States > Transition To Falling to Jump"]) {
    assert.ok(labels.includes(l), `${l} in ${labels.join(", ")}`);
  }
  // The state machine node refers to its graph by id, not by inlining it.
  const sm = bp.graphs.find(g => g.name === "AnimGraph")!.nodes.find(n => n.title === "State machine Locomotion")!;
  assert.match(String(sm.props!.EditorStateMachineGraph), /^graph:[0-9A-F-]+$/);
});

sampleTest("experiment: a deleted and recreated variable is removed + added (new VarGuid)", pair("BP_Exp", "RecreateVar"), () => {
  expectLines("BP_Exp", "RecreateVar", ["Variable removed: Ammo (int)", "Variable added: Ammo (int)"]);
});

sampleTest("experiment: swapping a function call is a node removed + added", pair("BP_Exp", "ChangeCall"), () => {
  // Neither the MCP nor the editor can change a call node's function in place:
  // FMax was deleted, FMin created at the same spot and wired the same way. Version 14 also names
  // the input that now takes its value from the other call.
  expectLines("BP_Exp", "ChangeCall", [
    "Node removed: FMax (EventGraph, 2 links)",
    "Node added: FMin (EventGraph, 2 links)",
    "Link rewired: Set Health.Health ← FMin.ReturnValue (was FMax.ReturnValue) (EventGraph)",
  ]);
});

sampleTest("experiment: an added function is one graph line", pair("BP_Exp", "AddFunction"), () => {
  expectLines("BP_Exp", "AddFunction", ["Graph added: ComputeDamage (function, 1 node)"]);
});

sampleTest("experiment: a component property change is one catch-all line", pair("BP_Exp", "ComponentProp"), () => {
  expectLines("BP_Exp", "ComponentProp", ["Component Lamp: Intensity = 1234.5 (was the default)"]);
});

sampleTest("experiment: several changes in one save are each reported once; the node move is not", pair("BP_Exp", "Multi"), () => {
  expectLines("BP_Exp", "Multi", [
    "Variable added: Shield (float)",
    "Component Lamp: AttenuationRadius = 750 (was the default)",
    "Graph added: Heal (function, 1 node)",
    'Pin default changed: PrintString.InString "ready" → "go" (EventGraph)',
  ]);
});

sampleTest("experiment: reordered Blackboard keys (two of the same type swapped) are not renames", pair("BB_Exp", "Reorder"), () => {
  expectLines("BB_Exp", "Reorder", []);
});

sampleTest("experiment: a Blackboard key deleted and re-added in the same slot with the same type is removed + added", pair("BB_Exp", "ReplaceLast"), () => {
  // TargetActor (BlackboardKeyType_Object_1) was the last key; FollowTarget was appended in its
  // slot and got BlackboardKeyType_Object_2. An index + type fallback called this a rename.
  expectLines("BB_Exp", "ReplaceLast", ["Key removed: TargetActor (Object)", "Key added: FollowTarget (Object)"]);
});

sampleTest("experiment: a Blackboard entry overwritten in place keeps its key-type subobject, so it is a rename", pair("BB_Exp", "OverwriteSlot"), () => {
  // set_properties reused BlackboardKeyType_Bool_1 for the new entry: in the file this is a rename.
  expectLines("BB_Exp", "OverwriteSlot", ["Key renamed: IsAlerted → IsStunned (Bool)"]);
});

// Track U: classes without a dedicated snapshot get the generic comparison. Before it, both
// pairs were status unsupported ("files differ, no readable diff").
sampleTest("experiment: an edited Material gets the generic comparison: the added expression, partial while unverified", pair("M_Exp", "AddExpression"), () => {
  const r = diffPair("M_Exp", "AddExpression");
  assert.equal(r.status, "partial");
  assert.equal(r.comparison, "generic");
  assert.deepEqual(formatText(r), [
    "Object added: M_Exp.MaterialExpressionConstant_0 (MaterialExpressionConstant)",
    'Object M_Exp.M_ExpEditorOnlyData: ExpressionCollection = {"Expressions":["M_Exp.MaterialExpressionConstant_0"]} (previously not saved: the class default, value unknown)',
    "Partial comparison: generic comparison of Material is not verified (see warnings)",
  ]);
  // Every byte of each side is accounted for exactly once.
  for (const c of [r.coverage!.before, r.coverage!.after]) {
    assert.equal(c.header + c.properties + c.undecodedProperties + c.native + c.afterExports + c.trailer + c.gaps, c.bytes);
  }
});

sampleTest("experiment: a renamed UserDefinedStruct member gets the generic comparison, its native data change said as such", pair("S_Exp", "RenameMember"), () => {
  const r = diffPair("S_Exp", "RenameMember");
  assert.equal(r.status, "partial");
  assert.deepEqual(formatText(r), [
    "Object S_Exp: PropertyIDs[0].Name MemberVar_0_42F1513B4E45D50A961A988DA901834F → Damage_1_42F1513B4E45D50A961A988DA901834F",
    "Object S_Exp: native data changed, not decoded (174 bytes → 187 bytes)",
    "Object S_Exp.UserDefinedStructEditorData_0: UniqueNameId 1 → 2",
    "Object S_Exp.UserDefinedStructEditorData_0: VariablesDescriptions[0].FriendlyName MemberVar_0 → Damage",
    "Object S_Exp.UserDefinedStructEditorData_0: VariablesDescriptions[0].VarName MemberVar_0_42F1513B4E45D50A961A988DA901834F → Damage_1_42F1513B4E45D50A961A988DA901834F",
    "Partial comparison: data LoreHub does not decode changed in 1 place; generic comparison of UserDefinedStruct is not verified (see warnings)",
  ]);
});

/** A copy of a sample with 16 bytes flipped at `offset(tables)`. */
function corrupt(name: string, offset: (t: ReturnType<typeof tables>) => number): string {
  const bytes = readFileSync(sample(name));
  const at = offset(tables(bytes));
  for (let i = at; i < at + 16; i++) bytes[i] ^= 0x5a;
  const path = join(scratch, `corrupt-${at}-${name}`);
  writeFileSync(path, bytes);
  return path;
}
const exportNamed = (t: ReturnType<typeof tables>, name: string) => t.exports.find(e => t.names[e.objectName] === name)!;

sampleTest("corrupted asset object: status error, no made-up changes", BP, () => {
  const bad = corrupt("BP_AIBaseController-Before.uasset", t => Number(exportNamed(t, "BP_AIBaseController").serialOffset) + 8);
  const r = diffFiles(sample("BP_AIBaseController-Before.uasset"), bad);
  assert.equal(r.status, "error");
  assert.match(r.error!, /^after: not a readable \.uasset/);
  assert.deepEqual(r.changes, []);
});

sampleTest("corrupted node pins: status partial, the node is left out instead of losing all its pins", BP, () => {
  const bad = corrupt("BP_AIBaseController-Before.uasset", t => {
    const e = t.exports.find(x => t.names[x.objectName] === "K2Node_IfThenElse")!;
    return Number(e.serialOffset) + Number(e.scriptSerializationEndOffset) + 8;
  });
  const r = diffFiles(sample("BP_AIBaseController-Before.uasset"), bad);
  assert.equal(r.status, "partial");
  assert.equal(r.warnings.length, 1);
  assert.deepEqual(formatText(r), ["Partial diff: no changes found, but some objects could not be decoded and were left out (see warnings)"]);
});

test("files that are not .uasset, or missing, are status error", () => {
  const text = join(scratch, "text.uasset");
  writeFileSync(text, "hello");
  const r = diffFiles(text, text);
  assert.equal(r.status, "error");
  assert.match(r.error!, /^before: not a readable \.uasset \(Not a UAsset file/);
  assert.equal(diffFiles(join(scratch, "nope.uasset"), text).status, "error");
});

// ── Synthetic snapshots (cases the samples don't cover) ───────────────────

function blueprint(over: Partial<NonNullable<Snapshot["blueprint"]>>): Snapshot {
  return {
    asset: { path: "/Game/BP_Test", class: "Blueprint", engine: "5.8.4" },
    blueprint: { parentClass: "Actor", interfaces: [], variables: [], components: [], graphs: [], defaults: {}, ...over },
    errors: [],
    warnings: [],
  };
}

const node = (id: string, title: string, pins: GraphNode["pins"] = [], props: GraphNode["props"] = {}): GraphNode =>
  ({ id, class: "K2Node_CallFunction", title, pos: [0, 0], comment: "", enabled: true, pins, props });
const graph = (name: string, nodes: GraphNode[]) => ({ id: "GG", name, kind: "function", nodes });
const component = (props: Component["props"], name = "SightPerception"): Component =>
  ({ id: "C1", name, class: "AIPerceptionComponent", parent: null, props });

test("variable rename is matched by VarGuid, not by name", () => {
  const a = blueprint({ variables: [{ id: "G1", name: "Health", type: "float", category: "", defaultValue: "" }] });
  const b = blueprint({ variables: [{ id: "G1", name: "HP", type: "float", category: "", defaultValue: "" }] });
  assert.deepEqual(diffSnapshots(a, b), [{
    op: "renamed", kind: "variable", id: "G1", name: "HP", type: "float", before: "Health", after: "HP",
    text: "Variable renamed: Health → HP (float)",
  }]);
});

test("same name with a new GUID is a remove + add, not a rename", () => {
  const a = blueprint({ variables: [{ id: "G1", name: "Health", type: "float", category: "", defaultValue: "" }] });
  const b = blueprint({ variables: [{ id: "G2", name: "Health", type: "int", category: "", defaultValue: "" }] });
  assert.deepEqual(texts({ changes: diffSnapshots(a, b) }), ["Variable removed: Health (float)", "Variable added: Health (int)"]);
});

test("a variable rename is not also reported on the Get/Set nodes, pins and links that use it", () => {
  const ref = (name: string) => ({ VariableReference: { MemberName: name, MemberGuid: "G1", bSelfContext: true } });
  const bp = (v: string, d: string) => blueprint({
    variables: [{ id: "G1", name: v, type: "float", category: "", defaultValue: d }],
    graphs: [graph("EventGraph", [
      { ...node("N1", `Get ${v}`, [{ name: v, direction: "out", type: "float", defaultValue: "0.0", links: ["N2/A"] }], ref(v)), class: "K2Node_VariableGet" },
      node("N2", "FMin", [{ name: "A", direction: "in", type: "float", defaultValue: "", links: [`N1/${v}`] }]),
    ])],
  });
  assert.deepEqual(texts({ changes: diffSnapshots(bp("Health", ""), bp("HitPoints", "0.000000")) }), ["Variable renamed: Health → HitPoints (float)"]);
  // A real default change still shows.
  assert.deepEqual(texts({ changes: diffSnapshots(bp("Health", ""), bp("Health", "100.0")) }), ["Variable Health: default (none) → 100.0"]);
});

/**
 * A state machine graph owned by node SMN of AnimGraph, with states and transitions as nodes;
 * as in a real asset, each state and each transition has a BoundGraph (state graph / rule
 * graph) nested under it. `ruleGraphs` renames a transition's rule graph (internal name).
 */
function stateMachine(opts: { states: [id: string, name: string][]; transitions: [id: string, from: string, to: string][]; ruleGraphs?: Record<string, string> }): Snapshot {
  const nameOf = new Map(opts.states.map(([id, name]) => [id, name]));
  const smNodes: GraphNode[] = [
    ...opts.states.map(([id, name]) => ({
      ...node(id, `State ${name}`, [
        { name: "In", direction: "in" as const, type: "exec", defaultValue: "", links: opts.transitions.filter(t => t[2] === id).map(t => `${t[0]}/Out`) },
        { name: "Out", direction: "out" as const, type: "exec", defaultValue: "", links: opts.transitions.filter(t => t[1] === id).map(t => `${t[0]}/In`) },
      ], { BoundGraph: `graph:G-${id}` }),
      class: "AnimStateNode", derivedTitle: true,
    })),
    ...opts.transitions.map(([id, from, to]) => ({
      ...node(id, `Transition ${nameOf.get(from)} to ${nameOf.get(to)}`, [
        { name: "In", direction: "in" as const, type: "exec", defaultValue: "", links: [`${from}/Out`] },
        { name: "Out", direction: "out" as const, type: "exec", defaultValue: "", links: [`${to}/In`] },
      ], { BoundGraph: `graph:RG-${id}` }),
      class: "AnimStateTransitionNode", derivedTitle: true,
    })),
  ];
  return blueprint({
    graphs: [
      { id: "AG", name: "AnimGraph", kind: "function", nodes: [{ ...node("SMN", "State machine Locomotion"), class: "AnimGraphNode_StateMachine", derivedTitle: true }] },
      { id: "SM", name: "Locomotion", kind: "state_machine", parent: { graph: "AG", node: "SMN" }, label: "AnimGraph > Locomotion", nodes: smNodes },
      ...opts.states.map(([id, name]) => ({
        id: `G-${id}`, name, kind: "state", parent: { graph: "SM", node: id }, label: `AnimGraph > Locomotion > ${name}`,
        nodes: [node(`R-${id}`, "AnimGraphNode_StateResult")],
      })),
      ...opts.transitions.map(([id, from, to]) => ({
        id: `RG-${id}`, name: opts.ruleGraphs?.[id] ?? `AnimationTransitionGraph_${id}`, kind: "transition",
        parent: { graph: "SM", node: id }, label: `AnimGraph > Locomotion > Transition ${nameOf.get(from)} to ${nameOf.get(to)}`,
        nodes: [node(`TR-${id}`, "AnimGraphNode_TransitionResult")],
      })),
    ],
  });
}

test("anim state machine: a transition moved to another state is a rewired link, located in its state machine", () => {
  const a = stateMachine({ states: [["S1", "Idle"], ["S2", "Run"], ["S3", "Jump"]], transitions: [["T1", "S1", "S2"]] });
  const b = stateMachine({ states: [["S1", "Idle"], ["S2", "Run"], ["S3", "Jump"]], transitions: [["T1", "S1", "S3"]] });
  // The transition's title follows its states, so only the link is reported, not the title too.
  assert.deepEqual(texts({ changes: diffSnapshots(a, b) }), [
    "Link rewired: Transition Idle to Jump.Out → State Jump.In (was State Run.In) (AnimGraph > Locomotion)",
  ]);
});

test("anim state machine (F083): a surviving transition moved from a removed state to an added one keeps its title change", () => {
  // Links to an added or removed node are only counted on that node's line, so the title is
  // the one place the transition's new end is named: it must not be dropped as "derived".
  const a = stateMachine({ states: [["S1", "Idle"], ["S2", "Run"]], transitions: [["T1", "S1", "S2"]] });
  const b = stateMachine({ states: [["S1", "Idle"], ["S3", "Jump"]], transitions: [["T1", "S1", "S3"]] });
  assert.deepEqual(texts({ changes: diffSnapshots(a, b) }), [
    "Node removed: State Run (AnimGraph > Locomotion, 1 link)",
    "Node added: State Jump (AnimGraph > Locomotion, 1 link)",
    "Node changed: Transition Idle to Run → Transition Idle to Jump (AnimGraph > Locomotion)",
  ]);
  // Its source end moved to a surviving state while its old one was removed: still named.
  const c = stateMachine({ states: [["S2", "Run"], ["S3", "Jump"]], transitions: [["T1", "S3", "S2"]] });
  assert.ok(texts({ changes: diffSnapshots(a, c) }).includes("Node changed: Transition Idle to Run → Transition Jump to Run (AnimGraph > Locomotion)"));
});

test("anim state machine (F083): a transition's rule graph (its BoundGraph) does not name it", () => {
  const rename = { T1: "AnimationTransitionGraph_Renamed" };
  const a = stateMachine({ states: [["S1", "Idle"], ["S2", "Run"], ["S3", "Jump"]], transitions: [["T1", "S1", "S2"]] });
  // Rule graph renamed together with a rewire between surviving states: the rename and the
  // link are reported, the title (named after the states) is not reported a third time.
  const rewired = stateMachine({ states: [["S1", "Idle"], ["S2", "Run"], ["S3", "Jump"]], transitions: [["T1", "S1", "S3"]], ruleGraphs: rename });
  assert.deepEqual(texts({ changes: diffSnapshots(a, rewired) }).filter(t => t.startsWith("Node changed")), []);
  // Rule graph renamed together with an end replaced by an added state: the rename does not
  // cover the title, which is the only place the new end is named.
  const replaced = stateMachine({ states: [["S1", "Idle"], ["S4", "Fall"]], transitions: [["T1", "S1", "S4"]], ruleGraphs: rename });
  const lines = texts({ changes: diffSnapshots(a, replaced) });
  assert.ok(lines.includes("Node changed: Transition Idle to Run → Transition Idle to Fall (AnimGraph > Locomotion)"), lines.join("\n"));
  assert.ok(lines.some(t => t.startsWith("Graph renamed: AnimationTransitionGraph_T1 → AnimationTransitionGraph_Renamed")), lines.join("\n"));
});

test("anim state machine: a removed state is one node line; its own graph is not listed again", () => {
  const a = stateMachine({ states: [["S1", "Idle"], ["S2", "Run"]], transitions: [["T1", "S1", "S2"]] });
  const b = stateMachine({ states: [["S1", "Idle"]], transitions: [] });
  assert.deepEqual(texts({ changes: diffSnapshots(a, b) }), [
    "Node removed: State Run (AnimGraph > Locomotion, 1 link)",
    "Node removed: Transition Idle to Run (AnimGraph > Locomotion, 2 links)",
  ]);
});

test("anim state machine: renaming a state is its graph's rename (matched by GraphGuid), not a node title change", () => {
  const a = stateMachine({ states: [["S1", "Idle"]], transitions: [] });
  const b = stateMachine({ states: [["S1", "Standing"]], transitions: [] });
  assert.deepEqual(texts({ changes: diffSnapshots(a, b) }), ["Graph renamed: Idle → Standing (state)"]);
});

test("undecoded-property warnings (F084): kept for compared source nodes, dropped only for excluded compiler output", () => {
  // K2Node_CallFunction ends in "Function" like the compiled UFunctions; only the objects the
  // snapshot actually leaves out (compiler output) lose their warning.
  const undecoded = { $unparsed: "StructProperty", bytes: 4, hash: "h" };
  const objects: UObject[] = [];
  const add = (name: string, className: string, outer: UObject | null, props: Props, classPath = `/Script/Engine.${className}`) => {
    const o: UObject = { index: objects.length + 1, name, className, classPath, path: outer ? `${outer.path}.${name}` : name, outer, props, range: { start: 0, scriptStart: 0, scriptEnd: 0, end: 0 } };
    objects.push(o);
    return o;
  };
  const bp = add("BP_Test", "Blueprint", null, { GeneratedClass: "BP_Test_C", UbergraphPages: ["BP_Test.EventGraph"] });
  const g = add("EventGraph", "EdGraph", bp, { GraphGuid: "G1", Nodes: ["BP_Test.EventGraph.K2Node_CallFunction_0", "BP_Test.EventGraph.K2Node_CallParentFunction_0"] });
  add("K2Node_CallFunction_0", "K2Node_CallFunction", g, { NodeGuid: "N1", Extra: undecoded }, "/Script/BlueprintGraph.K2Node_CallFunction").pins = [];
  add("K2Node_CallParentFunction_0", "K2Node_CallParentFunction", g, { NodeGuid: "N2", Extra: undecoded }, "/Script/BlueprintGraph.K2Node_CallParentFunction").pins = [];
  const cls = add("BP_Test_C", "BlueprintGeneratedClass", null, { Extra: undecoded });
  add("ExecuteUbergraph_BP_Test", "Function", cls, { Extra: undecoded });
  add("AnimBlueprintExtension_PropertyAccess_0", "AnimBlueprintExtension_PropertyAccess", bp, { Extra: undecoded }, "/Script/AnimGraph.AnimBlueprintExtension_PropertyAccess");
  const pkg: Package = {
    packageName: "/Game/BP_Test", engineVersion: "5.8.4", fileVersionUE5: 1018, objects, byPath: new Map(objects.map(o => [o.path, o])),
    bytes: new Uint8Array(0), offsets: { exportOffset: 0, bulkDataStartOffset: 0, payloadTocOffset: 0, totalHeaderSize: 0 },
  };
  const s = buildSnapshot(pkg);
  assert.deepEqual(s.warnings, [
    "BP_Test.EventGraph.K2Node_CallFunction_0: some properties not decoded",
    "BP_Test.EventGraph.K2Node_CallParentFunction_0: some properties not decoded",
  ]);
  // The nodes are compared, undecoded value included.
  assert.deepEqual(s.blueprint!.graphs[0].nodes.map(n => n.props!.Extra), [undecoded, undecoded]);
});

test("optional pins keyed by property name: an inserted entry is one line, and a hidden pin is named", () => {
  // As snapshot keyOptionalPins writes ShowPinForProperties. By position, the inserted entry
  // shifted every later one and read as e.g. "[16].bShowPin true → false" for an unchanged pin.
  const pins = (entries: [string, boolean][]) => Object.fromEntries(entries.map(([n, shown]) =>
    [`[${n}]`, { bShowPin: shown, bIsOverrideEnabled: true, bIsSetValuePinVisible: true, bIsOverridePinVisible: true }]));
  const bp = (p: Props) => blueprint({ graphs: [graph("AnimGraph", [node("N1", "AnimGraphNode_RotationOffsetBlendSpace", [], { ShowPinForProperties: p })])] });
  const before = pins([["LODThreshold", false], ["Alpha", true]]);
  assert.deepEqual(texts({ changes: diffSnapshots(bp(before), bp(pins([["bApplyAdditiveInRootSpace", false], ["LODThreshold", false], ["Alpha", true]]))) }), [
    'Node AnimGraphNode_RotationOffsetBlendSpace: ShowPinForProperties[bApplyAdditiveInRootSpace] added: {"bShowPin":false,"bIsOverrideEnabled":true,"bIsSetValuePinVisible":true,"bIsOverridePinVisible":true} (AnimGraph)',
  ]);
  assert.deepEqual(texts({ changes: diffSnapshots(bp(before), bp(pins([["LODThreshold", false], ["Alpha", false]]))) }), [
    "Node AnimGraphNode_RotationOffsetBlendSpace: ShowPinForProperties[Alpha].bShowPin true → false (AnimGraph)",
  ]);
});

test("a Blackboard key deleted and re-added in the same slot and type is not a rename", () => {
  const key = (id: string, keyName: string) => ({
    id, index: 1, keyName, keyType: "Object", baseClass: "Object",
    enumType: null, isInstanceSynced: false, category: "", description: "",
  });
  const bb = (k: ReturnType<typeof key>): Snapshot => ({
    asset: { path: "/Game/BB", class: "BlackboardData", engine: "5.8.4" },
    blackboard: { parent: null, keys: [k] }, errors: [], warnings: [],
  });
  assert.deepEqual(texts({ changes: diffSnapshots(bb(key("BlackboardKeyType_Object_1", "TargetActor")), bb(key("BlackboardKeyType_Object_2", "FollowTarget"))) }), [
    "Key removed: TargetActor (Object)", "Key added: FollowTarget (Object)",
  ]);
});

test("Blackboard key rename is matched by its key-type subobject", () => {
  const key = (keyName: string) => ({
    id: "BlackboardKeyType_Object_1", index: 1, keyName, keyType: "Object", baseClass: "Actor",
    enumType: null, isInstanceSynced: false, category: "", description: "",
  });
  const bb = (keyName: string): Snapshot => ({
    asset: { path: "/Game/BB", class: "BlackboardData", engine: "5.8.4" },
    blackboard: { parent: null, keys: [key(keyName)] },
    errors: [],
    warnings: [],
  });
  assert.deepEqual(texts({ changes: diffSnapshots(bb("TargetActor"), bb("TargetEnemy")) }), ["Key renamed: TargetActor → TargetEnemy (Object)"]);
});

test("class defaults: only a vanished bool can be resolved; other types say parent value", () => {
  const a = blueprint({ defaults: { Speed: 600, Mode: "Walk", Flag: "true" } });
  const b = blueprint({ defaults: { bCanFly: false } });
  const changes = diffSnapshots(a, b);
  assert.deepEqual(texts({ changes }), [
    "Default reset to the parent class value: Flag (was true)", // a string "true", not a bool
    "Default reset to the parent class value: Mode (was Walk)",
    "Default reset to the parent class value: Speed (was 600)",
    "Default changed: bCanFly true → false (was the parent class value)",
  ]);
  assert.deepEqual(changes[2], {
    op: "changed", kind: "default", name: "Speed", before: 600, inherited: "after",
    text: "Default reset to the parent class value: Speed (was 600)",
  });
});

test("class defaults of the Blueprint's own variables are never called parent class values", () => {
  const v = (id: string, name: string, type: string) => ({ id, name, type, category: "", defaultValue: "" });
  const a = blueprint({
    variables: [v("V1", "Health", "float"), v("V2", "Old", "bool"), v("V3", "Gone", "int"), v("V6", "Flag", "bool")],
    defaults: { Health: 100, Old: true, Gone: 5, Flag: true, JumpZVelocity: 420 },
  });
  const b = blueprint({
    variables: [v("V1", "Health", "float"), v("V2", "Renamed", "bool"), v("V4", "DoubleJump", "bool"), v("V5", "Speed", "float"), v("V6", "Flag", "bool")],
    defaults: { Renamed: true, DoubleJump: true, Speed: 600, JumpZVelocity: 500 },
  });
  const changes = diffSnapshots(a, b);
  assert.deepEqual(texts({ changes }).filter(t => t.startsWith("Default")), [
    "Default added: DoubleJump = true (new variable)",
    "Default changed: Flag true → false",                   // own bool: false is not saved
    "Default removed: Gone (was 5; variable removed)",
    "Default reset to the zero value: Health (was 100)",
    "Default changed: JumpZVelocity 420 → 500",              // a parent class property, saved on both sides
    "Default added: Speed = 600 (new variable)",
    // Renamed (was Old): the default moved with the rename and did not change, so no line.
  ]);
  assert.deepEqual(changes.find(c => c.name === "DoubleJump" && c.kind === "default"), {
    op: "added", kind: "default", name: "DoubleJump", after: true, variable: "added", text: "Default added: DoubleJump = true (new variable)",
  });
});

const variable = (id: string, name: string, type = "int") => ({ id, name, type, category: "", defaultValue: "" });

test("F069: an element added to or removed from an existing array variable's default is not a variable lifecycle", () => {
  const vars = [variable("V1", "Items", "array<int>"), variable("V2", "Spawns", "array<int>")];
  const changes = diffSnapshots(
    blueprint({ variables: vars, defaults: { Items: [1], Spawns: [5, 6] } }),
    blueprint({ variables: vars, defaults: { Items: [1, 2], Spawns: [5] } }),
  );
  assert.deepEqual(texts({ changes }), ["Default added: Items[1] = 2", "Default removed: Spawns[1] (was 6)"]);
  assert.deepEqual(changes.map(c => [c.op, (c as { variable?: string }).variable]), [["added", "own"], ["removed", "own"]]);
});

test("F070: class defaults follow the variable's GUID through occupied renames, name swaps and recreation", () => {
  const a = blueprint({
    variables: [variable("V1", "Health"), variable("V2", "HP"), variable("V3", "A"), variable("V4", "B"), variable("V5", "Ammo")],
    defaults: { Health: 100, HP: 5, A: 1, B: 2, Ammo: 10 },
  });
  const b = blueprint({
    // V1 renamed onto HP, which V2 gave up (V2 removed); V3 and V4 swapped names; Ammo deleted and recreated (new GUID).
    variables: [variable("V1", "HP"), variable("V3", "B"), variable("V4", "A"), variable("V9", "Ammo")],
    defaults: { HP: 100, B: 1, A: 2, Ammo: 30 },
  });
  assert.deepEqual(texts({ changes: diffSnapshots(a, b) }).filter(t => t.startsWith("Default")), [
    "Default removed: Ammo (was 10; variable removed)",
    "Default added: Ammo = 30 (new variable)",
    "Default removed: HP (was 5; variable removed)",
  ]);
});

test("F071: with variables not fully decoded, an unsaved side is not inferred, even for a bool", () => {
  const a = blueprint({ defaults: { bOld: true } });
  const b = blueprint({ defaults: { bFlag: true } });
  b.incomplete = ["variables"];
  const changes = diffSnapshots(a, b);
  assert.deepEqual(changes, [
    { op: "changed", kind: "default", name: "bFlag", after: true, inherited: "before", variable: "unknown",
      text: "Default set: bFlag = true (previous value unknown)" },
    { op: "changed", kind: "default", name: "bOld", before: true, inherited: "after", variable: "unknown",
      text: "Default no longer saved: bOld (was true; new value unknown)" },
  ]);
});

test("an undecoded variable category is shown as undecoded, not as no category", () => {
  const undecoded = { $unparsed: "TextProperty", bytes: 46, hash: "80b22b20" };
  const v = (category: string | typeof undecoded) => ({ id: "V1", name: "Target", type: "bool", category, defaultValue: "" });
  assert.deepEqual(texts({ changes: diffSnapshots(blueprint({ variables: [v(undecoded)] }), blueprint({ variables: [v("Default")] })) }), [
    "Variable Target: category (undecoded) → Default",
  ]);
  assert.deepEqual(diffSnapshots(blueprint({ variables: [v(undecoded)] }), blueprint({ variables: [v({ ...undecoded })] })), []);
});

test("component and graph renames, pin defaults and links", () => {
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
  const changes = diffSnapshots(a, b);
  assert.deepEqual(texts({ changes }), [
    "Component renamed: Mesh → Body (StaticMeshComponent)",
    "Graph renamed: Fire → FireWeapon (function)",
    'Pin default changed: MakeLiteralName.Value "TargetActor" → "TargetEnemy" (FireWeapon)',
    "Link removed: MakeLiteralName.ReturnValue → SetValueAsObject.KeyName (FireWeapon)",
  ]);
  assert.deepEqual(ofKind(changes[3], "link").from, { node: "N1", nodeName: "MakeLiteralName", pin: "ReturnValue" });
  assert.deepEqual(ofKind(changes[2], "pin").owner, { kind: "node", id: "N1", name: "MakeLiteralName" });
});

// ── What an input pin uses: its default, or what is linked to it (issue #76) ──

type Pin = GraphNode["pins"][number];
const input = (name: string, defaultValue: string, links: string[] = [], more: Partial<Pin> = {}): Pin =>
  ({ name, direction: "in", type: "float", defaultValue, links, ...more });
const output = (name: string, links: string[], more: Partial<Pin> = {}): Pin => ({ name, direction: "out", type: "float", defaultValue: "", links, ...more });
const inGraph = (...nodes: GraphNode[]) => blueprint({ graphs: [graph("F", nodes)] });
const reroute = (id: string, from: string[], to: string[]): GraphNode => ({ ...node(id, "Reroute", [input("InputPin", "", from), output("OutputPin", to)]), class: "K2Node_Knot" });
const lines = (a: Snapshot, b: Snapshot) => texts({ changes: diffSnapshots(a, b) });

test("an input that gains a connection says what it uses instead of the default left behind; losing it says the reverse", () => {
  // As saved by the editor: linking the pin resets its default to the type's own.
  const typed = inGraph(node("N1", "Set Max", [input("Max", "10.000000")]));
  const linked = inGraph(node("N1", "Set Max", [input("Max", "0.0", ["N2/Limit"])]), node("N2", "Get Limit", [output("Limit", ["N1/Max"])]));
  const events = diffEvents(typed, linked);
  assert.deepEqual(events[1], {
    op: "changed", kind: "pin", name: "Max", graph: { id: "GG", name: "F" }, owner: { kind: "node", id: "N1", name: "Set Max" }, field: "value",
    before: "10.000000", after: { links: 1, from: [{ node: "N2", nodeName: "Get Limit", pin: "Limit", only: true }], default: "0.0" },
  });
  assert.deepEqual(lines(typed, linked), ["Node added: Get Limit (F, 1 link)", 'Pin connected: Set Max.Max "10.000000" → from Get Limit (F)']);
  assert.deepEqual(lines(linked, typed), ["Node removed: Get Limit (F, 1 link)", 'Pin disconnected: Set Max.Max from Get Limit → "10.000000" (F)']);
  // Unlinking resets nothing, so the default left behind comes into effect with no change of its own.
  const unlinked = inGraph(node("N1", "Set Max", [input("Max", "0.0")]));
  assert.deepEqual(lines(linked, unlinked), ["Node removed: Get Limit (F, 1 link)", 'Pin disconnected: Set Max.Max from Get Limit → "0.0" (F)']);
  // Records: the default is a value, what is linked is display text.
  assert.deepEqual(diffSnapshots(typed, linked).map(eventRecord)[1], {
    op: "changed", kind: "pin", section: [{ id: "graph:GG", label: "F" }, { id: "node:N1", label: "Set Max" }], field: ["Max", "value"],
    before: { type: "string", text: "10.000000", exact: true }, after: { type: "ref", text: "from Get Limit" },
  });
});

test("a connection between existing nodes is told once: by the input when it has a default, else by the link", () => {
  const source = (to: string[]) => node("N2", "Roll", [output("Total", to), output("Lucky", [], { type: "bool" })]);
  const target = (value: string, from: string[], more: Partial<Pin> = {}) => node("N1", "Apply", [input("Damage", value, from, more)]);
  assert.deepEqual(lines(inGraph(source([]), target("5", [])), inGraph(source(["N1/Damage"]), target("0", ["N2/Total"]))),
    ['Pin connected: Apply.Damage "5" → from Roll.Total (F)']);
  // An object pin, or a pose with the compiler's link number for a default: there is no value to name.
  for (const [value, type] of [["", "Actor (object)"], ["(LinkID=-1,SourceLinkID=-1)", "PoseLink"]] as const) {
    const a = inGraph(source([]), target(value, [], { type })), b = inGraph(source(["N1/Damage"]), target(value, ["N2/Total"], { type }));
    assert.deepEqual(lines(a, b), ["Link added: Roll.Total → Apply.Damage (F)"]);
    assert.deepEqual(lines(b, a), ["Link removed: Roll.Total → Apply.Damage (F)"]);
  }
});

test("an input whose source moves to a new node is a rewired link, never only a removed one", () => {
  const at = (id: string, title: string, to: string[]) => node(id, title, [output("Value", to)]);
  const fed = (from: string) => node("N1", "Apply", [input("Damage", "0", [`${from}/Value`])]);
  const kept = at("N2", "Get Base", ["N1/Damage"]), old = at("N3", "Get Old", ["N1/Damage"]), fresh = at("N4", "Get New", ["N1/Damage"]);
  assert.deepEqual(lines(inGraph(fed("N2"), kept), inGraph(fed("N4"), at("N2", "Get Base", []), fresh)),
    ["Node added: Get New (F, 1 link)", "Link rewired: Apply.Damage ← Get New.Value (was Get Base.Value) (F)"]);
  assert.deepEqual(lines(inGraph(fed("N3"), old), inGraph(fed("N4"), fresh)),
    ["Node removed: Get Old (F, 1 link)", "Node added: Get New (F, 1 link)", "Link rewired: Apply.Damage ← Get New.Value (was Get Old.Value) (F)"]);
  // A node deleted and created again reads the same, so its own two lines are all there is to say.
  assert.deepEqual(lines(inGraph(fed("N3"), old), inGraph(fed("N4"), at("N4", "Get Old", ["N1/Damage"]))), ["Node removed: Get Old (F, 1 link)", "Node added: Get Old (F, 1 link)"]);
  // The old and new source of one input go together, before an output that also feeds something else.
  const two = (d: string, m: string) => node("N1", "Apply", [input("Damage", "", [`${d}/Value`]), input("Bonus", "", m ? [`${m}/Value`] : [])]);
  assert.deepEqual(lines(inGraph(two("N2", ""), at("N2", "Get Base", ["N1/Damage"]), at("N3", "Get Old", [])), inGraph(two("N3", "N2"), at("N2", "Get Base", ["N1/Bonus"]), at("N3", "Get Old", ["N1/Damage"]))),
    ["Link rewired: Apply.Damage ← Get Old.Value (was Get Base.Value) (F)", "Link added: Get Base.Value → Apply.Bonus (F)"]);
});

test("an input whose source was replaced by a node that only reads the same is still a rewired link", () => {
  const fed = (from: string) => node("N1", "Apply", [input("Damage", "0", [`${from}/Value`])]);
  type Source = Partial<Omit<GraphNode, "pins">> & { inputs?: Pin[]; type?: string };
  const source = (id: string, { inputs = [], type = "float", ...more }: Source): GraphNode => ({ ...node(id, "Damage", [...inputs, output("Value", ["N1/Damage"], { type })]), ...more });
  const rows = (was: Source, now: Source, before: GraphNode[] = [], after: GraphNode[] = []) =>
    lines(inGraph(fed("N2"), source("N2", was), ...before), inGraph(fed("N3"), source("N3", now), ...after)).filter(l => !l.startsWith("Node "));
  const rewired = ["Link rewired: Apply.Damage ← Damage.Value (was another Damage.Value) (F)"];
  const calls = (MemberParent: string) => ({ props: { FunctionReference: { MemberParent, MemberName: "Damage" } } });
  const max = (value: string, links: string[] = [], type = "float") => ({ inputs: [input("Max", value, links, { type })] });
  const differing: Record<string, [Source, Source]> = {
    "another class": [{ class: "ClassA" }, { class: "ClassB" }],
    "a class of the same name in another place": [{ classPath: "/Game/A.Damage_C" }, { classPath: "/Game/B.Damage_C" }],
    "the function of another class": [calls("/Script/Game.Sword"), calls("/Script/Game.Bow")],
    "another value typed into it": [max("5"), max("10")],
    "an input more": [{}, max("5")],
    "an input of another type": [max("5"), max("5", [], "int")],
    "an output of another type": [{}, { type: "double" }],
    "a disabled one": [{}, { enabled: false }],
    "properties that say something else": [{ props: { bIsPure: true } }, {}],
  };
  for (const [what, [was, now]] of Object.entries(differing)) {
    assert.deepEqual(rows(was, now), rewired, what);
    assert.deepEqual(rows(now, was), rewired, `${what}, the other way round`);
    assert.deepEqual([rows(was, was), rows(now, now)], [[], []], `${what}: an exact copy is only its own two lines`);
  }
  // What a source is computed from counts as well: the same output of a node that stayed, or of a copy.
  const get = (id: string, title: string, to: string, props = {}) => node(id, title, [output("Out", [to])], props);
  const from = (id: string) => max("", [`${id}/Out`]);
  assert.deepEqual(rows(from("A"), from("A"), [get("A", "Get A", "N2/Max")], [get("A", "Get A", "N3/Max")]), []);
  assert.deepEqual(rows(from("A"), from("B"), [get("A", "Get A", "N2/Max")], [get("B", "Get A", "N3/Max")]), []);
  assert.deepEqual(rows(from("A"), from("B"), [get("A", "Get A", "N2/Max")], [get("B", "Get A", "N3/Max", { bOther: true })]), rewired);
  assert.deepEqual(rows(from("A"), from("B"), [get("A", "Get A", "N2/Max"), get("B", "Get B", "X/In")], [get("A", "Get A", "X/In"), get("B", "Get B", "N3/Max")]), rewired);
  assert.deepEqual(rows(from("A"), max("5"), [get("A", "Get A", "N2/Max")]), rewired);
  assert.deepEqual(rows(from("Z"), from("Z")), rewired, "a source that could not be read is not known to be the same");
  // A copy that already was in the graph has no line of its own, so the input's is needed.
  const spare = source("N3", {}), old = source("N2", {});
  spare.pins = [output("Value", [])];
  assert.deepEqual(lines(inGraph(fed("N2"), old, spare), inGraph(fed("N3"), source("N3", {}))), ["Node removed: Damage [0,0] (F, 1 link)", "Link rewired: Apply.Damage ← Damage.Value (was Damage [0,0].Value) (F)"]);
  // Through a reroute that was replaced too, what is behind it decides.
  const via = (knot: string, id: string, cls: string) => inGraph(fed2(knot), reroute(knot, [`${id}/Value`], ["N1/Damage"]), { ...node(id, "Damage", [output("Value", [`${knot}/InputPin`])]), class: cls });
  const fed2 = (knot: string) => node("N1", "Apply", [input("Damage", "0", [`${knot}/OutputPin`])]);
  const links = (a: Snapshot, b: Snapshot) => lines(a, b).filter(l => l.startsWith("Link"));
  assert.deepEqual(links(via("K1", "N2", "ClassA"), via("K2", "N3", "ClassA")), []);
  assert.deepEqual(links(via("K1", "N2", "ClassA"), via("K2", "N3", "ClassB")), ["Link rewired: Apply.Damage ← Damage.Value, through a reroute (was another Damage.Value) (F)"]);
});

test("the row of such a rewire is stored with both nodes and its graph", () => {
  const at = (id: string, cls: string) => inGraph(node("N1", "Apply", [input("Damage", "0", [`${id}/Value`])]), { ...node(id, "Damage", [output("Value", ["N1/Damage"])]), class: cls });
  const event = ofKind(diffSnapshots(at("N2", "ClassA"), at("N3", "ClassB")).at(-1)!, "link");
  assert.deepEqual([event.op, event.end, event.from, event.before, event.to], ["rewired", "from",
    { node: "N3", nodeName: "Damage", pin: "Value" }, { node: "N2", nodeName: "Damage", pin: "Value" }, { node: "N1", nodeName: "Apply", pin: "Damage" }]);
  assert.deepEqual(eventRecord(event), { op: "rewired", kind: "link", section: [{ id: "graph:GG", label: "F" }] });
});

test("many replaced nodes that share their sources are compared once each", () => {
  // Every step takes both inputs from the step before: 2^60 ways through the graph.
  const chain = (id: string, last = "1") => Array.from({ length: 60 }, (_, i) => node(`${id}${i}`, "Add", [
    ...["A", "B"].map(name => input(name, i ? "" : last, i ? [`${id}${i - 1}/Sum`] : [])), output("Sum", i < 59 ? [`${id}${i + 1}/A`, `${id}${i + 1}/B`] : ["N1/Damage"]),
  ]));
  const graphOf = (id: string, last?: string) => inGraph(node("N1", "Apply", [input("Damage", "0", [`${id}59/Sum`])]), ...chain(id, last));
  const links = (a: Snapshot, b: Snapshot) => lines(a, b).filter(l => l.startsWith("Link"));
  assert.equal(links(graphOf("A"), graphOf("B")).length, 0);
  assert.equal(links(graphOf("A"), graphOf("B", "2")).length, 1);
});

test("a link from a reroute says what is behind it: another source, or the same one by another route", () => {
  const get = (id: string, name: string, to: string[] = []) => node(id, `Get ${name}`, [output("Value", to)]);
  const fed = (...links: string[]) => node("N1", "Apply", [input("Damage", "", links)]);
  const direct = inGraph(fed("A/Value"), get("A", "A", ["N1/Damage"]), get("B", "B"));
  const through = (knot: string, by: "A" | "B") => inGraph(fed(`${knot}/OutputPin`), get("A", "A", by === "A" ? [`${knot}/InputPin`] : []), get("B", "B", by === "B" ? [`${knot}/InputPin`] : []), reroute(knot, [`${by}/Value`], ["N1/Damage"]));
  const row = (a: Snapshot, b: Snapshot) => lines(a, b).filter(l => l.startsWith("Link"));
  assert.deepEqual(row(direct, through("K1", "B")), ["Link rewired: Apply.Damage ← Get B.Value, through a reroute (was Get A.Value) (F)"]);
  // The editor's reroute dropped on a wire: the value is still the same.
  assert.deepEqual(row(direct, through("K1", "A")), ["Link rewired: Apply.Damage ← Get A.Value (same source, now through a reroute) (F)"]);
  assert.deepEqual(row(through("K1", "A"), direct), ["Link rewired: Apply.Damage ← Get A.Value (same source, no longer through a reroute) (F)"]);
  // Every reroute reads the same: a replaced one is only its own two lines while the source behind it stays.
  assert.deepEqual(lines(through("K1", "A"), through("K2", "A")), ["Node removed: Reroute (F, 2 links)", "Node added: Reroute (F, 2 links)"]);
  assert.deepEqual(row(through("K1", "A"), through("K2", "B")), ["Link rewired: Apply.Damage ← Get B.Value, through a reroute (was Get A.Value) (F)"]);
  // No source before.
  const event = ofKind(diffSnapshots(inGraph(fed(), get("A", "A"), get("B", "B")), through("K1", "B")).at(-1)!, "link");
  assert.equal(event.text, "Link added: Get B.Value → Apply.Damage, through a reroute (F)");
  assert.deepEqual([event.from.node, event.source], ["K1", { node: "B", nodeName: "Get B", pin: "Value", only: true, reroutes: 1 }]);
});

test("exec pins, and links of a pin that is itself new, stay counted on the added node's line", () => {
  const exec = (name: string, direction: "in" | "out", links: string[]): Pin => ({ name, direction, type: "exec", defaultValue: "", links });
  const a = inGraph(node("N1", "Print", [exec("execute", "in", []), exec("then", "out", [])]));
  const b = inGraph(node("N1", "Print", [exec("execute", "in", ["N2/then"]), exec("then", "out", ["N2/execute"]), input("Extra", "0", ["N2/Value"])]),
    node("N2", "Next", [exec("execute", "in", ["N1/then"]), exec("then", "out", ["N1/execute"]), output("Value", ["N1/Extra"])]));
  assert.deepEqual(lines(a, b), ["Node added: Next (F, 3 links)", "Pin added: Print.Extra (float) (F)"]);
});

test("a linked pin names only what the data shows: reroutes followed, sources bounded, an unreadable one never guessed", () => {
  const a = inGraph(node("N1", "Set Max", [input("Max", "10")]));
  const to = (links: string[], ...others: GraphNode[]) => lines(a, inGraph(node("N1", "Set Max", [input("Max", "0", links)]), ...others)).filter(l => l.startsWith("Pin"));
  // Reroute nodes only lay out the wire: the value is that of the node behind them.
  assert.deepEqual(to(["R2/OutputPin"], reroute("R2", ["R1/OutputPin"], ["N1/Max"]), reroute("R1", ["N2/Value"], ["R2/InputPin"]), node("N2", "Multiply", [output("Value", ["R1/InputPin"])])),
    ['Pin connected: Set Max.Max "10" → from Multiply (through 2 reroutes) (F)']);
  assert.deepEqual(to(["R1/OutputPin"], reroute("R1", [], ["N1/Max"])), ['Pin connected: Set Max.Max "10" → from Reroute (F)'], "linked to nothing itself");
  assert.deepEqual(to(["R1/OutputPin"], reroute("R1", ["R2/OutputPin"], ["N1/Max", "R2/InputPin"]), reroute("R2", ["R1/OutputPin"], ["R1/InputPin"])).length, 1, "a loop ends");
  const five = ["A", "B", "C", "D", "E", "G"].map(id => node(id, `Get ${id}`, [output("Value", ["N1/Max"])]));
  assert.deepEqual(to(five.map(n => `${n.id}/Value`), ...five), ['Pin connected: Set Max.Max "10" → from Get A, Get B, Get C, Get D and 2 more (F)']);
  // Two outputs of one name: the node was read, so it is named with the pin as saved.
  assert.deepEqual(to(["N2/Value"], node("N2", "Break Hit", [output("Value", ["N1/Max"]), output("Value", [])])), ['Pin connected: Set Max.Max "10" → from Break Hit.Value (F)']);
  // Linked for certain, to a node that is missing, failed to decode or shares its id: no name.
  const unread = 'Pin connected: Set Max.Max "10" → from a node that could not be read (F)';
  assert.deepEqual(to(["N9/Value"]), [unread]);
  assert.deepEqual(to(["N2/Value"], { ...node("N2", "Get Limit", [output("Value", ["N1/Max"])]), props: { $error: "bad" } }), [unread]);
  assert.deepEqual(to(["N2/Value"], node("N2", "Get Limit", [output("Value", ["N1/Max"])]), node("N2", "Get Other", [output("Value", [])])), [unread]);
});

test("a default neither side uses is still reported, and said not to be in use", () => {
  const src = node("N2", "Get Limit", [output("Limit", ["N1/Max"])]);
  const at = (value: string) => inGraph(node("N1", "Set Max", [input("Max", value, ["N2/Limit"])]), src);
  const [change] = diffSnapshots(at("10"), at("0"));
  assert.equal(change!.text, 'Pin default changed, not in use: Set Max.Max "10" → "0" (F)');
  assert.deepEqual([ofKind(change!, "pin").unused, eventRecord(change!).field], [true, ["Max", "unused default"]]);
  // A struct pin split into its members gives no value either: losing its link is not "back to the default".
  const whole = inGraph(node("N1", "Move", [input("Location", "0, 0, 0", ["N2/Limit"], { type: "Vector" })]), node("N2", "Get Limit", [output("Limit", ["N1/Location"])]));
  const split = inGraph(node("N1", "Move", [input("Location", "0, 0, 0", [], { type: "Vector", split: true }), input("Location_X", "1.0")]), node("N2", "Get Limit", [output("Limit", [])]));
  assert.deepEqual(lines(whole, split), ["Pin added: Move.Location_X (float) (F)", "Link removed: Get Limit.Limit → Move.Location (F)"]);
});

// ── The catch-all: properties no rule covers ──────────────────────────────

test("a component property change is reported, down to a member of an inlined subobject", () => {
  const sense = (by: Record<string, boolean>, radius?: number) =>
    ({ SensesConfig: [{ $class: "AISenseConfig_Sight", DetectionByAffiliation: by, ...(radius && { SightRadius: radius }) }] });
  const a = blueprint({ components: [component(sense({ bDetectNeutrals: true }))] });
  const b = blueprint({ components: [component(sense({ bDetectNeutrals: true, bDetectEnemies: true }, 2000))] });
  const changes = diffSnapshots(a, b);
  assert.deepEqual(texts({ changes }), [
    "Component SightPerception: SensesConfig[0].DetectionByAffiliation.bDetectEnemies false → true (was the default)",
    "Component SightPerception: SensesConfig[0].SightRadius = 2000 (was the default)",
  ]);
  assert.deepEqual(changes[1], {
    op: "changed", kind: "property", owner: { kind: "component", id: "C1", name: "SightPerception" },
    name: "SensesConfig[0].SightRadius", after: 2000, inherited: "before",
    text: "Component SightPerception: SensesConfig[0].SightRadius = 2000 (was the default)",
  });
});

test("array elements added or removed are one line each", () => {
  const cfg = (n: number) => ({ SensesConfig: Array.from({ length: n }, (_, i) => ({ $class: i ? "AISenseConfig_Hearing" : "AISenseConfig_Sight" })) });
  assert.deepEqual(texts({ changes: diffSnapshots(blueprint({ components: [component(cfg(1))] }), blueprint({ components: [component(cfg(2))] })) }), [
    'Component SightPerception: SensesConfig[1] added: {"$class":"AISenseConfig_Hearing"}',
  ]);
});

test("node properties: reported, except bookkeeping, and folded into a title change", () => {
  const call = (fn: string, pure: boolean) => node("N1", fn, [], { bDefaultsToPureFunc: pure, FunctionReference: { MemberName: fn } });
  const a = blueprint({ graphs: [graph("EventGraph", [call("GetPlayerPawn", false)])] });
  const b = blueprint({ graphs: [graph("EventGraph", [call("GetPlayerPawn", true)])] });
  assert.deepEqual(texts({ changes: diffSnapshots(a, b) }), ["Node GetPlayerPawn: bDefaultsToPureFunc false → true (EventGraph)"]);
  const c = blueprint({ graphs: [graph("EventGraph", [call("GetPlayerController", false)])] });
  assert.deepEqual(texts({ changes: diffSnapshots(a, c) }), ["Node changed: GetPlayerPawn → GetPlayerController (EventGraph)"]);
});

test("undecoded data is compared by hash, never ignored", () => {
  const a = blueprint({ components: [component({ Foo: { $unparsed: "StructProperty(Weird)", bytes: 8, hash: "aaaa" }, $native: "1111" })] });
  const b = blueprint({ components: [component({ Foo: { $unparsed: "StructProperty(Weird)", bytes: 8, hash: "bbbb" }, $native: "2222" })] });
  assert.deepEqual(texts({ changes: diffSnapshots(a, b) }), [
    "Component SightPerception: undecoded native data changed",
    "Component SightPerception: Foo changed (undecoded value)",
  ]);
});

test("objects that failed to decode are left out, not reported as changed", () => {
  const a = blueprint({ components: [component({ Speed: 1 })] });
  const b = blueprint({ components: [component({ $error: "bad tag" })] });
  b.errors.push("SightPerception_GEN_VARIABLE: bad tag");
  const r = compareSnapshots(a, b, false);
  assert.equal(r.status, "partial");
  assert.deepEqual(r.changes, []);
});

test("F072: a class default object that failed to decode is left out, not read as all defaults reset", () => {
  const vars = [variable("V1", "Speed", "float")];
  const a = blueprint({ variables: vars, defaults: { Speed: 600, bCanFly: true, JumpZVelocity: 500 } });
  const b = blueprint({ variables: vars, defaults: { $error: "bad tag" } });
  b.errors.push("Default__BP_Test_C: bad tag");
  const r = compareSnapshots(a, b, false);
  assert.equal(r.status, "partial");
  assert.deepEqual(r.changes, []);
});

test("an asset class without snapshot support is status unsupported, never 'No changes'", () => {
  const mesh = (): Snapshot => ({ asset: { path: "/Game/SM_Rock", class: "StaticMesh", engine: "5.8.4" }, errors: [], warnings: [] });
  const differ = compareSnapshots(mesh(), mesh(), false);
  assert.equal(differ.status, "unsupported");
  assert.deepEqual(formatText(differ), ["Unsupported asset class StaticMesh: files differ, no readable diff"]);
  assert.deepEqual(formatText(compareSnapshots(mesh(), mesh(), true)), ["Unsupported asset class StaticMesh: files are identical"]);
});

test("other objects (no entity claims them) are diffed by path", () => {
  const withTimeline = (len: number): Snapshot => ({
    ...blueprint({}), otherObjects: { "BP_Test_C.Timeline_0_Template": { $class: "TimelineTemplate", TimelineLength: len } },
  });
  assert.deepEqual(texts({ changes: diffSnapshots(withTimeline(5), withTimeline(2.5)) }), [
    "Object BP_Test_C.Timeline_0_Template: TimelineLength 5 → 2.5",
  ]);
  assert.deepEqual(texts({ changes: diffSnapshots(blueprint({}), withTimeline(5)) }), [
    "Object added: BP_Test_C.Timeline_0_Template (TimelineTemplate)",
  ]);
});

// ── Variable renames: suppress only what the rename caused ────────────────

const vref = (name: string, guid: string, self = true) =>
  ({ VariableReference: { MemberName: name, MemberGuid: guid, ...(self && { bSelfContext: true }) } });
/** A Get node for variable `v` (by VarGuid), its value pin linked to `links`. */
const getNode = (id: string, v: string, guid: string, links: string[], type = "float", self = true): GraphNode =>
  ({ ...node(id, `Get ${v}`, [{ name: v, direction: "out", type, defaultValue: "0.0", links }], vref(v, guid, self)), class: "K2Node_VariableGet" });
const sink = (id: string, pin: string, links: string[], title = id): GraphNode =>
  node(id, title, [{ name: pin, direction: "in", type: "float", defaultValue: "", links }]);
const fvar = (id: string, name: string, defaultValue = "", type = "float") => ({ id, name, type, category: "", defaultValue });
const bpWith = (vars: ReturnType<typeof fvar>[], nodes: GraphNode[]) => blueprint({ variables: vars, graphs: [graph("EventGraph", nodes)] });

test("rename regression: two variables renamed at once, including a swap of names", () => {
  const a = bpWith([fvar("G1", "Health"), fvar("G2", "Armor"), fvar("G3", "Ammo")], [
    getNode("N1", "Health", "G1", ["S/A"]), getNode("N2", "Armor", "G2", ["S/B"]),
    { ...node("S", "Add", [{ name: "A", direction: "in", type: "float", defaultValue: "", links: ["N1/Health"] },
                           { name: "B", direction: "in", type: "float", defaultValue: "", links: ["N2/Armor"] }]) },
  ]);
  const b = bpWith([fvar("G1", "Armor"), fvar("G2", "Health"), fvar("G3", "Bullets")], [
    getNode("N1", "Armor", "G1", ["S/A"]), getNode("N2", "Health", "G2", ["S/B"]),
    { ...node("S", "Add", [{ name: "A", direction: "in", type: "float", defaultValue: "", links: ["N1/Armor"] },
                           { name: "B", direction: "in", type: "float", defaultValue: "", links: ["N2/Health"] }]) },
  ]);
  assert.deepEqual(texts({ changes: diffSnapshots(a, b) }), [
    "Variable renamed: Health → Armor (float)",
    "Variable renamed: Armor → Health (float)",
    "Variable renamed: Ammo → Bullets (float)",
  ]);
});

test("rename regression: rename plus a default change keeps the default change", () => {
  const a = bpWith([fvar("G1", "Health", "100")], [getNode("N1", "Health", "G1", ["S/A"]), sink("S", "A", ["N1/Health"])]);
  const b = bpWith([fvar("G1", "HitPoints", "200")], [getNode("N1", "HitPoints", "G1", ["S/A"]), sink("S", "A", ["N1/HitPoints"])]);
  assert.deepEqual(texts({ changes: diffSnapshots(a, b) }), [
    "Variable renamed: Health → HitPoints (float)",
    "Variable HitPoints: default 100 → 200",
  ]);
});

test("rename regression: rename plus rewiring a Get node keeps the rewire", () => {
  const a = bpWith([fvar("G1", "Health")], [getNode("N1", "Health", "G1", ["S1/A"]), sink("S1", "A", ["N1/Health"]), sink("S2", "B", [])]);
  const b = bpWith([fvar("G1", "HitPoints")], [getNode("N1", "HitPoints", "G1", ["S2/B"]), sink("S1", "A", []), sink("S2", "B", ["N1/HitPoints"])]);
  const changes = diffSnapshots(a, b);
  assert.deepEqual(texts({ changes }), [
    "Variable renamed: Health → HitPoints (float)",
    "Link rewired: Get HitPoints.HitPoints → S2.B (was S1.A) (EventGraph)",
  ]);
  const link = ofKind(changes[1], "link");
  assert.deepEqual([link.end, link.before], ["to", { node: "S1", nodeName: "S1", pin: "A" }]);
});

test("rename regression: rename plus a type change keeps the type change, on the variable and on its pins", () => {
  // The pin type line is the type change showing on the node, not rename noise.
  const a = bpWith([fvar("G1", "Health")], [getNode("N1", "Health", "G1", [])]);
  const b = bpWith([fvar("G1", "HitPoints", "", "int")], [getNode("N1", "HitPoints", "G1", [], "int")]);
  assert.deepEqual(texts({ changes: diffSnapshots(a, b) }), [
    "Variable renamed: Health → HitPoints (int)",
    "Variable HitPoints: type float → int",
    "Pin type changed: Get HitPoints.HitPoints float → int (EventGraph)",
  ]);
});

test("rename regression: a reference to another class's variable with the same VarGuid is not rewritten", () => {
  // A duplicated Blueprint keeps its VarGuids, so N2 (reading the other class's Health) shares G1.
  const other = (title: string) => getNode("N2", title, "G1", [], "float", false);
  const a = bpWith([fvar("G1", "Health")], [getNode("N1", "Health", "G1", []), other("Health")]);
  const b = bpWith([fvar("G1", "HitPoints")], [getNode("N1", "HitPoints", "G1", []), other("Health")]);
  assert.deepEqual(texts({ changes: diffSnapshots(a, b) }), ["Variable renamed: Health → HitPoints (float)"]);
});

// ── Identity validation ───────────────────────────────────────────────────

test("duplicate variable GUIDs: those variables are left out, the rest is diffed, status partial", () => {
  const a = bpWith([fvar("G1", "Health"), fvar("G1", "Health2"), fvar("G2", "Ammo")], []);
  const b = bpWith([fvar("G1", "Health"), fvar("G2", "Bullets")], []);
  const r = compareSnapshots(a, b, false);
  assert.equal(r.status, "partial");
  assert.deepEqual(texts(r), ["Variable renamed: Ammo → Bullets (float)"]);
  assert.deepEqual(r.warnings, ["before: duplicate variable id G1 (Health, Health2): left out of the diff"]);
});

test("Blackboard keys sharing one key-type subobject: left out, never paired by position", () => {
  // What the MCP's array insert produced: IsSuspicious and HasLineOfSight both point at Bool_0.
  const key = (id: string, keyName: string, index: number) => ({
    id, index, keyName, keyType: "Bool", baseClass: null, enumType: null, isInstanceSynced: false, category: "", description: "",
  });
  const bb = (...keys: ReturnType<typeof key>[]): Snapshot => ({
    asset: { path: "/Game/BB", class: "BlackboardData", engine: "5.8.4" }, blackboard: { parent: null, keys }, errors: [], warnings: [],
  });
  const r = compareSnapshots(
    bb(key("BlackboardKeyType_Bool_1", "IsStunned", 1), key("BlackboardKeyType_Bool_0", "HasLineOfSight", 2)),
    bb(key("BlackboardKeyType_Bool_0", "IsSuspicious", 1), key("BlackboardKeyType_Bool_0", "HasLineOfSight", 2)), false);
  assert.equal(r.status, "partial");
  // Bool_1 is in neither entry after the change, so that key really is gone. Bool_0 is ambiguous.
  assert.deepEqual(texts(r), ["Key removed: IsStunned (Bool)"]);
  assert.deepEqual(r.warnings, ["after: duplicate Blackboard key id BlackboardKeyType_Bool_0 (IsSuspicious, HasLineOfSight): left out of the diff"]);
});

test("duplicate node GUIDs and duplicate pins are reported and left out", () => {
  const pinA = { name: "A", direction: "in" as const, type: "float", defaultValue: "", links: [] };
  const a = bpWith([], [node("N1", "Add", [pinA, { ...pinA, defaultValue: "1" }]), node("N2", "Foo"), node("N2", "Bar")]);
  const b = bpWith([], [node("N1", "Add", []), node("N2", "Foo")]);
  const r = compareSnapshots(a, b, false);
  assert.equal(r.status, "partial");
  assert.deepEqual(texts(r), []);
  assert.deepEqual(formatText(r), ["Partial diff: no changes found, but some objects could not be decoded and were left out (see warnings)"]);
  assert.deepEqual(r.warnings, [
    "before: duplicate node in EventGraph id N2 (Foo, Bar): left out of the diff",
    "before: duplicate pin on Add in EventGraph id in:A (A, A): left out of the diff",
  ]);
});

// ── Incomplete decoding never invents additions or removals ───────────────

test("an incomplete collection reports no additions or removals, and the result is partial", () => {
  const a = bpWith([fvar("G1", "Health"), fvar("G2", "Ammo")], []);
  const b: Snapshot = { ...bpWith([fvar("G1", "HitPoints")], []), incomplete: ["variables"] }; // Ammo failed to decode
  const r = compareSnapshots(a, b, false);
  assert.equal(r.status, "partial");
  assert.deepEqual(texts(r), ["Variable renamed: Health → HitPoints (float)"]);
  assert.deepEqual(r.warnings, ["after: variables: not fully decoded, so nothing there is reported as added or removed"]);
  assert.deepEqual(formatText(r).at(-1), "Partial diff: some objects could not be decoded and were left out (see warnings)");
});

test("an incomplete node list reports no nodes added or removed, and no links to unmatched nodes", () => {
  const a = bpWith([], [node("N1", "Foo", [{ name: "then", direction: "out", type: "exec", defaultValue: "", links: ["N2/execute"] }]),
                       node("N2", "Bar", [{ name: "execute", direction: "in", type: "exec", defaultValue: "", links: ["N1/then"] }])]);
  const b: Snapshot = { ...bpWith([], [node("N1", "Foo", [{ name: "then", direction: "out", type: "exec", defaultValue: "", links: [] }])]),
                        incomplete: ["nodes:GG"] };
  const r = compareSnapshots(a, b, false);
  assert.equal(r.status, "partial");
  assert.deepEqual(texts(r), []);
  assert.deepEqual(r.warnings, ["after: nodes of EventGraph: not fully decoded, so nothing there is reported as added or removed"]);
});

sampleTest("a node whose properties fail to decode is not reported as removed + added", BP, () => {
  // Without a NodeGuid the node's identity is unknown. Before, this showed as
  // "Node removed: Branch [1408,480]" plus "Node added: Branch [0,0]".
  const bad = corrupt("BP_AIBaseController-Before.uasset", t => {
    const e = t.exports.find(x => t.names[x.objectName] === "K2Node_IfThenElse")!;
    return Number(e.serialOffset) + Number(e.scriptSerializationStartOffset) + 1;
  });
  const r = diffFiles(sample("BP_AIBaseController-Before.uasset"), bad);
  assert.equal(r.status, "partial");
  assert.deepEqual(r.changes, []);
  assert.ok(r.warnings.some(w => /nodes of EventGraph: not fully decoded/.test(w)), r.warnings.join("\n"));
  assert.deepEqual(formatText(r), ["Partial diff: no changes found, but some objects could not be decoded and were left out (see warnings)"]);
});

// ── Package format ─────────────────────────────────────────────────────────

test("only editor-saved, versioned packages in the verified version range are decoded", () => {
  const ok = { fileVersionUE5: SUPPORTED_UE5_VERSIONS.max, packageFlags: 0x40000 };
  checkFormat(ok);
  assert.throws(() => checkFormat({ ...ok, fileVersionUE5: SUPPORTED_UE5_VERSIONS.max + 1 }), /newer than the newest verified format/);
  assert.throws(() => checkFormat({ ...ok, fileVersionUE5: SUPPORTED_UE5_VERSIONS.min - 1 }), /older than UE 5\.4/);
  assert.throws(() => checkFormat({ ...ok, packageFlags: 0x80000000 | 0 }), /cooked package/);
  assert.throws(() => checkFormat({ ...ok, packageFlags: 0x2000 }), /unversioned properties/);
});

sampleTest("a package outside the verified formats is status unsupported with the reason, not a guess or a read failure", BP, () => {
  // Pilot: three UE 5.0 template assets were reported as "could not be read" (status error).
  const bytes = readFileSync(sample("BP_AIBaseController-Before.uasset"));
  bytes.writeInt32LE(SUPPORTED_UE5_VERSIONS.max + 1, 16); // FileVersionUE5 (after tag, legacy, UE3 and UE4 versions)
  const path = join(scratch, "newer.uasset");
  writeFileSync(path, bytes);
  const r = diffFiles(sample("BP_AIBaseController-Before.uasset"), path);
  assert.equal(r.status, "unsupported");
  assert.deepEqual(r.changes, []);
  assert.equal(r.identical, false);
  assert.match(r.reason!, /^after: package format UE5 1019 \(UE 5\.8\.4\) is newer than the newest verified format/);
  assert.equal(r.after?.class, "Blueprint"); // named from the package tables
  assert.match(formatText(r)[0], /^Unsupported package format \(after: .*\): files differ, no readable diff$/);
});

// ── Full references ────────────────────────────────────────────────────────

test("references are compared as full paths and shown short unless that hides the change", () => {
  const comp = (classPath: string): Component => ({ ...component({}, "Mesh"), class: classPath.split(".").pop()!, classPath });
  const bpc = (c: Component) => blueprint({ components: [c] });
  const sameName = diffSnapshots(bpc(comp("/Game/A/Foo.Foo_C")), bpc(comp("/Game/B/Foo.Foo_C")));
  assert.deepEqual(texts({ changes: sameName }), ["Component Mesh: class /Game/A/Foo.Foo_C → /Game/B/Foo.Foo_C"]);
  const renamedClass = diffSnapshots(bpc(comp("/Script/Engine.StaticMeshComponent")), bpc(comp("/Script/Engine.SkeletalMeshComponent")));
  assert.deepEqual(texts({ changes: renamedClass }), ["Component Mesh: class StaticMeshComponent → SkeletalMeshComponent"]);
  const ev = ofKind(renamedClass[0], "component");
  assert.deepEqual([ev.op === "changed" && ev.before, ev.op === "changed" && ev.after], ["/Script/Engine.StaticMeshComponent", "/Script/Engine.SkeletalMeshComponent"]);

  const struct = (object: string) => ({ category: "struct", subCategory: "", subCategoryObject: object, container: 0, isReference: false, isConst: false });
  const v = (object: string) => blueprint({ variables: [{ ...fvar("G1", "Stats", "", "S_Stats"), pinType: struct(object) }] });
  assert.deepEqual(texts({ changes: diffSnapshots(v("/Game/A/S_Stats.S_Stats"), v("/Game/B/S_Stats.S_Stats")) }), [
    "Variable Stats: type /Game/A/S_Stats.S_Stats → /Game/B/S_Stats.S_Stats",
  ]);
});

// ── Events and text are separate layers ───────────────────────────────────

test("diffEvents returns data only; the text layer renders it", () => {
  const a = bpWith([fvar("G1", "Health", "100")], [getNode("N1", "Health", "G1", ["S1/A"]), sink("S1", "A", ["N1/Health"]), sink("S2", "B", [])]);
  const b = bpWith([fvar("G1", "HitPoints", "200")], [getNode("N1", "HitPoints", "G1", ["S2/B"]), sink("S1", "A", []), sink("S2", "B", ["N1/HitPoints"])]);
  const events = diffEvents(a, b);
  assert.equal(events.length, 3);
  for (const e of events) assert.equal("text" in e, false);
  assert.deepEqual(diffSnapshots(a, b).map(c => c.text), events.map(describeEvent));
});

sampleTest("snapshots keep pin ids, saved links and full references", ["BP_Exp-RenameVar-Before", ...BP], () => {
  const bp = snapshotFile(sample("BP_AIBaseController-Before.uasset")).blueprint!;
  assert.match(bp.parentClassPath!, /^\/Script\/\w+\.AIBaseController$/); // a C++ class in the project's module
  assert.equal(bp.components.find(c => c.name === "SightPerception")!.classPath, "/Script/AIModule.AIPerceptionComponent");
  const nodes = bp.graphs.flatMap(g => g.nodes);
  for (const n of nodes) {
    assert.match(n.classPath!, /^\/Script\/\w+\.\w+$/, n.title);
    for (const p of n.pins) {
      assert.match(p.id!, /^[0-9A-F]{8}(-[0-9A-F]{8}){3}$/, `${n.title}.${p.name}`);
      assert.equal(p.linkedPins!.length, p.links.length);
      assert.ok(p.pinType);
    }
  }
  const health = snapshotFile(sample("BP_Exp-RenameVar-Before.uasset")).blueprint!.variables.find(v => v.name === "Health")!;
  assert.deepEqual([health.type, health.pinType?.category, health.pinType?.subCategory], ["float", "real", "double"]);
});

sampleTest("a real Blackboard with two keys sharing one key-type subobject: partial, no false rename", pair("BB_Exp", "SharedKeyType"), () => {
  // Made by inserting a Bool key mid-array with the MCP's set_properties, which pointed the new
  // entry (IsSuspicious) at HasLineOfSight's existing BlackboardKeyType_Bool_0.
  const r = diffPair("BB_Exp", "SharedKeyType");
  assert.equal(r.status, "partial");
  assert.deepEqual(r.changes, []);
  assert.deepEqual(r.warnings, ["after: duplicate Blackboard key id BlackboardKeyType_Bool_0 (IsSuspicious, HasLineOfSight): left out of the diff"]);
  assert.deepEqual(formatText(r), ["Partial diff: no changes found, but some objects could not be decoded and were left out (see warnings)"]);
});

// ── The differ as a LoreHub file handler ───────────────────────────────────

test("uassetHandler takes Unreal packages by extension only", () => {
  assert.deepEqual(["a/BP.uasset", "Map.UMAP", "notes.txt", "BP.uasset.bak"].map(uassetHandler.accepts), [true, true, false, false]);
});

sampleTest("uassetHandler diffs bytes exactly as diffFiles diffs the files", pair("BP_Exp", "RenameVar"), async () => {
  const [a, b] = pair("BP_Exp", "RenameVar").map(n => readFileSync(sample(`${n}.uasset`)));
  const out = await uassetHandler.diff(new Uint8Array(a), new Uint8Array(b), "Content/BP_Exp.uasset");
  assert.equal(out.status, "ok");
  assert.deepEqual(out.summary, ["Variable renamed: Health → HitPoints (float)"]);
  assert.deepEqual(out.result, diffPair("BP_Exp", "RenameVar"));
});

test("uassetHandler reports unreadable content as status error, without throwing", async () => {
  const out = await uassetHandler.diff(new TextEncoder().encode("not a package"), new TextEncoder().encode("nor this"), "x.uasset");
  assert.equal(out.status, "error");
  assert.match(out.summary[0], /^Error: before: not a readable \.uasset/);
});

// ── FText ──────────────────────────────────────────────────────────────────

/** FText bytes, little-endian, as FText::SerializeText writes them. */
const fstr = (s: string) => {
  if (s === "") return [0, 0, 0, 0];
  const b = Buffer.alloc(4 + s.length + 1);
  b.writeInt32LE(s.length + 1, 0);
  b.write(s, 4, "latin1");
  return [...b];
};
const i32 = (n: number) => { const b = Buffer.alloc(4); b.writeInt32LE(n, 0); return [...b]; };
const i64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n), 0); return [...b]; };
const base = (source: string, devNotes?: string) =>
  [...i32(0), 0, ...fstr("ns"), ...fstr("KEY"), ...fstr(source), ...(devNotes === undefined ? [] : fstr(devNotes))];
const textCtx = (textDevNotes: boolean): DecodeContext => ({ names: [], fileVersionUE5: 1018, ref: () => "None", softPaths: [], textDevNotes });
const readAll = (bytes: number[], devNotes: boolean) => {
  const c = new Cursor(new Uint8Array([...bytes, ...i32(77)]));
  const text = readText(c, textCtx(devNotes));
  assert.equal(c.pos, bytes.length, "the text ends exactly where the next field starts");
  return text;
};

test("FText Base history has DevNotes only from FortniteMain AddDevNotesToFText (260, UE 5.8)", () => {
  // Pilot: UE 5.6 texts have no DevNotes; reading one anyway gave "unexpected data after FText
  // Base history" and lost the pins of 13 nodes. A 5.8 text with a non-empty note also failed.
  assert.equal(readAll(base("Default"), false), "Default");
  assert.equal(readAll(base("Default", ""), true), "Default");
  assert.equal(readAll(base("Default", "note for translators"), true), "Default");
  const fm = (version: number) => [{ name: "601D1886-AC644F84-AA16D3DE-0DEAC7D6", version }];
  assert.deepEqual([textHasDevNotes(fm(207)), textHasDevNotes(fm(259)), textHasDevNotes(fm(260)), textHasDevNotes([])], [false, false, true, false]);
});

test("FText NamedFormat and OrderedFormat histories decode to their pattern and arguments; others stay undecoded", () => {
  // As on an Enhanced Input node's split "Action Value X" pin (pilot: "FText history 1 not decoded").
  const named = [...i32(0), 1, ...base("{PinDisplayName} {ProtoPinDisplayName}", ""), ...i32(2),
    ...fstr("PinDisplayName"), 4, ...base("Action Value", ""), ...fstr("ProtoPinDisplayName"), 4, ...base("X", "")];
  assert.equal(readAll(named, true), '{PinDisplayName} {ProtoPinDisplayName} [PinDisplayName="Action Value", ProtoPinDisplayName="X"]');
  const ordered = [...i32(0), 2, ...base("{0} items"), ...i32(1), 0, ...i64(3)];
  assert.equal(readAll(ordered, false), "{0} items [0=3]");
  assert.throws(() => readAll([...i32(0), 3, ...base("x")], false), /FText history 3 not decoded/);
  assert.throws(() => readAll([...i32(0), 2, ...base("{0}"), ...i32(1), 5, 0], false), /format argument type 5 not decoded/);
});

// ── Processor version 7: typed limitations and records ────────────────────

test("v7: dedicated comparisons type each left-out entry: failed objects, duplicate ids, incomplete collections", () => {
  const ok = compareSnapshots(bpWith([fvar("G1", "Health")], []), bpWith([fvar("G1", "HP")], []), false);
  assert.deepEqual([ok.status, ok.limitations], ["ok", undefined]);

  const incomplete = compareSnapshots(bpWith([fvar("G1", "Health"), fvar("G2", "Ammo")], []), { ...bpWith([fvar("G1", "HitPoints")], []), incomplete: ["variables"] }, false);
  assert.deepEqual(incomplete.limitations, [{ code: "undecoded_properties", count: 1 }]);

  const dupVars = bpWith([fvar("G1", "A"), fvar("G1", "B")], []);
  const failed: Snapshot = { ...bpWith([], []), errors: ["/Game/BP_Test.Thing: bad tag"] };
  const both = compareSnapshots(dupVars, failed, false);
  assert.deepEqual(both.limitations, [{ code: "duplicate_identity", count: 1 }, { code: "failed_objects", count: 1 }]);
});

test("v7 records: Blueprint entities by their GUIDs, graphs and nodes with graph identity", () => {
  const renamed = compareSnapshots(bpWith([fvar("G1", "Health")], []), bpWith([fvar("G1", "HP")], []), false);
  assert.deepEqual(renamed.changes.map(eventRecord), [{
    op: "renamed", kind: "variable", section: [{ label: "HP", id: "variable:G1" }], field: ["(name)"],
    before: { type: "string", text: "Health", exact: true }, after: { type: "string", text: "HP", exact: true },
  }]);
  const added = compareSnapshots(bpWith([], [node("N1", "Foo")]), bpWith([], [node("N1", "Foo"), node("N2", "Bar")]), false);
  assert.deepEqual(added.changes.map(eventRecord), [{ op: "added", kind: "node", section: [{ label: "EventGraph", id: "graph:GG" }, { label: "Bar", id: "node:N2" }] }]);
});

test("v7: an unreadable file has no records and no limitations", async () => {
  const out = await uassetHandler.diff(new Uint8Array([1]), new Uint8Array([1]), "x.uasset");
  assert.equal(out.status, "error");
  assert.deepEqual([out.records, out.limitations], [undefined, undefined]);
});

sampleTest("v7: the handler passes one record per event beside the result, which keeps no limitations", BB, async () => {
  const out = await uassetHandler.diff(readFileSync(sample("BB_AI_Base-Before.uasset")), readFileSync(sample("BB_AI_Base-After.uasset")), "BB.uasset");
  const changes = (out.result as { changes: Change[] }).changes;
  assert.ok(changes.length > 0);
  assert.deepEqual(out.records, changes.map(eventRecord));
  assert.equal("limitations" in (out.result as object), false);
});
