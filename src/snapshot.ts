/**
 * Normalized snapshot of a Blueprint or Blackboard asset.
 *
 * Field names follow what in-editor Unreal MCP servers expose (see
 * docs/mcp-research.md). Every entity carries an `id` used for matching
 * across versions: a GUID where the asset stores one, otherwise the most
 * stable property available.
 *
 * Every entity also has `props`: the saved properties its named fields do not
 * cover, so the diff can report a change nobody wrote a rule for. Subobjects
 * an object owns (a component's sense config, the CDO's default subobjects)
 * are inlined where they are referenced, with `$class`. `$native` is a hash
 * of native data the decoder does not read. `$error` marks an object that
 * could not be decoded; the diff leaves it out instead of guessing.
 */
import type { Package, UObject } from "./uasset/package.ts";
import type { PinType, Props, Value } from "./uasset/props.ts";

export interface Snapshot {
  asset: { path: string; class: string; engine: string };
  blackboard?: { parent: string | null; keys: BlackboardKey[]; props?: Props };
  blueprint?: {
    parentClass: string;
    interfaces: string[];
    variables: Variable[];
    components: Component[];
    graphs: Graph[];
    /** Class default values: the CDO's saved properties, i.e. those that differ from the parent class. */
    defaults: Props;
    props?: Props;
  };
  /** Objects that belong to no entity above, by path in the package (e.g. timelines). */
  otherObjects?: Record<string, Props>;
  /** Objects that could not be decoded at all. The diff leaves them out, so it is partial. */
  errors: string[];
  /** Property values the decoder could not read. They are still compared, as opaque bytes. */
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
  props?: Props;
}

export interface Variable { id: string; name: string; type: string; category: string; defaultValue: string; props?: Props }
/** `props` are the component template's saved properties (those that differ from the class default). */
export interface Component { id: string; name: string; class: string; parent: string | null; props?: Props }
export interface Graph { id: string; name: string; kind: string; nodes: GraphNode[]; props?: Props }
export interface GraphNode {
  id: string;
  class: string;
  title: string;
  pos: [number, number];
  comment: string;
  enabled: boolean;
  pins: GraphPin[];
  props?: Props;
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
    // The editor shows both as "Float"; Blueprint variables are always double.
    if (category === "real") return sub === "double" ? "float" : sub === "float" ? "float (single precision)" : "real";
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

/** Node properties used to build its title. When the title changes, the diff reports only that. */
export const TITLE_PROPS = [
  "EventReference", "CustomFunctionName", "DelegatePropertyName", "ComponentPropertyName", "OperationName",
  "VariableReference", "FunctionReference", "StructType", "TargetType", "MacroGraphReference",
];

/** Node properties that are editor bookkeeping (layout, compiler state, UI) or covered by a named field. */
const NODE_COVERED = [
  "NodeGuid", "NodePosX", "NodePosY", "NodeWidth", "NodeHeight", "NodeComment", "EnabledState", "bUserSetEnabledState",
  "ErrorType", "ErrorMsg", "bHasCompilerMessage", "bCommentBubbleVisible", "bCommentBubblePinned",
  "bCommentBubbleMakeVisible", "AdvancedPinDisplay", "bMadeAfterOverridePinRemoval",
];
const BLUEPRINT_COVERED = [
  "ParentClass", "ImplementedInterfaces", "NewVariables", "SimpleConstructionScript", "UbergraphPages",
  "FunctionGraphs", "MacroGraphs", "DelegateSignatureGraphs", "GeneratedClass", "SkeletonGeneratedClass", "BlueprintGuid",
  // bookkeeping
  "LastEditedDocuments", "bLegacyNeedToPurgeSkelRefs", "BlueprintSystemVersion", "CategorySorting",
];

/** Compiler output: regenerated from the Blueprint on every compile, so diffing it only repeats the source diff. */
const isCompiled = (o: UObject) =>
  /(GeneratedClass|Function|DelegateBinding)$/.test(o.className) || o.className === "SimpleConstructionScript";

const without = (p: Props, keys: Iterable<string>): Props => {
  const drop = new Set(keys);
  return Object.fromEntries(Object.entries(p).filter(([k]) => !drop.has(k)));
};

/**
 * An object's saved properties minus `skip`, with the subobjects it owns
 * inlined where a property references them (the rest go under `$subobjects`).
 * Other references to its own descendants are made relative, so renaming the
 * owner does not change them. Marks every object it uses in `claimed`.
 */
function ownedProps(pkg: Package, o: UObject, skip: Iterable<string>, claimed: Set<UObject>): Props {
  claimed.add(o);
  const children = new Map(pkg.objects.filter(c => c.outer === o && !claimed.has(c)).map(c => [c.path, c]));
  const prefix = `${o.path}.`;
  const inline = (c: UObject): Props => ({ $class: c.className, ...ownedProps(pkg, c, [], claimed) });
  const rewrite = (v: Value): Value => {
    if (typeof v === "string") {
      const child = children.get(v);
      if (child && !claimed.has(child)) return inline(child);
      return v.startsWith(prefix) ? v.slice(prefix.length) : v;
    }
    if (Array.isArray(v)) return v.map(rewrite);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rewrite(x)]));
    return v;
  };
  const out = rewrite(without(o.props, skip)) as Props;
  const rest = [...children.values()].filter(c => !claimed.has(c));
  if (rest.length) out.$subobjects = Object.fromEntries(rest.map(c => [c.name, inline(c)]));
  if (o.native) out.$native = o.native;
  if (o.error) out.$error = o.error;
  return out;
}

/** Objects no entity claimed (outermost first, with their subobjects inlined), skipping compiler output. */
function otherObjects(pkg: Package, claimed: Set<UObject>): Record<string, Props> | undefined {
  const depth = (o: UObject) => { let d = 0; for (let x = o.outer; x; x = x.outer) d++; return d; };
  const out: Record<string, Props> = {};
  for (const o of [...pkg.objects].sort((a, b) => depth(a) - depth(b))) {
    if (claimed.has(o) || isCompiled(o)) continue;
    out[o.path] = { $class: o.className, ...ownedProps(pkg, o, [], claimed) };
  }
  return Object.keys(out).length ? out : undefined;
}

// ── builders ───────────────────────────────────────────────────────────────

function buildBlackboard(pkg: Package, asset: UObject, claimed: Set<UObject>): Snapshot["blackboard"] {
  claimed.add(asset);
  const entries = arr(asset.props.Keys).map(obj);
  const keyTypes = entries.map(k => pkg.byPath.get(str(k.KeyType, "None")));
  for (const t of keyTypes) if (t) claimed.add(t);
  const keys = entries.map((k, index): BlackboardKey => {
    const keyTypeObj = keyTypes[index];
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
      props: {
        ...without(k, ["EntryName", "KeyType", "EntryCategory", "EntryDescription", "bInstanceSynced"]),
        ...(keyTypeObj ? ownedProps(pkg, keyTypeObj, ["BaseClass", "EnumType", "EnumName"], claimed) : {}),
      },
    };
  });
  const parent = str(asset.props.Parent, "None");
  return {
    parent: parent === "None" ? null : short(parent),
    keys,
    props: ownedProps(pkg, asset, ["Keys", "Parent", "bHasSynchronizedKeys"], claimed),
  };
}

function buildBlueprint(pkg: Package, bp: UObject, claimed: Set<UObject>): Snapshot["blueprint"] {
  const p = bp.props;
  claimed.add(bp);

  const variables = arr(p.NewVariables).map((raw): Variable => {
    const v = obj(raw);
    const t = obj(v.VarType);
    return {
      id: str(v.VarGuid) || `name:${str(v.VarName)}`,
      name: str(v.VarName),
      type: t.category !== undefined ? typeLabel(t as unknown as PinType) : "?",
      category: str(v.Category),
      defaultValue: str(v.DefaultValue),
      props: without(v, ["VarName", "VarGuid", "VarType", "Category", "DefaultValue", "FriendlyName"]),
    };
  });

  // Components: SCS nodes, with their component template's properties.
  // Parent is the SCS node whose ChildNodes contain this one.
  const scs = pkg.byPath.get(str(p.SimpleConstructionScript, "None"));
  const scsNodes = scs ? pkg.objects.filter(o => o.outer === scs && o.className === "SCS_Node") : [];
  const templateOf = (n: UObject) => pkg.byPath.get(str(n.props.ComponentTemplate, "None"));
  if (scs) claimed.add(scs);
  for (const n of scsNodes) { claimed.add(n); const t = templateOf(n); if (t) claimed.add(t); }
  const parentOf = new Map<string, string>();
  for (const n of scsNodes) for (const child of arr(n.props.ChildNodes)) parentOf.set(str(child), str(n.props.InternalVariableName));
  const components = scsNodes.map((n): Component => {
    const template = templateOf(n);
    return {
      id: str(n.props.VariableGuid) || `name:${str(n.props.InternalVariableName)}`,
      name: str(n.props.InternalVariableName),
      class: short(str(n.props.ComponentClass)),
      parent: parentOf.get(n.path) ?? (str(n.props.ParentComponentOrVariableName, "None") === "None" ? null : str(n.props.ParentComponentOrVariableName)),
      props: {
        ...(template ? ownedProps(pkg, template, [], claimed) : {}),
        ...ownedProps(pkg, n, ["ComponentClass", "ComponentTemplate", "VariableGuid", "InternalVariableName",
                               "ChildNodes", "ParentComponentOrVariableName"], claimed),
      },
    };
  });

  // Graphs, in the order the Blueprint lists them.
  const graphLists: [string, string][] = [
    ["UbergraphPages", "event_graph"],
    ["FunctionGraphs", "function"],
    ["MacroGraphs", "macro"],
    ["DelegateSignatureGraphs", "delegate"],
  ];
  const nodeId = (path: string) => str(pkg.byPath.get(path)?.props.NodeGuid) || path;
  const graphObjs: [UObject, string, UObject[]][] = [];
  for (const [prop, kind] of graphLists) {
    for (const ref of arr(p[prop])) {
      const g = pkg.byPath.get(str(ref));
      if (!g) continue;
      const nodes = arr(g.props.Nodes).map(r => pkg.byPath.get(str(r))).filter((n): n is UObject => !!n);
      claimed.add(g);
      for (const n of nodes) claimed.add(n);
      graphObjs.push([g, kind, nodes]);
    }
  }
  const graphs = graphObjs.map(([g, kind, nodeObjs]): Graph => ({
    id: str(g.props.GraphGuid) || g.name,
    name: g.name,
    kind,
    nodes: nodeObjs.map((n): GraphNode => ({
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
      props: ownedProps(pkg, n, NODE_COVERED, claimed),
    })),
    props: ownedProps(pkg, g, ["Nodes", "GraphGuid"], claimed),
  }));

  // Class defaults: the CDO's saved properties (and its default subobjects'), minus engine bookkeeping.
  const cdo = pkg.objects.find(o => o.name.startsWith("Default__") && o.outer === null && o.className === str(p.GeneratedClass));
  const defaults = cdo ? ownedProps(pkg, cdo, ["UberGraphFrame"], claimed) : {};

  return {
    parentClass: short(str(p.ParentClass, "None")),
    interfaces: arr(p.ImplementedInterfaces).map(i => short(str(obj(i).Interface))).sort(),
    variables,
    components,
    graphs,
    defaults,
    props: ownedProps(pkg, bp, BLUEPRINT_COVERED, claimed),
  };
}

/** Asset classes the snapshot understands. Any other class has no `blackboard` or `blueprint`. */
export const isSupported = (s: Snapshot) => !!(s.blackboard || s.blueprint);

export function buildSnapshot(pkg: Package): Snapshot {
  const assetName = pkg.packageName.split("/").pop() ?? "";
  const asset = pkg.objects.find(o => o.outer === null && o.name === assetName)
    ?? pkg.objects.find(o => o.outer === null);
  const snap: Snapshot = {
    asset: { path: pkg.packageName, class: asset?.className ?? "", engine: pkg.engineVersion },
    errors: pkg.objects.filter(o => o.error).map(o => `${o.path}: ${o.error}`),
    warnings: pkg.objects.filter(o => JSON.stringify(o.props).includes('"$unparsed"')).map(o => `${o.path}: some properties not decoded`),
  };
  if (!asset) return snap;
  // Everything else hangs off the asset object; without it there is nothing to diff.
  if (asset.error) throw new Error(`asset object ${asset.path} could not be decoded: ${asset.error}`);
  const claimed = new Set<UObject>();
  if (asset.className === "BlackboardData") snap.blackboard = buildBlackboard(pkg, asset, claimed);
  else if (asset.className.endsWith("Blueprint")) snap.blueprint = buildBlueprint(pkg, asset, claimed);
  else return snap;
  snap.otherObjects = otherObjects(pkg, claimed);
  return snap;
}
