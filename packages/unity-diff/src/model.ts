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
/** The build's scene list (docs/unity-diff.md, "Build scene list"): the one object of ProjectSettings/EditorBuildSettings.asset. */
export const EDITOR_BUILD_SETTINGS = "1045";
// Animation (G1.5 PR 4c; docs/unity-diff.md, "Animation clips and animator controllers").
export const ANIMATION_CLIP = "74";
export const ANIMATOR_CONTROLLER = "91";
export const BLEND_TREE = "206";
/** The quality levels: the one object of ProjectSettings/QualitySettings.asset. */
export const QUALITY_SETTINGS = "47";
export const ANIMATOR_STATE_TRANSITION = "1101";
export const ANIMATOR_STATE = "1102";
export const ANIMATOR_STATE_MACHINE = "1107";
export const ANIMATOR_TRANSITION = "1109";

/** The type line each modelled class must have (9.5.1). */
export const MODELLED_TYPES: ReadonlyMap<string, string> = new Map([
  [GAME_OBJECT, "GameObject"], [TRANSFORM, "Transform"], [RECT_TRANSFORM, "RectTransform"], [MONO_BEHAVIOUR, "MonoBehaviour"],
  [MATERIAL, "Material"], [PREFAB_INSTANCE, "PrefabInstance"], [SCENE_ROOTS, "SceneRoots"], [EDITOR_BUILD_SETTINGS, "EditorBuildSettings"],
  [ANIMATION_CLIP, "AnimationClip"], [ANIMATOR_CONTROLLER, "AnimatorController"], [BLEND_TREE, "BlendTree"],
  [ANIMATOR_STATE_TRANSITION, "AnimatorStateTransition"], [ANIMATOR_STATE, "AnimatorState"],
  [ANIMATOR_STATE_MACHINE, "AnimatorStateMachine"], [ANIMATOR_TRANSITION, "AnimatorTransition"],
]);

/**
 * Who contains whom in an animator controller, from the containers' own lists (display only):
 * a state's and a child machine's machine (`m_ChildStates`, `m_ChildStateMachines`), and a
 * transition's source (a state's `m_Transitions`, a machine's `m_AnyStateTransitions`,
 * `m_EntryTransitions`). An object listed by more than one container has no entry (null).
 */
interface AnimIndex {
  machineOf: Map<string, Doc | null>;
  sourceOf: Map<string, { doc: Doc; what: "state" | "any" | "entry" } | null>;
}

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

/** Animator classes with their own labels (`animatorLabel`). */
const ANIMATOR_LABELS = new Set([ANIMATOR_CONTROLLER, BLEND_TREE, ANIMATOR_STATE_TRANSITION, ANIMATOR_STATE, ANIMATOR_STATE_MACHINE, ANIMATOR_TRANSITION]);

function localRef(v: Node | undefined): Ref | undefined {
  return v !== undefined && v.k === "r" && v.guid === undefined && v.fileID !== "0" ? v : undefined;
}

/**
 * One step up the hierarchy (9.2.4), for every kind of path segment: a GameObject goes to its
 * Transform's `m_Father` (a GameObject, or a placeholder of a prefab instance), a prefab
 * instance to its `m_TransformParent`, a placeholder to its prefab instance. `root`: the walk
 * ends here (`m_Father` or `m_TransformParent` is `{fileID: 0}`); `fail`: a parent that is
 * missing, repeated or not resolved in this file, so the label falls back to the fileID.
 */
type Up = { next: Doc } | { root: true } | { fail: true };

/** A finished path: its text and its depth (segments from it to the top, itself included). */
interface PathMemo { readonly text: string; readonly depth: number }

export class SideModel implements Labels {
  readonly docs: readonly Doc[];
  /** Documents whose fileID occurs once in this file. */
  readonly byId = new Map<string, Doc>();
  /** fileIDs that occur more than once in this file. */
  readonly dupIds = new Set<string>();
  readonly malformedRefs: number;
  readonly repeatedKeys: number;
  /** Labels that fell back to a fileID (cycle, a path over the depth cap, unresolved step). */
  fallbacks = 0;

  private readonly labels = new Map<Doc, string>();
  /** Paths by document; null: the path failed, and every path through it fails too. */
  private readonly paths = new Map<Doc, PathMemo | null>();
  private readonly transforms = new Map<Doc, Doc | null>();
  private anim: AnimIndex | undefined;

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
    else if (d.classId === GAME_OBJECT || d.classId === PREFAB_INSTANCE) label = this.path(d) ?? `&${d.fileId}`;
    else if (ANIMATOR_LABELS.has(d.classId) && d.type === MODELLED_TYPES.get(d.classId)) label = cut(this.animatorLabel(d), MAX_VALUE_TEXT);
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
    const up = this.placeholderUp(d);
    if (!("next" in up)) {
      this.fallbacks++; // its instance is missing, repeated or not in this file
      return `&${d.fileId}`;
    }
    const instance = this.path(up.next) ?? `&${up.next.fileId}`;
    return cut(`placeholder for ${src?.k === "r" && !d.body.dups?.has("m_CorrespondingSourceObject") ? src.fileID : "(unknown)"} in ${instance}`, MAX_VALUE_TEXT);
  }

  /** The label of the GameObject a component's `m_GameObject` names. */
  private goLabel(fileID: string): string {
    const d = this.byId.get(fileID);
    if (!d || d.classId !== GAME_OBJECT) {
      this.fallbacks++;
      return `{fileID: ${fileID}}`;
    }
    return this.path(d) ?? `&${d.fileId}`;
  }

  private nameOf(go: Doc): string {
    const name = scalarText(get(go.body, "m_Name"));
    return name ? cut(name, MAX_VALUE_TEXT) : `&${go.fileId}`;
  }

  /** A prefab instance's name: the value of its single `m_Name` override, else its fileID. Display only (9.5). */
  private instanceName(d: Doc): string {
    const mod = get(d.body, "m_Modification");
    const list = mod?.k === "m" ? get(mod, "m_Modifications") : undefined;
    let name: string | undefined, count = 0;
    if (list?.k === "q") {
      for (const item of list.items) {
        if (item.k === "m" && scalarText(get(item, "propertyPath")) === "m_Name") {
          count++;
          name = scalarText(get(item, "value"));
        }
      }
    }
    return count === 1 && name ? cut(name, MAX_VALUE_TEXT) : `&${d.fileId}`;
  }

  /** A GameObject's first Transform component, through `m_Component` (memoized). */
  private transformOf(go: Doc): Doc | null {
    const memo = this.transforms.get(go);
    if (memo !== undefined) return memo;
    let found: Doc | null = null;
    const list = go.body.dups?.has("m_Component") ? undefined : get(go.body, "m_Component");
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

  /** The step above a Transform: its GameObject, or the Transform itself when it is a placeholder. */
  private aboveTransform(t: Doc): Up {
    if (t.stripped) return { next: t };
    const g = t.body.dups?.has("m_GameObject") ? undefined : localRef(get(t.body, "m_GameObject"));
    const gd = g && this.byId.get(g.fileID);
    return gd && gd.classId === GAME_OBJECT ? { next: gd } : { fail: true };
  }

  /** A placeholder's instance; missing, repeated or unresolved: the walk fails (fileID fallback). */
  private placeholderUp(d: Doc): Up {
    const inst = d.body.dups?.has("m_PrefabInstance") ? undefined : localRef(get(d.body, "m_PrefabInstance"));
    const doc = inst && this.byId.get(inst.fileID);
    return doc && doc.classId === PREFAB_INSTANCE && !doc.stripped ? { next: doc } : { fail: true };
  }

  private up(d: Doc): Up {
    if (d.stripped) return this.placeholderUp(d);
    if (d.classId === PREFAB_INSTANCE) {
      // `{fileID: 0}` is the top; a parent that is missing, repeated, external or not a Transform
      // in this file is unresolved, so the walk fails (fileID fallback, counted).
      const mod = d.body.dups?.has("m_Modification") ? undefined : get(d.body, "m_Modification");
      const tp = mod?.k === "m" && !mod.dups?.has("m_TransformParent") ? get(mod, "m_TransformParent") : undefined;
      if (tp === undefined || tp.k !== "r" || tp.guid !== undefined) return { fail: true };
      if (tp.fileID === "0") return { root: true };
      const t = this.byId.get(tp.fileID);
      return t && isTransform(t) ? this.aboveTransform(t) : { fail: true };
    }
    // No Transform found through m_Component (absent, malformed or without one): unresolved, not a root.
    const t = this.transformOf(d);
    if (!t || t.body.dups?.has("m_Father")) return { fail: true };
    const f = get(t.body, "m_Father");
    if (f === undefined || f.k !== "r" || f.guid !== undefined) return { fail: true };
    if (f.fileID === "0") return { root: true };
    const fd = this.byId.get(f.fileID);
    return fd && isTransform(fd) ? this.aboveTransform(fd) : { fail: true };
  }

  /**
   * The GameObject or prefab instance that directly holds a GameObject, a prefab instance or a
   * placeholder: the step its label's path takes (a placeholder on the way counts as its instance).
   * Undefined at the top, for any other object, and when the file does not prove it: the label fell
   * back to the fileID, or the Transform a GameObject lists names another GameObject.
   */
  parentOf(d: Doc): Doc | undefined {
    let step: Up;
    if (d.stripped) step = this.placeholderUp(d);
    else if (d.classId !== GAME_OBJECT && d.classId !== PREFAB_INSTANCE) return undefined;
    else {
      if (this.path(d) === undefined) return undefined;
      if (d.classId === GAME_OBJECT) {
        const own = this.transformOf(d);
        const go = own && !own.body.dups?.has("m_GameObject") ? localRef(get(own.body, "m_GameObject")) : undefined;
        if (go?.fileID !== d.fileId) return undefined;
      }
      step = this.up(d);
      if ("next" in step && step.next.stripped) step = this.placeholderUp(step.next);
    }
    return "next" in step ? step.next : undefined;
  }

  /** A path segment and the separator before it: `/Name` for GameObjects and instances, `[<source fileID>]` for a placeholder. */
  private segment(d: Doc): { sep: string; text: string } {
    if (d.stripped) {
      const src = get(d.body, "m_CorrespondingSourceObject");
      return { sep: "", text: `[${src?.k === "r" ? src.fileID : "?"}]` };
    }
    return { sep: "/", text: d.classId === PREFAB_INSTANCE ? this.instanceName(d) : this.nameOf(d) };
  }

  /**
   * The hierarchy path of a GameObject, a prefab instance or a placeholder: one iterative walk
   * up through all three (F136). It fails, deterministically, on a cycle, an unresolved step, or
   * a path of more than MAX_HIERARCHY_DEPTH segments; a cached path counts with its full depth,
   * so reaching it does not shorten the walk. A failure is counted once and cached: every path
   * through a failed one fails too. Undefined: failed (the caller shows the fileID).
   */
  private path(start: Doc): string | undefined {
    const memo = this.paths.get(start);
    if (memo !== undefined) return memo?.text;
    const chain: Doc[] = [];
    const seen = new Set<Doc>();
    let base: PathMemo | undefined;
    let failed = false;
    for (let cur = start; ;) {
      chain.push(cur);
      seen.add(cur);
      if (chain.length > MAX_HIERARCHY_DEPTH) {
        failed = true;
        break;
      }
      const step = this.up(cur);
      if ("fail" in step) failed = true;
      else if ("next" in step) {
        const known = this.paths.get(step.next);
        if (seen.has(step.next) || known === null || (known && chain.length + known.depth > MAX_HIERARCHY_DEPTH)) failed = true;
        else if (known) base = known;
        else {
          cur = step.next;
          continue;
        }
      }
      break;
    }
    if (failed) {
      this.fallbacks++;
      this.paths.set(start, null);
      return undefined;
    }
    let text = base?.text;
    let depth = base?.depth ?? 0;
    for (let i = chain.length - 1; i >= 0; i--) {
      const seg = this.segment(chain[i]);
      text = text === undefined ? seg.text : cutTail(text + seg.sep + seg.text, MAX_VALUE_TEXT);
      this.paths.set(chain[i], { text, depth: ++depth });
    }
    return text;
  }

  // ---- Animator controllers (display only) ----------------------------------------------------

  private animIndex(): AnimIndex {
    if (this.anim) return this.anim;
    const index: AnimIndex = { machineOf: new Map(), sourceOf: new Map() };
    const set = <T>(map: Map<string, T | null>, id: string, value: T) => map.set(id, map.has(id) ? null : value);
    const refs = (body: Mapping, key: string, item: (n: Node) => Node | undefined = n => n): string[] => {
      const list = body.dups?.has(key) ? undefined : get(body, key);
      const out: string[] = [];
      if (list?.k === "q") for (const n of list.items) {
        const r = localRef(item(n));
        if (r) out.push(r.fileID);
      }
      return out;
    };
    const child = (key: string) => (n: Node) => (n.k === "m" ? get(n, key) : undefined);
    for (const d of this.docs) {
      if (d.stripped || this.dupIds.has(d.fileId)) continue;
      if (d.classId === ANIMATOR_STATE_MACHINE) {
        for (const id of refs(d.body, "m_ChildStates", child("m_State"))) set(index.machineOf, id, d);
        for (const id of refs(d.body, "m_ChildStateMachines", child("m_StateMachine"))) set(index.machineOf, id, d);
        for (const id of refs(d.body, "m_AnyStateTransitions")) set(index.sourceOf, id, { doc: d, what: "any" });
        for (const id of refs(d.body, "m_EntryTransitions")) set(index.sourceOf, id, { doc: d, what: "entry" });
      } else if (d.classId === ANIMATOR_STATE) {
        for (const id of refs(d.body, "m_Transitions")) set(index.sourceOf, id, { doc: d, what: "state" });
      }
    }
    return (this.anim = index);
  }

  /**
   * A machine's path: its containing machines' names and its own, from the top (`Base Layer/Air`).
   * A machine listed twice, a cycle or a chain over MAX_HIERARCHY_DEPTH ends the path at the
   * name reached so far, marked `…/`.
   */
  private machinePath(machine: Doc): string {
    const names: string[] = [];
    const seen = new Set<Doc>();
    let cur: Doc | null | undefined = machine;
    let complete = true;
    while (cur) {
      if (seen.has(cur) || names.length >= MAX_HIERARCHY_DEPTH) {
        complete = false;
        break;
      }
      seen.add(cur);
      names.push(scalarText(get(cur.body, "m_Name")) ?? `&${cur.fileId}`);
      const up: Doc | null | undefined = this.animIndex().machineOf.get(cur.fileId);
      if (up === null) complete = false;
      cur = up;
    }
    const text = names.reverse().join("/");
    return cutTail(complete ? text : `…/${text}`, MAX_VALUE_TEXT);
  }

  /** A state's or machine's place: `Base Layer/Idle`, or its name alone when it is in no machine. */
  private animPlace(d: Doc): string {
    if (d.classId === ANIMATOR_STATE_MACHINE) return this.machinePath(d);
    const name = scalarText(get(d.body, "m_Name")) ?? `&${d.fileId}`;
    const machine = this.animIndex().machineOf.get(d.fileId);
    return cutTail(machine ? `${this.machinePath(machine)}/${name}` : machine === null ? `…/${name}` : name, MAX_VALUE_TEXT);
  }

  /** A transition's destination: a state, a machine, the exit, or `?`. */
  private animDestination(d: Doc): string {
    const place = (key: string) => {
      const r = d.body.dups?.has(key) ? undefined : localRef(get(d.body, key));
      const t = r && this.byId.get(r.fileID);
      return t && (t.classId === ANIMATOR_STATE || t.classId === ANIMATOR_STATE_MACHINE) ? this.animPlace(t) : undefined;
    };
    return place("m_DstState") ?? place("m_DstStateMachine") ?? (scalarText(get(d.body, "m_IsExit")) === "1" ? "Exit" : "?");
  }

  /**
   * Labels of animator objects: `State Base Layer/Idle`, `State machine Base Layer/Air`,
   * `Transition Base Layer/Idle → Base Layer/Run` (`Any State →`, `Entry →`, `? →` when the
   * source is not one known container), `Blend tree Locomotion`, and the controller by its name.
   */
  private animatorLabel(d: Doc): string {
    const name = scalarText(get(d.body, "m_Name"));
    switch (d.classId) {
      case ANIMATOR_STATE: return `State ${this.animPlace(d)}`;
      case ANIMATOR_STATE_MACHINE: return `State machine ${this.animPlace(d)}`;
      case BLEND_TREE: return name ? `Blend tree ${name}` : "Blend tree";
      case ANIMATOR_CONTROLLER: return name ? `Animator controller ${name}` : "Animator controller";
      default: {
        const src = this.animIndex().sourceOf.get(d.fileId);
        const from = !src ? "?" : src.what === "state" ? this.animPlace(src.doc) : `${src.what === "any" ? "Any State" : "Entry"} (${this.animPlace(src.doc)})`;
        return `Transition ${from} → ${this.animDestination(d)}`;
      }
    }
  }

  /** The asset label of a whole file (`before.class` / `after.class`). */
  assetClass(path: string | undefined): string {
    const ext = path?.toLowerCase().match(/\.([a-z]+)$/)?.[1];
    if (ext === "unity") return "Scene";
    if (ext === "mat") return "Material";
    if (ext === "anim") return "AnimationClip";
    if (ext === "controller") return "AnimatorController";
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
