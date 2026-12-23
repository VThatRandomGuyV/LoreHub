/**
 * Diff two snapshots into typed change events (events.ts). Text is a separate
 * layer (format.ts); `diffSnapshots` attaches it for callers that want both.
 *
 * Entities are matched by `id` (a GUID, or the Blackboard key-type
 * subobject), never by name or position, so a rename is reported as a rename
 * and an unrelated entity in the same place is not. Only unmatched entities
 * are reported as added or removed.
 *
 * What the diff will not do on incomplete information:
 * - An id that occurs twice on either side is left out of matching entirely
 *   (the snapshot reports it; see identityIssues).
 * - In a collection the snapshot marks `incomplete`, nothing is reported as
 *   added or removed, since a missing entity may only have failed to decode.
 * - A node that failed to decode is not compared, and links are reported only
 *   between nodes matched and decoded on both sides. The links into an input that
 *   exists on both sides are the exception: that input's change is reported whatever
 *   node its value comes from.
 *
 * After the named fields, every matched entity's remaining saved properties
 * (`props`) are compared too, so a change nobody wrote a rule for is still
 * reported, as a "property" change, instead of being missed.
 */
import type { PinType, Props, Value } from "./uasset/props.ts";
import { TITLE_FROM_GRAPH, TITLE_FROM_LINKS, TITLE_PROPS, duplicateIds, typeLabel, type BlackboardKey, type Graph, type GraphNode, type GraphPin, type NamedPart, type Snapshot, type Variable, type WidgetParts } from "./snapshot.ts";
import { MAX_PIN_SOURCES, type Change, type ChangeEvent, type Endpoint, type FieldEvent, type GraphRef, type Owner, type PinSource, type PinSources, type PropertyEvent } from "./events.ts";
import { describe } from "./format.ts";

export type { Change, ChangeEvent, Endpoint, GraphRef, Kind, Op, Owner } from "./events.ts";

interface Matched<T> { pairs: [T, T][]; removed: T[]; added: T[] }

/** Pair by id. Ids that are not unique on either side cannot be paired, so those items are left out. */
function match<T>(before: T[], after: T[], id: (x: T) => string): Matched<T> {
  const dup = new Set([...duplicateIds(before.map(id)), ...duplicateIds(after.map(id))]);
  const byId = new Map(after.filter(x => !dup.has(id(x))).map(x => [id(x), x]));
  const pairs: [T, T][] = [];
  const removed: T[] = [];
  for (const a of before) {
    if (dup.has(id(a))) continue;
    const b = byId.get(id(a));
    if (b) pairs.push([a, b]); else removed.push(a);
  }
  const paired = new Set(pairs.map(([, b]) => b));
  return { pairs, removed, added: after.filter(b => !dup.has(id(b)) && !paired.has(b)) };
}

/** In an incomplete collection, unmatched items are unknown, not added or removed. */
const unlessIncomplete = <T>(m: Matched<T>, incomplete: boolean): Matched<T> => (incomplete ? { ...m, removed: [], added: [] } : m);

type Who = Omit<FieldEvent, "op" | "field" | "before" | "after">;

function field(out: ChangeEvent[], who: Who, name: string, a: unknown, b: unknown): void {
  if (a !== b) out.push({ op: "changed", ...who, field: name, before: a, after: b });
}

/** Full references when both sides have them (a snapshot built from a file always does), else the display labels. */
function refs<T>(labelA: T, labelB: T, fullA: T | undefined, fullB: T | undefined): [T, T] {
  return fullA !== undefined && fullB !== undefined ? [fullA, fullB] : [labelA, labelB];
}

/** A type change, compared on the full pin type when both sides have it. Null when unchanged. */
function typeChange(labelA: string, labelB: string, a?: PinType, b?: PinType): [string, string] | null {
  if (a && b) {
    if (same(a as unknown as Value, b as unknown as Value)) return null;
    const fa = typeLabel(a, true), fb = typeLabel(b, true);
    return fa !== fb ? [fa, fb] : [JSON.stringify(a), JSON.stringify(b)];
  }
  return labelA === labelB ? null : [labelA, labelB];
}

// ── Properties (the catch-all) ─────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, Value> => !!v && typeof v === "object" && !Array.isArray(v);
const isUnparsed = (v: unknown) => isObj(v) && "$unparsed" in v;
/** An object the decoder failed on: left out of the diff (the result's status says it is partial). */
const failed = (v: unknown) => isObj(v) && "$error" in v;

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(k => k in b && same(a[k], b[k]));
  }
  return false;
}

type VariableOrigin = NonNullable<PropertyEvent["variable"]>;

interface PropScope {
  kind: "default" | "property";
  owner?: Owner;
  graph?: GraphRef;
  /**
   * Generic comparison: the class default is not known, so a property saved on one side only is
   * reported with its other side unknown (PropertyEvent.unsaved), never inferred, not even a bool.
   */
  unknownUnsaved?: boolean;
}

/** A large array the generic comparison keeps as its length and hash (generic.ts). */
const isLargeArray = (v: unknown) => isObj(v) && typeof v.$array === "number" && typeof v.hash === "string";

/** One top-level property to compare: its name (the after-name), both sides' values and, for class defaults, its variable origin. */
interface TopLevel { name: string; before: Value | undefined; after: Value | undefined; variable?: VariableOrigin }

/** Compare two property trees, property by property in name order. */
export function diffProps(out: ChangeEvent[], scope: PropScope, a: Props | undefined, b: Props | undefined): void {
  const x = a ?? {}, y = b ?? {};
  if (failed(x) || failed(y)) return; // an object that failed to decode is left out, not compared
  const names = [...new Set([...Object.keys(x), ...Object.keys(y)])].sort();
  diffEntries(out, scope, names.map(name => ({ name, before: x[name], after: y[name] })));
}

/**
 * Compare top-level properties. A property saved on one side only was not saved on the
 * other because it equalled the inherited value; for a bool that value is still known
 * (it's the opposite one), except where the property may not have existed on that side
 * (variable origin "unknown"), when the unsaved side is left out. Array elements that
 * exist on one side only were added or removed. The default of a variable added or
 * removed in this change is itself added or removed: there was no inherited value.
 */
function diffEntries(out: ChangeEvent[], scope: PropScope, entries: TopLevel[]): void {
  const base = { kind: scope.kind, ...(scope.owner && { owner: scope.owner }), ...(scope.graph && { graph: scope.graph }) };
  const emit = (op: PropertyEvent["op"], name: string, rest: Partial<PropertyEvent>) => out.push({ op, ...base, name, ...rest } as PropertyEvent);

  const walk = (path: string, x: Value | undefined, y: Value | undefined, inArray: boolean, variable: VariableOrigin | undefined, top: boolean): void => {
    if (same(x, y) || failed(x) || failed(y)) return;
    const origin = variable ? { variable } : {};
    if (path === "$native" || path.endsWith(".$native")) {
      emit("changed", path, { before: x, after: y, ...origin });
      return;
    }
    // Lifecycle wording only for the variable's own default, never for an element or member inside it.
    if (top && x === undefined && variable === "added") {
      emit("added", path, { after: y, ...origin });
      return;
    }
    if (top && y === undefined && variable === "removed") {
      emit("removed", path, { before: x, ...origin });
      return;
    }
    if (x === undefined || y === undefined) {
      if (inArray) {
        if (x === undefined) emit("added", path, { after: y, ...origin });
        else emit("removed", path, { before: x, ...origin });
        return;
      }
      if (scope.unknownUnsaved) {
        if (x === undefined) emit("changed", path, { after: y, inherited: "before", unsaved: "unknown" });
        else emit("changed", path, { before: x, inherited: "after", unsaved: "unknown" });
        return;
      }
      // A saved bool differs from the value it was compared with, so the unsaved side is its
      // opposite, unless the property may not have existed there at all.
      const infer = variable !== "unknown";
      if (x === undefined) {
        if (typeof y === "boolean" && infer) emit("changed", path, { before: !y, after: y, inherited: "before", ...origin });
        else emit("changed", path, { after: y, inherited: "before", ...origin });
      } else {
        if (typeof x === "boolean" && infer) emit("changed", path, { before: x, after: !x, inherited: "after", ...origin });
        else emit("changed", path, { before: x, inherited: "after", ...origin });
      }
      return;
    }
    if (isUnparsed(x) || isUnparsed(y)) {
      emit("changed", path, { before: x, after: y, ...origin });
      return;
    }
    if (isLargeArray(x) || isLargeArray(y)) {
      // Compared as a whole. An ordinary array on the other side (under the size limit) is
      // summarized the same way, so no event carries a large value.
      const whole = (v: Value): Value => (Array.isArray(v) ? { $array: v.length } : v);
      emit("changed", path, { before: whole(x), after: whole(y) });
      return;
    }
    if (isObj(x) && isObj(y)) {
      // "[Name]" keys are a list keyed by name (snapshot keyOptionalPins): its entries are
      // added and removed like array elements.
      for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
        const keyed = k.startsWith("[");
        walk(keyed ? `${path}${k}` : `${path}.${k}`, x[k], y[k], keyed, variable, false);
      }
      return;
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      for (let i = 0; i < Math.max(x.length, y.length); i++) walk(`${path}[${i}]`, x[i], y[i], true, variable, false);
      return;
    }
    emit("changed", path, { before: x, after: y, ...origin });
  };
  for (const e of entries) walk(e.name, e.before, e.after, false, e.variable, true);
}

/**
 * Class defaults as top-level entries. The CDO saves a variable's default under the
 * variable's name, so a variable's default is found by name on each side but matched
 * across sides by the variable's GUID: a rename, a swap of two names, a rename onto a
 * name another variable just gave up, and a variable deleted and recreated under the same
 * name each compare the right values. A name that is not unique among the variables on
 * its side cannot be attributed, and neither can a property while the variables are not
 * fully decoded: those are compared by name with origin "unknown". Properties that are no
 * variable's are parent class properties, compared by name.
 */
function defaultEntries(
  a: NonNullable<Snapshot["blueprint"]>, b: NonNullable<Snapshot["blueprint"]>,
  vars: Matched<Variable>, variablesIncomplete: boolean,
): TopLevel[] {
  const counts = (vs: Variable[]) => {
    const m = new Map<string, number>();
    for (const v of vs) m.set(v.name, (m.get(v.name) ?? 0) + 1);
    return m;
  };
  const namesA = counts(a.variables), namesB = counts(b.variables);
  const usedA = new Set<string>(), usedB = new Set<string>();
  const take = (defaults: Props, used: Set<string>, name: string) => {
    used.add(name);
    return defaults[name];
  };
  const entries: TopLevel[] = [];
  for (const [x, y] of vars.pairs) {
    if (namesA.get(x.name) !== 1 || namesB.get(y.name) !== 1) continue;
    entries.push({ name: y.name, before: take(a.defaults, usedA, x.name), after: take(b.defaults, usedB, y.name), variable: "own" });
  }
  for (const x of vars.removed) {
    if (namesA.get(x.name) === 1) entries.push({ name: x.name, before: take(a.defaults, usedA, x.name), after: undefined, variable: "removed" });
  }
  for (const y of vars.added) {
    if (namesB.get(y.name) === 1) entries.push({ name: y.name, before: undefined, after: take(b.defaults, usedB, y.name), variable: "added" });
  }
  const rest = new Set([...Object.keys(a.defaults).filter(k => !usedA.has(k)), ...Object.keys(b.defaults).filter(k => !usedB.has(k))]);
  for (const name of rest) {
    const maybeVariable = variablesIncomplete || namesA.has(name) || namesB.has(name);
    entries.push({
      name,
      // A side's value already attributed to another variable is not this property's.
      before: usedA.has(name) ? undefined : a.defaults[name],
      after: usedB.has(name) ? undefined : b.defaults[name],
      ...(maybeVariable && { variable: "unknown" as const }),
    });
  }
  // Name order, as for other properties; a removed and a recreated variable of one name keep removed first.
  return entries.sort((p, q) => (p.name < q.name ? -1 : p.name > q.name ? 1 : 0));
}

// ── Blackboard ─────────────────────────────────────────────────────────────

function diffBlackboard(a: NonNullable<Snapshot["blackboard"]>, b: NonNullable<Snapshot["blackboard"]>, out: ChangeEvent[], incomplete: (scope: string) => boolean): void {
  field(out, { kind: "blackboard", name: "Blackboard" }, "parent", ...refs(a.parent, b.parent, a.parentPath, b.parentPath));
  // Matched by key-type subobject only. A renamed key keeps its subobject; a key
  // deleted and re-added in the same slot gets a new one, so it is not a rename.
  const m = unlessIncomplete(match<BlackboardKey>(a.keys, b.keys, k => k.id), incomplete("keys"));
  const entity = (k: BlackboardKey) => ({ kind: "key" as const, id: k.id, name: k.keyName, type: k.keyType });
  for (const k of m.removed) out.push({ op: "removed", ...entity(k) });
  for (const k of m.added) out.push({ op: "added", ...entity(k) });
  for (const [x, y] of m.pairs) {
    const who = entity(y);
    if (x.keyName !== y.keyName) out.push({ op: "renamed", ...who, before: x.keyName, after: y.keyName });
    field(out, who, "type", x.keyType, y.keyType);
    field(out, who, "base class", ...refs(x.baseClass, y.baseClass, x.baseClassPath, y.baseClassPath));
    field(out, who, "enum", ...refs(x.enumType, y.enumType, x.enumTypePath, y.enumTypePath));
    field(out, who, "instance synced", x.isInstanceSynced, y.isInstanceSynced);
    field(out, who, "category", x.category, y.category);
    field(out, who, "description", x.description, y.description);
    diffProps(out, { kind: "property", owner: { kind: "key", id: y.id, name: y.keyName } }, x.props, y.props);
  }
  diffProps(out, { kind: "property", owner: { kind: "blackboard", name: "Blackboard" } }, a.props, b.props);
}

// ── Blueprint ──────────────────────────────────────────────────────────────

/** Node label for messages; adds the position when a title is not unique in its graph. */
function labeler(g: Graph): (n: GraphNode) => string {
  const counts = new Map<string, number>();
  for (const n of g.nodes) counts.set(n.title, (counts.get(n.title) ?? 0) + 1);
  return n => ((counts.get(n.title) ?? 0) > 1 ? `${n.title} [${n.pos[0]},${n.pos[1]}]` : n.title);
}

/** Every link in a graph, keyed by "<out node>/<pin> -> <in node>/<pin>" (output side only, so each link once). */
function links(g: Graph): Set<string> {
  const s = new Set<string>();
  for (const n of g.nodes) for (const p of n.pins) {
    if (p.direction !== "out") continue;
    for (const target of p.links) s.add(`${n.id}/${p.name} -> ${target}`);
  }
  return s;
}

const countLinks = (n: GraphNode) => n.pins.reduce((sum, p) => sum + p.links.length, 0);

/** Exec pins pass control and transition pins join states: neither has a value. */
const hasValue = (p: GraphPin) => !/^(exec|transition)$/i.test(p.type);

/** The pin's default, as far as it says something: a pose pin's saved text is only an internal link number. */
const ownDefault = (p: GraphPin) => (/PoseLink$/.test(p.type) ? "" : p.defaultValue);

/** One side's nodes that a link can name: decoded, with an id no other node of the graph has. */
function nameable(g: Graph): Map<string, GraphNode> {
  const dup = duplicateIds(g.nodes.map(n => n.id));
  return new Map(g.nodes.filter(n => !dup.has(n.id) && !failed(n.props)).map(n => [n.id, n]));
}

/** The node and the output pin (by name) a saved link ("<node id>/<pin name>") names, or undefined when the node could not be read. */
function outputOf(nodes: Map<string, GraphNode>, link: string): { node: GraphNode; pin: string } | undefined {
  const i = link.indexOf("/");
  const node = nodes.get(link.slice(0, i));
  return node && { node, pin: link.slice(i + 1) };
}

/** How many reroute nodes in a row are followed back to where a value comes from. */
const MAX_REROUTES = 32;

/** Where the value of a linked output comes from: the output itself, or for a reroute the one behind it. */
function behind(nodes: Map<string, GraphNode>, link: string): { node: GraphNode; pin: string; reroutes: number } | undefined {
  let at = outputOf(nodes, link);
  let reroutes = 0;
  while (at?.node.class === "K2Node_Knot" && reroutes < MAX_REROUTES) {
    const back = at.node.pins.find(q => q.direction === "in")?.links ?? [];
    const next = back.length === 1 ? outputOf(nodes, back[0]!) : undefined;
    if (!next) break; // the reroute itself is linked to nothing, or to something unreadable
    at = next;
    reroutes++;
  }
  return at && { ...at, reroutes };
}

/**
 * Whether a removed node's output gives what an added node's does, as far as the data shows: the added
 * node is an exact copy. That is the same class, title, saved properties (they name the function, the
 * variable or the class it uses) and output, and the same on every input that takes a value: a default,
 * or an output of a node that both versions have, or of one that was replaced by a copy itself. (For a
 * reroute, that is what is behind it.) What can't be compared is not the same.
 */
function copies(nodesA: Map<string, GraphNode>, nodesB: Map<string, GraphNode>, gone: Set<GraphNode>, came: Set<GraphNode>): (a: string, b: string) => boolean {
  const known = new Map<string, boolean>();
  const value = (n: GraphNode) => n.pins.filter(p => p.direction === "in" && hasValue(p));
  const samePin = (x: GraphPin | undefined, y: GraphPin | undefined) => !!x && !!y && x.name === y.name && !typeChange(x.type, y.type, x.pinType, y.pinType);
  const isCopy = (x: GraphNode, y: GraphNode, depth: number): boolean => {
    if (!gone.has(x) || !came.has(y) || x.title !== y.title || x.enabled !== y.enabled || !same(x.props ?? {}, y.props ?? {})) return false;
    const [a, b] = refs(x.class, y.class, x.classPath, y.classPath), inputs = value(y);
    return a === b && value(x).length === inputs.length && value(x).every((p, i) => {
      const q = inputs[i]!;
      if (!samePin(p, q) || p.links.length !== q.links.length || p.split !== q.split) return false;
      return p.links.length ? p.links.every((link, j) => sameOutput(link, q.links[j]!, depth + 1)) : !!p.split || p.defaultValue === q.defaultValue;
    });
  };
  const sameOutput = (a: string, b: string, depth: number): boolean => {
    const x = outputOf(nodesA, a), y = outputOf(nodesB, b);
    if (!x || !y || x.pin !== y.pin || depth > MAX_COPY_DEPTH) return false;
    if (x.node.id === y.node.id) return true; // its own changes have their own lines
    const pin = (n: GraphNode) => n.pins.find(p => p.direction === "out" && p.name === x.pin);
    const pair = `${x.node.id} ${y.node.id}`;
    if (!known.has(pair)) {
      known.set(pair, false); // for a loop
      known.set(pair, isCopy(x.node, y.node, depth));
    }
    return known.get(pair)! && samePin(pin(x.node), pin(y.node));
  };
  return (a, b) => sameOutput(a, b, 0);
}

/** How many copied nodes in a row are followed back from an input. */
const MAX_COPY_DEPTH = 100;

/** `behind` as an event names it. */
function sourceOf(nodes: Map<string, GraphNode>, label: (n: GraphNode) => string, link: string): PinSource | undefined {
  const at = behind(nodes, link);
  if (!at) return undefined;
  const outputs = at.node.pins.filter(q => q.direction === "out" && hasValue(q) && !q.split);
  return { node: at.node.id, nodeName: label(at.node), pin: at.pin, ...(outputs.length === 1 && { only: true as const }), ...(at.reroutes && { reroutes: at.reroutes }) };
}

/** What is linked to an input pin on one side (events.ts PinSources). */
const sourcesOf = (p: GraphPin, nodes: Map<string, GraphNode>, label: (n: GraphNode) => string): PinSources =>
  ({ links: p.links.length, from: p.links.slice(0, MAX_PIN_SOURCES).flatMap(link => sourceOf(nodes, label, link) ?? []), default: p.defaultValue });

/** The graph a node owns ("graph:<id>" in its BoundGraph / EditorStateMachineGraph), if any. */
function boundGraphId(n: GraphNode): string | null {
  const ref = n.props?.BoundGraph ?? n.props?.EditorStateMachineGraph;
  return typeof ref === "string" && ref.startsWith("graph:") ? ref.slice("graph:".length) : null;
}

/** `renamedGraphs`: ids of graphs whose rename is reported. */
function diffGraph(ga: Graph, gb: Graph, out: ChangeEvent[], incompleteNodes: boolean, renamedGraphs: Set<string>): void {
  const graph: GraphRef = { id: gb.id, name: gb.label ?? gb.name };
  const labelA = labeler(ga), labelB = labeler(gb);
  const m = unlessIncomplete(match<GraphNode>(ga.nodes, gb.nodes, n => n.id), incompleteNodes);

  const nodeEntity = (n: GraphNode, label: string) => ({ kind: "node" as const, id: n.id, name: label, graph, class: n.class });
  for (const n of m.removed) out.push({ op: "removed", ...nodeEntity(n, labelA(n)), links: countLinks(n) });
  for (const n of m.added) out.push({ op: "added", ...nodeEntity(n, labelB(n)), links: countLinks(n) });

  // A node that failed to decode on either side has unknown pins and links: leave it out.
  const broken = new Set([...ga.nodes, ...gb.nodes].filter(n => failed(n.props)).map(n => n.id));

  // Links, only between nodes matched and decoded on both sides. Links on an
  // added or removed node are counted on that node's line, except those into an
  // input that exists on both sides (`told`, `inputLinks`, filled below).
  const known = new Set(m.pairs.filter(([x, y]) => !broken.has(x.id) && !broken.has(y.id)).map(([, y]) => y.id));
  const nodeA = nameable(ga), nodeB = nameable(gb);
  const endpoints = (key: string) => {
    const [from, to] = key.split(" -> ");
    const split = (end: string) => { const i = end.indexOf("/"); return [end.slice(0, i), end.slice(i + 1)]; };
    return [split(from), split(to)];
  };
  const endpoint = (nodes: Map<string, GraphNode>, label: (n: GraphNode) => string, [n, p]: string[]): Endpoint =>
    ({ node: n, nodeName: nodes.get(n) ? label(nodes.get(n)!) : n, pin: p });
  const pinText = (e: Endpoint) => `${e.nodeName}.${e.pin}`;
  /** The output behind the reroute a link comes from, for a link into an input that takes a value. */
  const source = (key: string, nodes: Map<string, GraphNode>, label: (n: GraphNode) => string): PinSource | undefined => {
    const at = inputLinks.has(key) ? sourceOf(nodes, label, output(key)) : undefined;
    return at?.reroutes ? at : undefined;
  };
  const link = (key: string, nodes: Map<string, GraphNode>, label: (n: GraphNode) => string) => {
    const [from, to] = endpoints(key);
    const f = endpoint(nodes, label, from), t = endpoint(nodes, label, to), s = source(key, nodes, label);
    return { from: f, to: t, name: `${pinText(f)} → ${pinText(t)}`, ...(s && { source: s }) };
  };
  const output = (k: string) => k.slice(0, k.indexOf(" -> ")), target = (k: string) => k.slice(k.indexOf(" -> ") + 4);
  const la = links(ga), lb = links(gb);
  const between = (k: string) => endpoints(k).every(([n]) => known.has(n));
  /** Links told by the event of the input they go into (PinEvent field "value"). */
  const told = new Set<string>();
  /** The other links into a value input that exists on both sides, when both sides' could all be read. */
  const inputLinks = new Set<string>();
  /**
   * A derived title (GraphNode.derivedTitle) changes with data reported elsewhere, so its
   * change is left out, but only when that report exists, checked by where the title comes
   * from (TITLE_FROM_GRAPH / TITLE_FROM_LINKS):
   * - named after its bound graph (state, conduit, state machine): that graph is matched and
   *   reported renamed;
   * - named after its links (transition): every link it has on either side is between nodes
   *   matched on both sides, so each changed link is reported and each renamed end reports
   *   its own rename. A link to an added or removed node is only counted on that node's line:
   *   then the title change is the one place the new end is named. A transition's own bound
   *   graph (its rule graph) does not name it, so a rename of that graph covers nothing.
   */
  const titleCovered = (x: GraphNode, y: GraphNode): boolean => {
    if (x.class !== y.class) return false;
    if (TITLE_FROM_GRAPH.has(y.class)) {
      const bound = boundGraphId(y);
      return bound !== null && bound === boundGraphId(x) && renamedGraphs.has(bound);
    }
    if (TITLE_FROM_LINKS.has(y.class)) {
      const touches = (k: string) => endpoints(k).some(([n]) => n === y.id);
      return [...la, ...lb].filter(touches).every(between);
    }
    return false;
  };
  for (const [x, y] of m.pairs) {
    if (broken.has(y.id)) continue;
    const s = labelB(y);
    const who = nodeEntity(y, s);
    const owner: Owner = { kind: "node", id: y.id, name: s };
    const titleChanged = x.title !== y.title && !(x.derivedTitle && y.derivedTitle && titleCovered(x, y));
    if (titleChanged) out.push({ op: "changed", ...who, field: "title", before: labelA(x), after: s });
    field(out, who, "class", ...refs(x.class, y.class, x.classPath, y.classPath));
    if (x.enabled !== y.enabled) out.push({ op: "changed", ...who, field: "enabled", before: x.enabled, after: y.enabled });
    if (x.comment !== y.comment) out.push({ op: "changed", ...who, field: "comment", before: x.comment, after: y.comment });

    // Pins are matched by direction and name. PinId is kept in the snapshot but not used:
    // the editor can assign a new one on save.
    const pins = match(x.pins, y.pins, p => `${p.direction}:${p.name}`);
    const pinEntity = (name: string) => ({ kind: "pin" as const, name, graph, owner });
    for (const p of pins.removed) out.push({ op: "removed", ...pinEntity(p.name), type: p.type });
    for (const p of pins.added) out.push({ op: "added", ...pinEntity(p.name), type: p.type });
    for (const [pa, pb] of pins.pairs) {
      const t = typeChange(pa.type, pb.type, pa.pinType, pb.pinType);
      if (t) out.push({ op: "changed", ...pinEntity(pb.name), field: "type", before: t[0], after: t[1] });
      const input = pb.direction === "in" && hasValue(pa) && hasValue(pb);
      const linkKeys = [...pa.links, ...pb.links].map(l => `${l} -> ${y.id}/${pb.name}`);
      // An input that gained or lost its connection: the default is what it uses on the side
      // without one. The other side's default is a leftover the editor resets, not a new value.
      const [free, linked] = pa.links.length ? [pb, pa] : [pa, pb];
      if (input && linked.links.length && !free.links.length && !free.split && (ownDefault(pa) || ownDefault(pb))) {
        const uses = (p: GraphPin, nodes: Map<string, GraphNode>, label: (n: GraphNode) => string) => (p.links.length ? sourcesOf(p, nodes, label) : p.defaultValue);
        out.push({ op: "changed", ...pinEntity(pb.name), field: "value", before: uses(pa, nodeA, labelA), after: uses(pb, nodeB, labelB) });
        for (const k of linkKeys) told.add(k);
        continue;
      }
      if (input && pa.links.every(l => outputOf(nodeA, l)) && pb.links.every(l => outputOf(nodeB, l))) for (const k of linkKeys) inputLinks.add(k);
      if (pa.defaultValue !== pb.defaultValue) {
        const unused = input && [pa, pb].every(p => p.links.length > 0 || p.split);
        out.push({ op: "changed", ...pinEntity(pb.name), field: "default", before: pa.defaultValue, after: pb.defaultValue, ...(unused && { unused: true as const }) });
      }
    }

    // When the title changed, the properties it is built from changed with it: one line is enough.
    const skip = titleChanged ? TITLE_PROPS : [];
    const drop = (p: Props | undefined) => Object.fromEntries(Object.entries(p ?? {}).filter(([k]) => !skip.includes(k)));
    diffProps(out, { kind: "property", owner, graph }, drop(x.props), drop(y.props));
  }

  const listed = (k: string) => !told.has(k) && (between(k) || inputLinks.has(k));
  const removedLinks = [...la].filter(k => !lb.has(k) && listed(k));
  const addedLinks = [...lb].filter(k => !la.has(k) && listed(k));

  // A removed and an added link that share one end are a rewire, not two changes. An input takes
  // its value from one place, so its old and new source are paired before links that share an output.
  const rewired = new Map<string, string>();
  const taken = new Set<string>();
  const pairUp = (keys: string[], shareEnd: (r: string, a: string) => boolean) => {
    for (const r of keys) {
      const a = rewired.has(r) ? undefined : addedLinks.find(k => !taken.has(k) && shareEnd(r, k));
      if (a) { rewired.set(r, a); taken.add(a); }
    }
  };
  pairUp(removedLinks.filter(k => inputLinks.has(k)), (r, a) => target(r) === target(a));
  pairUp(removedLinks, (r, a) => output(r) === output(a) || target(r) === target(a));
  const copied = copies(nodeA, nodeB, new Set(m.removed), new Set(m.added));
  for (const r of removedLinks) {
    const a = rewired.get(r);
    if (!a) {
      out.push({ op: "removed", kind: "link", ...link(r, nodeA, labelA), graph });
      continue;
    }
    // The input stayed and its source moved ("from"), or the output stayed and its target moved ("to").
    const end = target(a) === target(r) ? "from" : "to";
    // The source was deleted and an exact copy put in its place: the lines of the two nodes say it all.
    if (end === "from" && copied(output(r), output(a))) continue;
    const [rFrom, rTo] = endpoints(r), before = end === "from" ? source(r, nodeA, labelA) : undefined;
    out.push({ op: "rewired", kind: "link", ...link(a, nodeB, labelB), graph, end, before: endpoint(nodeA, labelA, end === "from" ? rFrom : rTo), ...(before && { sourceBefore: before }) });
  }
  for (const k of addedLinks) if (!taken.has(k)) out.push({ op: "added", kind: "link", ...link(k, nodeB, labelB), graph });
}

const NUMERIC = new Set(["float", "float (single precision)", "int", "int64", "byte"]);

/** An unset variable default equals the type's zero value (the editor writes "0.000000" for it on some edits). */
function sameDefault(type: string, a: string, b: string): boolean {
  if (a === b) return true;
  if (type === "bool") return (a || "false") === (b || "false");
  if (NUMERIC.has(type)) return Number(a || 0) === Number(b || 0);
  return false;
}

/**
 * The "before" graph with renamed variables applied to the Get/Set nodes that
 * reference them: title, value pin and the links to that pin. These follow the
 * variable's name, so without this one rename also shows as a title change, a
 * pin removed + added and rewired links on every such node.
 *
 * Only a self-context reference (`bSelfContext`) whose MemberGuid is the
 * renamed variable's VarGuid is rewritten. A reference to another class's
 * variable is left alone even if the GUID matches (a duplicated Blueprint keeps
 * its VarGuids). Nothing else is rewritten, so every other change on those
 * nodes (a rewired link, a pin default, a type change) is still reported.
 */
function renameVariables(g: Graph, renamed: Map<string, { from: string; to: string }>): Graph {
  if (renamed.size === 0) return g;
  const hit = new Map<string, { from: string; to: string }>();
  for (const n of g.nodes) {
    const ref = n.props?.VariableReference;
    if (!n.class.startsWith("K2Node_Variable") || !isObj(ref) || ref.bSelfContext !== true || typeof ref.MemberGuid !== "string") continue;
    const r = renamed.get(ref.MemberGuid);
    if (r && ref.MemberName === r.from) hit.set(n.id, r);
  }
  if (hit.size === 0) return g;
  const valuePin = (r: { from: string }, p: { name: string; type: string }) => p.name === r.from && p.type !== "exec";
  const target = (t: string) => {
    const i = t.indexOf("/"), r = hit.get(t.slice(0, i));
    return r && t.slice(i + 1) === r.from ? `${t.slice(0, i)}/${r.to}` : t;
  };
  return {
    ...g,
    nodes: g.nodes.map(n => {
      const r = hit.get(n.id);
      const pins = n.pins.map(p => ({ ...p, name: r && valuePin(r, p) ? r.to : p.name, links: p.links.map(target) }));
      if (!r) return { ...n, pins };
      const ref = n.props!.VariableReference as Record<string, Value>;
      return {
        ...n,
        title: n.title.endsWith(` ${r.from}`) ? n.title.slice(0, -r.from.length) + r.to : n.title,
        pins,
        props: { ...n.props, VariableReference: { ...ref, MemberName: r.to } },
      };
    }),
  };
}

// ── Widget Blueprints ──────────────────────────────────────────────────────

/** The parts of both sides that both give by name, or null: a part only one side gives is compared as it is saved. */
function byName(a: WidgetParts | undefined, b: WidgetParts | undefined): [WidgetParts, WidgetParts] | null {
  const tree = a?.tree && b?.tree, animations = a?.animations && b?.animations;
  const only = (p: WidgetParts): WidgetParts => ({ ...(tree && { tree: p.tree }), ...(animations && { animations: p.animations }) });
  return a && b && (tree || animations) ? [only(a), only(b)] : null;
}

/** The names both lists have, when their order differs: from the first to the last one that is in another place. */
function moved(a: string[], b: string[]): [string[], string[]] | null {
  const inA = new Set(a), inB = new Set(b);
  const x = a.filter(n => inB.has(n)), y = b.filter(n => inA.has(n));
  const first = x.findIndex((n, i) => n !== y[i]);
  if (first < 0) return null;
  let end = x.length;
  while (x[end - 1] === y[end - 1]) end--;
  return [x.slice(first, end), y.slice(first, end)];
}

/**
 * Old name → new name of the widgets and animations the Blueprint proves to be renamed: it keeps an
 * id for the variable of each, which follows a rename (UWidgetBlueprint::OnVariableRenamed). Older
 * assets have no such ids; there a renamed widget is one removed and one added.
 */
function renamedParts(a: Props | undefined, b: Props | undefined): Map<string, string> {
  const ids = (p: Props | undefined) => {
    const table = Object.entries(isObj(p?.WidgetVariableNameToGuidMap) ? p.WidgetVariableNameToGuidMap : {});
    const repeated = duplicateIds(table.map(([, id]) => String(id)));
    return new Map(table.filter(([, id]) => typeof id === "string" && /[1-9A-F]/i.test(id) && !repeated.has(id)).map(([name, id]) => [String(id), name.slice(1, -1)]));
  };
  const before = ids(a), after = ids(b);
  return new Map([...before].flatMap(([id, name]) => { const now = after.get(id); return now !== undefined && now !== name ? [[name, now] as const] : []; }));
}

/** Both sides with the list `name` keyed by `key` ("[key]"), or as they are when an entry of either has no key or shares it. */
function keyedBy(a: Props, b: Props, name: string, key: (entry: Props) => Value | undefined): [Props, Props] {
  const keyed = (v: Value | undefined): Props | null => {
    if (!Array.isArray(v)) return null;
    const keys = v.map(e => (isObj(e) ? key(e) : undefined));
    return keys.every(k => typeof k === "string") && new Set(keys).size === keys.length ? Object.fromEntries(v.map((e, i) => [`[${String(keys[i])}]`, e])) : null;
  };
  const x = keyed(a[name]), y = keyed(b[name]);
  return x && y ? [{ ...a, [name]: x }, { ...b, [name]: y }] : [a, b];
}

/**
 * An animation's bindings by the widget each one animates, and their tracks by the property. The
 * engine keeps the bindings sorted by a random id, so animating one more widget moves the others.
 * A binding goes by its id where the saved bindings don't tie it to one widget, the same on both sides.
 */
function animationByWidget(a: Props, b: Props): [Props, Props] {
  /** Each binding's id and its widget, or that widget's place in its panel. */
  const widgets = (p: Props) => (Array.isArray(p.AnimationBindings) ? p.AnimationBindings : []).flatMap(e => (isObj(e) && typeof e.AnimationGuid === "string" && typeof e.WidgetName === "string"
    ? [[e.AnimationGuid, `${e.WidgetName}${(e.SlotWidgetName ?? "None") === "None" ? "" : ".Slot"}`] as const] : []));
  const before = widgets(a), after = widgets(b), was = new Map(before), now = new Map(after);
  const shared = new Set([before, after].flatMap(l => [...duplicateIds(l.map(([id]) => id)), ...duplicateIds(l.map(([, name]) => name))]));
  const label = (id: Value | undefined) => {
    if (typeof id !== "string") return undefined;
    const old = was.get(id), name = now.get(id) ?? old;
    return name === undefined || shared.has(id) || shared.has(name) || (old !== undefined && old !== name) ? id : name;
  };
  const [x, y] = keyedBy(a, b, "AnimationBindings", e => label(e.AnimationGuid));
  if (!isObj(x.MovieScene) || !isObj(y.MovieScene)) return [x, y];
  const [s, t] = keyedBy(...keyedBy(x.MovieScene, y.MovieScene, "Possessables", e => label(e.Guid)), "ObjectBindings", e => label(e.ObjectGuid));
  if (isObj(s.ObjectBindings) && isObj(t.ObjectBindings)) {
    const from = { ...s.ObjectBindings }, to = { ...t.ObjectBindings };
    for (const [k, p] of Object.entries(from)) {
      const q = to[k];
      if (isObj(p) && isObj(q)) [from[k], to[k]] = keyedBy(p, q, "Tracks", e => (isObj(e.PropertyBinding) ? e.PropertyBinding.PropertyPath : undefined));
    }
    return [{ ...x, MovieScene: { ...s, ObjectBindings: from } }, { ...y, MovieScene: { ...t, ObjectBindings: to } }];
  }
  return [{ ...x, MovieScene: s }, { ...y, MovieScene: t }];
}

/** An event, and all it stands for: an added or removed widget has properties its event does not list. */
interface PartEvent { event: ChangeEvent; says: string }

/** A Widget Blueprint's widgets and animations, matched by name (`renamed`: renamedParts). */
function diffWidgetParts([a, b]: [WidgetParts, WidgetParts], renamed: Map<string, string>): PartEvent[] {
  const out: PartEvent[] = [];
  const add = (event: ChangeEvent, whole?: NamedPart) => out.push({ event, says: JSON.stringify([event, whole && { ...whole, path: null }]) });
  const order = (who: Who, name: string, x: string[] = [], y: string[] = []) => {
    const m = moved(x, y);
    if (m) add({ op: "changed", ...who, field: name, before: m[0], after: m[1] });
  };
  const compare = (kind: "widget" | "animation", saved: NamedPart[], after: NamedPart[]) => {
    const namesA = new Set(saved.map(p => p.name)), namesB = new Set(after.map(p => p.name));
    const renames = new Map([...renamed].filter(([was, now]) => namesA.has(was) && namesB.has(now)));
    // One that had the name a renamed one has now is another one, and gone: "\n" (in no object's name) keeps the two apart.
    const taken = new Set([...renames.values()].filter(name => !renames.has(name)));
    const now = (name: string) => renames.get(name) ?? (taken.has(name) ? `${name}\n` : name);
    const shown = (name: string) => name.replace(/\n$/, "");
    const before = renames.size === 0 ? saved : saved.map(p => ({ ...p, name: now(p.name), ...(p.parent && { parent: now(p.parent) }), ...(p.children && { children: p.children.map(now) }) }));
    const was = new Map([...renames].map(([from, to]) => [to, from]));
    const entity = (p: NamedPart) => ({ kind, id: shown(p.name), name: shown(p.name), class: p.class });
    const panels = [before, after].map(parts => new Map(parts.map(p => [p.name, p.children ?? []])));
    /** The one before it in its panel (events.ts `previous`): nothing for one alone in it. */
    const place = (p: NamedPart, side: 0 | 1) => {
      const children = (p.parent ? panels[side]!.get(p.parent) : undefined) ?? [], i = children.indexOf(p.name);
      return children.length > 1 && { previous: i > 0 ? shown(children[i - 1]!) : null };
    };
    const m = match(before, after, p => p.name);
    for (const p of m.removed) add({ op: "removed", ...entity(p), ...(p.parent && { parent: shown(p.parent) }), ...place(p, 0) }, p);
    for (const p of m.added) add({ op: "added", ...entity(p), ...(p.parent && { parent: p.parent }), ...place(p, 1) }, p);
    for (const [x, y] of m.pairs) {
      const who = entity(y), rows: ChangeEvent[] = [];
      const old = was.get(y.name);
      if (old !== undefined) rows.push({ op: "renamed", ...who, before: old, after: y.name });
      field(rows, who, "class", x.classPath, y.classPath);
      if (x.parent !== y.parent) rows.push({ op: "changed", ...who, field: "parent", before: x.parent && shown(x.parent), after: y.parent, ...place(y, 1) });
      diffProps(rows, { kind: "property", owner: { kind, id: y.name, name: y.name } }, ...(kind === "animation" ? animationByWidget(x.props, y.props) : [x.props, y.props] as const));
      for (const e of rows) add(e);
      order(who, "order of children", x.children, y.children);
    }
    if (kind === "animation") order({ kind: "blueprint", name: "Blueprint" }, "order of animations", before.map(p => p.name), after.map(p => p.name));
  };
  if (a.tree && b.tree) {
    compare("widget", a.tree.widgets, b.tree.widgets);
    const rows: ChangeEvent[] = [];
    diffProps(rows, { kind: "property", owner: { kind: "blueprint", name: "Blueprint" } }, { WidgetTree: a.tree.props }, { WidgetTree: b.tree.props });
    for (const e of rows) add(e);
  }
  if (a.animations && b.animations) compare("animation", a.animations, b.animations);
  return out;
}

/**
 * The compiled copy of the widgets and animations, compared the same way. A change the Blueprint's
 * own comparison (`own`) lists with the very same content is only counted; any other is listed as
 * the copy's.
 */
function diffCompiledCopy(own: PartEvent[], [a, b]: [WidgetParts, WidgetParts], renamed: Map<string, string>, out: ChangeEvent[]): void {
  if (same(a, b)) return; // not compiled again, whatever the Blueprint's ids say was renamed since
  // Saved without its widgets on one side: one line, not one for each widget it no longer has.
  if (a.tree && b.tree && a.tree.unsaved !== b.tree.unsaved) {
    field(out, { kind: "blueprint", name: "Blueprint", compiled: true }, "saved widgets", a.tree.widgets.length, b.tree.widgets.length);
    a = { ...a, tree: { ...a.tree, widgets: [] } };
    b = { ...b, tree: { ...b.tree, widgets: [] } };
  }
  const said = new Set(own.map(e => e.says)), lines = new Set(own.map(e => JSON.stringify(e.event)));
  const copy = diffWidgetParts([a, b], renamed);
  const rest = copy.filter(e => !said.has(e.says));
  if (rest.length < copy.length) out.push({ op: "changed", kind: "compiled", name: "Compiled copy", same: copy.length - rest.length, of: own.length });
  // Added or removed in both, but not the same: its line alone would read as the Blueprint's, listed twice.
  for (const { event } of rest) out.push({ ...event, compiled: true, ...(lines.has(JSON.stringify(event)) && { differs: true }) });
}

/**
 * The Blueprint's own properties without the parts compared by name. A widget or animation that
 * came, went or was renamed took the id of its variable along: that entry is not a change of its own.
 */
function restOfBlueprint(p: Props | undefined, named: WidgetParts | undefined, own: PartEvent[]): Props {
  const out = { ...p };
  if (named?.tree) delete out.WidgetTree;
  if (named?.animations) delete out.Animations;
  const ids = out.WidgetVariableNameToGuidMap;
  if (isObj(ids)) {
    const listed = new Set(own.flatMap(({ event: e }) =>
      (e.kind === "widget" || e.kind === "animation") && e.op !== "changed" ? [`[${e.name}]`, ...(e.op === "renamed" ? [`[${e.before}]`] : [])] : []));
    const kept = Object.entries(ids).filter(([k]) => !listed.has(k));
    if (kept.length) out.WidgetVariableNameToGuidMap = Object.fromEntries(kept); else delete out.WidgetVariableNameToGuidMap;
  }
  return out;
}

/** The other objects without those of a compiled copy that is compared by name. */
function withoutCopy(objects: Snapshot["otherObjects"], copy: WidgetParts | undefined): Snapshot["otherObjects"] {
  const paths = new Set([copy?.tree?.path, ...(copy?.animations ?? []).map(p => p.path)]);
  return Object.fromEntries(Object.entries(objects ?? {}).filter(([path]) => !paths.has(path)));
}

function diffBlueprint(a: NonNullable<Snapshot["blueprint"]>, b: NonNullable<Snapshot["blueprint"]>, out: ChangeEvent[], incomplete: (scope: string) => boolean): void {
  field(out, { kind: "blueprint", name: "Blueprint" }, "parent class", ...refs(a.parentClass, b.parentClass, a.parentClassPath, b.parentClassPath));
  if (!incomplete("interfaces")) {
    const [ia, ib] = refs(a.interfaces, b.interfaces, a.interfacePaths, b.interfacePaths);
    for (const i of ib) if (!ia.includes(i)) out.push({ op: "added", kind: "interface", name: i });
    for (const i of ia) if (!ib.includes(i)) out.push({ op: "removed", kind: "interface", name: i });
  }

  const vars = unlessIncomplete(match(a.variables, b.variables, v => v.id), incomplete("variables"));
  const varEntity = (v: { id: string; name: string; type: string }) => ({ kind: "variable" as const, id: v.id, name: v.name, type: v.type });
  for (const v of vars.removed) out.push({ op: "removed", ...varEntity(v) });
  for (const v of vars.added) out.push({ op: "added", ...varEntity(v) });
  for (const [x, y] of vars.pairs) {
    const who = varEntity(y);
    if (x.name !== y.name) out.push({ op: "renamed", ...who, before: x.name, after: y.name });
    const t = typeChange(x.type, y.type, x.pinType, y.pinType);
    if (t) field(out, who, "type", t[0], t[1]);
    if (!same(x.category, y.category)) field(out, who, "category", x.category, y.category);
    if (!sameDefault(y.type, x.defaultValue, y.defaultValue)) field(out, who, "default", x.defaultValue, y.defaultValue);
    diffProps(out, { kind: "property", owner: { kind: "variable", id: y.id, name: y.name } }, x.props, y.props);
  }
  const renamed = new Map(vars.pairs.filter(([x, y]) => x.name !== y.name).map(([x, y]) => [x.id, { from: x.name, to: y.name }]));

  const comps = unlessIncomplete(match(a.components, b.components, c => c.id), incomplete("components"));
  const compEntity = (c: { id: string; name: string; class: string }) => ({ kind: "component" as const, id: c.id, name: c.name, class: c.class });
  for (const c of comps.removed) out.push({ op: "removed", ...compEntity(c) });
  for (const c of comps.added) out.push({ op: "added", ...compEntity(c) });
  for (const [x, y] of comps.pairs) {
    const who = compEntity(y);
    if (x.name !== y.name) out.push({ op: "renamed", ...who, before: x.name, after: y.name });
    field(out, who, "class", ...refs(x.class, y.class, x.classPath, y.classPath));
    field(out, who, "parent", x.parent, y.parent);
    diffProps(out, { kind: "property", owner: { kind: "component", id: y.id, name: y.name } }, x.props, y.props);
  }

  const widgets = byName(a.widgets, b.widgets), renamedNames = renamedParts(a.props, b.props);
  const ownParts = widgets ? diffWidgetParts(widgets, renamedNames) : [];
  for (const p of ownParts) out.push(p.event);

  const graphs = unlessIncomplete(match(a.graphs, b.graphs, g => g.id), incomplete("graphs"));
  const graphEntity = (g: Graph) => ({ kind: "graph" as const, id: g.id, name: g.name, type: g.kind });
  // A nested graph (a state's, a transition's) whose owning node exists on one side only
  // came or went with that node, whose own line (node added / removed, or its graph's)
  // already says so.
  const nodeIds = (s: NonNullable<Snapshot["blueprint"]>) => new Set(s.graphs.flatMap(g => g.nodes.map(n => n.id)));
  const nodesA = nodeIds(a), nodesB = nodeIds(b);
  const withOwner = (g: Graph, other: Set<string>) => !g.parent || other.has(g.parent.node);
  for (const g of graphs.removed) if (withOwner(g, nodesB)) out.push({ op: "removed", ...graphEntity(g), nodes: g.nodes.length });
  for (const g of graphs.added) if (withOwner(g, nodesA)) out.push({ op: "added", ...graphEntity(g), nodes: g.nodes.length });
  const renamedGraphs = new Set(graphs.pairs.filter(([x, y]) => x.name !== y.name).map(([, y]) => y.id));
  for (const [x, y] of graphs.pairs) {
    if (x.name !== y.name) out.push({ op: "renamed", ...graphEntity(y), before: x.name, after: y.name });
    diffProps(out, { kind: "property", owner: { kind: "graph", id: y.id, name: y.name } }, x.props, y.props);
    diffGraph(renameVariables(x, renamed), y, out, incomplete(`nodes:${y.id}`), renamedGraphs);
  }

  // A CDO that failed to decode ($error) is left out, as diffProps does for any object.
  if (!failed(a.defaults) && !failed(b.defaults)) {
    diffEntries(out, { kind: "default" }, defaultEntries(a, b, vars, incomplete("variables")));
  }
  diffProps(out, { kind: "property", owner: { kind: "blueprint", name: "Blueprint" } },
    restOfBlueprint(a.props, widgets?.[0], ownParts), restOfBlueprint(b.props, widgets?.[1], ownParts));
  const copy = byName(a.compiledWidgets, b.compiledWidgets);
  if (copy) diffCompiledCopy(ownParts, copy, renamedNames, out);
}

function diffOtherObjects(a: Snapshot["otherObjects"], b: Snapshot["otherObjects"], out: ChangeEvent[]): void {
  const x = a ?? {}, y = b ?? {};
  const cls = (p: Props) => (typeof p.$class === "string" ? p.$class : "?");
  for (const path of Object.keys(x)) if (!(path in y)) out.push({ op: "removed", kind: "object", id: path, name: path, class: cls(x[path]) });
  for (const path of Object.keys(y)) if (!(path in x)) out.push({ op: "added", kind: "object", id: path, name: path, class: cls(y[path]) });
  for (const path of Object.keys(y)) {
    if (path in x) diffProps(out, { kind: "property", owner: { kind: "object", id: path, name: path } }, x[path], y[path]);
  }
}

/** The diff as events. */
export function diffEvents(a: Snapshot, b: Snapshot): ChangeEvent[] {
  const out: ChangeEvent[] = [];
  if (a.asset.class !== b.asset.class) {
    out.push({ op: "changed", kind: "asset", name: b.asset.path, field: "class", before: a.asset.class, after: b.asset.class });
    return out;
  }
  const incomplete = (scope: string) => !!(a.incomplete?.includes(scope) || b.incomplete?.includes(scope));
  if (a.blackboard && b.blackboard) diffBlackboard(a.blackboard, b.blackboard, out, incomplete);
  if (a.blueprint && b.blueprint) diffBlueprint(a.blueprint, b.blueprint, out, incomplete);
  const copy = byName(a.blueprint?.compiledWidgets, b.blueprint?.compiledWidgets);
  diffOtherObjects(withoutCopy(a.otherObjects, copy?.[0]), withoutCopy(b.otherObjects, copy?.[1]), out);
  return out;
}

/** The diff as events, each with its text rendering. */
export function diffSnapshots(a: Snapshot, b: Snapshot): Change[] {
  return diffEvents(a, b).map(e => ({ ...e, text: describe(e) }));
}
