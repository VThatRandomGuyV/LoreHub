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
 *
 * Display fields (`class`, `parentClass`, `type`, ...) use short names. The
 * full object paths and pin types are kept alongside (`classPath`, `pinType`,
 * ...), and the diff compares those, so two classes with the same name in
 * different packages are not taken for one.
 *
 * Identity is validated (identityIssues): an id that occurs twice in one
 * collection cannot be matched, so those entities are left out of the diff.
 * A collection that could not be fully decoded is listed in `incomplete`: what
 * was decoded is still compared, but nothing in it is reported as added or
 * removed, since a missing entity may only have failed to decode.
 */
import type { Package, UObject } from "./uasset/package.ts";
import type { PinType, Props, Value } from "./uasset/props.ts";

export interface Snapshot {
  asset: { path: string; class: string; engine: string };
  blackboard?: { parent: string | null; parentPath?: string | null; keys: BlackboardKey[]; props?: Props };
  blueprint?: {
    parentClass: string;
    parentClassPath?: string;
    interfaces: string[];
    interfacePaths?: string[];
    variables: Variable[];
    components: Component[];
    graphs: Graph[];
    /** Class default values: the CDO's saved properties, i.e. those that differ from the parent class. */
    defaults: Props;
    props?: Props;
  };
  /** Objects that belong to no entity above, by path in the package (e.g. timelines). */
  otherObjects?: Record<string, Props>;
  /**
   * Collections that could not be fully decoded: "variables", "components",
   * "graphs", "interfaces", "keys", or "nodes:<graph id>". No additions or
   * removals are reported in them.
   */
  incomplete?: string[];
  /**
   * What the diff leaves out, so it is partial: objects that could not be
   * decoded, duplicate identities, incomplete collections.
   */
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
  /** Full object paths of baseClass and enumType. */
  baseClassPath?: string | null;
  enumTypePath?: string | null;
  isInstanceSynced: boolean;
  category: string;
  description: string;
  props?: Props;
}

/** A property value the decoder could not read (props.ts): kept as its type, size and hash. */
export type Undecoded = { $unparsed: string; bytes: number; hash: string };

export interface Variable {
  id: string; name: string; type: string; defaultValue: string;
  /** The category (an FText), or the undecoded value when it could not be read: never shown as empty. */
  category: string | Undecoded;
  /** The full pin type (object paths, container, reference and const flags). */
  pinType?: PinType;
  props?: Props;
}
/** `props` are the component template's saved properties (those that differ from the class default). */
export interface Component { id: string; name: string; class: string; classPath?: string; parent: string | null; props?: Props }
export interface Graph { id: string; name: string; kind: string; nodes: GraphNode[]; props?: Props }
export interface GraphNode {
  id: string;
  /** Object path in the package, e.g. "BP_Foo.EventGraph.K2Node_CallFunction_0". */
  path?: string;
  class: string;
  classPath?: string;
  title: string;
  pos: [number, number];
  comment: string;
  enabled: boolean;
  pins: GraphPin[];
  props?: Props;
}
export interface GraphPin {
  /** PinId. Not used for matching: the editor can give a pin a new PinId on save. */
  id?: string;
  name: string;
  direction: "in" | "out";
  type: string;
  pinType?: PinType;
  defaultValue: string;
  /** Linked pins as "<node id>/<pin name>", the form the diff compares. */
  links: string[];
  /** The same links as saved: the linked node's id and the linked pin's PinId. */
  linkedPins?: { node: string; pinId: string }[];
}

// ── helpers ────────────────────────────────────────────────────────────────

const str = (v: Value | undefined, fallback = ""): string => (typeof v === "string" ? v : fallback);
const num = (v: Value | undefined): number => (typeof v === "number" ? v : 0);
const obj = (v: Value | undefined): Record<string, Value> =>
  v && typeof v === "object" && !Array.isArray(v) ? v : {};
const arr = (v: Value | undefined): Value[] => (Array.isArray(v) ? v : []);
/** Last segment of an object path: "/Script/Engine.Actor" → "Actor". */
const shortName = (path: string): string => path.split(/[.:]/).pop() ?? path;
const short = shortName;
const isUnparsed = (v: Value | undefined) => !!v && typeof v === "object" && !Array.isArray(v) && "$unparsed" in v;
/** A list property's elements; null when it is saved but could not be decoded. Unsaved means empty. */
const list = (v: Value | undefined): Value[] | null => (v === undefined ? [] : Array.isArray(v) ? v : null);
/** A saved object reference, or null for "None". */
const refOrNull = (v: Value | undefined): string | null => (v === undefined || str(v, "None") === "None" ? null : str(v));

/**
 * Human-readable type for a variable or pin, e.g. "float", "Actor (object)", "array<int>".
 * `full` keeps object paths ("/Script/Engine.Actor (object)") and the reference and const flags.
 */
export function typeLabel(t: PinType, full = false): string {
  const short = full ? (p: string) => p : shortName;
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
  const label = (() => {
    switch (t.container) {
      case 1: return `array<${inner}>`;
      case 2: return `set<${inner}>`;
      case 3: return `map<${inner}, ${t.value ? base(t.value.category, t.value.subCategory, t.value.subCategoryObject) : "?"}>`;
      default: return inner;
    }
  })();
  return full ? `${t.isConst ? "const " : ""}${label}${t.isReference ? "&" : ""}` : label;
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

/** Records collections that could not be fully decoded. */
type Incomplete = (scope: string) => void;

function buildBlackboard(pkg: Package, asset: UObject, claimed: Set<UObject>, incomplete: Incomplete): Snapshot["blackboard"] {
  claimed.add(asset);
  const raw = list(asset.props.Keys);
  if (raw === null || raw.some(isUnparsed)) incomplete("keys");
  const entries = (raw ?? []).filter(k => !isUnparsed(k)).map(obj);
  const keyTypes = entries.map(k => pkg.byPath.get(str(k.KeyType, "None")));
  for (const t of keyTypes) if (t) claimed.add(t);
  // A key's identity is its key-type subobject. Without one it cannot be matched (never by position).
  if (keyTypes.some(t => !t)) incomplete("keys");
  const keys = entries.flatMap((k, index): BlackboardKey[] => {
    const keyTypeObj = keyTypes[index];
    if (!keyTypeObj) return [];
    const kp = keyTypeObj.props;
    return [{
      id: keyTypeObj.name,
      index,
      keyName: str(k.EntryName),
      keyType: keyTypeObj.className.replace(/^BlackboardKeyType_/, ""),
      baseClass: kp.BaseClass !== undefined ? short(str(kp.BaseClass)) : null,
      enumType: kp.EnumType !== undefined ? short(str(kp.EnumType)) : (kp.EnumName !== undefined ? str(kp.EnumName) : null),
      baseClassPath: kp.BaseClass !== undefined ? refOrNull(kp.BaseClass) : null,
      enumTypePath: kp.EnumType !== undefined ? refOrNull(kp.EnumType) : (kp.EnumName !== undefined ? str(kp.EnumName) : null),
      isInstanceSynced: k.bInstanceSynced === true,
      category: str(k.EntryCategory) === "None" ? "" : str(k.EntryCategory),
      description: str(k.EntryDescription),
      props: {
        ...without(k, ["EntryName", "KeyType", "EntryCategory", "EntryDescription", "bInstanceSynced"]),
        ...ownedProps(pkg, keyTypeObj, ["BaseClass", "EnumType", "EnumName"], claimed),
      },
    }];
  });
  const parent = refOrNull(asset.props.Parent);
  return {
    parent: parent === null ? null : short(parent),
    parentPath: parent,
    keys,
    props: ownedProps(pkg, asset, ["Keys", "Parent", "bHasSynchronizedKeys"], claimed),
  };
}

function buildBlueprint(pkg: Package, bp: UObject, claimed: Set<UObject>, incomplete: Incomplete): Snapshot["blueprint"] {
  const p = bp.props;
  claimed.add(bp);

  const rawVars = list(p.NewVariables);
  if (rawVars === null || rawVars.some(isUnparsed)) incomplete("variables");
  const variables = (rawVars ?? []).filter(v => !isUnparsed(v)).map((raw): Variable => {
    const v = obj(raw);
    const t = obj(v.VarType);
    const pinType = t.category !== undefined ? (t as unknown as PinType) : undefined;
    return {
      id: str(v.VarGuid) || `name:${str(v.VarName)}`,
      name: str(v.VarName),
      type: pinType ? typeLabel(pinType) : "?",
      ...(pinType && { pinType }),
      category: isUnparsed(v.Category) ? (v.Category as Undecoded) : str(v.Category),
      defaultValue: str(v.DefaultValue),
      props: without(v, ["VarName", "VarGuid", "VarType", "Category", "DefaultValue", "FriendlyName"]),
    };
  });

  // Components: SCS nodes, with their component template's properties.
  // Parent is the SCS node whose ChildNodes contain this one.
  const scsRef = refOrNull(p.SimpleConstructionScript);
  const scs = scsRef === null ? undefined : pkg.byPath.get(scsRef);
  if (scsRef !== null && (!scs || scs.error)) incomplete("components");
  const scsNodes = scs ? pkg.objects.filter(o => o.outer === scs && o.className === "SCS_Node") : [];
  // An SCS node that failed to decode has no VariableGuid: its identity is unknown.
  if (scsNodes.some(n => n.error && !str(n.props.VariableGuid))) incomplete("components");
  const templateOf = (n: UObject) => pkg.byPath.get(str(n.props.ComponentTemplate, "None"));
  if (scs) claimed.add(scs);
  for (const n of scsNodes) { claimed.add(n); const t = templateOf(n); if (t) claimed.add(t); }
  const parentOf = new Map<string, string>();
  for (const n of scsNodes) for (const child of arr(n.props.ChildNodes)) parentOf.set(str(child), str(n.props.InternalVariableName));
  const components = scsNodes.map((n): Component => {
    const template = templateOf(n);
    const classPath = str(n.props.ComponentClass, "None");
    return {
      id: str(n.props.VariableGuid) || `name:${str(n.props.InternalVariableName)}`,
      name: str(n.props.InternalVariableName),
      class: short(classPath),
      classPath,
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
    const refs = list(p[prop]);
    if (refs === null) incomplete("graphs");
    for (const ref of refs ?? []) {
      const g = pkg.byPath.get(str(ref));
      // A graph that is missing or failed to decode has no GraphGuid and no node list.
      if (!g || g.error) { incomplete("graphs"); continue; }
      const graphId = str(g.props.GraphGuid) || g.name;
      const nodeRefs = list(g.props.Nodes);
      if (nodeRefs === null) incomplete(`nodes:${graphId}`);
      const nodes: UObject[] = [];
      for (const r of nodeRefs ?? []) {
        const n = pkg.byPath.get(str(r));
        if (!n) { incomplete(`nodes:${graphId}`); continue; }
        // A node whose properties failed to decode has no NodeGuid: its identity is unknown.
        if (n.error && !str(n.props.NodeGuid)) incomplete(`nodes:${graphId}`);
        nodes.push(n);
      }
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
      path: n.path,
      class: n.className,
      classPath: n.classPath,
      title: nodeTitle(n),
      pos: [num(n.props.NodePosX), num(n.props.NodePosY)],
      comment: str(n.props.NodeComment),
      enabled: str(n.props.EnabledState, "ENodeEnabledState::Enabled") !== "ENodeEnabledState::Disabled",
      pins: (n.pins ?? []).map((pin): GraphPin => ({
        id: pin.id,
        name: pin.name,
        direction: pin.direction,
        type: typeLabel(pin.type),
        pinType: pin.type,
        defaultValue: pin.defaultObject !== "None" ? pin.defaultObject : pin.defaultText || pin.defaultValue,
        links: pin.linkedTo.map(l => {
          const target = pkg.byPath.get(l.node)?.pins?.find(x => x.id === l.pinId);
          return `${nodeId(l.node)}/${target ? target.name : l.pinId}`;
        }).sort(),
        linkedPins: pin.linkedTo.map(l => ({ node: nodeId(l.node), pinId: l.pinId })),
      })),
      props: ownedProps(pkg, n, NODE_COVERED, claimed),
    })),
    props: ownedProps(pkg, g, ["Nodes", "GraphGuid"], claimed),
  }));

  // Class defaults: the CDO's saved properties (and its default subobjects'), minus engine bookkeeping.
  const cdo = pkg.objects.find(o => o.name.startsWith("Default__") && o.outer === null && o.className === str(p.GeneratedClass));
  const defaults = cdo ? ownedProps(pkg, cdo, ["UberGraphFrame"], claimed) : {};

  const ifaces = list(p.ImplementedInterfaces);
  if (ifaces === null || ifaces.some(isUnparsed)) incomplete("interfaces");
  const interfacePaths = (ifaces ?? []).filter(i => !isUnparsed(i)).map(i => str(obj(i).Interface)).sort();
  const parentClassPath = str(p.ParentClass, "None");
  return {
    parentClass: short(parentClassPath),
    parentClassPath,
    interfaces: interfacePaths.map(short).sort(),
    interfacePaths,
    variables,
    components,
    graphs,
    defaults,
    props: ownedProps(pkg, bp, BLUEPRINT_COVERED, claimed),
  };
}

/** Asset classes the snapshot understands. Any other class has no `blackboard` or `blueprint`. */
export const isSupported = (s: Snapshot) => !!(s.blackboard || s.blueprint);

/** Ids that occur more than once. */
export function duplicateIds(ids: string[]): Set<string> {
  const seen = new Set<string>(), dup = new Set<string>();
  for (const id of ids) (seen.has(id) ? dup : seen).add(id);
  return dup;
}

/**
 * Identity problems in a snapshot. Every collection the diff matches by id
 * must have unique ids; an id that occurs twice (e.g. two Blackboard keys
 * sharing one key-type subobject) cannot be matched, so the diff leaves those
 * entities out. Also describes the incomplete collections.
 */
export function identityIssues(s: Snapshot): string[] {
  const out: string[] = [];
  const check = (what: string, items: { id: string; name: string }[]) => {
    for (const id of duplicateIds(items.map(i => i.id))) {
      const names = items.filter(i => i.id === id).map(i => i.name);
      out.push(`duplicate ${what} id ${id} (${names.join(", ")}): left out of the diff`);
    }
  };
  if (s.blackboard) check("Blackboard key", s.blackboard.keys.map(k => ({ id: k.id, name: k.keyName })));
  const bp = s.blueprint;
  if (bp) {
    check("variable", bp.variables);
    check("component", bp.components);
    check("graph", bp.graphs);
    for (const g of bp.graphs) {
      check(`node in ${g.name}`, g.nodes.map(n => ({ id: n.id, name: n.title })));
      for (const n of g.nodes) check(`pin on ${n.title} in ${g.name}`, n.pins.map(p => ({ id: `${p.direction}:${p.name}`, name: p.name })));
    }
  }
  for (const scope of s.incomplete ?? []) {
    const graph = scope.startsWith("nodes:") ? bp?.graphs.find(g => g.id === scope.slice("nodes:".length)) : undefined;
    out.push(`${graph ? `nodes of ${graph.name}` : scope}: not fully decoded, so nothing there is reported as added or removed`);
  }
  return out;
}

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
  const scopes = new Set<string>();
  const incomplete: Incomplete = scope => { scopes.add(scope); };
  if (asset.className === "BlackboardData") snap.blackboard = buildBlackboard(pkg, asset, claimed, incomplete);
  else if (asset.className.endsWith("Blueprint")) snap.blueprint = buildBlueprint(pkg, asset, claimed, incomplete);
  else return snap;
  if (scopes.size) snap.incomplete = [...scopes];
  snap.otherObjects = otherObjects(pkg, claimed);
  snap.errors.push(...identityIssues(snap));
  return snap;
}
