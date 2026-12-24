// uasset-diff in stored reports, processor version 14 (issues #74, #75 and #76): what the API serves
// of the older versions' reports. Synthetic events; the differ's own tests are in packages/uasset-diff.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { COMPATIBLE_PROCESSOR_VERSIONS, servableAsCurrent } from "@lorehub/report-store";
import { diffSnapshots, type Snapshot } from "@lorehub/uasset-diff";
import { eventRecord } from "../../../packages/uasset-diff/src/records.ts";
import { rowOut, rowVerdict, rowsOf } from "../src/mcp/evidence.ts";
import { ID, KEY, REV, available, diffed, envelope, event, outcome, setup } from "./report-fixtures.ts";

describe("Unreal pins, widgets and large levels (processor version 14)", () => {
  const changed = (extra: object) => event(1, { op: "changed", ...extra });
  const pinDefault = changed({ kind: "pin", field: "default", owner: { kind: "node", id: "N", name: "Set Speed" } });

  test("a version-11 report is served, except one whose Unreal file may read differently now", async t => {
    const { lookup, publish } = setup(t);
    const key = { ...KEY, processorVersion: "11" };
    await publish(envelope([diffed("Content/BP_A.uasset", [event(1, { kind: "variable" })])], { key }), key);
    assert.equal(available(await lookup()).processor.version, "11");
    await publish(envelope([diffed("Content/BP_A.uasset", [pinDefault])], { key, generation: "2".repeat(32) }), key);
    assert.deepEqual(await lookup(), { state: "missing", repositoryId: ID, revision: REV, otherProcessorVersions: ["11"] });
  });

  test("an input whose source was replaced by another node of the same name: stored, served and searchable", async t => {
    const { lookup, publish } = setup(t);
    const pin = (name: string, direction: "in" | "out", links: string[]) => ({ name, direction, type: "float", defaultValue: "", links });
    const node = (id: string, title: string, cls: string, pins: unknown[]) => ({ id, class: cls, title, pos: [0, 0], comment: "", enabled: true, pins, props: {} });
    const fedBy = (id: string, cls: string) => ({
      asset: { path: "/Game/BP_A", class: "Blueprint", engine: "5.6" }, errors: [], warnings: [],
      blueprint: { parentClass: "Actor", interfaces: [], variables: [], components: [], defaults: {}, graphs: [{ id: "G1", name: "EventGraph", kind: "event", nodes: [
        node("N1", "Apply", "K2Node_CallFunction", [pin("Damage", "in", [`${id}/Value`])]), node(id, "Damage", cls, [pin("Value", "out", ["N1/Damage"])]),
      ] }] },
    }) as unknown as Snapshot;
    const changes = diffSnapshots(fedBy("N2", "ClassA"), fedBy("N3", "ClassB"));
    await publish(envelope([Object.assign(diffed("Content/BP_A.uasset", changes), { records: changes.map(eventRecord) })]));
    const file = available(await lookup()).files[0]!, text = "Link rewired: Apply.Damage ← Damage.Value (was another Damage.Value) (EventGraph)";
    assert.deepEqual(file.semantic!.events.map(e => [e.op, e.kind, e.text]), [["removed", "node", "Node removed: Damage (EventGraph, 1 link)"], ["added", "node", "Node added: Damage (EventGraph, 1 link)"], ["rewired", "link", text]]);
    assert.equal(file.semantic!.records!.state, "stored");
    const row = rowsOf(file)[2]!;
    assert.deepEqual([rowOut(row).op, rowOut(row).kind, rowOut(row).text, rowOut(row).graph], ["rewired", "link", text, "EventGraph"]);
    for (const f of [{ operation: "rewired" }, { kind: "link", object: "apply" }, { object: "damage", operation: "rewired" }, { query: "another damage" }]) assert.equal(rowVerdict(row, f, false).verdict, "match", JSON.stringify(f));
    assert.equal(rowVerdict(row, { object: "nowhere" }, false).verdict, "no");
  });

  test("which older results are left out is read from stored fields, for every older version", () => {
    const blueprint = { kind: "blueprint", name: "Blueprint" }, object = (id: string) => ({ kind: "object", id, name: id });
    const generic = { coverage: {} };
    const level = { kind: "property", owner: object("Map.Level.Sun"), name: "Intensity" };
    const file = (changes: unknown[], status: "ok" | "partial" = "ok", extra = {}) => diffed("Content/A.uasset", changes, status, extra);
    const refused = {
      "a changed pin default": file([pinDefault]),
      "a changed link": file([event(1, { op: "rewired", kind: "link" })]),
      "an added node with links": file([event(1, { links: 2 })]),
      "a removed node, links not said": file([event(1, { op: "removed" })]),
      "a widget": file([changed({ kind: "property", owner: blueprint, name: "WidgetTree.AllWidgets[2].$class" })]),
      "the ids of the widgets": file([changed({ kind: "property", owner: blueprint, name: "WidgetVariableNameToGuidMap[Title]" })]),
      "an animation": file([event(1, { op: "removed", kind: "property", owner: blueprint, name: "Animations[0]" })]),
      "the compiled widgets": file([changed({ kind: "property", owner: object("WBP_A_C.WidgetTree"), name: "RootWidget.Slots[0]" })]),
      "a compiled animation": file([event(1, { kind: "object", id: "WBP_A_C.Fade_INST" })]),
      "a compiled animation named otherwise": file([changed({ kind: "property", owner: object("WBP_A_C.WidgetAnimation_609"), name: "MovieScene.Tracks[0]" })]),
      "a Blueprint not read in full": file([event(1, { kind: "variable" })], "partial"),
      "changes left out": file([changed(level)], "partial", { ...generic, omittedChanges: 5 }),
    };
    const served = {
      "an added node without links": file([event(1, { links: 0 })]),
      "a node's comment": file([changed({ kind: "node", field: "comment", links: 3 })]),
      "a pin's type": file([changed({ kind: "pin", field: "type" })]),
      "another property of the Blueprint": file([changed({ kind: "property", owner: blueprint, name: "AnimationsEnabled" }), changed({ kind: "property", owner: blueprint, name: "Timelines[0].Name" })]),
      "a variable called Animations": file([changed({ kind: "default", name: "Animations[0]" })]),
      "a level with every change": file([changed(level), event(2, { kind: "object", id: "Map.Level.Tree" })], "partial", generic),
      "an asset of another class": file([changed({ kind: "asset", field: "class" })], "partial"),
      "no changes": file([]),
      "a file that could not be read": outcome("Content/A.uasset", "handler_error"),
      "a file that was only added": outcome("Content/A.uasset", "added"),
    };
    for (const version of COMPATIBLE_PROCESSOR_VERSIONS.filter(v => Number(v) < 14)) {
      for (const [what, f] of Object.entries(refused)) assert.equal(servableAsCurrent({ files: [outcome("Content/B.uasset", "added"), f] }, version), false, `version ${version}: ${what}`);
      for (const [what, f] of Object.entries(served)) assert.equal(servableAsCurrent({ files: [f] }, version), true, `version ${version}: ${what}`);
    }
    // The rule is about uasset-diff alone.
    const godot = { path: "a.tscn", processing: { handler: "godot-diff", output: { status: "ok", result: { changes: [pinDefault] } } } };
    assert.equal(servableAsCurrent({ files: [godot] }, "11"), true);
  });
});
