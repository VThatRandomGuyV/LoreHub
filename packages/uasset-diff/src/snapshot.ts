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
 * are inlined where they are referenced, with `$class`, except graphs owned by
 * a node (anim state machines, states, transition rules): those are listed as
 * graphs of their own, with `parent`. `$native` is a hash
 * of native data the decoder does not read. `$error` marks an object that
 * could not be decoded; the diff leaves it out instead of guessing.
 *
 * A Widget Blueprint's widgets and animations are lists of objects without ids. They
 * are also given by name (`widgets`), once for the Blueprint and once for the copy in
 * its generated class (`compiledWidgets`), next to the lists as saved.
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
import { PIN_FLAGS } from "./uasset/pins.ts";
import { buildGeneric, type GenericSnapshot } from "./generic.ts";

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
    /** Widget Blueprints: the widgets and animations by name. `props` has them too, as saved. */
    widgets?: WidgetParts;
    /** The same of the copy in the generated class, which the compiler makes. `otherObjects` has it too, as saved. */
    compiledWidgets?: WidgetParts;
  };
  /** Objects that belong to no entity above, by path in the package (e.g. timelines). */
  otherObjects?: Record<string, Props>;
  /**
   * Any other asset class: every export by its full path, with hashes of the data the decoder
   * does not read (generic.ts). Set instead of `blackboard` / `blueprint`, never with them.
   */
  generic?: GenericSnapshot;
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
export interface Graph {
  id: string;
  /** The graph object's name (for a state, the state's name). */
  name: string;
  kind: string;
  nodes: GraphNode[];
  props?: Props;
  /**
   * A graph owned by a node of another graph (a state machine, a state, a transition rule):
   * the ids of that graph and node. Top-level graphs (the Blueprint's own lists) have none.
   */
  parent?: { graph: string; node: string };
  /** Where a nested graph is, for display: e.g. "AnimGraph > Locomotion > Idle". */
  label?: string;
}
export interface GraphNode {
  id: string;
  /** Object path in the package, e.g. "BP_Foo.EventGraph.K2Node_CallFunction_0". */
  path?: string;
  class: string;
  classPath?: string;
  title: string;
  /**
   * The title is built from data the diff reports by itself (a bound graph's name, which a
   * graph rename reports, or the node's links), so a title change is not reported again.
   */
  derivedTitle?: boolean;
  pos: [number, number];
  comment: string;
  enabled: boolean;
  pins: GraphPin[];
  props?: Props;
  /**
   * Display data, never compared (like `pos`): NodeWidth and NodeHeight when saved (comment boxes,
   * resizable nodes), AdvancedPinDisplay ("NoPins", "Shown" or "Hidden") and bCommentBubbleVisible.
   */
  size?: [number, number];
  advancedPinDisplay?: "NoPins" | "Shown" | "Hidden";
  commentBubbleVisible?: boolean;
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
  /** A struct pin split into its members, which are pins of their own: its default is not in use. */
  split?: true;
  /** Display data, never compared: PinFriendlyName when set, and the shown bits of the pin bit field when any is set. */
  friendlyName?: string;
  flags?: PinFlags;
}
export interface PinFlags { hidden: boolean; notConnectable: boolean; advanced: boolean; orphaned: boolean }

/** A Widget Blueprint's widgets and animations, or the compiled copy of them. A part is absent when names can't tell its objects apart. */
export interface WidgetParts {
  /** `props`: the tree's own properties. `unsaved`: the compiled copy was saved without its widgets. */
  tree?: { path: string; widgets: NamedPart[]; props: Props; unsaved?: true };
  animations?: NamedPart[];
}
/** A widget or an animation. The editor keeps its name unique: it is also the name of the Blueprint's variable for it. */
export interface NamedPart {
  name: string;
  /** Object path in the package, never compared. */
  path: string;
  class: string;
  classPath: string;
  /** Widgets: the panel the widget is in, null for the root and for the content of a named slot. */
  parent?: string | null;
  /** Panels: the widgets inside, in display order. */
  children?: string[];
  /** Saved properties. For a widget in a panel, `Slot` is its place there (the panel's slot object). */
  props: Props;
}

/** The bits of a pin's bit field LoreHub shows, or undefined when none of them is set. */
function pinFlags(bits: number): PinFlags | undefined {
  const f: PinFlags = {
    hidden: (bits & PIN_FLAGS.hidden) !== 0, notConnectable: (bits & PIN_FLAGS.notConnectable) !== 0,
    advanced: (bits & PIN_FLAGS.advanced) !== 0, orphaned: (bits & PIN_FLAGS.orphaned) !== 0,
  };
  return f.hidden || f.notConnectable || f.advanced || f.orphaned ? f : undefined;
}

const ADVANCED_PIN_DISPLAY = new Set(["NoPins", "Shown", "Hidden"]);

/** The node's display-only fields (GraphNode.size, advancedPinDisplay, commentBubbleVisible) that were saved. */
function nodeDisplay(p: Props): Pick<GraphNode, "size" | "advancedPinDisplay" | "commentBubbleVisible"> {
  const out: Pick<GraphNode, "size" | "advancedPinDisplay" | "commentBubbleVisible"> = {};
  if (typeof p.NodeWidth === "number" || typeof p.NodeHeight === "number") out.size = [num(p.NodeWidth), num(p.NodeHeight)];
  const adv = str(p.AdvancedPinDisplay).replace(/^ENodeAdvancedPins::/, "");
  if (ADVANCED_PIN_DISPLAY.has(adv)) out.advancedPinDisplay = adv as GraphNode["advancedPinDisplay"];
  if (typeof p.bCommentBubbleVisible === "boolean") out.commentBubbleVisible = p.bCommentBubbleVisible;
  return out;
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

/**
 * Where a derived title (stateMachineTitle) comes from. A state machine, state or conduit is
 * named after its bound graph (BoundGraph / EditorStateMachineGraph). A transition is named
 * after the states its pins link: it also has a BoundGraph (its rule graph), whose name plays
 * no part in its title.
 */
export const TITLE_FROM_GRAPH: ReadonlySet<string> = new Set(["AnimGraphNode_StateMachine", "AnimStateNode", "AnimStateConduitNode"]);
export const TITLE_FROM_LINKS: ReadonlySet<string> = new Set(["AnimStateTransitionNode"]);
const DERIVED_TITLES = new Set([...TITLE_FROM_GRAPH, ...TITLE_FROM_LINKS]);

/** The graph a node owns and is named after (a state's or state machine's graph), if any. */
function boundGraph(pkg: Package, o: UObject): UObject | undefined {
  const ref = o.props.BoundGraph ?? o.props.EditorStateMachineGraph;
  return typeof ref === "string" ? pkg.byPath.get(ref) : undefined;
}

/**
 * Titles of anim state machine nodes, which the editor builds from other data: a state,
 * conduit or state machine is named after its graph; a transition after the states its
 * pins link (DERIVED_TITLES); an alias after its own StateAliasName. Null for other nodes.
 */
function stateMachineTitle(pkg: Package, o: UObject): string | null {
  const named = (prefix: string) => { const g = boundGraph(pkg, o); return g ? `${prefix}${g.name}` : null; };
  switch (o.className) {
    case "AnimGraphNode_StateMachine": return named("State machine ");
    case "AnimStateNode":              return named("State ");
    case "AnimStateConduitNode":       return named("Conduit ");
    case "AnimStateEntryNode":         return "Entry";
    case "AnimStateAliasNode":         return `Alias ${str(o.props.StateAliasName)}`;
    case "AnimStateTransitionNode": {
      const end = (direction: "in" | "out") => {
        const links = o.pins?.find(p => p.direction === direction)?.linkedTo ?? [];
        const n = links.length === 1 ? pkg.byPath.get(links[0].node) : undefined;
        return n ? (boundGraph(pkg, n)?.name ?? (str(n.props.StateAliasName) || n.name)) : "?";
      };
      return `Transition ${end("in")} to ${end("out")}`;
    }
  }
  return null;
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
  "VariableReference", "FunctionReference", "StructType", "TargetType", "MacroGraphReference", "StateAliasName",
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

/**
 * Anim Blueprint extensions (UAnimBlueprintExtension_*, module AnimGraph). They hold
 * per-system data the anim Blueprint compiler writes, e.g. the property access library
 * (AnimBlueprintExtension_PropertyAccess.cpp: `Args(Subsystem.Library, InClass)`).
 */
const isAnimExtension = (o: UObject) => o.classPath.startsWith("/Script/AnimGraph.AnimBlueprintExtension");

/**
 * Compiler output: regenerated from the Blueprint on every compile, so diffing it only
 * repeats the source diff. A struct defined inside a generated class is the compiler's too
 * (e.g. the anim compiler's AnimBlueprintGeneratedConstantData / MutableData); user
 * structs are separate UserDefinedStruct assets.
 */
const isCompiled = (o: UObject): boolean =>
  /(GeneratedClass|Function|DelegateBinding)$/.test(o.className) || o.className === "SimpleConstructionScript"
  || isAnimExtension(o) || (o.className === "ScriptStruct" && !!o.outer && isCompiled(o.outer));

/** The user's own settings of an optional pin (FOptionalPinFromProperty), with their defaults (K2Node.h). */
const OPTIONAL_PIN_SETTINGS: Record<string, boolean> = {
  bShowPin: false, bIsOverrideEnabled: true, bIsSetValuePinVisible: true, bIsOverridePinVisible: true,
};

/**
 * A list keyed by the name each entry saves instead of by position. Keys are written
 * "[Name]", which the diff treats like array elements (added / removed). A list that
 * can't be keyed (a name missing or repeated, an undecoded entry) is kept as it is.
 */
function keyByName(v: Value, name: string, value: (entry: Record<string, Value>) => Value): Value {
  if (!Array.isArray(v)) return v;
  const names = v.map(e => str(obj(e)[name]));
  if (names.some(n => !n) || new Set(names).size !== names.length || v.some(isUnparsed)) return v;
  return Object.fromEntries(v.map((e, i) => [`[${names[i]}]`, value(obj(e))]));
}

/**
 * ShowPinForProperties (anim graph nodes, Make/Break struct nodes) by property name. The
 * editor rebuilds this list from the struct's properties
 * (FOptionalPinManager::RebuildPropertyList, K2Node.cpp): only the settings above carry
 * over, by PropertyName; the friendly name, tooltip, category and the other flags are
 * regenerated from the struct, so they are not the user's and are left out.
 */
const keyOptionalPins = (v: Value): Value => keyByName(v, "PropertyName", entry =>
  Object.fromEntries(Object.entries(OPTIONAL_PIN_SETTINGS).map(([k, d]) => [k, entry[k] ?? d])));

/** Graph kinds of graphs nested in nodes, by graph class (anim state machines). */
const NESTED_KIND: Record<string, string> = {
  AnimationStateMachineGraph: "state_machine",
  AnimationStateGraph: "state",
  AnimationTransitionGraph: "transition",
  AnimationConduitGraph: "conduit",
};

const without = (p: Props, keys: Iterable<string>): Props => {
  const drop = new Set(keys);
  return Object.fromEntries(Object.entries(p).filter(([k]) => !drop.has(k)));
};

/**
 * An object's saved properties minus `skip`, with the subobjects it owns
 * inlined where a property references them (the rest go under `$subobjects`).
 * Other references to its own descendants are made relative, so renaming the
 * owner does not change them. Marks every object it uses in `claimed`. A reference
 * listed in `refs` (object path → value) is replaced by that value: references to graphs
 * the snapshot lists on their own become "graph:<id>", which a rename does not change.
 */
function ownedProps(pkg: Package, o: UObject, skip: Iterable<string>, claimed: Set<UObject>, refs?: Map<string, string>): Props {
  claimed.add(o);
  const children = new Map(pkg.objects.filter(c => c.outer === o && !claimed.has(c)).map(c => [c.path, c]));
  const prefix = `${o.path}.`;
  const inline = (c: UObject): Props => ({ $class: c.className, ...ownedProps(pkg, c, [], claimed, refs) });
  const rewrite = (v: Value): Value => {
    if (typeof v === "string") {
      const ref = refs?.get(v);
      if (ref !== undefined) return ref;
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

/**
 * Objects no entity claimed (outermost first, with their subobjects inlined), skipping
 * compiler output, which is added to `excluded`.
 */
function otherObjects(pkg: Package, claimed: Set<UObject>, excluded: Set<UObject>): Record<string, Props> | undefined {
  const depth = (o: UObject) => { let d = 0; for (let x = o.outer; x; x = x.outer) d++; return d; };
  const out: Record<string, Props> = {};
  for (const o of [...pkg.objects].sort((a, b) => depth(a) - depth(b))) {
    if (claimed.has(o)) continue;
    if (isCompiled(o)) { excluded.add(o); continue; }
    out[o.path] = { $class: o.className, ...ownedProps(pkg, o, [], claimed) };
  }
  return Object.keys(out).length ? out : undefined;
}

// ── Widget Blueprints ──────────────────────────────────────────────────────

/** The objects a saved list refers to, when each is `outer`'s own and listed once; null when the list can't be read so. */
function ownListed(pkg: Package, v: Value | undefined, outer: UObject): UObject[] | null {
  const found = list(v)?.map(r => pkg.byPath.get(str(r))) ?? [undefined];
  return found.every(o => o !== undefined && o.outer === outer && !o.error) && new Set(found).size === found.length ? (found as UObject[]) : null;
}

/**
 * The widgets of a tree by name. Null unless the data proves which widget is which and where it
 * is: `AllWidgets` lists exactly the tree's own objects, and every panel's slots, the widgets in
 * them and their references back agree. The diff then compares the lists as saved.
 *
 * `AllWidgets` itself says nothing more: the editor empties it on load and fills it from the tree
 * on save (UWidgetTree::PostLoad, PreSave), in the order of the tree.
 */
function widgetTree(pkg: Package, owner: UObject): WidgetParts["tree"] | null {
  const tree = pkg.byPath.get(str(owner.props.WidgetTree));
  if (!tree || tree.outer !== owner || tree.error) return null;
  const listed = list(tree.props.AllWidgets) ?? [];
  const unsaved = listed.length > 0 && listed.every(r => r === "None");
  const widgets = unsaved ? [] : ownListed(pkg, tree.props.AllWidgets, tree);
  if (!widgets || pkg.objects.filter(o => o.outer === tree).length !== widgets.length) return null;

  const names = new Map(widgets.map(w => [w.path, w.name]));
  const inside = new Map<UObject, string[]>();
  const place = new Map<UObject, { panel: UObject; slot: UObject }>();
  for (const panel of widgets) {
    // A panel's `Slots` are objects of its own. A user widget may have a variable of that name.
    if (!isUnparsed(panel.props.Slots) && !arr(panel.props.Slots).some(r => str(r).startsWith(`${panel.path}.`))) continue;
    const slots = ownListed(pkg, panel.props.Slots, panel);
    if (!slots) return null;
    const children: string[] = [];
    for (const slot of slots) {
      const w = pkg.byPath.get(str(slot.props.Content));
      if (!w || !names.has(w.path) || place.has(w) || slot.props.Parent !== panel.path || w.props.Slot !== slot.path) return null;
      place.set(w, { panel, slot });
      children.push(w.name);
    }
    inside.set(panel, children);
  }
  const claimed = new Set([...place.values()].map(p => p.slot));
  const props = (o: UObject, skip: string[]) => ownedProps(pkg, o, skip, claimed, names);
  return {
    path: tree.path,
    widgets: widgets.map((w): NamedPart => {
      const at = place.get(w), children = inside.get(w);
      return {
        name: w.name, path: w.path, class: w.className, classPath: w.classPath,
        parent: at ? at.panel.name : null,
        ...(children && { children }),
        props: { ...props(w, [...(children ? ["Slots"] : []), ...(at ? ["Slot"] : [])]), ...(at && { Slot: { $class: at.slot.className, ...props(at.slot, ["Parent", "Content"]) } }) },
      };
    }),
    props: props(tree, ["AllWidgets"]),
    ...(unsaved && { unsaved: true as const }),
  };
}

/**
 * The animations `owner` lists, by name without `suffix`; null when one is not its own object or
 * the names don't tell them apart. An object without the suffix ("WidgetAnimation_609") has its
 * name only as its label.
 */
function widgetAnimations(pkg: Package, owner: UObject, suffix: string): NamedPart[] | null {
  const animations = ownListed(pkg, owner.props.Animations, owner);
  const names = (animations ?? []).map(o => (o.name.endsWith(suffix) ? o.name.slice(0, o.name.length - suffix.length) : str(o.props.DisplayLabel)));
  if (!animations || names.includes("") || new Set(names).size !== names.length) return null;
  const claimed = new Set<UObject>();
  return animations.map((o, i) => ({
    name: names[i]!, path: o.path, class: o.className, classPath: o.classPath,
    props: ownedProps(pkg, o, [], claimed),
  }));
}

/**
 * The widgets and animations of a Widget Blueprint (or, with `owner` its generated class, their
 * compiled copy: the compiler duplicates the tree, and each animation, mostly as "<name>_INST").
 */
function widgetParts(pkg: Package, owner: UObject | undefined, suffix = ""): WidgetParts | undefined {
  if (!owner || pkg.byPath.get(str(owner.props.WidgetTree))?.className !== "WidgetTree") return undefined;
  const tree = widgetTree(pkg, owner), animations = widgetAnimations(pkg, owner, suffix);
  return { ...(tree && { tree }), ...(animations && { animations }) };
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

function buildBlueprint(pkg: Package, bp: UObject, claimed: Set<UObject>, incomplete: Incomplete, excluded: Set<UObject>): Snapshot["blueprint"] {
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
  const graphId = (g: UObject) => str(g.props.GraphGuid) || g.name;
  const childrenOf = new Map<UObject, UObject[]>();
  for (const o of pkg.objects) {
    if (!o.outer) continue;
    const siblings = childrenOf.get(o.outer);
    if (siblings) siblings.push(o); else childrenOf.set(o.outer, [o]);
  }
  interface Collected { g: UObject; kind: string; nodes: UObject[]; parent?: { graph: UObject; node: UObject } }
  const graphObjs: Collected[] = [];
  /** A graph and, after it, the graphs its nodes own (states, transition rules, ...), depth first. */
  const collect = (g: UObject, kind: string, parent?: Collected["parent"]) => {
    const id = graphId(g);
    const nodeRefs = list(g.props.Nodes);
    if (nodeRefs === null) incomplete(`nodes:${id}`);
    const nodes: UObject[] = [];
    for (const r of nodeRefs ?? []) {
      const n = pkg.byPath.get(str(r));
      if (!n) { incomplete(`nodes:${id}`); continue; }
      // A node whose properties failed to decode has no NodeGuid: its identity is unknown.
      if (n.error && !str(n.props.NodeGuid)) incomplete(`nodes:${id}`);
      nodes.push(n);
    }
    claimed.add(g);
    for (const n of nodes) claimed.add(n);
    graphObjs.push({ g, kind, nodes, ...(parent && { parent }) });
    // A graph whose outer is one of these nodes is that node's own graph. It is listed as a
    // graph, not inlined into the node's properties, so its nodes, pins and links are
    // matched and compared like any graph's.
    for (const n of nodes) {
      for (const sub of childrenOf.get(n) ?? []) {
        if (!sub.className.endsWith("Graph") || claimed.has(sub)) continue;
        if (sub.error) { incomplete("graphs"); continue; }
        if (!str(sub.props.GraphGuid)) continue; // not an EdGraph (no GraphGuid): left to the node's properties
        collect(sub, NESTED_KIND[sub.className] ?? "subgraph", { graph: g, node: n });
      }
    }
  };
  for (const [prop, kind] of graphLists) {
    const refs = list(p[prop]);
    if (refs === null) incomplete("graphs");
    for (const ref of refs ?? []) {
      const g = pkg.byPath.get(str(ref));
      // A graph that is missing or failed to decode has no GraphGuid and no node list.
      if (!g || g.error) { incomplete("graphs"); continue; }
      collect(g, kind);
    }
  }
  // References to listed nested graphs (a state's BoundGraph, a graph's SubGraphs) by id.
  const graphRefs = new Map(graphObjs.filter(c => c.parent).map(c => [c.g.path, `graph:${graphId(c.g)}`]));
  const titles = new Map(graphObjs.flatMap(c => c.nodes).map(n => {
    const derived = stateMachineTitle(pkg, n);
    return [n, { title: derived ?? nodeTitle(n), derived: DERIVED_TITLES.has(n.className) }];
  }));
  const labels = new Map<UObject, string>();
  for (const c of graphObjs) {
    // A transition's rule graph has an internal name: it is shown as its transition.
    const own = c.parent && c.kind === "transition" ? titles.get(c.parent.node)!.title : c.g.name;
    labels.set(c.g, c.parent ? `${labels.get(c.parent.graph) ?? c.parent.graph.name} > ${own}` : c.g.name);
  }
  const nodeProps = (n: UObject): Props => {
    const props = ownedProps(pkg, n, NODE_COVERED, claimed, graphRefs);
    if (props.ShowPinForProperties !== undefined) props.ShowPinForProperties = keyOptionalPins(props.ShowPinForProperties);
    return props;
  };
  const graphs = graphObjs.map(({ g, kind, nodes: nodeObjs, parent }): Graph => ({
    id: graphId(g),
    name: g.name,
    kind,
    ...(parent && {
      parent: { graph: graphId(parent.graph), node: str(parent.node.props.NodeGuid) || parent.node.path },
      label: labels.get(g)!,
    }),
    nodes: nodeObjs.map((n): GraphNode => ({
      id: str(n.props.NodeGuid) || n.path,
      path: n.path,
      class: n.className,
      classPath: n.classPath,
      title: titles.get(n)!.title,
      ...(titles.get(n)!.derived && { derivedTitle: true }),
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
        ...(pin.split && { split: true as const }),
        ...(pin.friendlyName && { friendlyName: pin.friendlyName }),
        ...(pinFlags(pin.flags) && { flags: pinFlags(pin.flags) }),
      })),
      props: nodeProps(n),
      ...nodeDisplay(n.props),
    })),
    props: ownedProps(pkg, g, ["Nodes", "GraphGuid"], claimed, graphRefs),
  }));

  // Class defaults: the CDO's saved properties (and its default subobjects'), minus engine bookkeeping.
  const cdo = pkg.objects.find(o => o.name.startsWith("Default__") && o.outer === null && o.className === str(p.GeneratedClass));
  const defaults = cdo ? ownedProps(pkg, cdo, ["UberGraphFrame"], claimed) : {};

  const ifaces = list(p.ImplementedInterfaces);
  if (ifaces === null || ifaces.some(isUnparsed)) incomplete("interfaces");
  const interfacePaths = (ifaces ?? []).filter(i => !isUnparsed(i)).map(i => str(obj(i).Interface)).sort();
  const parentClassPath = str(p.ParentClass, "None");
  const widgets = widgetParts(pkg, bp);
  const compiledWidgets = widgets && widgetParts(pkg, pkg.byPath.get(str(p.GeneratedClass)), "_INST");
  return {
    parentClass: short(parentClassPath),
    parentClassPath,
    interfaces: interfacePaths.map(short).sort(),
    interfacePaths,
    variables,
    components,
    graphs,
    defaults,
    props: blueprintProps(pkg, bp, claimed, excluded),
    ...(widgets && { widgets }),
    ...(compiledWidgets && { compiledWidgets }),
  };
}

/**
 * The Blueprint object's own properties. Anim Blueprint extensions are compiler output
 * (isAnimExtension): they are neither inlined nor listed in `Extensions`. A Widget
 * Blueprint's ids of its widgets and animations are keyed by name.
 */
function blueprintProps(pkg: Package, bp: UObject, claimed: Set<UObject>, excluded: Set<UObject>): Props {
  const extensions = pkg.objects.filter(o => o.outer === bp && isAnimExtension(o) && !claimed.has(o));
  for (const e of extensions) { claimed.add(e); excluded.add(e); }
  const props = ownedProps(pkg, bp, BLUEPRINT_COVERED, claimed);
  // Claimed, so not inlined: their references are now relative names.
  const names = new Set(extensions.map(e => e.name));
  if (Array.isArray(props.Extensions)) {
    const kept = props.Extensions.filter(r => !(typeof r === "string" && names.has(r)));
    if (kept.length) props.Extensions = kept; else delete props.Extensions;
  }
  if (props.WidgetVariableNameToGuidMap !== undefined) {
    props.WidgetVariableNameToGuidMap = keyByName(props.WidgetVariableNameToGuidMap, "key", entry => entry.value ?? null);
  }
  return props;
}

/** Whether the snapshot can be diffed: a dedicated snapshot (Blackboard, Blueprint) or the generic one. */
export const isSupported = (s: Snapshot) => !!(s.blackboard || s.blueprint || s.generic);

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
  return identityIssueList(s).map(i => i.text);
}

/**
 * identityIssues with each issue's limitation code (core LimitationCode): a duplicate id is
 * duplicate_identity; a collection not fully decoded is undecoded_properties.
 */
export function identityIssueList(s: Snapshot): { code: "duplicate_identity" | "undecoded_properties"; text: string }[] {
  const out: { code: "duplicate_identity" | "undecoded_properties"; text: string }[] = [];
  const check = (what: string, items: { id: string; name: string }[]) => {
    for (const id of duplicateIds(items.map(i => i.id))) {
      const names = items.filter(i => i.id === id).map(i => i.name);
      out.push({ code: "duplicate_identity", text: `duplicate ${what} id ${id} (${names.join(", ")}): left out of the diff` });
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
    out.push({ code: "undecoded_properties", text: `${graph ? `nodes of ${graph.name}` : scope}: not fully decoded, so nothing there is reported as added or removed` });
  }
  return out;
}

export function buildSnapshot(pkg: Package): Snapshot {
  const assetName = pkg.packageName.split("/").pop() ?? "";
  const asset = pkg.objects.find(o => o.outer === null && o.name === assetName)
    ?? pkg.objects.find(o => o.outer === null);
  const undecoded = (keep: (o: UObject) => boolean) =>
    pkg.objects.filter(o => keep(o) && JSON.stringify(o.props).includes('"$unparsed"')).map(o => `${o.path}: some properties not decoded`);
  const snap: Snapshot = {
    asset: { path: pkg.packageName, class: asset?.className ?? "", engine: pkg.engineVersion },
    errors: pkg.objects.filter(o => o.error).map(o => `${o.path}: ${o.error}`),
    warnings: undecoded(() => true),
  };
  const dedicated = asset && (asset.className === "BlackboardData" || asset.className.endsWith("Blueprint"));
  if (!dedicated) {
    // Generic comparison (generic.ts): its own rules for what is left out and why.
    snap.generic = buildGeneric(pkg, asset);
    return snap;
  }
  // Everything else hangs off the asset object; without it there is nothing to diff.
  if (asset.error) throw new Error(`asset object ${asset.path} could not be decoded: ${asset.error}`);
  const claimed = new Set<UObject>();
  // Objects deliberately left out of the comparison (compiler output), none of them compared.
  const excluded = new Set<UObject>();
  const scopes = new Set<string>();
  const incomplete: Incomplete = scope => { scopes.add(scope); };
  if (asset.className === "BlackboardData") snap.blackboard = buildBlackboard(pkg, asset, claimed, incomplete);
  else snap.blueprint = buildBlueprint(pkg, asset, claimed, incomplete, excluded);
  if (scopes.size) snap.incomplete = [...scopes];
  snap.otherObjects = otherObjects(pkg, claimed, excluded);
  // What the decoder could not read in an object left out of the comparison is not a warning.
  // Only objects actually left out: a compared object (a graph node, whatever its class name)
  // keeps its warning.
  snap.warnings = undecoded(o => !excluded.has(o));
  snap.errors.push(...identityIssues(snap));
  return snap;
}
