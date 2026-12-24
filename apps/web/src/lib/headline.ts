/**
 * The short change summary in a collapsed file header (PR #63): "3 nodes added, 5 properties
 * changed", or the file's total, "4 changes". Pure: no DOM, no React.
 *
 * Specific counts come only from typed records, never from row text, and only when every change
 * the reader found has a usable record on this page: the comparison is complete (or only
 * generic), the stored report kept every change, this response sent every row, and the records
 * are valid. Otherwise the summary is the total the outcome already gives.
 *
 * A count that names a thing ("3 nodes") counts distinct identities: full, uncut section id
 * chains (lib/changeview.ts chainOf), plus the uncut field for properties, settings and curves. A
 * row whose identity is incomplete, or whose kind has no rule here, is counted in "N other
 * changes", so the parts always add up to the rows. Only the kinds below have a noun; everything
 * else (Blueprint graphs, keys, overrides, list entries, connections …) is an other change.
 *
 * Unity (#81): a GameObject and each of its components are rows of their own, so a part of Unity
 * objects says what they are, by their typed ids (lib/changeview.ts unityThings): "15 GameObjects
 * (43 components) added", never "58 objects added".
 */
import type { ProjectedRecord, ReportFile } from "@lorehub/api-types";
import { chainOf, isEngineHandler, recordsOf, unityThings, type EngineHandler, type UnityThing } from "./changeview.ts";
import { changesFound, fileSignals, listOf, plural } from "./report.ts";

/** Named parts shown before the rest are counted as other changes. */
export const HEADLINE_PARTS = 3;

interface Noun { key: string; one: string; many: string; field: boolean }
const NODE: Noun = { key: "node", one: "node", many: "nodes", field: false };
const OBJECT: Noun = { key: "object", one: "object", many: "objects", field: false };
const CURVE: Noun = { key: "curve", one: "curve", many: "curves", field: true };
const SETTING: Noun = { key: "setting", one: "setting", many: "settings", field: true };
const PROPERTY: Noun = { key: "property", one: "property", many: "properties", field: true };
const NOUN_ORDER = [NODE, OBJECT, CURVE, SETTING, PROPERTY].map(n => n.key);
const OP_ORDER = ["added", "removed", "changed"];

/** The noun a record is counted under, or null. */
function nounOf(handler: EngineHandler, r: ProjectedRecord): Noun | null {
  const field = r.field !== undefined && r.field.length > 0;
  if (!field) {
    if (r.op !== "added" && r.op !== "removed") return null;
    if (handler === "godot-diff" && r.kind === "node") return NODE;
    if ((handler === "unity-diff" || handler === "uasset-diff") && r.kind === "object") return OBJECT;
    return null;
  }
  if (!OP_ORDER.includes(r.op)) return null;
  if (r.kind === "setting" && (handler === "godot-diff" || handler === "unreal-config-diff")) return SETTING;
  if (r.kind === "curve" && handler === "unity-diff") return CURVE;
  if (r.op !== "changed") return null;
  // Godot's `@groups`, `@flags`, `@parent` … are about the node, not one of its properties.
  if (r.field![0]!.startsWith("@")) return null;
  if ((r.kind === "property" && (handler === "unity-diff" || handler === "uasset-diff"))
    || (handler === "godot-diff" && (r.kind === "node" || r.kind === "sub_resource" || r.kind === "resource"))) return PROPERTY;
  return null;
}

/** What the distinct objects of a Unity part are: `theirs` are components counted with their GameObject. */
export type UnityCounts = Record<"gameObject" | "theirs" | "object" | "component", number>;

/**
 * The named counts of a file's changes, or null when the evidence doesn't support them (the header
 * then shows the total). Each part counts distinct identities; `other` counts the remaining rows.
 * `unity`: what a part of Unity objects is made of.
 */
export function changeCounts(file: ReportFile): { parts: Array<{ noun: string; op: string; n: number; unity?: UnityCounts }>; other: number } | null {
  const s = file.semantic;
  if (!s || file.processing !== "diffed" || !isEngineHandler(file.handler)) return null;
  if (fileSignals(file).completeness?.state !== "complete") return null;
  if (s.eventsNotStored > 0 || s.eventsShown !== s.eventCount || s.eventCount === 0) return null;
  const { state, items } = recordsOf(file);
  if (state !== "stored" || items.length !== s.eventCount) return null;
  const handler = file.handler;
  const groups = new Map<string, { noun: Noun; op: string; ids: Map<string, ProjectedRecord>; rows: number }>();
  let other = 0;
  for (const r of items) {
    const noun = nounOf(handler, r);
    const chain = noun ? chainOf(handler, r) : null;
    if (!noun || !chain || r.section.some(seg => seg.cut) || (noun.field && r.fieldCut)) { other++; continue; }
    const key = `${noun.key}:${r.op}`;
    const g = groups.get(key) ?? { noun, op: r.op, ids: new Map<string, ProjectedRecord>(), rows: 0 };
    g.ids.set(JSON.stringify(noun.field ? [chain, r.field] : chain), r);
    g.rows++;
    groups.set(key, g);
  }
  const ordered = [...groups.values()].sort((a, b) =>
    NOUN_ORDER.indexOf(a.noun.key) - NOUN_ORDER.indexOf(b.noun.key) || OP_ORDER.indexOf(a.op) - OP_ORDER.indexOf(b.op));
  if (ordered.length === 0) return null;
  const shown = ordered.slice(0, HEADLINE_PARTS);
  for (const g of ordered.slice(HEADLINE_PARTS)) other += g.rows;
  const thing = unityThings(items);
  const unity = (objects: Map<string, ProjectedRecord>): UnityCounts => {
    const n: UnityCounts = { gameObject: 0, theirs: 0, object: 0, component: 0 };
    for (const r of objects.values()) {
      const what = thing(r) as Exclude<UnityThing, "placeholder">;
      n[what === "component" && objects.has(JSON.stringify([r.section[0]!.id])) ? "theirs" : what]++;
    }
    return n;
  };
  return {
    parts: shown.map(g => ({ noun: g.ids.size === 1 ? g.noun.one : g.noun.many, op: g.op, n: g.ids.size, ...(handler === "unity-diff" && g.noun === OBJECT && { unity: unity(g.ids) }) })),
    other,
  };
}

/** A part of Unity objects in words: "2 GameObjects (7 components), 8 objects and 1 component". */
function unityText(u: UnityCounts): string {
  const own = u.theirs > 0 ? ` (${plural(u.theirs, "component")})` : "";
  return listOf([
    ...(u.gameObject > 0 ? [`${plural(u.gameObject, "GameObject")}${own}`] : []),
    ...(u.object > 0 ? [plural(u.object, "object")] : []),
    ...(u.component > 0 ? [plural(u.component, "component")] : []),
  ]);
}

/**
 * The header's change summary of a compared file with changes, or null (no semantic result, or
 * nothing found: the outcome says that). Named counts where `changeCounts` supports them,
 * otherwise the total of changes found.
 */
export function semanticHeadline(file: ReportFile): string | null {
  const s = file.semantic;
  if (!s || file.processing !== "diffed") return null;
  const found = changesFound(s);
  if (found === 0) return null;
  const counts = changeCounts(file);
  if (!counts) return plural(found, "change");
  const parts = counts.parts.map(p => `${p.unity ? unityText(p.unity) : `${p.n.toLocaleString("en-US")} ${p.noun}`} ${p.op}`);
  if (counts.other > 0) parts.push(plural(counts.other, "other change"));
  // A part that lists three kinds has a comma of its own (", ", unlike the one in a number).
  return parts.join(parts.some(p => p.includes(", ")) ? "; " : ", ");
}
