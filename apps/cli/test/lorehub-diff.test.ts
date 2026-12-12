// lorehub-diff's dispatch: the second file's extension picks the differ.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { main } from "../src/lorehub-diff.ts";

const unity = (name: string) => fileURLToPath(new URL(`../../../packages/unity-diff/test/fixtures/unity-6000.3.19f1/${name}`, import.meta.url));
const godot = (name: string) => fileURLToPath(new URL(`../../../packages/godot-diff/test/fixtures/${name}`, import.meta.url));

function run(t: { mock: { method: (o: object, m: string, f: (...a: unknown[]) => void) => unknown } }, argv: string[]) {
  const out: string[] = [], err: string[] = [];
  t.mock.method(console, "log", (...a: unknown[]) => { out.push(a.join(" ")); });
  t.mock.method(console, "error", (...a: unknown[]) => { err.push(a.join(" ")); });
  return { code: main(argv), out: out.join("\n"), err: err.join("\n") };
}

test(".unity, .prefab, .asset and .mat go to unity-diff; its text and JSON", t => {
  const scene = run(t, [unity("03-reparent/Main.unity"), unity("04-props/Main.unity")]);
  assert.deepEqual([scene.code, scene.out], [0, "Player/BoxCollider: m_Size {x: 1, y: 1, z: 1} → {x: 2, y: 1, z: 1}\nPlayer/Transform: m_LocalPosition {x: 0, y: 0, z: 0} → {x: 1, y: 2, z: 3}"]);
  for (const [before, after, label] of [["09-variant/CrateVariant.prefab", "10-variant-edit/CrateVariant.prefab", "Prefab variant"], ["03-reparent/Red.mat", "04-props/Red.mat", "Material"], ["03-reparent/Data.asset", "04-props/Data.asset", "MonoBehaviour LoreHubY1Data"]] as const) {
    const json = run(t, ["--json", unity(before), unity(after)]);
    assert.equal(json.code, 0);
    const result = JSON.parse(json.out) as { status: string; after: { class: string }; coverage: unknown };
    assert.deepEqual([result.status, result.after.class, typeof result.coverage], ["ok", label, "object"], after);
  }
});

test("exit codes follow the Unity result: unsupported is 3, a missing file is 1", t => {
  const meta = run(t, [unity("04-props/Data.asset.meta"), unity("04-props/Data.asset")]);
  assert.deepEqual([meta.code, meta.out], [3, "Unsupported (previous version: not a Unity text-serialized file (no %YAML 1.1 and %TAG !u! lines)): files differ, no readable diff"]);
  const missing = run(t, ["no-such.unity", "no-such-either.unity"]);
  assert.deepEqual([missing.code, missing.err], [1, "Error: could not read a file"]);
});

test("Godot files still go to godot-diff, and other files to uasset-diff", t => {
  const scene = run(t, ["--json", godot("godot-4.6.3/main-04-reorder.tscn"), godot("godot-4.6.3/main-05-props-signal.tscn")]);
  assert.equal((JSON.parse(scene.out) as { after: { class: string } }).after.class, "PackedScene");
  const uasset = run(t, ["no-such.uasset", "no-such.uasset"]);
  assert.equal(uasset.code, 1);
  assert.doesNotMatch(uasset.err, /could not read a file$/, "uasset-diff's own message, not unity-diff's");
});
