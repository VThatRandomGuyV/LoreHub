// Synthetic graphs for render timing: node synth.mjs <n> <outdir>
// N PrintString-like call nodes in a grid, exec-chained, each also fed by a VariableGet.
// The "after" side drops 1% of nodes and adds 1% new ones; the diff lists them.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [n, out] = [Number(process.argv[2]), process.argv[3]];
mkdirSync(out, { recursive: true });
const hex = (i, salt) => (salt * 1e6 + i).toString(16).toUpperCase().padStart(32, "0").replace(/(.{8})(.{8})(.{8})(.{8})/, "$1-$2-$3-$4");
const t = (category, obj = "None") => ({ category, subCategory: "None", subCategoryObject: obj, container: 0, isReference: false, isConst: false });
function graph(ids) {
  const nodes = [];
  ids.forEach((i, k) => {
    const call = hex(i, 1), get = hex(i, 2), next = ids[k + 1] !== undefined ? hex(ids[k + 1], 1) : null;
    const x = (k % 20) * 700, y = Math.floor(k / 20) * 400;
    nodes.push({ id: call, path: `BP_Synth.EventGraph.K2Node_CallFunction_${i}`, class: "K2Node_CallFunction", classPath: "/Script/BlueprintGraph.K2Node_CallFunction",
      title: "PrintString", pos: [x, y], comment: "", enabled: true, props: { FunctionReference: { MemberParent: "/Script/Engine.KismetSystemLibrary", MemberName: "PrintString" } },
      pins: [
        { id: hex(i, 3), name: "execute", direction: "in", type: "exec", pinType: t("exec"), defaultValue: "", links: [], linkedPins: k > 0 ? [{ node: hex(ids[k - 1], 1), pinId: hex(ids[k - 1], 4) }] : [] },
        { id: hex(i, 4), name: "then", direction: "out", type: "exec", pinType: t("exec"), defaultValue: "", links: [], linkedPins: next ? [{ node: next, pinId: hex(ids[k + 1], 3) }] : [] },
        { id: hex(i, 5), name: "InString", direction: "in", type: "string", pinType: t("string"), defaultValue: "", links: [], linkedPins: [{ node: get, pinId: hex(i, 7) }] },
        { id: hex(i, 6), name: "bPrintToScreen", direction: "in", type: "bool", pinType: t("bool"), defaultValue: "true", links: [], linkedPins: [] },
        { id: hex(i, 8), name: "Duration", direction: "in", type: "float", pinType: { ...t("real"), subCategory: "float" }, defaultValue: "2.000000", links: [], linkedPins: [] },
      ] });
    nodes.push({ id: get, path: `BP_Synth.EventGraph.K2Node_VariableGet_${i}`, class: "K2Node_VariableGet", classPath: "/Script/BlueprintGraph.K2Node_VariableGet",
      title: "Get Message", pos: [x - 260, y + 120], comment: "", enabled: true, props: { VariableReference: { MemberName: `Message${i}`, bSelfContext: true } },
      pins: [{ id: hex(i, 7), name: `Message${i}`, direction: "out", type: "string", pinType: t("string"), defaultValue: "", links: [], linkedPins: [{ node: call, pinId: hex(i, 5) }] }] });
  });
  return { id: "GRAPH-SYNTH", name: "EventGraph", kind: "event_graph", nodes };
}
const half = Math.floor(n / 2); // two nodes per index
const before = [...Array(half).keys()];
const step = Math.max(1, Math.round(half / Math.max(1, Math.round(half * 0.01))));
const removed = before.filter(i => i % step === 3);
const after = before.filter(i => !removed.includes(i)).concat(removed.map(i => i + half));
const snap = ids => ({ asset: { path: "/Game/Synth/BP_Synth", class: "Blueprint", engine: "synthetic" }, blueprint: { graphs: [graph(ids)] }, errors: [], warnings: [] });
writeFileSync(join(out, "Synth-Before.json"), JSON.stringify(snap(before)));
writeFileSync(join(out, "Synth-After.json"), JSON.stringify(snap(after)));
const g = { id: "GRAPH-SYNTH", name: "EventGraph" };
const changes = [
  ...removed.map(i => ({ op: "removed", kind: "node", id: hex(i, 1), name: "PrintString", graph: g, text: `Node removed: PrintString #${i}` })),
  ...removed.map(i => ({ op: "added", kind: "node", id: hex(i + half, 1), name: "PrintString", graph: g, text: `Node added: PrintString #${i + half}` })),
];
writeFileSync(join(out, "Synth.diff.json"), JSON.stringify({ status: "ok", changes }));
console.log(JSON.stringify({ nodes: half * 2, changed: changes.length }));
