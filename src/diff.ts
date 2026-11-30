/**
 * Diff two snapshots into a list of structured changes, each with a
 * one-line `text` for humans.
 *
 * Entities are matched by `id` (a GUID, or the Blackboard key-type
 * subobject), never by name, so a rename is reported as a rename and not as
 * remove + add. Only unmatched entities are reported as added or removed.
 *
 * After the named fields, every matched entity's remaining saved properties
 * (`props`) are compared too, so a change nobody wrote a rule for is still
 * reported, as a "property" change, instead of being missed.
 */
import type { Props, Value } from "./uasset/props.ts";
import { TITLE_PROPS, type BlackboardKey, type Graph, type GraphNode, type Snapshot } from "./snapshot.ts";

export type Op = "added" | "removed" | "renamed" | "changed" | "rewired";
export type Kind =
  | "asset" | "blackboard" | "key" | "blueprint" | "interface" | "variable" | "component"
  | "graph" | "node" | "pin" | "link" | "default" | "property" | "object";

/** The entity a pin or property belongs to. */
export interface Owner { kind: Kind; id?: string; name: string }
export interface GraphRef { id: string; name: string }
export interface Endpoint { node: string; nodeName: string; pin: string }

export interface Change {
  op: Op;
  kind: Kind;
  /** Stable id of the entity (GUID, key-type subobject, or object path), when it has one. */
  id?: string;
  /** The entity's name after the change (before it, if removed). For properties and defaults: the property path. */
  name: string;
  /** The graph a node, pin or link is in. */
  graph?: GraphRef;
  /** For pins: their node. For properties: the entity they belong to. */
  owner?: Owner;
  /** For "changed" on a named field: which one. */
  field?: string;
  before?: unknown;
  after?: unknown;
  /**
   * Properties and class defaults are saved only when they differ from the
   * inherited value (parent class or class default). This names the side
   * that was not saved, i.e. that holds the inherited value.
   */
  inherited?: "before" | "after";
  /** Entity details: key or variable type, component or node class, link count. */
  type?: string;
  class?: string;
  links?: number;
  /** For links: the link (after the change; before it, if removed). */
  from?: Endpoint;
  to?: Endpoint;
  /** One line for humans. */
  text: string;
}

interface Matched<T> { pairs: [T, T][]; removed: T[]; added: T[] }

function match<T>(before: T[], after: T[], id: (x: T) => string): Matched<T> {
  const byId = new Map(after.map(x => [id(x), x]));
  const pairs: [T, T][] = [];
  const removed: T[] = [];
  const used = new Set<T>();
  for (const a of before) {
    const b = byId.get(id(a));
    if (b && !used.has(b)) { pairs.push([a, b]); used.add(b); } else removed.push(a);
  }
  return { pairs, removed, added: after.filter(b => !used.has(b)) };
}

const q = (s: string) => JSON.stringify(s);

/** A named field of an entity changed. */
function field(out: Change[], who: Omit<Change, "op" | "text">, subject: string, label: string, a: unknown, b: unknown, suffix = ""): void {
  if (a === b) return;
  const fmt = (v: unknown) => (v === null || v === "" ? "(none)" : typeof v === "string" ? v : JSON.stringify(v));
  out.push({ op: "changed", ...who, field: label, before: a, after: b, text: `${subject}: ${label} ${fmt(a)} → ${fmt(b)}${suffix}` });
}

// ── Properties (the catch-all) ─────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, Value> => !!v && typeof v === "object" && !Array.isArray(v);
const isUnparsed = (v: unknown) => isObj(v) && "$unparsed" in v;
/** An object the decoder failed on: left out of the diff (the result's status says it is partial). */
const failed = (v: unknown) => isObj(v) && "$error" in v;

function same(a: Value | undefined, b: Value | undefined): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(k => k in b && same(a[k], b[k]));
  }
  return false;
}

const show = (v: unknown): string => (isUnparsed(v) ? "(undecoded)" : typeof v === "string" ? v : JSON.stringify(v));

interface PropScope {
  kind: "default" | "property";
  owner?: Owner;
  graph?: GraphRef;
  /** Text before the path, e.g. "Component SightPerception". */
  subject: string;
  /** Text after, e.g. " (EventGraph)". */
  suffix: string;
}

/**
 * Compare two property trees. A property saved on one side only was not saved
 * on the other because it equalled the inherited value; for a bool that value
 * is still known (it's the opposite one). Array elements that exist on one
 * side only were added or removed.
 */
function diffProps(out: Change[], scope: PropScope, a: Props | undefined, b: Props | undefined): void {
  const defaults = scope.kind === "default";
  const was = defaults ? "the parent class value" : "the default";
  const head = defaults ? "Default changed: " : `${scope.subject}: `;
  const base = { kind: scope.kind, ...(scope.owner && { owner: scope.owner }), ...(scope.graph && { graph: scope.graph }) };
  const emit = (op: Op, name: string, text: string, rest: Partial<Change>) =>
    out.push({ op, ...base, name, ...rest, text: text + scope.suffix } as Change);

  const walk = (path: string, x: Value | undefined, y: Value | undefined, inArray: boolean): void => {
    if (same(x, y) || failed(x) || failed(y)) return;
    const native = path === "$native" || path.endsWith(".$native");
    if (native) {
      const at = path === "$native" ? "" : `${path.slice(0, -".$native".length)} `;
      emit("changed", path, `${head}${at}undecoded native data changed`, { before: x, after: y });
      return;
    }
    if (x === undefined || y === undefined) {
      if (inArray) {
        if (x === undefined) emit("added", path, defaults ? `Default added: ${path} = ${show(y)}` : `${head}${path} added: ${show(y)}`, { after: y });
        else emit("removed", path, defaults ? `Default removed: ${path} (was ${show(x)})` : `${head}${path} removed (was ${show(x)})`, { before: x });
        return;
      }
      if (x === undefined) {
        if (typeof y === "boolean") emit("changed", path, `${head}${path} ${!y} → ${y} (was ${was})`, { before: !y, after: y, inherited: "before" });
        else emit("changed", path, defaults ? `Default set: ${path} = ${show(y)} (was ${was})` : `${head}${path} = ${show(y)} (was ${was})`, { after: y, inherited: "before" });
      } else {
        if (typeof x === "boolean") emit("changed", path, `${head}${path} ${x} → ${!x} (now ${was})`, { before: x, after: !x, inherited: "after" });
        else emit("changed", path, defaults ? `Default reset to ${was}: ${path} (was ${show(x)})` : `${head}${path} reset to ${was} (was ${show(x)})`, { before: x, inherited: "after" });
      }
      return;
    }
    if (isUnparsed(x) || isUnparsed(y)) {
      emit("changed", path, `${head}${path} changed (undecoded value)`, { before: x, after: y });
      return;
    }
    if (isObj(x) && isObj(y)) {
      for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
        walk(path ? `${path}.${k}` : k, x[k], y[k], false);
      }
      return;
    }
    if (Array.isArray(x) && Array.isArray(y)) {
      for (let i = 0; i < Math.max(x.length, y.length); i++) walk(`${path}[${i}]`, x[i], y[i], true);
      return;
    }
    emit("changed", path, `${head}${path} ${show(x)} → ${show(y)}`, { before: x, after: y });
  };
  walk("", a ?? {}, b ?? {}, false);
}

// ── Blackboard ─────────────────────────────────────────────────────────────

function diffBlackboard(a: NonNullable<Snapshot["blackboard"]>, b: NonNullable<Snapshot["blackboard"]>, out: Change[]): void {
  field(out, { kind: "blackboard", name: "Blackboard" }, "Blackboard", "parent", a.parent, b.parent);
  // Matched by key-type subobject only. A renamed key keeps its subobject; a key
  // deleted and re-added in the same slot gets a new one, so it is not a rename.
  const m = match<BlackboardKey>(a.keys, b.keys, k => k.id);
  const entity = (k: BlackboardKey) => ({ kind: "key" as const, id: k.id, name: k.keyName, type: k.keyType });
  for (const k of m.removed) out.push({ op: "removed", ...entity(k), text: `Key removed: ${k.keyName} (${k.keyType})` });
  for (const k of m.added) out.push({ op: "added", ...entity(k), text: `Key added: ${k.keyName} (${k.keyType})` });
  for (const [x, y] of m.pairs) {
    const who = entity(y);
    if (x.keyName !== y.keyName) {
      out.push({ op: "renamed", ...who, before: x.keyName, after: y.keyName, text: `Key renamed: ${x.keyName} → ${y.keyName} (${y.keyType})` });
    }
    const s = `Key ${y.keyName}`;
    field(out, who, s, "type", x.keyType, y.keyType);
    field(out, who, s, "base class", x.baseClass, y.baseClass);
    field(out, who, s, "enum", x.enumType, y.enumType);
    field(out, who, s, "instance synced", x.isInstanceSynced, y.isInstanceSynced);
    field(out, who, s, "category", x.category, y.category);
    field(out, who, s, "description", x.description, y.description);
    diffProps(out, { kind: "property", owner: { kind: "key", id: y.id, name: y.keyName }, subject: s, suffix: "" }, x.props, y.props);
  }
  diffProps(out, { kind: "property", owner: { kind: "blackboard", name: "Blackboard" }, subject: "Blackboard", suffix: "" }, a.props, b.props);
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

function countLinks(n: GraphNode): number {
  return n.pins.reduce((sum, p) => sum + p.links.length, 0);
}

function diffGraph(ga: Graph, gb: Graph, out: Change[]): void {
  const where = ` (${gb.name})`;
  const graph: GraphRef = { id: gb.id, name: gb.name };
  const labelA = labeler(ga), labelB = labeler(gb);
  const m = match<GraphNode>(ga.nodes, gb.nodes, n => n.id);

  const plural = (n: number) => (n === 1 ? "1 link" : `${n} links`);
  const nodeEntity = (n: GraphNode, label: string) => ({ kind: "node" as const, id: n.id, name: label, graph, class: n.class });
  for (const n of m.removed) {
    const l = countLinks(n);
    out.push({ op: "removed", ...nodeEntity(n, labelA(n)), links: l, text: `Node removed: ${labelA(n)} (${gb.name}${l ? `, ${plural(l)}` : ""})` });
  }
  for (const n of m.added) {
    const l = countLinks(n);
    out.push({ op: "added", ...nodeEntity(n, labelB(n)), links: l, text: `Node added: ${labelB(n)} (${gb.name}${l ? `, ${plural(l)}` : ""})` });
  }

  // A node that failed to decode on either side has unknown pins and links: leave it out.
  const broken = new Set([...ga.nodes, ...gb.nodes].filter(n => failed(n.props)).map(n => n.id));
  for (const [x, y] of m.pairs) {
    if (broken.has(y.id)) continue;
    const s = labelB(y);
    const who = nodeEntity(y, s);
    const owner: Owner = { kind: "node", id: y.id, name: s };
    if (x.title !== y.title) out.push({ op: "changed", ...who, field: "title", before: labelA(x), after: s, text: `Node changed: ${labelA(x)} → ${s}${where}` });
    if (x.class !== y.class) field(out, who, `Node ${s}`, "class", x.class, y.class, where);
    if (x.enabled !== y.enabled) out.push({ op: "changed", ...who, field: "enabled", before: x.enabled, after: y.enabled, text: `Node ${y.enabled ? "enabled" : "disabled"}: ${s}${where}` });
    if (x.comment !== y.comment) out.push({ op: "changed", ...who, field: "comment", before: x.comment, after: y.comment, text: `Node ${s}: comment ${q(x.comment)} → ${q(y.comment)}${where}` });

    const pins = match(x.pins, y.pins, p => `${p.direction}:${p.name}`);
    const pinEntity = (name: string) => ({ kind: "pin" as const, name, graph, owner });
    for (const p of pins.removed) out.push({ op: "removed", ...pinEntity(p.name), type: p.type, text: `Pin removed: ${s}.${p.name}${where}` });
    for (const p of pins.added) out.push({ op: "added", ...pinEntity(p.name), type: p.type, text: `Pin added: ${s}.${p.name} (${p.type})${where}` });
    for (const [pa, pb] of pins.pairs) {
      if (pa.type !== pb.type) {
        out.push({ op: "changed", ...pinEntity(pb.name), field: "type", before: pa.type, after: pb.type, text: `Pin type changed: ${s}.${pb.name} ${pa.type} → ${pb.type}${where}` });
      }
      if (pa.defaultValue !== pb.defaultValue) {
        out.push({ op: "changed", ...pinEntity(pb.name), field: "default", before: pa.defaultValue, after: pb.defaultValue,
          text: `Pin default changed: ${s}.${pb.name} ${q(pa.defaultValue)} → ${q(pb.defaultValue)}${where}` });
      }
    }

    // When the title changed, the properties it is built from changed with it: one line is enough.
    const skip = x.title !== y.title ? TITLE_PROPS : [];
    const drop = (p: Props | undefined) => Object.fromEntries(Object.entries(p ?? {}).filter(([k]) => !skip.includes(k)));
    diffProps(out, { kind: "property", owner, graph, subject: `Node ${s}`, suffix: where }, drop(x.props), drop(y.props));
  }

  // Links. Links on added/removed nodes are already counted on that node's line.
  const gone = new Set(m.removed.map(n => n.id));
  const fresh = new Set(m.added.map(n => n.id));
  const nodeA = new Map(ga.nodes.map(n => [n.id, n]));
  const nodeB = new Map(gb.nodes.map(n => [n.id, n]));
  const endpoints = (key: string) => {
    const [from, to] = key.split(" -> ");
    const split = (end: string) => { const i = end.indexOf("/"); return [end.slice(0, i), end.slice(i + 1)]; };
    return [split(from), split(to)];
  };
  const endpoint = (nodes: Map<string, GraphNode>, label: (n: GraphNode) => string, [n, p]: string[]): Endpoint =>
    ({ node: n, nodeName: nodes.get(n) ? label(nodes.get(n)!) : n, pin: p });
  const pinText = (e: Endpoint) => `${e.nodeName}.${e.pin}`;
  const link = (key: string, nodes: Map<string, GraphNode>, label: (n: GraphNode) => string) => {
    const [from, to] = endpoints(key);
    const f = endpoint(nodes, label, from), t = endpoint(nodes, label, to);
    return { from: f, to: t, name: `${pinText(f)} → ${pinText(t)}` };
  };
  const la = links(ga), lb = links(gb);
  const skipLink = (k: string, nodes: Set<string>) => endpoints(k).some(([n]) => nodes.has(n) || broken.has(n));
  const removedLinks = [...la].filter(k => !lb.has(k) && !skipLink(k, gone));
  let addedLinks = [...lb].filter(k => !la.has(k) && !skipLink(k, fresh));

  // A removed and an added link that share one end are a rewire, not two changes.
  for (const r of removedLinks) {
    const [rFrom, rTo] = endpoints(r);
    const sameEnd = (k: string) => {
      const [from, to] = endpoints(k);
      return from.join("/") === rFrom.join("/") || to.join("/") === rTo.join("/");
    };
    const a = addedLinks.find(sameEnd);
    if (!a) {
      const l = link(r, nodeA, labelA);
      out.push({ op: "removed", kind: "link", ...l, graph, text: `Link removed: ${l.name}${where}` });
      continue;
    }
    addedLinks = addedLinks.filter(k => k !== a);
    const l = link(a, nodeB, labelB);
    const [, aTo] = endpoints(a);
    if (aTo.join("/") === rTo.join("/")) {
      // The input stayed; its source moved.
      const was = endpoint(nodeA, labelA, rFrom);
      out.push({ op: "rewired", kind: "link", ...l, graph, before: was,
        text: `Link rewired: ${pinText(l.to)} ← ${pinText(l.from)} (was ${pinText(was)})${where}` });
    } else {
      // The output stayed; its target moved.
      const was = endpoint(nodeA, labelA, rTo);
      out.push({ op: "rewired", kind: "link", ...l, graph, before: was,
        text: `Link rewired: ${pinText(l.from)} → ${pinText(l.to)} (was ${pinText(was)})${where}` });
    }
  }
  for (const k of addedLinks) {
    const l = link(k, nodeB, labelB);
    out.push({ op: "added", kind: "link", ...l, graph, text: `Link added: ${l.name}${where}` });
  }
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
 * The "before" graph with renamed variables already applied to the nodes that
 * reference them (matched by VarGuid): title, pin and link names. A Get/Set
 * node's title and value pin are named after its variable, so without this one
 * rename shows up as a title change, a pin removed + added and rewired links.
 */
function renameVariables(g: Graph, renamed: Map<string, { from: string; to: string }>): Graph {
  if (renamed.size === 0) return g;
  const hit = new Map<string, { from: string; to: string }>();
  for (const n of g.nodes) {
    const ref = n.props?.VariableReference;
    const r = isObj(ref) && typeof ref.MemberGuid === "string" ? renamed.get(ref.MemberGuid) : undefined;
    if (r) hit.set(n.id, r);
  }
  if (hit.size === 0) return g;
  const target = (t: string) => {
    const i = t.indexOf("/"), r = hit.get(t.slice(0, i));
    return r && t.slice(i + 1) === r.from ? `${t.slice(0, i)}/${r.to}` : t;
  };
  return {
    ...g,
    nodes: g.nodes.map(n => {
      const r = hit.get(n.id);
      const pins = n.pins.map(p => ({ ...p, name: r && p.name === r.from ? r.to : p.name, links: p.links.map(target) }));
      if (!r) return { ...n, pins };
      const ref = n.props!.VariableReference as Record<string, Value>;
      return {
        ...n,
        title: n.title.endsWith(` ${r.from}`) ? n.title.slice(0, -r.from.length) + r.to : n.title,
        pins,
        props: { ...n.props, VariableReference: { ...ref, MemberName: ref.MemberName === r.from ? r.to : ref.MemberName } },
      };
    }),
  };
}

function diffBlueprint(a: NonNullable<Snapshot["blueprint"]>, b: NonNullable<Snapshot["blueprint"]>, out: Change[]): void {
  field(out, { kind: "blueprint", name: "Blueprint" }, "Blueprint", "parent class", a.parentClass, b.parentClass);
  for (const i of b.interfaces) if (!a.interfaces.includes(i)) out.push({ op: "added", kind: "interface", name: i, text: `Interface added: ${i}` });
  for (const i of a.interfaces) if (!b.interfaces.includes(i)) out.push({ op: "removed", kind: "interface", name: i, text: `Interface removed: ${i}` });

  const vars = match(a.variables, b.variables, v => v.id);
  const varEntity = (v: { id: string; name: string; type: string }) => ({ kind: "variable" as const, id: v.id, name: v.name, type: v.type });
  for (const v of vars.removed) out.push({ op: "removed", ...varEntity(v), text: `Variable removed: ${v.name} (${v.type})` });
  for (const v of vars.added) out.push({ op: "added", ...varEntity(v), text: `Variable added: ${v.name} (${v.type})` });
  for (const [x, y] of vars.pairs) {
    const who = varEntity(y);
    if (x.name !== y.name) out.push({ op: "renamed", ...who, before: x.name, after: y.name, text: `Variable renamed: ${x.name} → ${y.name} (${y.type})` });
    const s = `Variable ${y.name}`;
    field(out, who, s, "type", x.type, y.type);
    field(out, who, s, "category", x.category, y.category);
    if (!sameDefault(y.type, x.defaultValue, y.defaultValue)) field(out, who, s, "default", x.defaultValue, y.defaultValue);
    diffProps(out, { kind: "property", owner: { kind: "variable", id: y.id, name: y.name }, subject: s, suffix: "" }, x.props, y.props);
  }
  const renamed = new Map(vars.pairs.filter(([x, y]) => x.name !== y.name).map(([x, y]) => [x.id, { from: x.name, to: y.name }]));

  const comps = match(a.components, b.components, c => c.id);
  const compEntity = (c: { id: string; name: string; class: string }) => ({ kind: "component" as const, id: c.id, name: c.name, class: c.class });
  for (const c of comps.removed) out.push({ op: "removed", ...compEntity(c), text: `Component removed: ${c.name} (${c.class})` });
  for (const c of comps.added) out.push({ op: "added", ...compEntity(c), text: `Component added: ${c.name} (${c.class})` });
  for (const [x, y] of comps.pairs) {
    const who = compEntity(y);
    if (x.name !== y.name) out.push({ op: "renamed", ...who, before: x.name, after: y.name, text: `Component renamed: ${x.name} → ${y.name} (${y.class})` });
    const s = `Component ${y.name}`;
    field(out, who, s, "class", x.class, y.class);
    field(out, who, s, "parent", x.parent, y.parent);
    diffProps(out, { kind: "property", owner: { kind: "component", id: y.id, name: y.name }, subject: s, suffix: "" }, x.props, y.props);
  }

  const graphs = match(a.graphs, b.graphs, g => g.id);
  const graphEntity = (g: Graph) => ({ kind: "graph" as const, id: g.id, name: g.name, type: g.kind });
  const nodes = (n: number) => (n === 1 ? "1 node" : `${n} nodes`);
  for (const g of graphs.removed) out.push({ op: "removed", ...graphEntity(g), text: `Graph removed: ${g.name} (${g.kind}, ${nodes(g.nodes.length)})` });
  for (const g of graphs.added) out.push({ op: "added", ...graphEntity(g), text: `Graph added: ${g.name} (${g.kind}, ${nodes(g.nodes.length)})` });
  for (const [x, y] of graphs.pairs) {
    if (x.name !== y.name) out.push({ op: "renamed", ...graphEntity(y), before: x.name, after: y.name, text: `Graph renamed: ${x.name} → ${y.name} (${y.kind})` });
    diffProps(out, { kind: "property", owner: { kind: "graph", id: y.id, name: y.name }, subject: `Graph ${y.name}`, suffix: "" }, x.props, y.props);
    diffGraph(renameVariables(x, renamed), y, out);
  }

  diffProps(out, { kind: "default", subject: "", suffix: "" }, a.defaults, b.defaults);
  diffProps(out, { kind: "property", owner: { kind: "blueprint", name: "Blueprint" }, subject: "Blueprint", suffix: "" }, a.props, b.props);
}

function diffOtherObjects(a: Snapshot["otherObjects"], b: Snapshot["otherObjects"], out: Change[]): void {
  const x = a ?? {}, y = b ?? {};
  const cls = (p: Props) => (typeof p.$class === "string" ? p.$class : "?");
  for (const path of Object.keys(x)) if (!(path in y)) out.push({ op: "removed", kind: "object", id: path, name: path, class: cls(x[path]), text: `Object removed: ${path} (${cls(x[path])})` });
  for (const path of Object.keys(y)) if (!(path in x)) out.push({ op: "added", kind: "object", id: path, name: path, class: cls(y[path]), text: `Object added: ${path} (${cls(y[path])})` });
  for (const path of Object.keys(y)) {
    if (path in x) diffProps(out, { kind: "property", owner: { kind: "object", id: path, name: path }, subject: `Object ${path}`, suffix: "" }, x[path], y[path]);
  }
}

export function diffSnapshots(a: Snapshot, b: Snapshot): Change[] {
  const out: Change[] = [];
  if (a.asset.class !== b.asset.class) {
    out.push({ op: "changed", kind: "asset", name: b.asset.path, field: "class", before: a.asset.class, after: b.asset.class,
      text: `Asset class changed: ${a.asset.class} → ${b.asset.class}` });
    return out;
  }
  if (a.blackboard && b.blackboard) diffBlackboard(a.blackboard, b.blackboard, out);
  if (a.blueprint && b.blueprint) diffBlueprint(a.blueprint, b.blueprint, out);
  diffOtherObjects(a.otherObjects, b.otherObjects, out);
  return out;
}
