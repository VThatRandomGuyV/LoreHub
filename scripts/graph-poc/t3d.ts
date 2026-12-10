/**
 * Feasibility prototype (not production code): one graph of a LoreHub snapshot as Unreal
 * clipboard text ("T3D"), the input format of ueblueprint, blueprintUE's bue-render and Klee.
 *
 * Only what a renderer needs to draw the node is written: class, object name, position,
 * GUID, comment, enabled state, the properties node titles are built from, and the pins with
 * their types, defaults and links. Everything else in the snapshot stays out.
 */
import type { Graph, GraphNode, GraphPin, Snapshot } from "../../packages/uasset-diff/src/snapshot.ts";

type V = unknown;
const isObj = (v: V): v is Record<string, V> => !!v && typeof v === "object" && !Array.isArray(v);

/** "1F487924-49BEDD6B-7492C89C-0E9C9325" -> "1F48792449BEDD6B7492C89C0E9C9325" */
export const guid = (id: string) => id.replace(/-/g, "").toUpperCase();
const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n")}"`;
const bool = (b: V) => (b ? "True" : "False");
/** An object reference the way the editor writes it: Type'"path"'. */
const ref = (type: string, path: string) => (path && path !== "None" ? `${type}'${q(path)}'` : "None");
const objectName = (n: GraphNode) => (n.path ?? n.id).split(".").pop()!;

/** A member reference struct (FunctionReference, VariableReference, EventReference, ...). */
function member(v: V): string {
  if (!isObj(v)) return "()";
  const parts: string[] = [];
  if (typeof v.MemberParent === "string") parts.push(`MemberParent=${ref("/Script/CoreUObject.Class", v.MemberParent)}`);
  if (typeof v.MemberName === "string") parts.push(`MemberName=${q(v.MemberName)}`);
  if (typeof v.MemberGuid === "string") parts.push(`MemberGuid=${guid(v.MemberGuid)}`);
  if (v.bSelfContext === true) parts.push("bSelfContext=True");
  return `(${parts.join(",")})`;
}

/** Title-relevant properties, written in the editor's syntax. Unknown ones are left out. */
const PROPS: Record<string, (v: V) => string | null> = {
  EventReference: member,
  FunctionReference: member,
  VariableReference: member,
  DelegateReference: member,
  CustomFunctionName: v => (typeof v === "string" ? q(v) : null),
  DelegatePropertyName: v => (typeof v === "string" ? q(v) : null),
  ComponentPropertyName: v => (typeof v === "string" ? q(v) : null),
  OperationName: v => (typeof v === "string" ? q(v) : null),
  StructType: v => (typeof v === "string" ? ref("/Script/CoreUObject.ScriptStruct", v) : null),
  TargetType: v => (typeof v === "string" ? ref("/Script/CoreUObject.Class", v) : null),
  bIsPureFunc: v => bool(v),
  bDefaultsToPureFunc: v => bool(v),
  bOverrideFunction: v => bool(v),
  MacroGraphReference: v => isObj(v) && typeof v.MacroGraph === "string"
    ? `(MacroGraph=${ref("/Script/Engine.EdGraph", v.MacroGraph)}${typeof v.GraphBlueprint === "string" ? `,GraphBlueprint=${ref("/Script/Engine.Blueprint", v.GraphBlueprint)}` : ""})`
    : null,
  CommentColor: v => isObj(v) ? `(R=${v.R},G=${v.G},B=${v.B},A=${v.A})` : null,
  FontSize: v => (typeof v === "number" ? String(v) : null),
  InputAction: v => (typeof v === "string" ? ref("/Script/EnhancedInput.InputAction", v) : null),
};

const CONTAINER = ["None", "Array", "Set", "Map"];
function subObjectType(category: string): string {
  if (category === "struct") return "/Script/CoreUObject.ScriptStruct";
  if (category === "byte" || category === "enum") return "/Script/CoreUObject.Enum";
  return "/Script/CoreUObject.Class";
}

function pin(p: GraphPin, names: Map<string, string>): string {
  const t = p.pinType;
  const f: string[] = [`PinId=${guid(p.id ?? "")}`, `PinName=${q(p.name)}`];
  if (p.direction === "out") f.push(`Direction="EGPD_Output"`);
  if (t) {
    f.push(`PinType.PinCategory=${q(t.category)}`);
    f.push(`PinType.PinSubCategory=${q(t.subCategory === "None" ? "" : t.subCategory)}`);
    f.push(`PinType.PinSubCategoryObject=${ref(subObjectType(t.category), t.subCategoryObject)}`);
    if (t.container === 3 && t.value) {
      f.push(`PinType.PinValueType=(TerminalCategory=${q(t.value.category)},TerminalSubCategoryObject=${ref(subObjectType(t.value.category), t.value.subCategoryObject)})`);
    }
    f.push(`PinType.ContainerType=${CONTAINER[t.container] ?? "None"}`);
    f.push(`PinType.bIsReference=${bool(t.isReference)}`, `PinType.bIsConst=${bool(t.isConst)}`);
  }
  const links = (p.linkedPins ?? []).filter(l => names.has(l.node));
  if (links.length) f.push(`LinkedTo=(${links.map(l => `${names.get(l.node)} ${guid(l.pinId)},`).join("")})`);
  if (p.defaultValue) f.push(`DefaultValue=${q(p.defaultValue)}`);
  // Not in the snapshot today (pins.ts discards the bit field): every pin is shown.
  f.push("bHidden=False", "bAdvancedView=False", "bOrphanedPin=False");
  return `   CustomProperties Pin (${f.join(",")},)`;
}

function node(n: GraphNode, names: Map<string, string>, outer: string): string {
  const name = objectName(n);
  const lines = [`Begin Object Class=${n.classPath ?? n.class} Name=${q(name)} ExportPath=${ref(n.classPath ?? n.class, `${outer}.${name}`)}`];
  for (const [k, write] of Object.entries(PROPS)) {
    const v = n.props?.[k];
    if (v === undefined) continue;
    const s = write(v);
    if (s !== null) lines.push(`   ${k}=${s}`);
  }
  if (n.class === "EdGraphNode_Comment" || n.class === "MaterialGraphNode_Comment") {
    // NodeWidth/NodeHeight are not in the snapshot today (NODE_COVERED drops them).
    lines.push(`   NodeWidth=${Number(n.props?.NodeWidth ?? 400)}`, `   NodeHeight=${Number(n.props?.NodeHeight ?? 200)}`);
  }
  lines.push(`   NodePosX=${n.pos[0]}`, `   NodePosY=${n.pos[1]}`);
  if (n.comment) lines.push(`   NodeComment=${q(n.comment)}`);
  if (!n.enabled) lines.push(`   EnabledState=Disabled`);
  lines.push(`   NodeGuid=${guid(n.id)}`);
  for (const p of n.pins) lines.push(pin(p, names));
  lines.push("End Object");
  return lines.join("\n");
}

/** The graph as clipboard text. Links to nodes outside the graph are dropped (as in the editor's copy). */
export function graphToT3D(snapshot: Snapshot, graph: Graph): string {
  const names = new Map(graph.nodes.map(n => [n.id, objectName(n)] as const));
  const outer = `${snapshot.asset.path}.${snapshot.asset.path.split("/").pop()}:${graph.name}`;
  return graph.nodes.map(n => node(n, names, outer)).join("\n") + "\n";
}
