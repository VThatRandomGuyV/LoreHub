/**
 * The model of one Godot text scene or resource, built from its parsed sections.
 *
 * Structural problems that leave something out of the comparison (a node without a name, a
 * resource without an id, an unknown section) are recorded in `problems` and make the
 * comparison partial; they never throw. Only a file that is not a Godot text resource at all
 * is refused (ModelError), as unsupported or malformed.
 */
import type { LimitationCode, UnreadableCode } from "@lorehub/core";
import { parseDocument, type Prop, type Section, type Value } from "./parse.ts";

/** Text formats this reader takes: 3 (Godot 4.x) and 4 (4.3+, for base64 PackedByteArray values). */
export const SUPPORTED_FORMATS: readonly string[] = ["3", "4"];

export class ModelError extends Error {
  /** unsupported: a real Godot file this reader does not take (binary, Godot 3 format); malformed: not readable as a Godot text resource. */
  readonly kind: "unsupported" | "malformed";
  /** For unsupported: why, as a typed code (#77). */
  readonly code: UnreadableCode;
  constructor(kind: "unsupported" | "malformed", message: string, code: UnreadableCode = "other") {
    super(message);
    this.name = "ModelError";
    this.kind = kind;
    this.code = code;
  }
}

export interface ExtResource {
  id: string;
  type?: string;
  path?: string;
  uid?: string;
}

export interface SubResource {
  id: string;
  type: string;
  props: Prop[];
}

/**
 * owned:    declared with `type=`: a node this scene creates. Its `unique_id` (4.6+) is its identity.
 * instance: declared with `instance=` (or `instance_placeholder=`): the root of an instanced scene.
 * override: neither: properties set on a node that comes from an instanced or inherited scene.
 *
 * Instance roots and overrides are matched by path only (owner decision, Track G
 * verification): Godot copies their unique_id from the instanced scene and re-assigns it on
 * clashes, so it does not identify them.
 */
export type NodeKind = "owned" | "instance" | "override";

export interface SceneNode {
  name: string;
  /** Path from the scene root: "." for the root, else "Parent/Name". */
  path: string;
  /** The `parent` attribute as written; undefined for the root. */
  parent?: string;
  kind: NodeKind;
  type?: string;
  instance?: Value;
  /** A valid unique_id, or "malformed" when the attribute is present but not a positive 31-bit integer. */
  uniqueId?: number | "malformed";
  groups?: Value[];
  /** Other attributes (index, node_paths, instance_placeholder, ...), compared as written. */
  attrs: Map<string, Value>;
  props: Prop[];
}

export interface Connection {
  signal: string;
  from: string;
  to: string;
  method: string;
  /** Every other attribute (flags, binds, unbinds, ...). */
  attrs: Map<string, Value>;
}

export interface GodotDocument {
  kind: "scene" | "resource";
  format: string;
  uid?: string;
  /** gd_resource: the resource type and script class. */
  type?: string;
  scriptClass?: string;
  ext: ExtResource[];
  sub: SubResource[];
  nodes: SceneNode[];
  connections: Connection[];
  editable: string[];
  /** gd_resource: the `[resource]` section's properties. */
  resource?: Prop[];
  /**
   * Things left out of the comparison, each one sentence with its typed code (processor version 7):
   * any of them makes the result partial.
   */
  problems: { code: LimitationCode; text: string }[];
}

const str = (v: Value | undefined): string | undefined => (v && v.t === "str" ? v.v : undefined);
/** An id written as a string (format 3+) or a number (older files). */
const idText = (v: Value | undefined): string | undefined => (v?.t === "str" ? v.v : v?.t === "num" ? v.text : undefined);

/** Decode and model a text file's bytes. Throws ModelError (or ParseError for malformed syntax). */
export function readDocument(bytes: Uint8Array): GodotDocument {
  return buildDocument(parseDocument(decodeText(bytes)));
}

/** A Godot text file's bytes as text. Throws ModelError for a binary resource, binary content or invalid UTF-8. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes.length >= 4) {
    const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (magic === "RSRC" || magic === "RSCC") throw new ModelError("unsupported", "binary Godot resource (.scn/.res format)");
  }
  if (bytes.includes(0)) throw new ModelError("unsupported", "binary content");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new ModelError("malformed", "not valid UTF-8 text");
  }
  return text;
}

export function buildDocument(sections: Section[]): GodotDocument {
  const head = sections[0];
  if (!head || (head.tag !== "gd_scene" && head.tag !== "gd_resource")) {
    throw new ModelError("malformed", "not a Godot text scene or resource (no [gd_scene] or [gd_resource] header)");
  }
  const formatValue = head.attrs.get("format");
  const format = formatValue?.t === "num" ? formatValue.text : "";
  if (!SUPPORTED_FORMATS.includes(format)) {
    const godot3 = format === "1" || format === "2";
    throw new ModelError("unsupported", godot3 ? `Godot 3 text format ${format}` : `unknown text format ${format || "(none)"}`, godot3 ? "godot_3" : "other");
  }
  const doc: GodotDocument = {
    kind: head.tag === "gd_scene" ? "scene" : "resource",
    format,
    ext: [], sub: [], nodes: [], connections: [], editable: [], problems: [],
  };
  const uid = str(head.attrs.get("uid"));
  if (uid !== undefined) doc.uid = uid;
  if (doc.kind === "resource") {
    const type = str(head.attrs.get("type"));
    const scriptClass = str(head.attrs.get("script_class"));
    if (type !== undefined) doc.type = type;
    if (scriptClass !== undefined) doc.scriptClass = scriptClass;
  }
  if (head.props.length > 0) doc.problems.push({ code: "field_not_compared", text: "properties under the file header were not compared" });

  let roots = 0;
  const unknown = new Set<string>();
  for (const sec of sections.slice(1)) {
    const noProps = () => {
      if (sec.props.length > 0) doc.problems.push({ code: "field_not_compared", text: `properties under a [${sec.tag}] section (line ${sec.line}) were not compared` });
    };
    switch (sec.tag) {
      case "ext_resource": {
        noProps();
        const id = idText(sec.attrs.get("id"));
        if (id === undefined) {
          doc.problems.push({ code: "identity_unresolved", text: `an external resource without an id (line ${sec.line}) was left out` });
          break;
        }
        const e: ExtResource = { id };
        const type = str(sec.attrs.get("type")), path = str(sec.attrs.get("path")), uid = str(sec.attrs.get("uid"));
        if (type !== undefined) e.type = type;
        if (path !== undefined) e.path = path;
        if (uid !== undefined) e.uid = uid;
        doc.ext.push(e);
        break;
      }
      case "sub_resource": {
        const id = idText(sec.attrs.get("id"));
        const type = str(sec.attrs.get("type"));
        if (id === undefined || type === undefined) {
          doc.problems.push({ code: "identity_unresolved", text: `a sub-resource without an id or type (line ${sec.line}) was left out` });
          break;
        }
        doc.sub.push({ id, type, props: sec.props });
        break;
      }
      case "node": {
        const node = readNode(sec, doc);
        if (!node) break;
        if (node.parent === undefined) roots++;
        doc.nodes.push(node);
        break;
      }
      case "connection": {
        noProps();
        const attrs = new Map(sec.attrs);
        const take = (k: string) => {
          const v = str(attrs.get(k));
          attrs.delete(k);
          return v;
        };
        const signal = take("signal"), from = take("from"), to = take("to"), method = take("method");
        if (signal === undefined || from === undefined || to === undefined || method === undefined) {
          doc.problems.push({ code: "identity_unresolved", text: `an incomplete connection (line ${sec.line}) was left out` });
          break;
        }
        doc.connections.push({ signal, from, to, method, attrs });
        break;
      }
      case "editable": {
        noProps();
        const path = str(sec.attrs.get("path"));
        if (path === undefined) doc.problems.push({ code: "identity_unresolved", text: `an [editable] section without a path (line ${sec.line}) was left out` });
        else doc.editable.push(path);
        break;
      }
      case "resource":
        if (doc.kind !== "resource" || doc.resource) doc.problems.push({ code: "field_not_compared", text: `an unexpected [resource] section (line ${sec.line}) was not compared` });
        else doc.resource = sec.props;
        break;
      default:
        unknown.add(sec.tag);
    }
  }
  for (const tag of [...unknown].sort()) doc.problems.push({ code: "field_not_compared", text: `[${tag}] sections are not read` });
  if (doc.kind === "scene" && doc.nodes.length > 0 && roots !== 1) doc.problems.push({ code: "identity_unresolved", text: `the scene has ${roots} root nodes` });
  return doc;
}

const NODE_KEYS = new Set(["name", "type", "parent", "instance", "unique_id", "groups"]);

function readNode(sec: Section, doc: GodotDocument): SceneNode | null {
  const name = str(sec.attrs.get("name"));
  if (name === undefined || name === "") {
    doc.problems.push({ code: "identity_unresolved", text: `a node without a name (line ${sec.line}) was left out` });
    return null;
  }
  const parent = str(sec.attrs.get("parent"));
  if (sec.attrs.has("parent") && parent === undefined) {
    doc.problems.push({ code: "identity_unresolved", text: `a node with a malformed parent (line ${sec.line}) was left out` });
    return null;
  }
  const type = str(sec.attrs.get("type"));
  const instance = sec.attrs.get("instance");
  const kind: NodeKind = instance !== undefined || sec.attrs.has("instance_placeholder") ? "instance" : type !== undefined ? "owned" : "override";
  const attrs = new Map<string, Value>();
  for (const [k, v] of sec.attrs) if (!NODE_KEYS.has(k)) attrs.set(k, v);
  const node: SceneNode = {
    name,
    path: parent === undefined ? "." : parent === "." ? name : `${parent}/${name}`,
    kind, attrs, props: sec.props,
  };
  if (parent !== undefined) node.parent = parent;
  if (type !== undefined) node.type = type;
  if (instance !== undefined) node.instance = instance;
  const id = sec.attrs.get("unique_id");
  if (id !== undefined) {
    const n = id.t === "num" && /^\d{1,10}$/.test(id.text) ? Number(id.text) : NaN;
    node.uniqueId = Number.isSafeInteger(n) && n > 0 && n <= 0x7fffffff ? n : "malformed";
  }
  const groups = sec.attrs.get("groups");
  if (groups !== undefined) {
    if (groups.t === "arr") node.groups = groups.items;
    else attrs.set("groups", groups); // not a list: compared as written
  }
  return node;
}
