/**
 * The build's scene list (`m_Scenes` of ProjectSettings/EditorBuildSettings.asset; W5):
 * reading its entries and matching them between two versions (docs/unity-diff.md, "Build scene list").
 *
 * Identity: an entry is `{enabled, path, guid}`. Its guid is the scene asset's own, kept when the
 * scene file is moved or renamed, so entries are matched by guid. The editor writes an all-zero
 * guid for a path without a scene file: that names no scene, and many entries may have it. An
 * entry without a usable guid is known only by its path, and is matched by it only where the path
 * occurs once. Two different guids are never one scene, whatever their paths. The editor also
 * saves a list naming one scene twice; then no entry is matched (`undefined`), and the caller
 * compares by position.
 */
import type { Mapping, Node } from "./read.ts";
import { get } from "./values.ts";

export interface SceneEntry {
  body: Mapping;
  /** Its position in the list, from 0. Not Unity's build index, which leaves out disabled scenes. */
  index: number;
  path: string;
  /** The scene asset's guid; undefined when absent, all zeros or not a guid. */
  guid?: string;
}

export interface SceneMatch {
  /** Entries of both versions, in the current version's order. */
  pairs: { before: SceneEntry; after: SceneEntry }[];
  added: SceneEntry[];
  removed: SceneEntry[];
}

const GUID = /^[0-9a-f]{32}$/i;
const NO_GUID = /^0+$/;

/** The entries of a scene list, or undefined when it is not a list of mappings that each have a path. */
export function sceneEntries(v: Node | undefined): SceneEntry[] | undefined {
  if (v?.k !== "q") return undefined;
  const out: SceneEntry[] = [];
  for (const body of v.items) {
    if (body.k !== "m" || body.dups || body.malformedRef) return undefined;
    const path = get(body, "path"), guid = get(body, "guid");
    if (path?.k !== "s") return undefined;
    const usable = guid?.k === "s" && GUID.test(guid.text) && !NO_GUID.test(guid.text);
    out.push({ body, index: out.length, path: path.text, ...(usable && { guid: guid.text.toLowerCase() }) });
  }
  return out;
}

const countBy = (list: readonly SceneEntry[], key: (e: SceneEntry) => string | undefined): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const e of list) {
    const k = key(e);
    if (k !== undefined) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
};

/**
 * Entries of `list` whose identity is not theirs alone: a guid another entry has too, or no usable
 * guid and a path that is empty or occurs more than once in `list` or in `other`.
 */
export function ambiguousScenes(list: readonly SceneEntry[], other: readonly SceneEntry[] = []): number {
  const guids = countBy(list, e => e.guid), paths = countBy(list, e => e.path), others = countBy(other, e => e.path);
  return list.filter(e => (e.guid !== undefined ? guids.get(e.guid)! > 1 : e.path === "" || paths.get(e.path)! > 1 || (others.get(e.path) ?? 0) > 1)).length;
}

/** The entries matched by guid, then those without one on either side by path; undefined when an identity is ambiguous. */
export function matchScenes(la: readonly SceneEntry[], lb: readonly SceneEntry[]): SceneMatch | undefined {
  if (ambiguousScenes(la, lb) || ambiguousScenes(lb, la)) return undefined;
  const byGuid = new Map(la.filter(e => e.guid !== undefined).map(e => [e.guid!, e]));
  const matched = new Map<SceneEntry, SceneEntry>();
  const left = new Set(la);
  const match = (before: SceneEntry | undefined, after: SceneEntry) => {
    if (!before || !left.delete(before)) return;
    matched.set(after, before);
  };
  for (const e of lb) if (e.guid !== undefined) match(byGuid.get(e.guid), e);
  // A path is an identity only where a side has no guid (two guids are two scenes), and it then
  // occurs at most once in each list (ambiguousScenes), so either map names the one entry with it.
  const paths = new Map(la.map(e => [e.path, e])), guidless = new Map(la.filter(e => e.guid === undefined).map(e => [e.path, e]));
  for (const e of lb) if (!matched.has(e)) match((e.guid === undefined ? paths : guidless).get(e.path), e);
  return {
    pairs: lb.filter(e => matched.has(e)).map(after => ({ before: matched.get(after)!, after })),
    added: lb.filter(e => !matched.has(e)),
    removed: la.filter(e => left.has(e)),
  };
}
