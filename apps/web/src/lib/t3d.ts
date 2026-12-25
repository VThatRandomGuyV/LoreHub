/**
 * One side of a stored graph view as Unreal clipboard text ("T3D"), the input of the vendored
 * ueblueprint renderer (docs/design/blueprint-graph-visualization.md, sections 2.3 and 5.1). Pure:
 * no DOM, no renderer. Adapted from the prototype scripts/graph-poc/t3d.ts, but over the API's
 * allow-listed view (GraphSideView) instead of a raw snapshot.
 *
 * Every string in a view is repository content, so nothing from it is written where the renderer's
 * grammar would read it as structure:
 * - free text (names, titles, comments, defaults, member and object paths) is written only inside
 *   double quotes, escaped as the renderer unescapes it (`\` and `"`, newline and tab);
 * - unquoted positions hold only constants, numbers, GUIDs that match the stored form, and class
 *   paths that match a plain path pattern (otherwise a generic node class);
 * - object names are synthetic (`LoreHubNode_<i>`): the renderer writes them unquoted in
 *   `LinkedTo` and uses them in its own CSS selectors, so the asset's names never appear there.
 * The renderer then draws strings with Lit text bindings (design 5.10); the mount never parses T3D
 * as HTML (lib/../graph/renderer.ts).
 */
import type { GraphMemberReference, GraphNodeView, GraphPinView, GraphSideView } from "@lorehub/api-types";

/** A GUID in the stored form, or nothing. */
const GUID = /^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$/;
/** A class path the renderer may read unquoted: `/Script/Module.Class` and the like. */
const CLASS_PATH = /^\/?[A-Za-z0-9_]+(?:[/.:][A-Za-z0-9_]+)*$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Used for a node whose class can't be written safely; LoreHub's own title names it. */
export const GENERIC_CLASS = "/Script/Engine.EdGraphNode";

/** The renderer's object name for stored node `i` of a side. */
export const objectName = (i: number): string => `LoreHubNode_${i}`;
/** "1F487924-49BEDD6B-7492C89C-0E9C9325" -> "1F48792449BEDD6B7492C89C0E9C9325" (the renderer's NodeGuid and PinId form). */
export const t3dGuid = (id: string): string => id.replace(/-/g, "");
/** The stored form back from the renderer's: 32 hex digits in four groups. */
export const storedGuid = (t3d: string): string | null => {
  const hex = t3d.toUpperCase();
  return /^[0-9A-F]{32}$/.test(hex) ? `${hex.slice(0, 8)}-${hex.slice(8, 16)}-${hex.slice(16, 24)}-${hex.slice(24)}` : null;
};
const safeGuid = (id: string | undefined): string | null => (id !== undefined && GUID.test(id) ? t3dGuid(id) : null);

/** A quoted T3D string: the inverse of the renderer's unescapeString. */
export const quote = (s: string): string =>
  `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n").replace(/\t/g, "\\t")}"`;
const bool = (b: boolean | undefined) => (b ? "True" : "False");
const finite = (n: number) => (Number.isFinite(n) ? String(Math.round(n * 1e6) / 1e6) : "0");
const integer = (n: number) => (Number.isSafeInteger(n) ? String(n) : "0");
/** An object reference as the editor writes it, Type'"path"', with a fixed type. */
const ref = (type: string, path: string | undefined) => (path && path !== "None" ? `${type}'${quote(path)}'` : "None");

/** The class a node is written with: its stored class path when it is a plain path, else its class name under BlueprintGraph, else generic. */
export function nodeClass(n: GraphNodeView): string {
  if (n.classPath !== undefined && CLASS_PATH.test(n.classPath)) return n.classPath;
  if (IDENTIFIER.test(n.class)) return `/Script/BlueprintGraph.${n.class}`;
  return GENERIC_CLASS;
}

function member(m: GraphMemberReference): string {
  const parts: string[] = [];
  if (m.MemberParent !== undefined) parts.push(`MemberParent=${ref("/Script/CoreUObject.Class", m.MemberParent)}`);
  if (m.MemberName !== undefined) parts.push(`MemberName=${quote(m.MemberName)}`);
  const g = safeGuid(m.MemberGuid);
  if (g) parts.push(`MemberGuid=${g}`);
  if (m.bSelfContext === true) parts.push("bSelfContext=True");
  return `(${parts.join(",")})`;
}

/**
 * A macro graph's path as Unreal writes it, `/Path/Asset.Asset:Macro`. LoreHub stores every step of an
 * object path with `.`; the renderer reads the macro's name after the `:` and finds its icon by the
 * whole path, so with only dots the full path became the node's title. A macro graph sits directly in
 * its Blueprint and an object name holds no `.`, so the last step is the macro.
 */
const macroPath = (path: string): string => path.replace(/\.([^.:/]+)$/, ":$1");

/** The allow-listed node settings the renderer builds titles and looks from (design 5.8). */
function displayLines(n: GraphNodeView): string[] {
  const d = n.display;
  if (!d) return [];
  const out: string[] = [];
  for (const key of ["EventReference", "FunctionReference", "VariableReference", "DelegateReference"] as const) {
    const m = d[key];
    if (m) out.push(`${key}=${member(m)}`);
  }
  for (const key of ["CustomFunctionName", "DelegatePropertyName", "ComponentPropertyName", "OperationName"] as const) {
    const v = d[key];
    if (v !== undefined) out.push(`${key}=${quote(v)}`);
  }
  if (d.StructType !== undefined) out.push(`StructType=${ref("/Script/CoreUObject.ScriptStruct", d.StructType)}`);
  if (d.TargetType !== undefined) out.push(`TargetType=${ref("/Script/CoreUObject.Class", d.TargetType)}`);
  for (const key of ["bIsPureFunc", "bDefaultsToPureFunc", "bOverrideFunction"] as const) {
    const v = d[key];
    if (v !== undefined) out.push(`${key}=${bool(v)}`);
  }
  const macro = d.MacroGraphReference;
  if (macro?.MacroGraph !== undefined) {
    const blueprint = macro.GraphBlueprint !== undefined ? `,GraphBlueprint=${ref("/Script/Engine.Blueprint", macro.GraphBlueprint)}` : "";
    out.push(`MacroGraphReference=(MacroGraph=${ref("/Script/Engine.EdGraph", macroPath(macro.MacroGraph))}${blueprint})`);
  }
  const c = d.CommentColor;
  if (c) out.push(`CommentColor=(R=${finite(c.R)},G=${finite(c.G)},B=${finite(c.B)},A=${finite(c.A)})`);
  if (d.FontSize !== undefined) out.push(`FontSize=${integer(d.FontSize)}`);
  if (d.InputAction !== undefined) out.push(`InputAction=${ref("/Script/EnhancedInput.InputAction", d.InputAction)}`);
  return out;
}

const CONTAINER = ["None", "Array", "Set", "Map"];
function subObjectType(category: string): string {
  if (category === "struct") return "/Script/CoreUObject.ScriptStruct";
  if (category === "byte" || category === "enum") return "/Script/CoreUObject.Enum";
  return "/Script/CoreUObject.Class";
}

/** A pin's id in the renderer: its stored PinId, or a synthetic one (such a pin is never a wire end). */
const pinGuid = (p: GraphPinView, node: number, pin: number) =>
  safeGuid(p.id) ?? `00000000000000${node.toString(16).toUpperCase().padStart(9, "0")}${pin.toString(16).toUpperCase().padStart(9, "0")}`;

/**
 * A friendly name saved as an FText format, which the parser keeps unevaluated as the pattern and its
 * arguments (`{PinDisplayName} {ProtoPinDisplayName} [PinDisplayName="Action Value", ...]`; see
 * packages/uasset-diff, readText).
 */
export const FORMATTED_TEXT = /\{[^{}]+\}[^]*\s\[[^\]=]+=[^]*\]$/;
/** One saved argument, as readText writes it: a text in JSON quotes, or a number. */
const FORMAT_ARGUMENT = /([^=,\s[\]]+)=("(?:[^"\\]|\\.)*"|-?\d[\d.e+-]*)(?:, |$)/y;

function formatArguments(text: string): Map<string, string> | null {
  const args = new Map<string, string>();
  for (FORMAT_ARGUMENT.lastIndex = 0; FORMAT_ARGUMENT.lastIndex < text.length;) {
    const m = FORMAT_ARGUMENT.exec(text);
    if (!m) return null;
    let value = m[2]!;
    if (value.startsWith('"')) { try { value = JSON.parse(value) as string; } catch { return null; } }
    args.set(m[1]!, value);
  }
  return args;
}

/**
 * The name Unreal shows for a pin: a saved format with its arguments filled in (the pins of a split
 * struct: "Location X"). Null when it needs more than that (a format modifier or escape, a missing
 * argument); it is then not written, and the renderer names the pin from its PinName. For a field of a
 * Blueprint struct that name ends in a GUID, so it is only the fallback.
 */
export function friendlyName(text: string, depth = 0): string | null {
  if (!FORMATTED_TEXT.test(text)) return text;
  if (depth > 4) return null;
  for (let at = text.indexOf(" ["); at >= 0; at = text.indexOf(" [", at + 1)) {
    const args = formatArguments(text.slice(at + 2, -1));
    if (!args) continue;
    const pattern = text.slice(0, at);
    if (/[`|]/.test(pattern)) return null;
    let whole = true;
    const shown = pattern.replace(/\{([^{}]+)\}/g, (_, name: string) => {
      const value = args.get(name), inner = value === undefined ? null : friendlyName(value, depth + 1);
      whole &&= inner !== null;
      return inner ?? "";
    });
    return whole ? shown : null;
  }
  return null;
}

function pinLine(p: GraphPinView, node: number, pin: number, names: ReadonlyMap<string, string>): string {
  const f: string[] = [`PinId=${pinGuid(p, node, pin)}`, `PinName=${quote(p.name)}`];
  const shown = friendlyName(p.friendlyName ?? "");
  if (shown) f.push(`PinFriendlyName=${quote(shown)}`);
  if (p.direction === "out") f.push(`Direction="EGPD_Output"`);
  const t = p.pinType;
  if (t) {
    f.push(`PinType.PinCategory=${quote(t.category)}`);
    f.push(`PinType.PinSubCategory=${quote(t.subCategory === "None" ? "" : t.subCategory)}`);
    f.push(`PinType.PinSubCategoryObject=${ref(subObjectType(t.category), t.subCategoryObject)}`);
    if (t.container === 3 && t.value) {
      f.push(`PinType.PinValueType=(TerminalCategory=${quote(t.value.category)},TerminalSubCategoryObject=${ref(subObjectType(t.value.category), t.value.subCategoryObject)})`);
    }
    f.push(`PinType.ContainerType=${CONTAINER[t.container] ?? "None"}`);
    f.push(`PinType.bIsReference=${bool(t.isReference)}`, `PinType.bIsConst=${bool(t.isConst)}`);
  }
  // Same-side links to nodes drawn in this view; the linked pin by its stored PinId.
  const links = p.links.flatMap(l => {
    const name = names.get(l.node), id = safeGuid(l.pin);
    return name !== undefined && id ? [`${name} ${id},`] : [];
  });
  if (links.length) f.push(`LinkedTo=(${links.join("")})`);
  if (p.defaultValue !== "") f.push(`DefaultValue=${quote(p.defaultValue)}`);
  const flags = p.flags;
  if (flags) {
    f.push(`bHidden=${bool(flags.hidden)}`, `bNotConnectable=${bool(flags.notConnectable)}`, `bAdvancedView=${bool(flags.advanced)}`, `bOrphanedPin=${bool(flags.orphaned)}`);
  }
  return `   CustomProperties Pin (${f.join(",")},)`;
}

function nodeText(n: GraphNodeView, i: number, names: ReadonlyMap<string, string>): string {
  const lines = [`Begin Object Class=${nodeClass(n)} Name=${quote(objectName(i))}`];
  for (const line of displayLines(n)) lines.push(`   ${line}`);
  // The renderer fixes a node's size when both are written; a size with a zero side (one of the two
  // not saved) is left to the renderer's own measuring.
  if (n.size && n.size[0] > 0 && n.size[1] > 0) lines.push(`   NodeWidth=${integer(n.size[0])}`, `   NodeHeight=${integer(n.size[1])}`);
  lines.push(`   NodePosX=${integer(n.pos[0])}`, `   NodePosY=${integer(n.pos[1])}`);
  if (n.advancedPinDisplay !== undefined) lines.push(`   AdvancedPinDisplay=${n.advancedPinDisplay}`);
  if (!n.enabled) lines.push("   EnabledState=Disabled");
  if (n.comment !== "") lines.push(`   NodeComment=${quote(n.comment)}`);
  if (n.commentBubbleVisible) lines.push("   bCommentBubbleVisible=True");
  // A GUID duplicated on this side identifies nothing (design 5.6): not written, so no mark or link finds it.
  const id = n.ambiguousId ? null : safeGuid(n.id);
  if (id) lines.push(`   NodeGuid=${id}`);
  n.pins.forEach((p, k) => lines.push(pinLine(p, i, k, names)));
  lines.push("End Object");
  return lines.join("\n");
}

/**
 * The T3D of the stored nodes `drawn` (indexes into `side.nodes`) of one side. Links to nodes not
 * drawn are left out, as an editor copy of a selection leaves them out. A node without a usable
 * GUID, or with one duplicated on this side, is still drawn, under its synthetic name, but nothing
 * links to it.
 */
export function sideToT3D(side: GraphSideView, drawn: readonly number[]): string {
  const names = new Map<string, string>();
  for (const i of drawn) {
    const n = side.nodes[i];
    if (n?.id !== undefined && !n.ambiguousId && GUID.test(n.id)) names.set(n.id, objectName(i));
  }
  return drawn.map(i => nodeText(side.nodes[i]!, i, names)).join("\n") + "\n";
}
