/**
 * Diff two snapshots into one human-readable line per change.
 *
 * Entities are matched by `id` (a GUID, or the Blackboard key-type
 * subobject), never by name, so a rename is reported as a rename and not as
 * remove + add. Only unmatched entities are reported as added or removed.
 */
import type { BlackboardKey, Graph, GraphNode, Snapshot } from "./snapshot.ts";

interface Matched<T> { pairs: [T, T][]; removed: T[]; added: T[] }

function match<T>(before: T[], after: T[], id: (x: T) => string, fallback?: (a: T, b: T) => boolean): Matched<T> {
  const byId = new Map(after.map(x => [id(x), x]));
  const pairs: [T, T][] = [];
  const removed: T[] = [];
  const used = new Set<T>();
  for (const a of before) {
    const b = byId.get(id(a));
    if (b && !used.has(b)) { pairs.push([a, b]); used.add(b); } else removed.push(a);
  }
  let added = after.filter(b => !used.has(b));
  if (fallback) {
    for (const a of [...removed]) {
      const b = added.find(x => fallback(a, x));
      if (!b) continue;
      pairs.push([a, b]);
      removed.splice(removed.indexOf(a), 1);
      added = added.filter(x => x !== b);
    }
  }
  return { pairs, removed, added };
}

const q = (s: string) => JSON.stringify(s);

function field(out: string[], subject: string, label: string, a: unknown, b: unknown): void {
  if (a === b) return;
  const fmt = (v: unknown) => (v === null || v === "" ? "(none)" : typeof v === "string" ? v : JSON.stringify(v));
  out.push(`${subject}: ${label} ${fmt(a)} → ${fmt(b)}`);
}

// ── Blackboard ─────────────────────────────────────────────────────────────

function diffBlackboard(a: NonNullable<Snapshot["blackboard"]>, b: NonNullable<Snapshot["blackboard"]>, out: string[]): void {
  field(out, "Blackboard", "parent", a.parent, b.parent);
  const m = match<BlackboardKey>(a.keys, b.keys, k => k.id, (x, y) => x.index === y.index && x.keyType === y.keyType);
  for (const k of m.removed) out.push(`Key removed: ${k.keyName} (${k.keyType})`);
  for (const k of m.added) out.push(`Key added: ${k.keyName} (${k.keyType})`);
  for (const [x, y] of m.pairs) {
    if (x.keyName !== y.keyName) out.push(`Key renamed: ${x.keyName} → ${y.keyName} (${y.keyType})`);
    const s = `Key ${y.keyName}`;
    field(out, s, "type", x.keyType, y.keyType);
    field(out, s, "base class", x.baseClass, y.baseClass);
    field(out, s, "enum", x.enumType, y.enumType);
    field(out, s, "instance synced", x.isInstanceSynced, y.isInstanceSynced);
    field(out, s, "category", x.category, y.category);
    field(out, s, "description", x.description, y.description);
  }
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

function diffGraph(ga: Graph, gb: Graph, out: string[]): void {
  const where = ` (${gb.name})`;
  const labelA = labeler(ga), labelB = labeler(gb);
  const m = match<GraphNode>(ga.nodes, gb.nodes, n => n.id);

  const plural = (n: number) => (n === 1 ? "1 link" : `${n} links`);
  for (const n of m.removed) {
    const l = countLinks(n);
    out.push(`Node removed: ${labelA(n)}${where.slice(0, -1)}${l ? `, ${plural(l)}` : ""})`);
  }
  for (const n of m.added) {
    const l = countLinks(n);
    out.push(`Node added: ${labelB(n)}${where.slice(0, -1)}${l ? `, ${plural(l)}` : ""})`);
  }

  for (const [x, y] of m.pairs) {
    const s = labelB(y);
    if (x.title !== y.title) out.push(`Node changed: ${labelA(x)} → ${s}${where}`);
    if (x.class !== y.class) out.push(`Node ${s}: class ${x.class} → ${y.class}${where}`);
    if (x.enabled !== y.enabled) out.push(`Node ${y.enabled ? "enabled" : "disabled"}: ${s}${where}`);
    if (x.comment !== y.comment) out.push(`Node ${s}: comment ${q(x.comment)} → ${q(y.comment)}${where}`);

    const pins = match(x.pins, y.pins, p => `${p.direction}:${p.name}`);
    for (const p of pins.removed) out.push(`Pin removed: ${s}.${p.name}${where}`);
    for (const p of pins.added) out.push(`Pin added: ${s}.${p.name} (${p.type})${where}`);
    for (const [pa, pb] of pins.pairs) {
      if (pa.type !== pb.type) out.push(`Pin type changed: ${s}.${pb.name} ${pa.type} → ${pb.type}${where}`);
      if (pa.defaultValue !== pb.defaultValue) {
        out.push(`Pin default changed: ${s}.${pb.name} ${q(pa.defaultValue)} → ${q(pb.defaultValue)}${where}`);
      }
    }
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
  const describe = (key: string, nodes: Map<string, GraphNode>, label: (n: GraphNode) => string) => {
    const [[fn, fp], [tn, tp]] = endpoints(key);
    const name = (id: string) => (nodes.get(id) ? label(nodes.get(id)!) : id);
    return `${name(fn)}.${fp} → ${name(tn)}.${tp}`;
  };
  const la = links(ga), lb = links(gb);
  const removedLinks = [...la].filter(k => !lb.has(k) && !endpoints(k).some(([n]) => gone.has(n)));
  let addedLinks = [...lb].filter(k => !la.has(k) && !endpoints(k).some(([n]) => fresh.has(n)));

  // A removed and an added link that share one end are a rewire, not two changes.
  const pin = (nodes: Map<string, GraphNode>, label: (n: GraphNode) => string, [n, p]: string[]) =>
    `${nodes.get(n) ? label(nodes.get(n)!) : n}.${p}`;
  for (const r of removedLinks) {
    const [rFrom, rTo] = endpoints(r);
    const sameEnd = (k: string) => {
      const [from, to] = endpoints(k);
      return from.join("/") === rFrom.join("/") || to.join("/") === rTo.join("/");
    };
    const a = addedLinks.find(sameEnd);
    if (!a) {
      out.push(`Link removed: ${describe(r, nodeA, labelA)}${where}`);
      continue;
    }
    addedLinks = addedLinks.filter(k => k !== a);
    const [aFrom, aTo] = endpoints(a);
    if (aTo.join("/") === rTo.join("/")) {
      // The input stayed; its source moved.
      out.push(`Link rewired: ${pin(nodeB, labelB, aTo)} ← ${pin(nodeB, labelB, aFrom)} (was ${pin(nodeA, labelA, rFrom)})${where}`);
    } else {
      // The output stayed; its target moved.
      out.push(`Link rewired: ${pin(nodeB, labelB, aFrom)} → ${pin(nodeB, labelB, aTo)} (was ${pin(nodeA, labelA, rTo)})${where}`);
    }
  }
  for (const a of addedLinks) out.push(`Link added: ${describe(a, nodeB, labelB)}${where}`);
}

function diffBlueprint(a: NonNullable<Snapshot["blueprint"]>, b: NonNullable<Snapshot["blueprint"]>, out: string[]): void {
  field(out, "Blueprint", "parent class", a.parentClass, b.parentClass);
  for (const i of b.interfaces) if (!a.interfaces.includes(i)) out.push(`Interface added: ${i}`);
  for (const i of a.interfaces) if (!b.interfaces.includes(i)) out.push(`Interface removed: ${i}`);

  const vars = match(a.variables, b.variables, v => v.id);
  for (const v of vars.removed) out.push(`Variable removed: ${v.name} (${v.type})`);
  for (const v of vars.added) out.push(`Variable added: ${v.name} (${v.type})`);
  for (const [x, y] of vars.pairs) {
    if (x.name !== y.name) out.push(`Variable renamed: ${x.name} → ${y.name} (${y.type})`);
    const s = `Variable ${y.name}`;
    field(out, s, "type", x.type, y.type);
    field(out, s, "category", x.category, y.category);
    field(out, s, "default", x.defaultValue, y.defaultValue);
  }

  const comps = match(a.components, b.components, c => c.id);
  for (const c of comps.removed) out.push(`Component removed: ${c.name} (${c.class})`);
  for (const c of comps.added) out.push(`Component added: ${c.name} (${c.class})`);
  for (const [x, y] of comps.pairs) {
    if (x.name !== y.name) out.push(`Component renamed: ${x.name} → ${y.name} (${y.class})`);
    const s = `Component ${y.name}`;
    field(out, s, "class", x.class, y.class);
    field(out, s, "parent", x.parent, y.parent);
  }

  const graphs = match(a.graphs, b.graphs, g => g.id);
  for (const g of graphs.removed) out.push(`Graph removed: ${g.name} (${g.kind}, ${g.nodes.length} nodes)`);
  for (const g of graphs.added) out.push(`Graph added: ${g.name} (${g.kind}, ${g.nodes.length} nodes)`);
  for (const [x, y] of graphs.pairs) {
    if (x.name !== y.name) out.push(`Graph renamed: ${x.name} → ${y.name} (${y.kind})`);
    diffGraph(x, y, out);
  }

  // A class default is saved only when it differs from the parent class's
  // value, so a property can appear or vanish without its other value being in
  // the file. For a boolean the missing value is still known: it's the opposite.
  const keys = [...new Set([...Object.keys(a.defaults), ...Object.keys(b.defaults)])].sort();
  const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  for (const k of keys) {
    const x = a.defaults[k], y = b.defaults[k];
    if (x === y) continue;
    if (x === undefined) {
      out.push(typeof y === "boolean"
        ? `Default changed: ${k} ${!y} → ${y} (was the parent class value)`
        : `Default set: ${k} = ${show(y)} (was the parent class value)`);
    } else if (y === undefined) {
      out.push(typeof x === "boolean"
        ? `Default changed: ${k} ${x} → ${!x} (now the parent class value)`
        : `Default reset to the parent class value: ${k} (was ${show(x)})`);
    } else {
      out.push(`Default changed: ${k} ${show(x)} → ${show(y)}`);
    }
  }
}

export function diffSnapshots(a: Snapshot, b: Snapshot): string[] {
  const out: string[] = [];
  if (a.asset.class !== b.asset.class) {
    out.push(`Asset class changed: ${a.asset.class} → ${b.asset.class}`);
    return out;
  }
  if (a.blackboard && b.blackboard) diffBlackboard(a.blackboard, b.blackboard, out);
  if (a.blueprint && b.blueprint) diffBlueprint(a.blueprint, b.blueprint, out);
  return out;
}
