/**
 * Read-only MCP search (docs/mcp.md, "Rows the evidence can't decide"): what a stored row stands for
 * without listing it.
 *
 * The handlers write one row for a whole thing that was added or removed (a node, an object, a
 * graph, an animation curve) and don't list what was in it. Past a display cap of their own they
 * write one row that only counts the rest. Such a row can't answer "no" to a filter that its content
 * might satisfy (issue #82), and it still decides every other filter, by its object's name for example.
 *
 * An entry names what a change *inside* such a thing would be listed under. mcp-unlisted.test.ts
 * checks the tables against rows the handlers really write; a whole thing of a kind that is not in
 * them is taken to leave out everything.
 */
import type { ProjectedRecord } from "@lorehub/api-types";

export interface Unlisted {
  /** Whether a property whose path contains this lower-case text may be left out. */
  property: (text: string) => boolean;
  /** Kinds of rows that may be left out, besides the row's own. */
  kinds: "any" | readonly string[];
  /** Objects besides the row's own may be left out. */
  objects?: true;
  /** Rows of another operation may be left out. (What is in a whole thing came or went with it.) */
  operations?: true;
  /** The row's text, ids and values show all of it, so `query` is decided. */
  shown?: true;
}

type Table = Readonly<Record<string, Readonly<Record<string, Unlisted | null>>>>;

const any = () => true;
const named = (...names: string[]) => (text: string) => names.some(n => n.toLowerCase().includes(text));

const EVERYTHING: Unlisted = { property: any, kinds: "any", objects: true };
const ITS_PROPERTIES: Unlisted = { property: any, kinds: ["property"] };

/** By handler and kind: things added or removed as a whole (rows without a property path). null: the row says it all. */
export const WHOLE_ROWS: Table = {
  "godot-diff": {
    node: { property: any, kinds: ["group"] },
    sub_resource: { property: any, kinds: [] },
    connection: { property: named("@flags", "@binds", "@unbinds", "@from_uid_path", "@to_uid_path"), kinds: [] },
    ext_resource: { property: named("@path", "@type"), kinds: [] },
    editable: null,
  },
  "unity-diff": {
    object: { property: any, kinds: "any" },
    // The three references, and what Unity also writes on the placeholder of a script (MonoBehaviour).
    placeholder: {
      property: named("m_CorrespondingSourceObject", "m_PrefabInstance", "m_PrefabAsset", "m_GameObject", "m_Enabled", "m_EditorHideFlags", "m_Script", "m_Name", "m_EditorClassIdentifier"),
      kinds: [],
    },
  },
  // A graph or a node went with its nodes, pins, links and nested graphs.
  "uasset-diff": {
    graph: EVERYTHING, node: EVERYTHING,
    component: ITS_PROPERTIES, widget: ITS_PROPERTIES, animation: ITS_PROPERTIES, variable: ITS_PROPERTIES, key: ITS_PROPERTIES, object: ITS_PROPERTIES,
    interface: null, link: null,
  },
};

/** By handler and kind: entries of a list that were added or removed, each under its own property path. */
export const ENTRY_ROWS: Table = {
  "godot-diff": {
    input_action: { property: named("deadzone", "events"), kinds: ["input_event", "setting"], shown: true },
  },
  "unity-diff": {
    curve: { property: any, kinds: ["key"] },
    key: { property: any, kinds: [] },
    event: { property: any, kinds: [] },
    entry: { property: any, kinds: [] },
    // Their rows show all of an entry, but only what it is matched on is in the property path.
    scene: { property: named("enabled", "path", "guid"), kinds: [], shown: true },
    override: { property: named("target", "propertyPath", "value", "objectReference"), kinds: [], shown: true },
    set: { property: named("targetCorrespondingSourceObject", "insertIndex", "addedObject"), kinds: [], shown: true },
  },
  "uasset-diff": {
    pin: { property: named("type", "default", "value"), kinds: [] },
  },
};

const TILES = "tile_map_data";
/** Cells of a tile map layer: each has its row under `tile_map_data.(x, y)`. */
const CELLS: Unlisted = { property: text => /^[-\d\s(),.]+$/.test(text) || text.startsWith(`${TILES}.`), kinds: [] };

/** What a row leaves out, or null when it says everything there is to say. `record` null: only its operation and kind are known. */
export function unlisted(handler: string | null, op: string, kind: string, record: ProjectedRecord | null, text: string): Unlisted | null {
  const bare = record === null || record.field === undefined || record.field.length === 0;
  if (op === "added" || op === "removed") {
    const entry = (bare ? WHOLE_ROWS : ENTRY_ROWS)[handler ?? ""]?.[kind];
    if (entry === undefined) return bare && record !== null ? EVERYTHING : null;
    // An added external resource shows its path, type and uid; a removed one not its uid.
    return kind === "ext_resource" && op === "added" ? { ...entry!, shown: true } : entry;
  }
  if (record === null) return null;
  if (handler === "unity-diff" && kind === "list") {
    // "12 more element changes not listed": a count, with no property path.
    if (op === "changed" && bare) return { property: any, kinds: ["property"], operations: true };
    // Ten members are named at most, and none of an order too long to compare.
    if (/ and \d+ more\b| order changed$/.test(text)) return { property: () => false, kinds: [] };
    return null;
  }
  // A tile map layer's own row: its cells follow one by one, unless there are too many ("50 of 60
  // listed") or one side doesn't store any (then only the other side's count is shown).
  if (handler === "godot-diff" && record.field?.length === 1 && record.field[0] === TILES) {
    if (record.textCut || / of \d+ listed\)$/.test(text)) return { ...CELLS, operations: true };
    const only = record.before === undefined ? record.after : record.after === undefined ? record.before : undefined;
    return only !== undefined && only.text !== "0 cells" ? CELLS : null;
  }
  // A Widget Blueprint's compiled copy has the very changes of the rows above it, and those decide.
  if (kind === "compiled") return null;
  // An input names at most four of the nodes linked to it, and none that could not be read.
  if (handler === "uasset-diff" && kind === "pin" && / and \d+ more\b|from a node that could not be read/.test(text)) return { property: () => false, kinds: [], objects: true };
  // The record doesn't name the property that changed, or the graph's former name (Unreal nodes and graphs).
  if (bare && op === "changed") return { property: any, kinds: [] };
  if (bare && op === "renamed") return { property: any, kinds: [], objects: true };
  return null;
}
