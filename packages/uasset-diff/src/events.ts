/**
 * Change events: the diff's output contract.
 *
 * An event is data only. It names what changed by stable identity (`id`: a
 * GUID, a Blackboard key-type subobject, or an object path) and carries the
 * values on both sides. Text for humans is a separate layer (format.ts) and is
 * never needed to interpret an event.
 *
 * Object references in `before`/`after` of reference fields (class, parent,
 * base class, enum, type) are full paths when the snapshot has them, e.g.
 * "/Script/Engine.Actor". The text layer shortens them for display.
 */
import type { Value } from "./uasset/props.ts";

export type Op = "added" | "removed" | "renamed" | "changed" | "rewired";
export type Kind =
  | "asset" | "blackboard" | "key" | "blueprint" | "interface" | "variable" | "component" | "widget" | "animation" | "compiled"
  | "graph" | "node" | "pin" | "link" | "default" | "property" | "object" | "package";

/** Data compared only as bytes: its size and a hash (generic comparison, generic.ts). */
export type Opaque = { bytes: number; hash: string };

/** The entity a pin or property belongs to. */
export interface Owner { kind: Kind; id?: string; name: string }
export interface GraphRef { id: string; name: string }
/** One end of a link. `nodeName` is the node's label (title, plus position when the title is not unique). */
export interface Endpoint { node: string; nodeName: string; pin: string }

interface Base {
  /** Stable id of the entity, when it has one. */
  id?: string;
  /** The entity's name after the change (before it, if removed). For properties and defaults: the property path. */
  name: string;
  /** The graph a node, pin or link is in. */
  graph?: GraphRef;
  /**
   * Widget Blueprints: a change in the compiled copy of the widgets and animations, which the
   * generated class holds. Only what that copy does not share with the Blueprint's own changes is
   * listed; CompiledCopyEvent counts the rest.
   */
  compiled?: true;
}

/** An entity that exists on one side only. */
export interface EntityEvent extends Base {
  op: "added" | "removed";
  kind: "key" | "variable" | "component" | "widget" | "animation" | "graph" | "node" | "interface" | "object";
  /** Key or variable type label; for graphs, the graph kind. */
  type?: string;
  /** Component, widget, animation, node or object class. */
  class?: string;
  /** Widgets: the panel the widget is (or was) in. */
  parent?: string;
  /** Widgets: the one before it in that panel, null for the first of several. */
  previous?: string | null;
  /** Nodes: links on the node (they are not listed one by one). */
  links?: number;
  /** Graphs: node count. */
  nodes?: number;
  /** With `compiled`: the Blueprint has the same line for it, but what is in the copy's is not the same. */
  differs?: true;
}

/** Same id on both sides, different name. */
export interface RenameEvent extends Base {
  op: "renamed";
  kind: "key" | "variable" | "component" | "widget" | "animation" | "graph";
  before: string;
  after: string;
  type?: string;
  class?: string;
}

/** A named field of a matched entity changed. */
export interface FieldEvent extends Base {
  op: "changed";
  kind: "asset" | "blackboard" | "key" | "blueprint" | "variable" | "component" | "widget" | "animation" | "node" | "object";
  /**
   * e.g. "type", "class", "parent class", "default", "title", "enabled", "comment". An "order of ..."
   * lists names both sides have, from the first to the last one that is in another place.
   */
  field: string;
  before: unknown;
  after: unknown;
  type?: string;
  class?: string;
  /** Field "parent" of a widget: the one before it in the panel it is in now, null for the first of several. */
  previous?: string | null;
}

/**
 * Widget Blueprints: `same` of the `of` changes listed for the widgets and animations are in the
 * compiled copy too, with the very same content. They are not listed a second time.
 */
export interface CompiledCopyEvent extends Base {
  op: "changed";
  kind: "compiled";
  same: number;
  of: number;
}

/**
 * A saved property no named field covers (the catch-all), or a class default.
 * Properties are saved only when they differ from the inherited value (class
 * default or parent class); `inherited` names the side that was not saved.
 */
export interface PropertyEvent extends Base {
  op: "added" | "removed" | "changed";
  kind: "property" | "default";
  owner?: Owner;
  before?: Value;
  after?: Value;
  inherited?: "before" | "after";
  /**
   * Class defaults only, set when the property is (or may be) one of this Blueprint's own
   * variables rather than a property of the parent class:
   * - "added" / "removed": the variable itself (matched by GUID) was added or removed in
   *   this change. Only the variable's own default is op "added" / "removed" with this
   *   origin; elements and members inside a default are ordinary changes.
   * - "own": the variable exists on both sides (same GUID; its default is compared under
   *   each side's name, so it follows a rename). It is not a parent class property: a side
   *   where its value was not saved holds the type's zero value (false, 0, empty, None).
   * - "unknown": the property can't be attributed (the variables could not all be decoded,
   *   or its name belongs to a variable that can't be matched by GUID), so what an unsaved
   *   side holds, or whether the property existed there, is not known. That side is left
   *   out of the event (no `before` / `after`), even for a bool.
   * Absent: a property declared by a parent class; an unsaved side holds the parent class value.
   */
  variable?: "added" | "removed" | "own" | "unknown";
  /**
   * Generic comparison only: the side named by `inherited` did not save the property, and its
   * value there (the class default) is unknown. Never inferred, not even for a bool.
   */
  unsaved?: "unknown";
}

/**
 * Generic comparison: a region of the package outside its exports (uasset/layout.ts) differs.
 * Its bytes are not decoded; `name` says what the region is, and what it is not.
 */
export interface PackageDataEvent extends Base {
  op: "added" | "removed" | "changed";
  kind: "package";
  region: "after-exports" | "trailer" | "gap";
  before?: Opaque;
  after?: Opaque;
}

export interface PinEvent extends Base {
  op: "added" | "removed" | "changed";
  kind: "pin";
  owner: Owner;
  graph: GraphRef;
  /** Added/removed pins: the pin type label. */
  type?: string;
  /**
   * - "type": the pin type.
   * - "default": the value typed into the pin (its saved default).
   * - "value": an input pin gained or lost its connection, so what it uses changed between that
   *   default (a string) and what is linked to it (PinSources). One event for both: there is no
   *   "default" event, and no link event, for the same change.
   */
  field?: "type" | "default" | "value";
  before?: unknown;
  after?: unknown;
  /** Field "default" of an input pin: neither side uses it (the pin is linked, or split into its members). */
  unused?: true;
}

/** The most sources PinSources names. Only an object input, such as a call's target, takes several links. */
export const MAX_PIN_SOURCES = 4;

/** What is linked to an input pin. While it is linked, the pin's default is not used. */
export interface PinSources {
  /** Links into the pin. */
  links: number;
  /** The outputs they come from, at most MAX_PIN_SOURCES. One the data does not identify is only counted in `links`. */
  from: PinSource[];
  /** The default the pin still holds. The editor resets it to the type's own when the pin is linked. */
  default: string;
}

/** An output pin a value comes from. */
export interface PinSource extends Endpoint {
  /** The node has no other output with a value, so its name is enough. */
  only?: true;
  /** Reroute nodes in between: they lay out the wire and pass the value on. */
  reroutes?: number;
}

/** What is linked to a pin, as opposed to a value typed into it (PinEvent field "value"). */
export const isPinSources = (v: unknown): v is PinSources =>
  !!v && typeof v === "object" && typeof (v as PinSources).links === "number" && Array.isArray((v as PinSources).from);

export interface LinkEvent extends Base {
  op: "added" | "removed" | "rewired";
  kind: "link";
  graph: GraphRef;
  /** The link after the change (before it, if removed). */
  from: Endpoint;
  to: Endpoint;
  /** Rewired: the end that moved, and where it was. */
  end?: "from" | "to";
  before?: Endpoint;
  /** `from` (and for a rewired "from" end, `before`) is a reroute node: the output behind it, where the value comes from. */
  source?: PinSource;
  sourceBefore?: PinSource;
}

export type ChangeEvent = EntityEvent | RenameEvent | FieldEvent | CompiledCopyEvent | PropertyEvent | PinEvent | LinkEvent | PackageDataEvent;

/** An event with its text rendering, as the CLI's JSON output carries it. */
export type Change = ChangeEvent & { text: string };
