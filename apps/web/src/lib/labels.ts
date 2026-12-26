/**
 * Readable property labels for the unified semantic diff (PR #62). Display only: the exact field
 * path is always kept beside the label (a title, and the Raw view), and nothing here is used to
 * match, group or compare.
 *
 * No dictionary: each engine's own mechanical rule for showing a serialized name in its editor,
 * applied only to segments that are plain identifiers. Anything else is shown as stored.
 * - Unity: `ObjectNames.NicifyVariableName` (strip `m_`, `_` or `k` before a capital; a space
 *   before each word; first letter upper case): `m_LocalPosition` → `Local Position`.
 * - Godot: the inspector's `String.capitalize` for snake_case names: `linear_velocity` →
 *   `Linear Velocity`. Paths split on `/` are capitalized part by part.
 * - Unreal (decoded properties): `FName::NameToDisplayString`: words split at capitals, and a
 *   bool's `b` prefix dropped: `bHiddenInGame` → `Hidden In Game`.
 * - Unreal config keys and Godot project settings are what people type in the file: as stored.
 *
 * A label that two different fields of one file would share is not used (`planOf` checks), so
 * the readable view never makes two properties look like one.
 */
import type { RecordValue } from "@lorehub/api-types";

/** Words of a CamelCase identifier: `LocalPosition` → `Local Position`, `UVSet` → `UV Set`, `CustomizedUVs` → `Customized UVs`. */
function splitWords(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const prev = s[i - 1];
    const next = s[i + 1];
    const upper = c >= "A" && c <= "Z";
    if (i > 0 && upper && prev !== undefined) {
      // A digit ends no word: `Scale3D` stays whole, as `Vector3` does.
      const prevLower = prev >= "a" && prev <= "z";
      const prevUpper = prev >= "A" && prev <= "Z";
      const lower = (x: string | undefined) => x !== undefined && x >= "a" && x <= "z";
      // The `s` of a plural belongs to the capitals before it: `UVs`, never `U Vs`.
      const plural = next === "s" && !lower(s[i + 2]);
      if (prevLower || (prevUpper && lower(next) && !plural)) out += " ";
    }
    out += c;
  }
  return out;
}

const upperFirst = (s: string) => (s.length === 0 ? s : s[0]!.toUpperCase() + s.slice(1));

/** Unity identifiers the rule applies to: an optional `m_` / `_` / `k` prefix, then letters and digits. */
const UNITY_NAME = /^(?:m_|_|k(?=[A-Z]))?[A-Za-z][A-Za-z0-9]*$/;

export function unityName(seg: string): string | null {
  if (!UNITY_NAME.test(seg)) return null;
  const bare = seg.startsWith("m_") ? seg.slice(2) : seg.startsWith("_") ? seg.slice(1) : /^k[A-Z]/.test(seg) ? seg.slice(1) : seg;
  return upperFirst(splitWords(bare));
}

/**
 * A property path as a prefab override names it (`saleItems.Array.data[0].m_Price`), by the same rule
 * and in the same form as the path of a property (`readableField`): `Sale Items[0] › Price`. An
 * element of a Unity list reads as its index, the list's length as `Size`. null when a part is not a
 * plain identifier: then the path is shown as stored.
 */
export function unityPath(path: string): string | null {
  const field = path.replace(/\.Array\.data(?=\[\d+\](?:\.|$))/g, "").replace(/\.Array\.size$/, ".size").split(/\.|(?=\[\d+\](?:\.|$))/);
  return readableField("unity-diff", "property", field);
}

const GODOT_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

export function godotName(seg: string): string | null {
  const parts = seg.split("/");
  if (!parts.every(p => GODOT_NAME.test(p))) return null;
  return parts.map(p => p.split("_").map(upperFirst).join(" ")).join(" / ");
}

const UNREAL_NAME = /^[A-Za-z][A-Za-z0-9]*$/;

/** One dotted part of an Unreal property path; `bool`: both values are bools, so a `b` prefix is dropped. */
function unrealPart(part: string, bool: boolean): string | null {
  const m = /^(.*?)((?:\[\d+\])*)$/.exec(part)!;
  const name = m[1]!, index = m[2]!;
  if (!UNREAL_NAME.test(name)) return null;
  const bare = bool && /^b[A-Z]/.test(name) ? name.slice(1) : name;
  return splitWords(bare) + index;
}

export function unrealName(seg: string, bool: boolean): string | null {
  const parts = seg.split(".");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = unrealPart(parts[i]!, bool && i === parts.length - 1);
    if (p === null) return null;
    out.push(p);
  }
  return out.join(".");
}

/** One segment's readable form for its handler, or null to keep it as stored. */
type Namer = (seg: string, bool: boolean) => string | null;

const NAMERS: Record<string, Record<string, Namer>> = {
  "unity-diff": { property: seg => unityName(seg) },
  "godot-diff": { node: seg => godotName(seg), sub_resource: seg => godotName(seg), resource: seg => godotName(seg) },
  "uasset-diff": { property: (seg, bool) => unrealName(seg, bool) },
};

/**
 * The readable label of a record's field, or null when its handler and kind have no rule or a
 * segment is not a plain identifier (then the exact field path is shown). Indexes (`[0]`) and
 * coordinates (`(3, 4)`) stay as stored; a one-letter member (`x`, `r`) stays after a dot, as in
 * the stored path.
 */
export function readableField(handler: string, kind: string, field: string[], before?: RecordValue, after?: RecordValue): string | null {
  const namer = NAMERS[handler]?.[kind];
  if (!namer || field.length === 0) return null;
  const bool = (before === undefined || before.type === "bool") && (after === undefined || after.type === "bool") && (before !== undefined || after !== undefined);
  let out = "";
  for (let i = 0; i < field.length; i++) {
    const seg = field[i]!;
    if (seg.startsWith("[") || seg.startsWith("(")) {
      out += seg.startsWith("(") ? ` ${seg}` : seg;
      continue;
    }
    if (i > 0 && /^[a-z]$/.test(seg)) {
      out += `.${seg}`;
      continue;
    }
    const name = namer(seg, bool && i === field.length - 1);
    if (name === null || name.length === 0) return null;
    out += i === 0 ? name : ` › ${name}`;
  }
  return out;
}
