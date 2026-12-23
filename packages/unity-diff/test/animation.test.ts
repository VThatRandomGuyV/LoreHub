// G1.5 PR 4c (docs/unity-diff.md, "Animation clips and animator controllers"): AnimationClip
// curves, keys and events, and AnimatorController parameters, states, transitions, layers and
// blend trees, on files Unity 6000.3.19f1 saved after each edit, and on inputs derived from them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ChangeRecord, HandlerOutput } from "@lorehub/core";
import { diffBytes, unityHandler, type UnityDiffResult } from "../src/index.ts";

const fx = (step: string, file: string) => readFileSync(fileURLToPath(new URL(`./fixtures/unity-6000.3.19f1-anim/${step}/${file}`, import.meta.url)));
const text = (s: string) => new TextEncoder().encode(s);
const str = (b: Uint8Array) => new TextDecoder().decode(b);
const lines = (r: UnityDiffResult) => r.changes.map(c => c.text);
const diff = (from: string, to: string, file: string) => diffBytes(fx(from, file), fx(to, file), { path: file });
/** A fixture with one edit, asserted to apply. */
function derive(step: string, file: string, from: string, to: string): Uint8Array {
  const s = str(fx(step, file));
  assert.ok(s.includes(from), from);
  return text(s.replace(from, to));
}
const CLIP = "Walk.anim", CTL = "Player.controller";
const STEPS = ["00-created", "01-resave", "02-key-value", "03-keys", "04-curves-added", "05-curve-removed", "06-events", "07-settings", "08-pptr-rotation",
  "09-parameters", "10-state-edit", "11-states-added-removed", "12-transition-edit", "13-transitions", "14-default-layer", "15-blendtree-substate",
  "16-threshold-position", "20-session2-resave"];

test("editor resaves are not changes, and every editor pair compares completely", () => {
  for (const file of [CLIP, CTL]) {
    assert.deepEqual(lines(diff("00-created", "01-resave", file)), [], file);
    assert.deepEqual(lines(diff("16-threshold-position", "20-session2-resave", file)), [], file);
    for (let i = 1; i < STEPS.length; i++) {
      const r = diff(STEPS[i - 1]!, STEPS[i]!, file);
      assert.equal(r.status, "ok", `${file} ${STEPS[i]}: ${r.partialReasons}`);
      assert.deepEqual(r.warnings, [], `${file} ${STEPS[i]}`);
    }
  }
  assert.deepEqual([diff("00-created", "01-resave", CLIP).after?.class, diff("00-created", "01-resave", CTL).after?.class], ["AnimationClip", "AnimatorController"]);
});

test("clip: a key's value, matched by time, in the runtime and the editor curve", () => {
  assert.deepEqual(lines(diff("01-resave", "02-key-value", CLIP)), [
    "AnimationClip Walk: m_FloatCurves Body/Sprite m_Color.a (classID 212) key at 0.5 value 0.5 → 0.25",
    "AnimationClip Walk: m_EditorCurves Body/Sprite m_Color.a (classID 212) key at 0.5 value 0.5 → 0.25",
  ]);
});

test("clip: keys added and removed, a tangent, and the vector curve Unity derives", () => {
  const got = lines(diff("02-key-value", "03-keys", CLIP));
  for (const want of [
    "AnimationClip Walk: m_PositionCurves Body added key at 0.25 (value {x: 0.75, y: 0.125, z: 0})",
    "AnimationClip Walk: m_FloatCurves Body/Sprite m_Color.a (classID 212) key at 0 outSlope 0 → -2",
    "AnimationClip Walk: m_EditorCurves Body m_LocalPosition.x (classID 4) added key at 0.25 (value 0.75)",
    "AnimationClip Walk: m_EditorCurves Body m_LocalPosition.y (classID 4) removed key at 1 (value 0)",
  ]) assert.ok(got.includes(want), want);
});

test("clip: curves added and removed by binding, events by time and function, settings", () => {
  const added = lines(diff("03-keys", "04-curves-added", CLIP));
  assert.ok(added.includes("AnimationClip Walk: m_ScaleCurves added Body (2 keys)"));
  assert.ok(added.includes("AnimationClip Walk: m_FloatCurves added Body/Sprite m_Color.r (classID 212) (2 keys)"));
  assert.ok(lines(diff("04-curves-added", "05-curve-removed", CLIP)).includes("AnimationClip Walk: m_FloatCurves removed Body/Sprite m_Color.r (classID 212) (2 keys)"));
  const events = lines(diff("05-curve-removed", "06-events", CLIP));
  assert.equal(events[0], "AnimationClip Walk: m_Events Footstep at 0.5 floatParameter 1 → 2");
  assert.match(events[1]!, /^AnimationClip Walk: m_Events added Land at 0.9 \(data: "", objectReferenceParameter: \{fileID: 2100000, guid: [0-9a-f]{32}, type: 2\}/);
  assert.match(events[2]!, /^AnimationClip Walk: m_Events removed Shout at 0.8 \(.*intParameter: 2/);
  assert.deepEqual(lines(diff("06-events", "07-settings", CLIP)), ["AnimationClip Walk: m_SampleRate 30 → 60", "AnimationClip Walk: m_AnimationClipSettings.m_LoopTime 0 → 1"]);
  const pptr = lines(diff("07-settings", "08-pptr-rotation", CLIP));
  assert.ok(pptr.some(l => /^AnimationClip Walk: m_PPtrCurves Body m_Materials\.Array\.data\[0\] \(classID 23\) key at 0\.5 value \{fileID: 2100000, guid: \w+, type: 2\} → /.test(l)));
  assert.ok(pptr.some(l => l.startsWith("AnimationClip Walk: m_PPtrCurves Body m_Materials.Array.data[0] (classID 23) added key at 1 (value {fileID: 2100000")));
});

test("controller: parameters by name, states and transitions by fileID, with readable labels", () => {
  assert.deepEqual(lines(diff("08-pptr-rotation", "09-parameters", CTL)), [
    "Animator controller Player: m_AnimatorParameters Speed m_DefaultFloat 0 → 1",
    "Animator controller Player: m_AnimatorParameters added Crouch (Bool)",
    "Animator controller Player: m_AnimatorParameters removed Grounded (Bool)",
  ]);
  assert.deepEqual(lines(diff("09-parameters", "10-state-edit", CTL)), [
    "State Base Layer/Sprint: m_Name Run → Sprint", "State Base Layer/Sprint: m_Speed 1 → 1.5", "State Base Layer/Sprint: m_Tag \"\" → Fast",
  ]);
  const states = lines(diff("10-state-edit", "11-states-added-removed", CTL));
  for (const want of [
    "State Base Layer/Attack: added (AnimatorState)", "State Base Layer/Jump: removed (AnimatorState)",
    "State machine Base Layer: m_ChildStates added State Base Layer/Attack", "State machine Base Layer: m_ChildStates removed State Base Layer/Jump",
    "Transition Any State (Base Layer) → Base Layer/Jump: removed (AnimatorStateTransition)",
    "Transition Base Layer/Jump → Base Layer/Idle: removed (AnimatorStateTransition)",
  ]) assert.ok(states.includes(want), want);
  assert.deepEqual(lines(diff("11-states-added-removed", "12-transition-edit", CTL)), [
    "Transition Base Layer/Idle → Base Layer/Sprint: m_Conditions[0] (Speed) m_EventTreshold 0.1 → 0.2",
    "Transition Base Layer/Idle → Base Layer/Sprint: m_Conditions added [1] (Crouch) {m_ConditionMode: 2, m_ConditionEvent: Crouch, m_EventTreshold: 0}",
    "Transition Base Layer/Idle → Base Layer/Sprint: m_TransitionDuration 0.25 → 0.1",
  ]);
});

test("controller: an inserted transition names its position (order is priority); layers and blend tree children by position", () => {
  assert.ok(lines(diff("12-transition-edit", "13-transitions", CTL)).includes("State Base Layer/Idle: m_Transitions added Transition Base Layer/Idle → Base Layer/Attack (1 of 2)"));
  const layer = lines(diff("13-transitions", "14-default-layer", CTL));
  assert.ok(layer.includes("State machine Base Layer: m_DefaultState State Base Layer/Idle → State Base Layer/Sprint"));
  assert.ok(layer.some(l => l.startsWith("Animator controller Player: m_AnimatorLayers added [1] (Upper) {serializedVersion: 5, m_Name: Upper, m_StateMachine: State machine Upper,")));
  assert.ok(lines(diff("14-default-layer", "15-blendtree-substate", CTL)).includes("State machine Base Layer: m_ChildStateMachines added State machine Base Layer/Air"));
  assert.deepEqual(lines(diff("15-blendtree-substate", "16-threshold-position", CTL)), [
    "Blend tree Locomotion: m_Childs[1] m_Threshold 1 → 2",
    "Blend tree Locomotion: m_UseAutomaticThresholds 1 → 0",
    "State machine Base Layer: m_ChildStates State Base Layer/Idle m_Position {x: 300, y: 100, z: 0} → {x: 320, y: 120, z: 0}",
  ]);
  // Reversing two transitions of one state: one order row naming the one that moved.
  const s = str(fx("13-transitions", CTL));
  const m = s.match(/  m_Name: Idle\n  m_Speed: 1\n  m_CycleOffset: 0\n  m_Transitions:\n  - (\{fileID: -?\d+\})\n  - (\{fileID: -?\d+\})\n/)!;
  const swapped = text(s.replace(m[0], m[0].replace(`- ${m[1]}\n  - ${m[2]}`, `- ${m[2]}\n  - ${m[1]}`)));
  assert.deepEqual(lines(diffBytes(fx("13-transitions", CTL), swapped)), ["State Base Layer/Idle: m_Transitions order changed (moved Transition Base Layer/Idle → Base Layer/Sprint)"]);
});

test("R60-2: an entry inserted or removed before the end of a positional list shows whole slots, never a name's values", () => {
  // Jump prepended to Speed and Crouch: no condition is said to have changed or been added.
  const conditions = "  m_Conditions:\n  - m_ConditionMode: 3\n    m_ConditionEvent: Speed\n    m_EventTreshold: 0.2\n";
  const jump = derive("13-transitions", CTL, conditions, "  m_Conditions:\n  - m_ConditionMode: 1\n    m_ConditionEvent: Jump\n    m_EventTreshold: 0\n" + conditions.slice("  m_Conditions:\n".length));
  const t = "Transition Base Layer/Idle → Base Layer/Sprint: m_Conditions";
  assert.deepEqual(lines(diffBytes(fx("13-transitions", CTL), jump)), [
    `${t}[0] {m_ConditionMode: 3, m_ConditionEvent: Speed, m_EventTreshold: 0.2} → {m_ConditionMode: 1, m_ConditionEvent: Jump, m_EventTreshold: 0}`,
    `${t}[1] {m_ConditionMode: 2, m_ConditionEvent: Crouch, m_EventTreshold: 0} → {m_ConditionMode: 3, m_ConditionEvent: Speed, m_EventTreshold: 0.2}`,
    `${t} added [2] {m_ConditionMode: 2, m_ConditionEvent: Crouch, m_EventTreshold: 0}`,
  ]);
  // A repeated name in the longer list: an appended Speed bound may be a shifted one, so slots too.
  const bound = derive("13-transitions", CTL, conditions, conditions + "  - m_ConditionMode: 4\n    m_ConditionEvent: Speed\n    m_EventTreshold: 5\n");
  assert.ok(lines(diffBytes(fx("13-transitions", CTL), bound)).every(l => !l.includes("(Speed)") && !l.includes("(Crouch)")));
  // The first layer removed: slot 0 shows the old and new layer whole, slot 1 is removed.
  const s = str(fx("14-default-layer", CTL));
  const base = s.slice(s.indexOf("  - serializedVersion: 5\n    m_Name: Base Layer"), s.indexOf("  - serializedVersion: 5\n    m_Name: Upper"));
  const layers = lines(diffBytes(fx("14-default-layer", CTL), derive("14-default-layer", CTL, base, "")));
  assert.equal(layers.length, 2);
  assert.ok(layers[0]!.startsWith("Animator controller Player: m_AnimatorLayers[0] {serializedVersion: 5, m_Name: Base Layer,"), layers[0]);
  assert.ok(layers[1]!.startsWith("Animator controller Player: m_AnimatorLayers removed [1] {serializedVersion: 5, m_Name: Upper,"), layers[1]);
  // Unchanged: a threshold edit beside an entry appended at the end reads under the name (11 → 12, above).
});

test("R60-3: a curve without its key list is compared whole (partial); a vector curve's other fields are compared", () => {
  // m_Curve removed on both sides of the position curve, m_PreInfinity changed: one whole-curve
  // row and a typed partial cause, never an absent-to-absent row.
  const noKeys = (pre: number) => {
    const s = str(fx("02-key-value", CLIP));
    const start = s.indexOf("      m_Curve:\n", s.indexOf("  m_PositionCurves:\n")), end = s.indexOf("      m_PreInfinity: 2\n", start);
    return text(s.slice(0, start) + `      m_PreInfinity: ${pre}\n` + s.slice(end + "      m_PreInfinity: 2\n".length));
  };
  const r = diffBytes(noKeys(2), noKeys(1), { path: CLIP });
  assert.equal(r.status, "partial");
  assert.deepEqual(lines(r), ["AnimationClip Walk: m_PositionCurves Body curve {serializedVersion: 2, m_PreInfinity: 2, m_PostInfinity: 2, m_RotationOrder: 4} → {serializedVersion: 2, m_PreInfinity: 1, m_PostInfinity: 2, m_RotationOrder: 4}"]);
  assert.ok(r.partialReasons!.some(p => p.startsWith("2 animation curves have no single list of keys")), String(r.partialReasons)); // one on each side
  assert.deepEqual(r.limitations!.map(l => l.code), ["compared_as_whole"]);
  assert.equal(diffBytes(noKeys(2), noKeys(2), { path: CLIP }).status, "partial");
  // A vector curve is matched on its path; a classID written beside it is compared, not skipped.
  const withClass = (id: number) => derive("02-key-value", CLIP, "      m_RotationOrder: 4\n    path: Body\n", `      m_RotationOrder: 4\n    path: Body\n    classID: ${id}\n`);
  const cls = diffBytes(withClass(4), withClass(5), { path: CLIP });
  assert.deepEqual([cls.status, lines(cls)], ["ok", ["AnimationClip Walk: m_PositionCurves Body classID 4 → 5"]]);
});

test("R60-5: a matched curve's key count, where it changed, before its key edits; counted against the row limit", () => {
  const got = lines(diff("02-key-value", "03-keys", CLIP));
  for (const [count, edit] of [
    ["AnimationClip Walk: m_PositionCurves Body 3 keys → 4 keys", "AnimationClip Walk: m_PositionCurves Body added key at 0.25 (value {x: 0.75, y: 0.125, z: 0})"],
    ["AnimationClip Walk: m_EditorCurves Body m_LocalPosition.y (classID 4) 3 keys → 2 keys", "AnimationClip Walk: m_EditorCurves Body m_LocalPosition.y (classID 4) removed key at 1 (value 0)"],
  ]) assert.equal(got.indexOf(edit), got.indexOf(count!) + 1, count);
  // The same count unchanged: no count row (02, a value edit).
  assert.ok(lines(diff("01-resave", "02-key-value", CLIP)).every(l => !/ keys? → /.test(l)));
  // 1,200 keys added: the count row and 999 added keys kept, 201 omitted, 1,201 in all.
  const keys = (n: number) => Array.from({ length: n }, (_, i) => `      - serializedVersion: 3\n        time: ${i}\n        value: 1\n`).join("");
  const clip = (n: number) => text(`%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!74 &7400000\nAnimationClip:\n  m_Name: Long\n  m_FloatCurves:\n  - serializedVersion: 2\n    curve:\n      serializedVersion: 2\n      m_Curve:\n${keys(n)}      m_PreInfinity: 2\n    attribute: m_Color.a\n    path: Body\n    classID: 212\n    script: {fileID: 0}\n`);
  const r = diffBytes(clip(1), clip(1201));
  assert.equal(r.changes[0]!.text, "AnimationClip Long: m_FloatCurves Body m_Color.a (classID 212) 1 key → 1201 keys");
  assert.deepEqual([r.status, r.changes.length, r.omittedChanges], ["partial", 1000, 201]);
});

test("records: exact identities as field segments, sections by fileID, one per change", async () => {
  const o = (await unityHandler.diff(fx("01-resave", CLIP), fx("02-key-value", CLIP), CLIP)) as HandlerOutput & { records: ChangeRecord[] };
  assert.deepEqual(o.records[0], {
    op: "changed", kind: "key", section: [{ label: "AnimationClip Walk", id: "7400000" }],
    field: ["m_FloatCurves", "Body/Sprite", "m_Color.a", "212", "none", "curve", "m_Curve", "0.5", "value"],
    before: { type: "float", text: "0.5", exact: true }, after: { type: "float", text: "0.25", exact: true },
  });
  const c = (await unityHandler.diff(fx("08-pptr-rotation", CTL), fx("09-parameters", CTL), CTL)) as HandlerOutput & { records: ChangeRecord[] };
  assert.deepEqual(c.records.map(r => [r.op, r.kind, r.section.map(s => s.id), r.field]), [
    ["changed", "entry", ["9100000"], ["m_AnimatorParameters", "Speed", "m_DefaultFloat"]],
    ["added", "entry", ["9100000"], ["m_AnimatorParameters", "Crouch"]],
    ["removed", "entry", ["9100000"], ["m_AnimatorParameters", "Grounded"]],
  ]);
  for (const file of [CLIP, CTL]) {
    for (let i = 1; i < STEPS.length; i++) {
      const r = (await unityHandler.diff(fx(STEPS[i - 1]!, file), fx(STEPS[i]!, file), file)) as HandlerOutput & { records: ChangeRecord[] };
      const changes = (r.result as UnityDiffResult).changes;
      assert.equal(r.records.length, changes.length);
      changes.forEach((ch, j) => assert.deepEqual([r.records[j]!.op, r.records[j]!.kind, r.summary[j]], [ch.op, ch.kind, ch.text]));
    }
  }
});

test("identity: a repeated binding, key time, event or parameter is left out on both sides, and the file is partial", () => {
  // Two m_Color.a curves in the current version: neither side's m_Color.a is compared.
  const before = fx("01-resave", CLIP);
  const s = str(fx("02-key-value", CLIP));
  const start = s.indexOf("  m_FloatCurves:\n  - "), end = s.indexOf("  m_PPtrCurves:");
  const curve = s.slice(start + "  m_FloatCurves:\n".length, end);
  const r = diffBytes(before, text(s.slice(0, end) + curve + s.slice(end)));
  assert.equal(r.status, "partial");
  assert.deepEqual(r.limitations, [{ code: "duplicate_identity", count: 2 }]);
  assert.match(r.partialReasons![0]!, /^2 entries of animation lists .* left out on both sides \(for example AnimationClip Walk: m_FloatCurves\)$/);
  assert.ok(!lines(r).some(l => l.includes("m_FloatCurves")), "neither curve compared");
  assert.ok(lines(r).includes("AnimationClip Walk: m_EditorCurves Body/Sprite m_Color.a (classID 212) key at 0.5 value 0.5 → 0.25"), "the rest still is");

  const twoKeys = derive("02-key-value", CLIP, "        time: 1\n        value: 1\n", "        time: 0.5\n        value: 1\n");
  assert.deepEqual(diffBytes(fx("02-key-value", CLIP), twoKeys).limitations, [{ code: "duplicate_identity", count: 2 }]);
  const events = derive("05-curve-removed", CLIP, "  - time: 0.8\n    functionName: Shout", "  - time: 0.5\n    functionName: Footstep");
  assert.equal(diffBytes(fx("05-curve-removed", CLIP), events).limitations?.[0]?.code, "duplicate_identity");
  const params = derive("09-parameters", CTL, "  - m_Name: Crouch\n", "  - m_Name: Speed\n");
  const p = diffBytes(fx("09-parameters", CTL), params);
  assert.deepEqual([p.status, p.limitations], ["partial", [{ code: "duplicate_identity", count: 2 }]]);
  assert.deepEqual(lines(p), ["Animator controller Player: m_AnimatorParameters removed Crouch (Bool)"], "no row for either Speed");
  // Identical bytes with such a problem: reported once, for both versions, and no change.
  const same = diffBytes(params, Uint8Array.from(params));
  assert.deepEqual([same.status, same.changes.length, same.limitations], ["partial", 0, [{ code: "duplicate_identity", count: 2 }]]);
});

test("a list not of the expected form is compared whole (partial), never by a guessed identity", () => {
  const broken = derive("09-parameters", CTL, "  - m_Name: Crouch\n", "  - m_Nome: Crouch\n");
  const r = diffBytes(fx("09-parameters", CTL), broken);
  assert.equal(r.status, "partial");
  assert.deepEqual(r.limitations, [{ code: "compared_as_whole", count: 1 }]);
  // The whole list, cut around what differs (#73).
  assert.match(lines(r)[0]!, /^Animator controller Player: m_AnimatorParameters ….*\}, \{m_Name: Crouch, .*\] → ….*\}, \{m_Nome: Crouch, .*\]$/);
  // A wrong type line: compared as unmodelled data, labelled by its type and name.
  const typed = derive("10-state-edit", CTL, "AnimatorState:\n  serializedVersion: 6\n  m_ObjectHideFlags: 1\n  m_CorrespondingSourceObject: {fileID: 0}\n  m_PrefabInstance: {fileID: 0}\n  m_PrefabAsset: {fileID: 0}\n  m_Name: Sprint",
    "AnimatorStat:\n  serializedVersion: 6\n  m_ObjectHideFlags: 1\n  m_CorrespondingSourceObject: {fileID: 0}\n  m_PrefabInstance: {fileID: 0}\n  m_PrefabAsset: {fileID: 0}\n  m_Name: Sprint");
  const t = diffBytes(fx("10-state-edit", CTL), typed);
  assert.equal(t.status, "partial");
  assert.ok(lines(t).includes("AnimatorStat Sprint: type AnimatorState → AnimatorStat"));
});

test("labels: a transition whose source is not one known state, and a state listed by two machines", () => {
  const s = str(fx("13-transitions", CTL));
  // Idle's first transition (to Attack), and an edit of its own document.
  const shared = s.match(/  m_Name: Idle\n  m_Speed: 1\n  m_CycleOffset: 0\n  m_Transitions:\n  - \{fileID: (-?\d+)\}\n/)![1]!;
  const editDuration = (t: string) => {
    const d = t.indexOf("m_TransitionDuration: ", t.indexOf(`&${shared}\n`));
    return t.slice(0, d) + "m_TransitionDuration: 0.5" + t.slice(t.indexOf("\n", d));
  };
  const was = s.slice(s.indexOf("m_TransitionDuration: ", s.indexOf(`&${shared}\n`))).match(/^m_TransitionDuration: (.*)/)![1];
  assert.deepEqual(lines(diffBytes(text(s), text(editDuration(s)))), [`Transition Base Layer/Idle → Base Layer/Attack: m_TransitionDuration ${was} → 0.5`]);
  // Listed by Attack as well: its source is shown as neither.
  const twice = s.replace("  m_Name: Attack\n  m_Speed: 1\n  m_CycleOffset: 0\n  m_Transitions: []\n", `  m_Name: Attack\n  m_Speed: 1\n  m_CycleOffset: 0\n  m_Transitions:\n  - {fileID: ${shared}}\n`);
  assert.notEqual(twice, s);
  assert.deepEqual(lines(diffBytes(text(twice), text(editDuration(twice)))), [`Transition ? → Base Layer/Attack: m_TransitionDuration ${was} → 0.5`]);
  // A state listed by two machines: its machine is not named.
  const air = str(fx("16-threshold-position", CTL));
  const attack = air.match(/  - serializedVersion: 1\n    m_State: \{fileID: (-?\d+)\}\n    m_Position: \{x: 300, y: 250, z: 0\}\n/)!;
  const two = air.replace("  m_Name: Air\n  m_ChildStates: []\n", `  m_Name: Air\n  m_ChildStates:\n${attack[0]}`);
  assert.notEqual(two, air);
  assert.deepEqual(lines(diffBytes(text(two), text(two.replace("  m_Name: Attack\n  m_Speed: 1\n", "  m_Name: Attack\n  m_Speed: 2\n")))), ["State …/Attack: m_Speed 1 → 2"]);
});

test("bounds: keys past the change limit are counted, rows and fields cut", () => {
  const keys = (v: number) => Array.from({ length: 1200 }, (_, i) => `      - serializedVersion: 3\n        time: ${i}\n        value: ${v}\n`).join("");
  const clip = (v: number, path: string) => text(`%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!74 &7400000\nAnimationClip:\n  m_Name: Long\n  m_FloatCurves:\n  - serializedVersion: 2\n    curve:\n      serializedVersion: 2\n      m_Curve:\n${keys(v)}      m_PreInfinity: 2\n    attribute: m_Color.a\n    path: ${path}\n    classID: 212\n    script: {fileID: 0}\n`);
  const path = "a".repeat(5000);
  const r = diffBytes(clip(1, path), clip(2, path));
  assert.equal(r.status, "partial");
  assert.equal(r.changes.length, 1000);
  assert.equal(r.omittedChanges, 200);
  for (const c of r.changes) {
    assert.ok(c.text.length <= 1000 && c.target.length <= 200 && (c.field ?? "").length <= 300);
  }
});
