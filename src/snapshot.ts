/**
 * Normalized snapshot of a Blueprint or Blackboard asset.
 *
 * Field names follow what in-editor Unreal MCP servers expose (see
 * docs/mcp-research.md). Every entity carries an `id` used for matching
 * across versions: a GUID where the asset stores one, otherwise the most
 * stable property available.
 */
import type { Package, UObject } from "./uasset/package.ts";
import type { PinType } from "./uasset/props.ts";
import type { Value } from "./uasset/props.ts";

export interface Snapshot {
  asset: { path: string; class: string; engine: string };
  blackboard?: { parent: string | null; keys: BlackboardKey[] };
  blueprint?: {
    parentClass: string;
    interfaces: string[];
    variables: Variable[];
    components: Component[];
    graphs: Graph[];
    /** Class default values (the CDO's saved properties), flattened to "Path.To.Prop" → value. */
    defaults: Record<string, DefaultValue>;
  };
  /** Objects or pins the decoder could not read. A diff of those parts may be incomplete. */
  warnings: string[];
}

export interface BlackboardKey {
  /** Name of the key-type subobject, e.g. "BlackboardKeyType_Bool_0". It survives a key rename. */
  id: string;
  index: number;
  keyName: string;
  keyType: string;
  baseClass: string | null;
  enumType: string | null;
  isInstanceSynced: boolean;
  category: string;
  description: string;
}

export type DefaultValue = string | number | boolean | null;

export interface Variable { id: string; name: string; type: string; category: string; defaultValue: string }
export interface Component { id: string; name: string; class: string; parent: string | null }
export interface Graph { id: string; name: string; kind: string; nodes: GraphNode[] }
export interface GraphNode {
  id: string;
  class: string;
  title: string;
  pos: [number, number];
  comment: string;
  enabled: boolean;
  pins: GraphPin[];
}
export interface GraphPin {
  name: string;
  direction: "in" | "out";
  type: string;
  defaultValue: string;
  /** Linked pins as "<node id>/<pin name>". */
  links: string[];
}

// ── helpers ────────────────────────────────────────────────────────────────

const str = (v: Value | undefined, fallback = ""): string => (typeof v === "string" ? v : fallback);
const num = (v: Value | undefined): number => (typeof v === "number" ? v : 0);
const obj = (v: Value | undefined): Record<string, Value> =>
  v && typeof v === "object" && !Array.isArray(v) ? v : {};
const arr = (v: Value | undefined): Value[] => (Array.isArray(v) ? v : []);
/** Last segment of an object path: "/Script/Engine.Actor" → "Actor". */
const short = (path: string): string => path.split(/[.:]/).pop() ?? path;

/** Human-readable type for a variable or pin, e.g. "float", "Actor (object)", "array<int>". */
export function typeLabel(t: PinType): string {
  const base = (category: string, sub: string, object: string): string => {
    if (category === "real") return sub === "None" ? "real" : sub;
    if (object !== "None" && ["object", "class", "softobject", "softclass", "interface"].includes(category)) {
      return `${short(object)} (${category})`;
    }
    if (object !== "None") return short(object); // struct, enum, byte enum
    return category;
  };
  const inner = base(t.category, t.subCategory, t.subCategoryObject);
  switch (t.container) {
    case 1: return `array<${inner}>`;
    case 2: return `set<${inner}>`;
    case 3: return `map<${inner}, ${t.value ? base(t.value.category, t.value.subCategory, t.value.subCategoryObject) : "?"}>`;
    default: return inner;
  }
}

/** A deterministic node title (the editor's GetNodeTitle needs the engine). */
function nodeTitle(o: UObject): string {
  const p = o.props;
  const member = (key: string) => str(obj(p[key]).MemberName);
  switch (o.className) {
    case "K2Node_Event": {
      const m = member("EventReference");
      return `Event ${m.startsWith("Receive") ? m.slice("Receive".length) : m}`;
    }
    case "K2Node_CustomEvent":          return `Event ${str(p.CustomFunctionName)}`;
    case "K2Node_ComponentBoundEvent":  return `${str(p.DelegatePropertyName)} (${str(p.ComponentPropertyName)})`;
    case "K2Node_PromotableOperator":   return str(p.OperationName) || member("FunctionReference");
    case "K2Node_VariableGet":          return `Get ${member("VariableReference")}`;
    case "K2Node_VariableSet":          return `Set ${member("VariableReference")}`;
    case "K2Node_IfThenElse":           return "Branch";
    case "K2Node_ExecutionSequence":    return "Sequence";
    case "K2Node_Knot":                 return "Reroute";
    case "K2Node_Self":                 return "Self";
    case "K2Node_FunctionResult":       return "Return Node";
    case "K2Node_FunctionEntry":        return `${member("FunctionReference") || "Function"} (entry)`;
    case "K2Node_BreakStruct":          return `Break ${short(str(p.StructType))}`;
    case "K2Node_MakeStruct":           return `Make ${short(str(p.StructType))}`;
    case "K2Node_DynamicCast":          return `Cast To ${short(str(p.TargetType))}`;
    case "K2Node_MacroInstance":        return short(str(obj(p.MacroGraphReference).MacroGraph));
    case "EdGraphNode_Comment":         return `Comment "${str(p.NodeComment)}"`;
  }
  return member("FunctionReference") || o.className.replace(/^K2Node_/, "");
}

/** Flatten a property value into "a.b[0].c" → primitive, for class defaults. */
function flatten(prefix: string, v: Value, out: Record<string, DefaultValue>): void {
  if (v !== null && typeof v === "object") {
    if (Array.isArray(v)) {
      if (v.length === 0) out[prefix] = "[]";
      v.forEach((x, i) => flatten(`${prefix}[${i}]`, x, out));
    } else {
      const keys = Object.keys(v);
      if (keys.length === 0) out[prefix] = "{}";
      for (const k of keys) flatten(`${prefix}.${k}`, v[k], out);
    }
  } else {
    out[prefix] = v;
  }
}

// ── builders ───────────────────────────────────────────────────────────────

function buildBlackboard(pkg: Package, asset: UObject): Snapshot["blackboard"] {
  const keys = arr(asset.props.Keys).map((raw, index): BlackboardKey => {
    const k = obj(raw);
    const keyTypePath = str(k.KeyType, "None");
    const keyTypeObj = pkg.byPath.get(keyTypePath);
    const kp = keyTypeObj?.props ?? {};
    return {
      id: keyTypeObj ? keyTypeObj.name : `#${index}`,
      index,
      keyName: str(k.EntryName),
      keyType: keyTypeObj ? keyTypeObj.className.replace(/^BlackboardKeyType_/, "") : "None",
      baseClass: kp.BaseClass !== undefined ? short(str(kp.BaseClass)) : null,
      enumType: kp.EnumType !== undefined ? short(str(kp.EnumType)) : (kp.EnumName !== undefined ? str(kp.EnumName) : null),
      isInstanceSynced: k.bInstanceSynced === true,
      category: str(k.EntryCategory) === "None" ? "" : str(k.EntryCategory),
      description: str(k.EntryDescription),
    };
  });
  const parent = str(asset.props.Parent, "None");
  return { parent: parent === "None" ? null : short(parent), keys };
}

function buildBlueprint(pkg: Package, bp: UObject): Snapshot["blueprint"] {
  const p = bp.props;

  const variables = arr(p.NewVariables).map((raw): Variable => {
    const v = obj(raw);
    const t = obj(v.VarType);
    return {
      id: str(v.VarGuid) || `name:${str(v.VarName)}`,
      name: str(v.VarName),
      type: t.category !== undefined ? typeLabel(t as unknown as PinType) : "?",
      category: str(v.Category),
      defaultValue: str(v.DefaultValue),
    };
  });

  // Components: SCS nodes. Parent is the SCS node whose ChildNodes contain this one.
  const scs = pkg.byPath.get(str(p.SimpleConstructionScript, "None"));
  const scsNodes = scs ? pkg.objects.filter(o => o.outer === scs && o.className === "SCS_Node") : [];
  const parentOf = new Map<string, string>();
  for (const n of scsNodes) for (const child of arr(n.props.ChildNodes)) parentOf.set(str(child), str(n.props.InternalVariableName));
  const components = scsNodes.map((n): Component => ({
    id: str(n.props.VariableGuid) || `name:${str(n.props.InternalVariableName)}`,
    name: str(n.props.InternalVariableName),
    class: short(str(n.props.ComponentClass)),
    parent: parentOf.get(n.path) ?? (str(n.props.ParentComponentOrVariableName, "None") === "None" ? null : str(n.props.ParentComponentOrVariableName)),
  }));

  // Graphs, in the order the Blueprint lists them.
  const graphLists: [string, string][] = [
    ["UbergraphPages", "event_graph"],
    ["FunctionGraphs", "function"],
    ["MacroGraphs", "macro"],
    ["DelegateSignatureGraphs", "delegate"],
  ];
  const nodeId = (path: string) => str(pkg.byPath.get(path)?.props.NodeGuid) || path;
  const graphs: Graph[] = [];
  for (const [prop, kind] of graphLists) {
    for (const ref of arr(p[prop])) {
      const g = pkg.byPath.get(str(ref));
      if (!g) continue;
      const nodes = arr(g.props.Nodes)
        .map(r => pkg.byPath.get(str(r)))
        .filter((n): n is UObject => !!n)
        .map((n): GraphNode => ({
          id: str(n.props.NodeGuid) || n.path,
          class: n.className,
          title: nodeTitle(n),
          pos: [num(n.props.NodePosX), num(n.props.NodePosY)],
          comment: str(n.props.NodeComment),
          enabled: str(n.props.EnabledState, "ENodeEnabledState::Enabled") !== "ENodeEnabledState::Disabled",
          pins: (n.pins ?? []).map(pin => ({
            name: pin.name,
            direction: pin.direction,
            type: typeLabel(pin.type),
            defaultValue: pin.defaultObject !== "None" ? pin.defaultObject : pin.defaultText || pin.defaultValue,
            links: pin.linkedTo.map(l => {
              const target = pkg.byPath.get(l.node)?.pins?.find(x => x.id === l.pinId);
              return `${nodeId(l.node)}/${target ? target.name : l.pinId}`;
            }).sort(),
          })),
        }));
      graphs.push({ id: str(g.props.GraphGuid) || g.name, name: g.name, kind, nodes });
    }
  }

  // Class defaults: the CDO's saved properties, minus engine bookkeeping.
  const defaults: Record<string, DefaultValue> = {};
  const cdo = pkg.objects.find(o => o.name.startsWith("Default__") && o.outer === null && o.className === str(p.GeneratedClass));
  const ignored = new Set(["UberGraphFrame"]);
  for (const [k, v] of Object.entries(cdo?.props ?? {})) if (!ignored.has(k)) flatten(k, v, defaults);

  return {
    parentClass: short(str(p.ParentClass, "None")),
    interfaces: arr(p.ImplementedInterfaces).map(i => short(str(obj(i).Interface))).sort(),
    variables,
    components,
    graphs,
    defaults,
  };
}

export function buildSnapshot(pkg: Package): Snapshot {
  const assetName = pkg.packageName.split("/").pop() ?? "";
  const asset = pkg.objects.find(o => o.outer === null && o.name === assetName)
    ?? pkg.objects.find(o => o.outer === null);
  const snap: Snapshot = {
    asset: { path: pkg.packageName, class: asset?.className ?? "", engine: pkg.engineVersion },
    warnings: pkg.objects.filter(o => o.error).map(o => `${o.path}: ${o.error}`),
  };
  const unparsed = (o: UObject) => JSON.stringify(o.props).includes('"$unparsed"');
  for (const o of pkg.objects) if (unparsed(o)) snap.warnings.push(`${o.path}: some properties not decoded`);

  if (!asset) return snap;
  if (asset.className === "BlackboardData") snap.blackboard = buildBlackboard(pkg, asset);
  else if (asset.className.endsWith("Blueprint")) snap.blueprint = buildBlueprint(pkg, asset);
  return snap;
}
