/**
 * Text rendering of change events: one line per event. Presentation only;
 * nothing here decides what changed.
 */
import { isPinSources, type ChangeEvent, type Endpoint, type Kind, type Owner, type PinSources, type PropertyEvent } from "./events.ts";
import type { Value } from "./uasset/props.ts";

const LABEL: Partial<Record<Kind, string>> = {
  key: "Key", variable: "Variable", component: "Component", widget: "Widget", animation: "Animation",
  graph: "Graph", node: "Node", interface: "Interface", object: "Object", pin: "Pin", link: "Link",
};

const q = (s: unknown) => JSON.stringify(s);
const isObj = (v: unknown): v is Record<string, Value> => !!v && typeof v === "object" && !Array.isArray(v);
const isUnparsed = (v: unknown) => isObj(v) && "$unparsed" in v;
const show = (v: unknown): string => (isUnparsed(v) ? "(undecoded)" : typeof v === "string" ? v : JSON.stringify(v));
const none = (v: unknown) => (isUnparsed(v) ? "(undecoded)" : v === null || v === undefined || v === "" ? "(none)" : typeof v === "string" ? v : JSON.stringify(v));
/** A list of names, e.g. an order. */
const names = (v: unknown) => (Array.isArray(v) ? v.join(", ") : none(v));

/** Object paths inside a value, e.g. "/Script/Engine.Actor" or "/Game/AI/BP_Foo.BP_Foo_C". */
const OBJECT_PATH = /\/[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)*\.[A-Za-z0-9_]+(?:[.:][A-Za-z0-9_]+)*/g;
const shortRefs = (s: string) => s.replace(OBJECT_PATH, p => p.split(/[.:]/).pop()!);
/** Fields whose values are object references or types built from them. */
const REF_FIELDS = new Set(["class", "parent", "parent class", "base class", "enum", "type"]);

/** Short names for display, unless shortening makes the two sides look equal. */
function pair(field: string, a: unknown, b: unknown): [string, string] {
  if (REF_FIELDS.has(field) && typeof a === "string" && typeof b === "string") {
    const sa = shortRefs(a), sb = shortRefs(b);
    if (sa !== sb) return [sa, sb];
  }
  return [names(a), names(b)];
}

const ownerSubject = (o: Owner) => (o.kind === "blackboard" || o.kind === "blueprint" ? o.name : `${LABEL[o.kind] ?? o.kind} ${o.name}`);
const subject = (kind: Kind, name: string) => (kind === "blackboard" || kind === "blueprint" ? name : `${LABEL[kind] ?? kind} ${name}`);
const pin = (e: Endpoint) => `${e.nodeName}.${e.pin}`;
/** An Opaque value (events.ts) or a large array: its size, for display. */
const isOpaque = (v: unknown): v is { bytes: number; hash: string } => isObj(v) && typeof v.bytes === "number" && typeof v.hash === "string";
const isLargeArray = (v: unknown): v is { $array: number } => isObj(v) && typeof v.$array === "number";
const byteSize = (n: number) => (n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1024 / 1024).toFixed(1)} MiB`);
const sizes = (a: unknown, b: unknown) =>
  `${isOpaque(a) ? byteSize(a.bytes) : "none"} → ${isOpaque(b) ? byteSize(b.bytes) : "none"}`;
const elements = (v: unknown) => (isLargeArray(v) ? v.$array : Array.isArray(v) ? v.length : 0);
const plural = (n: number, one: string) => (n === 1 ? `1 ${one}` : `${n} ${one}s`);

/** Where in its new panel a moved widget is (events.ts `previous`): " (after Title)". */
export const placeText = (previous: string | null | undefined): string =>
  (previous === undefined ? "" : previous === null ? " (first in it)" : ` (after ${previous})`);

const reroutes = (n: number) => (n === 1 ? "a reroute" : plural(n, "reroute"));

/** Where a linked pin's value comes from: "from Get Health", "from Break Hit.Location (through a reroute)". */
export function sourcesText(s: PinSources): string {
  if (s.from.length === 0) return "from a node that could not be read";
  const names = s.from.map(f => `${f.only ? f.nodeName : pin(f)}${f.reroutes ? ` (through ${reroutes(f.reroutes)})` : ""}`);
  const more = s.links - names.length;
  return `from ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

export function describe(e: ChangeEvent): string {
  if (e.compiled) {
    const { compiled, ...own } = e;
    return `Compiled copy: ${describe(own as ChangeEvent).replace(/^Blueprint: /, "")}${"differs" in e ? ", not the same as the Blueprint's" : ""}`;
  }
  const where = e.graph ? ` (${e.graph.name})` : "";
  switch (e.kind) {
    case "link": {
      // A reroute only lays out the wire: the output behind it is what the value comes from.
      const now = e.source ?? e.from, was = e.sourceBefore ?? e.before;
      const via = e.source?.reroutes ?? 0, wasVia = e.sourceBefore?.reroutes ?? 0;
      if (e.op === "rewired" && e.end === "from") {
        if ((via || wasVia) && was && now.node === was.node && now.pin === was.pin) {
          const route = via === wasVia ? `through ${via === 1 ? "another reroute" : "other reroutes"}` : via ? `now through ${reroutes(via)}` : `no longer through ${reroutes(wasVia)}`;
          return `Link rewired: ${pin(e.to)} ← ${pin(now)} (same source, ${route})${where}`;
        }
        const other = was && was.node !== now.node && pin(was) === pin(now) ? "another " : ""; // two nodes that read the same
        return `Link rewired: ${pin(e.to)} ← ${pin(now)}${via ? `, through ${reroutes(via)}` : ""} (was ${other}${was ? pin(was) : "?"})${where}`;
      }
      const ends = `${pin(now)} → ${pin(e.to)}${via ? `, through ${reroutes(via)}` : ""}`;
      return e.op === "rewired" ? `Link rewired: ${ends} (was ${e.before ? pin(e.before) : "?"})${where}` : `Link ${e.op}: ${ends}${where}`;
    }
    case "pin": {
      const at = `${e.owner.name}.${e.name}`;
      if (e.op === "removed") return `Pin removed: ${at}${where}`;
      if (e.op === "added") return `Pin added: ${at} (${e.type})${where}`;
      if (e.field === "type") { const [a, b] = pair("type", e.before, e.after); return `Pin type changed: ${at} ${a} → ${b}${where}`; }
      if (e.field === "value") {
        const uses = (v: unknown) => (isPinSources(v) ? sourcesText(v) : q(v));
        return `Pin ${isPinSources(e.after) ? "connected" : "disconnected"}: ${at} ${uses(e.before)} → ${uses(e.after)}${where}`;
      }
      return `Pin default changed${e.unused ? ", not in use" : ""}: ${at} ${q(e.before)} → ${q(e.after)}${where}`;
    }
    case "property":
    case "default":
      return describeProperty(e as Extract<ChangeEvent, { kind: "property" | "default" }>) + where;
    case "compiled":
      return `Compiled copy: has ${e.same === e.of ? "the same" : `${e.same} of the`} ${e.of === 1 ? "change" : plural(e.of, "change")} to widgets and animations, not listed again`;
    case "package":
      if (e.op === "changed") return `Package data changed, not decoded: ${e.name} (${sizes(e.before, e.after)})`;
      return `Package data ${e.op}, not decoded: ${e.name} (${byteSize((e.after ?? e.before)?.bytes ?? 0)})`;
  }
  switch (e.op) {
    case "added":
    case "removed": {
      const what = `${LABEL[e.kind]} ${e.op}: ${e.kind === "interface" ? shortRefs(e.name) : e.name}`;
      if (e.kind === "graph") return `${what} (${e.type}, ${plural(e.nodes ?? 0, "node")})`;
      if (e.kind === "node") return `${what} (${e.graph?.name}${e.links ? `, ${plural(e.links, "link")}` : ""})`;
      if (e.kind === "interface" || e.kind === "animation") return what;
      if (e.kind === "widget") return `${what} (${e.class}${e.parent ? `, ${e.previous === null ? "first " : ""}in ${e.parent}${e.previous ? ` after ${e.previous}` : ""}` : ""})`;
      return `${what} (${e.kind === "component" || e.kind === "object" ? e.class : e.type})`;
    }
    case "renamed":
      if (e.kind === "animation") return `Animation renamed: ${e.before} → ${e.after}`;
      return `${LABEL[e.kind]} renamed: ${e.before} → ${e.after} (${e.type ?? e.class})`;
    case "changed": {
      if (e.kind === "asset") return `Asset class changed: ${e.before} → ${e.after}`;
      if (e.kind === "node" && e.field === "title") return `Node changed: ${e.before} → ${e.after}${where}`;
      if (e.kind === "node" && e.field === "enabled") return `Node ${e.after ? "enabled" : "disabled"}: ${e.name}${where}`;
      if (e.kind === "node" && e.field === "comment") return `Node ${e.name}: comment ${q(e.before)} → ${q(e.after)}${where}`;
      const [a, b] = pair(e.field, e.before, e.after);
      return `${subject(e.kind, e.name)}: ${e.field} ${a} → ${b}${placeText(e.previous)}${where}`;
    }
  }
  const unknown: never = e;
  return JSON.stringify(unknown);
}

function describeProperty(e: Extract<ChangeEvent, { kind: "property" | "default" }>): string {
  const defaults = e.kind === "default";
  const was = defaults ? "the parent class value" : "the default";
  const head = defaults ? "Default changed: " : `${e.owner ? ownerSubject(e.owner) : ""}: `;
  const path = e.name;
  if (path === "$native" || path.endsWith(".$native")) {
    const at = path === "$native" ? "" : `${path.slice(0, -".$native".length)} `;
    // Generic comparison: native data is an Opaque value with its size.
    if (isOpaque(e.before) && isOpaque(e.after)) return `${head}${at}native data changed, not decoded (${sizes(e.before, e.after)})`;
    return `${head}${at}undecoded native data changed`;
  }
  if (path === "$object") return `${head}changed, compared as bytes because its properties could not be decoded (${sizes(e.before, e.after)})`;
  if (isLargeArray(e.before) || isLargeArray(e.after)) {
    return `${head}${path} changed (${elements(e.before)} → ${elements(e.after)} elements; compared as a whole)`;
  }
  if (e.unsaved === "unknown") {
    return e.inherited === "before"
      ? `${head}${path} = ${show(e.after)} (previously not saved: the class default, value unknown)`
      : `${head}${path} no longer saved (was ${show(e.before)}; now the class default, value unknown)`;
  }
  if (defaults && e.variable) {
    const text = describeVariableDefault(e, path);
    if (text) return text;
  }
  if (e.op === "added") return defaults ? `Default added: ${path} = ${show(e.after)}` : `${head}${path} added: ${show(e.after)}`;
  if (e.op === "removed") return defaults ? `Default removed: ${path} (was ${show(e.before)})` : `${head}${path} removed (was ${show(e.before)})`;
  if (e.inherited === "before") {
    if (typeof e.after === "boolean") return `${head}${path} ${e.before} → ${e.after} (was ${was})`;
    return defaults ? `Default set: ${path} = ${show(e.after)} (was ${was})` : `${head}${path} = ${show(e.after)} (was ${was})`;
  }
  if (e.inherited === "after") {
    if (typeof e.before === "boolean") return `${head}${path} ${e.before} → ${e.after} (now ${was})`;
    return defaults ? `Default reset to ${was}: ${path} (was ${show(e.before)})` : `${head}${path} reset to ${was} (was ${show(e.before)})`;
  }
  if (isUnparsed(e.before) || isUnparsed(e.after)) return `${head}${path} changed (undecoded value)`;
  return `${head}${path} ${show(e.before)} → ${show(e.after)}`;
}

/**
 * A class default of one of the Blueprint's own variables (PropertyEvent.variable), or
 * null to use the ordinary wording. Such a default is never "the parent class value": the
 * parent does not have the property. Unsaved means the type's zero value for the variable
 * itself, or the struct's default for a member inside it.
 */
function describeVariableDefault(e: PropertyEvent, path: string): string | null {
  // Lifecycle wording only for the default of a variable added or removed in this change.
  if (e.op === "added") return e.variable === "added" ? `Default added: ${path} = ${show(e.after)} (new variable)` : null;
  if (e.op === "removed") return e.variable === "removed" ? `Default removed: ${path} (was ${show(e.before)}; variable removed)` : null;
  if (!e.inherited) return null;
  // Unknown origin: the unsaved side may be a parent value, a zero value or no property at all.
  if (e.variable === "unknown") {
    return e.inherited === "before"
      ? `Default set: ${path} = ${show(e.after)} (previous value unknown)`
      : `Default no longer saved: ${path} (was ${show(e.before)}; new value unknown)`;
  }
  if (typeof e.before === "boolean" && typeof e.after === "boolean") return `Default changed: ${path} ${e.before} → ${e.after}`;
  const unsaved = /[.[]/.test(path) ? "the default" : "the zero value";
  return e.inherited === "before"
    ? `Default set: ${path} = ${show(e.after)} (was ${unsaved})`
    : `Default reset to ${unsaved}: ${path} (was ${show(e.before)})`;
}
