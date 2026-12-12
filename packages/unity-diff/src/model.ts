/**
 * One side's documents: fileID lookups, legacy detection and readable labels.
 *
 * Labels are display only (9.3, 9.2.4): they never feed matching. They are built on demand,
 * memoized per object, cut to 200 characters while they are built (keeping the tail), and
 * found through maps, never by scanning. Hierarchy paths come from an iterative walk up
 * `m_Father` with a visited set and a depth cap; a cycle, an over-deep chain or an unresolved
 * step falls back to the fileID and is counted.
 */
import { MAX_HIERARCHY_DEPTH, MAX_VALUE_TEXT } from "./limits.ts";
import type { Doc, Mapping, Node, ReadResult, Ref } from "./read.ts";
import { cut, cutTail, get, scalarText, type Labels } from "./values.ts";

export const GAME_OBJECT = "1";
export const TRANSFORM = "4";
export const RECT_TRANSFORM = "224";
export const MONO_BEHAVIOUR = "114";
export const MATERIAL = "21";
export const PREFAB_INSTANCE = "1001";
export const SCENE_ROOTS = "1660057539";

/** The type line each modelled class must have (9.5.1). */
export const MODELLED_TYPES: ReadonlyMap<string, string> = new Map([
  [GAME_OBJECT, "GameObject"], [TRANSFORM, "Transform"], [RECT_TRANSFORM, "RectTransform"], [MONO_BEHAVIOUR, "MonoBehaviour"],
  [MATERIAL, "Material"], [PREFAB_INSTANCE, "PrefabInstance"], [SCENE_ROOTS, "SceneRoots"],
]);

/** Engine fields that precede a MonoBehaviour's script fields in every format (legacy detection only). */
const ENGINE_HEADER = new Set([
  "m_ObjectHideFlags", "m_PrefabParentObject", "m_PrefabInternal", "m_CorrespondingSourceObject", "m_PrefabInstance",
  "m_PrefabAsset", "m_GameObject", "m_Enabled", "m_EditorHideFlags", "serializedVersion",
]);
const LEGACY_FIELDS = new Set(["m_PrefabParentObject", "m_PrefabInternal"]);

/**
 * Whether a file uses the prefab format from before Unity 2018.3 (Y-D13, scoped as the review
 * asked): a class-1001 document whose type line is `Prefab:`, or the legacy serialization
 * fields `m_PrefabParentObject` / `m_PrefabInternal` among a document's own engine fields:
 * at the top level of a built-in class, or among a MonoBehaviour's leading engine header.
 * The same names anywhere else (nested, or as a script's own field) are user data.
 */
export function isLegacy(docs: readonly Doc[]): boolean {
  for (const d of docs) {
    if (d.classId === PREFAB_INSTANCE && d.type === "Prefab") return true;
    const keys = d.body.keys;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (d.classId === MONO_BEHAVIOUR && !ENGINE_HEADER.has(k)) break;
      if (LEGACY_FIELDS.has(k)) return true;
    }
  }
  return false;
}

const isTransform = (d: Doc) => d.classId === TRANSFORM || d.classId === RECT_TRANSFORM;

function localRef(v: Node | undefined): Ref | undefined {
  return v !== undefined && v.k === "r" && v.guid === undefined && v.fileID !== "0" ? v : undefined;
}

type Step = { to: "root" } | { to: "go"; doc: Doc } | { to: "placeholder"; label: string } | { to: "unresolved" };

export class SideModel implements Labels {
  readonly docs: readonly Doc[];
  /** Documents whose fileID occurs once in this file. */
  readonly byId = new Map<string, Doc>();
  /** fileIDs that occur more than once in this file. */
  readonly dupIds = new Set<string>();
  readonly malformedRefs: number;
  readonly repeatedKeys: number;
  /** Labels that fell back to a fileID (cycle, chain over the depth cap, unresolved step). */
  fallbacks = 0;

  private readonly labels = new Map<Doc, string>();
  private readonly paths = new Map<Doc, string>();
  /** GameObjects whose path fell back to the fileID. */
  private readonly failedPaths = new Set<Doc>();
  private readonly transforms = new Map<Doc, Doc | null>();
  private readonly instances = new Map<Doc, string>();
  private readonly building = new Set<Doc>();

  constructor(read: ReadResult) {
    this.docs = read.docs;
    this.malformedRefs = read.malformedRefs;
    this.repeatedKeys = read.repeatedKeys;
    for (const d of read.docs) {
      if (this.dupIds.has(d.fileId)) continue;
      if (this.byId.has(d.fileId)) {
        this.byId.delete(d.fileId);
        this.dupIds.add(d.fileId);
      } else this.byId.set(d.fileId, d);
    }
  }

  has(fileID: string): boolean {
    return this.byId.has(fileID) || this.dupIds.has(fileID);
  }

  objectLabel(fileID: string): string | undefined {
    const d = this.byId.get(fileID);
    return d && this.label(d);
  }

  /** The display label of a document (bounded, memoized). */
  label(d: Doc): string {
    const memo = this.labels.get(d);
    if (memo !== undefined) return memo;
    let label: string;
    if (d.stripped) label = this.placeholderLabel(d);
    else if (d.classId === GAME_OBJECT) label = this.goPath(d);
    else if (d.classId === PREFAB_INSTANCE) label = this.instanceLabel(d);
    else {
      const go = localRef(get(d.body, "m_GameObject"));
      if (go) label = cutTail(`${this.goLabel(go.fileID)}/${this.typeName(d)}`, MAX_VALUE_TEXT);
      else {
        const name = scalarText(get(d.body, "m_Name"));
        label = cut(name ? `${this.typeName(d)} ${name}` : this.typeName(d), MAX_VALUE_TEXT);
      }
    }
    this.labels.set(d, label);
    return label;
  }

  /** The class shown for a document: the type line; for a MonoBehaviour its script class (Y-D6). */
  typeName(d: Doc): string {
    if (d.classId !== MONO_BEHAVIOUR) return cut(d.type, MAX_VALUE_TEXT);
    const id = scalarText(get(d.body, "m_EditorClassIdentifier"));
    if (id) return cut(`MonoBehaviour ${id.slice(id.lastIndexOf("::") + (id.includes("::") ? 2 : 0))}`, MAX_VALUE_TEXT);
    const script = get(d.body, "m_Script");
    return script?.k === "r" && script.guid !== undefined ? `MonoBehaviour (script ${script.guid})` : "MonoBehaviour";
  }

  /** "placeholder for <source fileID> in <instance>" (9.3). */
  placeholderLabel(d: Doc): string {
    const src = get(d.body, "m_CorrespondingSourceObject");
    return cut(`placeholder for ${src?.k === "r" ? src.fileID : "(unknown)"} in ${this.placeholderInstance(d)}`, MAX_VALUE_TEXT);
  }

  private placeholderInstance(d: Doc): string {
    const inst = localRef(get(d.body, "m_PrefabInstance"));
    const doc = inst && this.byId.get(inst.fileID);
    return doc && doc.classId === PREFAB_INSTANCE && !doc.stripped ? this.instanceLabel(doc) : inst ? `{fileID: ${inst.fileID}}` : "(unknown instance)";
  }

  /** A placeholder as a path segment: `<instance>[<source fileID>]`. */
  private placeholderSegment(d: Doc): string {
    const src = get(d.body, "m_CorrespondingSourceObject");
    return `${this.placeholderInstance(d)}[${src?.k === "r" ? src.fileID : "?"}]`;
  }

  /**
   * A prefab instance: its parent's path (when `m_TransformParent` is a Transform in this file)
   * and its name when exactly one override sets `m_Name`; otherwise its fileID. Display only:
   * the instance's contents are never resolved (9.5).
   */
  instanceLabel(d: Doc): string {
    const memo = this.instances.get(d);
    if (memo !== undefined) return memo;
    if (this.building.has(d)) {
      this.fallbacks++;
      return `&${d.fileId}`;
    }
    this.building.add(d);
    const mod = get(d.body, "m_Modification");
    let name: string | undefined;
    let parent: string | undefined;
    if (mod?.k === "m") {
      const list = get(mod, "m_Modifications");
      if (list?.k === "q") {
        let count = 0;
        for (const item of list.items) {
          if (item.k === "m" && scalarText(get(item, "propertyPath")) === "m_Name") {
            count++;
            name = scalarText(get(item, "value"));
          }
        }
        if (count !== 1) name = undefined;
      }
      const tp = localRef(get(mod, "m_TransformParent"));
      const t = tp && this.byId.get(tp.fileID);
      if (t && isTransform(t)) {
        if (t.stripped) parent = this.placeholderSegment(t);
        else {
          const go = localRef(get(t.body, "m_GameObject"));
          parent = go ? this.goLabel(go.fileID) : undefined;
        }
      }
    }
    const base = name ? cut(name, MAX_VALUE_TEXT) : `&${d.fileId}`;
    const label = parent !== undefined ? cutTail(`${parent}/${base}`, MAX_VALUE_TEXT) : base;
    this.building.delete(d);
    this.instances.set(d, label);
    return label;
  }

  /** The label of the GameObject a component's `m_GameObject` names. */
  private goLabel(fileID: string): string {
    const d = this.byId.get(fileID);
    if (!d || d.classId !== GAME_OBJECT) {
      this.fallbacks++;
      return `{fileID: ${fileID}}`;
    }
    return d.stripped ? this.placeholderSegment(d) : this.goPath(d);
  }

  private nameOf(go: Doc): string {
    const name = scalarText(get(go.body, "m_Name"));
    return name ? cut(name, MAX_VALUE_TEXT) : `&${go.fileId}`;
  }

  /** A GameObject's first Transform component, through `m_Component` (memoized). */
  private transformOf(go: Doc): Doc | null {
    const memo = this.transforms.get(go);
    if (memo !== undefined) return memo;
    let found: Doc | null = null;
    const list = get(go.body, "m_Component");
    if (list?.k === "q") {
      for (const item of list.items) {
        const r = item.k === "m" && item.keys.length === 1 ? localRef(get(item, "component")) : undefined;
        const c = r && this.byId.get(r.fileID);
        if (c && isTransform(c)) {
          found = c;
          break;
        }
      }
    }
    this.transforms.set(go, found);
    return found;
  }

  private parentOf(go: Doc): Step {
    const t = this.transformOf(go);
    if (!t) return { to: "root" };
    const f = get(t.body, "m_Father");
    if (f === undefined || f.k !== "r" || f.guid !== undefined) return { to: "unresolved" };
    if (f.fileID === "0") return { to: "root" };
    const fd = this.byId.get(f.fileID);
    if (!fd || !isTransform(fd)) return { to: "unresolved" };
    if (fd.stripped) return { to: "placeholder", label: this.placeholderSegment(fd) };
    const g = localRef(get(fd.body, "m_GameObject"));
    const gd = g && this.byId.get(g.fileID);
    return gd && gd.classId === GAME_OBJECT && !gd.stripped ? { to: "go", doc: gd } : { to: "unresolved" };
  }

  /** A GameObject's hierarchy path: an iterative, bounded walk up m_Father (9.2.4). */
  private goPath(go: Doc): string {
    const memo = this.paths.get(go);
    if (memo !== undefined) return memo;
    const chain: Doc[] = [];
    const seen = new Set<Doc>();
    let prefix: string | undefined;
    let failed = false;
    for (let cur = go; ;) {
      chain.push(cur);
      seen.add(cur);
      if (chain.length > MAX_HIERARCHY_DEPTH) {
        failed = true;
        break;
      }
      const step = this.parentOf(cur);
      if (step.to === "root") break;
      if (step.to === "placeholder") {
        prefix = step.label;
        break;
      }
      if (step.to === "unresolved" || seen.has(step.doc)) {
        failed = true;
        break;
      }
      const known = this.paths.get(step.doc);
      if (this.failedPaths.has(step.doc)) {
        failed = true;
        break;
      }
      if (known !== undefined) {
        prefix = known;
        break;
      }
      cur = step.doc;
    }
    if (failed) {
      this.fallbacks++;
      const label = `&${go.fileId}`;
      this.paths.set(go, label);
      this.failedPaths.add(go);
      return label;
    }
    let path = prefix;
    for (let i = chain.length - 1; i >= 0; i--) {
      const name = this.nameOf(chain[i]);
      path = path === undefined ? name : cutTail(`${path}/${name}`, MAX_VALUE_TEXT);
      this.paths.set(chain[i], path);
    }
    return path!;
  }

  /** The asset label of a whole file (`before.class` / `after.class`). */
  assetClass(path: string | undefined): string {
    const ext = path?.toLowerCase().match(/\.([a-z]+)$/)?.[1];
    if (ext === "unity") return "Scene";
    if (ext === "mat") return "Material";
    if (ext === "prefab") {
      const variant = this.docs.some(d => {
        if (d.classId !== PREFAB_INSTANCE || d.stripped) return false;
        const mod = get(d.body, "m_Modification");
        const tp = mod?.k === "m" ? get(mod, "m_TransformParent") : undefined;
        return tp?.k === "r" && tp.fileID === "0" && tp.guid === undefined;
      });
      return variant ? "Prefab variant" : "Prefab";
    }
    const main = this.docs.find(d => !d.stripped);
    return main ? this.typeName(main) : "Unity asset";
  }
}

export type { Mapping };
