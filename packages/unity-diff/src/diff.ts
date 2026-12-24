/**
 * Comparing two Unity files: matching by fileID, then change lines (docs/unity-diff.md).
 *
 * Identity (9.3): documents are matched by exact fileID text and nothing else: never by name,
 * path, class or content. A fileID repeated on either side leaves every document with it out
 * on both sides. A class change under one fileID is a removal plus an addition. Inside a
 * PrefabInstance, overrides are keyed by (target fileID, guid, type, propertyPath) and the
 * added and removed sets by their exact identities (9.4.4). Nothing is resolved across files:
 * override targets, script guids and source prefabs are shown as written (9.5, F128).
 *
 * Output (9.7): objects in ascending signed fileID order; properties in the current version's
 * key order, then those only in the previous version. At most `max` changes are kept; further
 * ones are counted, and the result is partial (F124).
 */
import {
  MAX_CHANGE_TEXT, MAX_CHANGES, MAX_COMPARED_TEXT, MAX_COMPARED_TOTAL, MAX_EXAMPLE_TEXT, MAX_EXAMPLES, MAX_FIELD_REASONS, MAX_FIELD_TEXT, MAX_KEY_TEXT, MAX_NAMED_MEMBERS,
  MAX_NESTED_ELEMENTS, MAX_NESTED_ROWS, MAX_ORDER_CELLS, MAX_ORDER_MEMBERS, MAX_VALUE_TEXT,
} from "./limits.ts";
import {
  ANIMATION_CLIP, ANIMATOR_CONTROLLER, ANIMATOR_STATE, ANIMATOR_STATE_MACHINE, ANIMATOR_STATE_TRANSITION, ANIMATOR_TRANSITION, BLEND_TREE,
  EDITOR_BUILD_SETTINGS, GAME_OBJECT, MATERIAL, MODELLED_TYPES, MONO_BEHAVIOUR, PREFAB_INSTANCE, QUALITY_SETTINGS, RECT_TRANSFORM, SCENE_ROOTS, TRANSFORM, type SideModel,
} from "./model.ts";
import type { ChangeRecord, Limitation, LimitationCode, RecordSegment, RecordValue } from "@lorehub/core";
import type { Doc, Mapping, Node, Ref, Scalar, Sequence } from "./read.ts";
import { canonicalRef, docSection, RECORD_TEXT, fieldOf, labelSection, nodeValue, parentOf, refValue, scalarValue, shownValue } from "./records.ts";
import { ambiguousScenes, matchScenes, sceneEntries, type SceneEntry } from "./scenes.ts";
import {
  compareFileIds, cut, cutPair, entries, equal, equalMappings, get, isLocal, needsQuotes, refKey, render, showRef, showRefBounded, showScalar, showScalarBounded, tupleKey,
  cutTail,
} from "./values.ts";

export type ChangeOp = "added" | "removed" | "changed" | "membership" | "reordered";
/** `curve`, `key`, `event` and `entry`: animation clips and animator controllers (G1.5 PR 4c). `scene`: the build's scene list (W5). */
export type ChangeKind = "object" | "placeholder" | "property" | "override" | "set" | "list" | "curve" | "key" | "event" | "entry" | "scene";

/** One change. `text` is its summary line; the other texts are bounded display (F127), never matched. */
export interface UnityChange {
  op: ChangeOp;
  kind: ChangeKind;
  /** The object: a hierarchy path, `<GameObject>/<component>`, a placeholder, an asset. */
  target: string;
  /** The property path, override path or list. */
  field?: string;
  before?: string;
  after?: string;
  text: string;
}

export interface Coverage {
  documents: { before: number; after: number; matched: number; added: number; removed: number; leftOut: number };
  placeholders: { before: number; after: number };
  prefabInstances: { before: number; after: number; overridesCompared: number; notCompared: number };
}

export interface Comparison {
  changes: UnityChange[];
  /** Changes found beyond the limit: counted, not kept. */
  omitted: number;
  warnings: string[];
  /** Why the comparison is partial; empty when complete. */
  partialReasons: string[];
  /** The partial reasons as typed codes (processor version 7): non-empty exactly when partialReasons is. */
  limitations: Limitation[];
  /** One record per kept change, in order (processor version 7; records.ts). */
  records: ChangeRecord[];
  coverage: Coverage;
}

const NOT_STORED = "(not stored)";
/** The fields of m_LocalRotation where a plain -0 equals 0 (9.4.2, as evidenced; see docs/unity-diff.md). */
const ZERO_SIGN_FIELDS = new Set(["x", "y", "z", "w"]);

const INSTANCE_BODY = new Set(["m_ObjectHideFlags", "serializedVersion", "m_Modification", "m_SourcePrefab"]);
const MODIFICATION = new Set(["serializedVersion", "m_TransformParent", "m_Modifications", "m_RemovedComponents", "m_RemovedGameObjects", "m_AddedGameObjects", "m_AddedComponents"]);
const REMOVED_SETS = ["m_RemovedComponents", "m_RemovedGameObjects"] as const;
const ADDED_SETS = ["m_AddedGameObjects", "m_AddedComponents"] as const;
const OVERRIDE_KEYS = ["target", "propertyPath", "value", "objectReference"];
const ADDED_KEYS = ["targetCorrespondingSourceObject", "insertIndex", "addedObject"];
const PLACEHOLDER_KEYS = ["m_CorrespondingSourceObject", "m_PrefabInstance", "m_PrefabAsset"];
/** What Unity also writes on a stripped MonoBehaviour, and on no other class (#78): compared like the references. */
const SCRIPT_PLACEHOLDER_KEYS = ["m_GameObject", "m_Enabled", "m_EditorHideFlags", "m_Script", "m_Name", "m_EditorClassIdentifier"];
const SCENE_ROOTS_KEYS = new Set(["m_ObjectHideFlags", "m_Roots"]);
const MATERIAL_LISTS = ["m_TexEnvs", "m_Floats", "m_Ints", "m_Colors"];

interface Override {
  key: string;
  target: Ref;
  path: string;
  value: Scalar;
  objectReference: Ref;
}

interface Added {
  key: string;
  addedObject: Ref;
  target: Ref;
  insertIndex: Scalar;
}

/** One side's PrefabInstance, as far as its modelled structure holds (9.5.1). */
interface InstanceShape {
  usable: boolean;
  overrides: Override[];
  removed: Map<string, Ref[]>;
  added: Map<string, Added[]>;
}

/** `segs`: the property path as exact keys (records), beside the display `path`. */
type Handler = (a: Node, b: Node, path: string, segs: readonly string[]) => void;
interface PropOptions {
  special?: ReadonlyMap<string, Handler>;
  /** Keys not compared here. */
  skip?: ReadonlySet<string>;
  /** The kind of the rows (default `property`). */
  kind?: ChangeKind;
}

/** An object's label, built only when a line or a reason needs it (labels are display only). */
class Lazy {
  private value: string | undefined;
  private readonly make: () => string;
  constructor(make: () => string) {
    this.make = make;
  }
  toString(): string {
    return (this.value ??= this.make());
  }
}

/**
 * A matched (or added, or removed) document as a change target: its label, its record section and,
 * for one added or removed, the object that holds it (records.ts).
 */
class DocTarget extends Lazy {
  private sec: RecordSegment[] | undefined;
  private readonly makeSection: () => RecordSegment[];
  readonly parent: () => string | undefined;
  constructor(make: () => string, section: () => RecordSegment[], parent: () => string | undefined = () => undefined) {
    super(make);
    this.makeSection = section;
    this.parent = parent;
  }
  section(): RecordSegment[] {
    return (this.sec ??= this.makeSection());
  }
}
type Target = string | Lazy;

/**
 * What a change's record carries besides its op, kind and section. `field`: exact path segments
 * (null: the record has none). `values`: given, they are the record's values as they are (an
 * absent side was not saved); not given, the change's display texts stand in, display only.
 * Without `field`, a change field is recorded as one display segment marked cut.
 */
interface RecordInfo { field?: readonly string[] | null; values?: { before?: RecordValue; after?: RecordValue } }
type Line = Omit<UnityChange, "target"> & { target: Target; rec?: RecordInfo };

/** Record values for a field line: absent where the side did not save the value. */
interface FieldValues { segs?: readonly string[]; before?: () => RecordValue; after?: () => RecordValue }

/** Counted causes with a few examples each: bounded however many objects they concern. */
class Tally {
  private readonly items = new Map<string, { n: number; examples: string[] }>();
  add(cause: string, example?: Target, n = 1): void {
    let t = this.items.get(cause);
    if (!t) this.items.set(cause, (t = { n: 0, examples: [] }));
    t.n += n;
    if (example === undefined || t.examples.length >= MAX_EXAMPLES) return;
    const shown = cut(String(example), MAX_EXAMPLE_TEXT);
    if (!t.examples.includes(shown)) t.examples.push(shown);
  }
  get(cause: string): { n: number; examples: string[] } | undefined {
    return this.items.get(cause);
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Compare `a` (previous version) with `b` (current version). */
export function compareFiles(a: SideModel, b: SideModel, maxChanges = MAX_CHANGES): Comparison {
  return new Comparer(a, b, maxChanges).run();
}

class Comparer {
  private readonly A: SideModel;
  private readonly B: SideModel;
  private readonly max: number;
  private readonly changes: UnityChange[] = [];
  private readonly records: ChangeRecord[] = [];
  /** Typed codes of the partial reasons, with counts; set wherever a reason is emitted. */
  private readonly codes = new Map<LimitationCode, number>();
  private omitted = 0;
  /** Problems found while reading, each with its own text. */
  private readonly problems: string[] = [];
  private readonly partial = new Tally();
  private readonly notes: string[] = [];
  private unnamedOrders = 0;
  private zeroHits = 0;
  /** The type line of the object being compared (for `field not compared` reasons). */
  private cls = "";
  /** `field not compared: …` reasons (D2 fallback), each text once, in the order found. */
  private readonly notCompared = new Set<string>();
  private notComparedMore = 0;
  private orderMembers = 0;
  /** Text written out to compare long values (MAX_COMPARED_TOTAL). */
  private comparedText = 0;
  private readonly cov: Coverage;

  constructor(a: SideModel, b: SideModel, max: number) {
    this.A = a;
    this.B = b;
    this.max = max;
    const count = (m: SideModel, f: (d: Doc) => boolean) => m.docs.filter(f).length;
    this.cov = {
      documents: { before: a.docs.length, after: b.docs.length, matched: 0, added: 0, removed: 0, leftOut: 0 },
      placeholders: { before: count(a, d => d.stripped), after: count(b, d => d.stripped) },
      prefabInstances: {
        before: count(a, d => d.classId === PREFAB_INSTANCE && !d.stripped), after: count(b, d => d.classId === PREFAB_INSTANCE && !d.stripped),
        overridesCompared: 0, notCompared: 0,
      },
    };
  }

  private get full(): boolean {
    return this.changes.length >= this.max;
  }

  /** Counts a partial cause under its code (every place a partial reason is emitted calls this). */
  private limit(code: LimitationCode, n = 1): void {
    this.codes.set(code, (this.codes.get(code) ?? 0) + Math.max(1, n));
  }

  private add(c: Line): void {
    if (this.full) {
      this.omitted++;
      return;
    }
    // Every displayed field is bounded here, whatever built it (F137); none is used for matching.
    const change: UnityChange = { op: c.op, kind: c.kind, target: cut(String(c.target), MAX_VALUE_TEXT), text: cut(c.text, MAX_CHANGE_TEXT) };
    if (c.field !== undefined) change.field = cut(c.field, MAX_FIELD_TEXT);
    if (c.before !== undefined) change.before = cut(c.before, MAX_VALUE_TEXT);
    if (c.after !== undefined) change.after = cut(c.after, MAX_VALUE_TEXT);
    this.changes.push(change);
    this.records.push(this.record(c, change));
  }

  /** Change i's record, from the exact data its line was made from (records.ts). */
  private record(c: Line, change: UnityChange): ChangeRecord {
    const r: ChangeRecord = { op: c.op, kind: c.kind, section: c.target instanceof DocTarget ? c.target.section() : labelSection(String(c.target)) };
    const parent = c.target instanceof DocTarget ? c.target.parent() : undefined;
    if (parent !== undefined) r.parent = parent;
    const field = c.rec?.field;
    if (field !== undefined) {
      if (field !== null) Object.assign(r, fieldOf(field));
    } else if (change.field !== undefined) {
      // Only display text is known: one segment, marked cut so that it is never used as a key.
      Object.assign(r, { field: [cut(change.field, 200)], fieldCut: true });
    }
    const values = c.rec?.values ?? {
      ...(c.before !== undefined && { before: shownValue(c.before) }),
      ...(c.after !== undefined && { after: shownValue(c.after) }),
    };
    if (values.before) r.before = values.before;
    if (values.after) r.after = values.after;
    if (change.text !== c.text) r.textCut = true;
    return r;
  }

  /** A field line; values are rendered only when the line is kept. */
  private field(kind: ChangeKind, target: Target, field: string, before: () => string | undefined, after: () => string | undefined, values: FieldValues = {}): void {
    if (this.full) {
      this.omitted++;
      return;
    }
    const b0 = before(), c0 = after();
    const b = b0 ?? NOT_STORED, c = c0 ?? NOT_STORED;
    // A side that did not save the value has no record value (not the "(not stored)" text).
    const rec: RecordInfo = {
      ...(values.segs && { field: values.segs }),
      values: {
        ...(b0 !== undefined && { before: values.before?.() ?? shownValue(b0) }),
        ...(c0 !== undefined && { after: values.after?.() ?? shownValue(c0) }),
      },
    };
    this.add({ op: "changed", kind, target, field, before: b, after: c, text: `${target}: ${field}${kind === "override" || kind === "set" ? ":" : ""} ${b} → ${c}`, rec });
  }

  private nodeField(target: Target, field: string, a: Node | undefined, b: Node | undefined, segs: readonly string[], kind: ChangeKind = "property"): void {
    const both = a && b && !this.full ? this.pairShown(a, b) : undefined;
    if (both) this.field(kind, target, field, () => both.before, () => both.after, { segs, before: () => both.values.before, after: () => both.values.after });
    else this.field(kind, target, field, () => a && render(a, this.A), () => b && render(b, this.B), { segs, before: () => nodeValue(a!, this.A), after: () => nodeValue(b!, this.B) });
  }

  /**
   * A changed value's two sides, as the line and its record show them. Values too long to show
   * whole are cut around their first difference (cutPair), never both before it (#73); when they
   * read the same because they refer to other objects of the same names, with the ids instead.
   */
  private pairShown(a: Node, b: Node): { before: string; after: string; values: { before: RecordValue; after: RecordValue } } {
    const x = nodeValue(a, this.A), y = nodeValue(b, this.B);
    if ((x.cut || y.cut) && this.comparedText < MAX_COMPARED_TOTAL) {
      // A quote only one side needs is no difference: both get it.
      const quoted = [a, b].some(n => n.k === "s" && needsQuotes(n.text));
      // Text shown as it is (an image's bytes) is compared to its end; anything that has to be built first, up to a limit.
      const whole = (n: Node, labels: SideModel | null) => {
        if (n.k === "s" && !quoted) return n.text;
        const text = n.k === "s" ? showScalarBounded(n.text, MAX_COMPARED_TEXT, true).text : render(n, labels, MAX_COMPARED_TEXT);
        this.comparedText += text.length;
        return text;
      };
      let s = whole(a, this.A), t = whole(b, this.B);
      const same = s === t;
      if (same) { s = whole(a, null); t = whole(b, null); }
      const pair = cutPair(s, t, RECORD_TEXT) ?? (same ? [cut(s, RECORD_TEXT - 1), cut(t, RECORD_TEXT - 1)] as const : undefined);
      if (pair) {
        const value = (type: RecordValue["type"], text: string, full: string): RecordValue => ({ type, text, ...(text !== full && { cut: true as const }) });
        return { before: pair[0], after: pair[1], values: { before: value(x.type, pair[0], s), after: value(y.type, pair[1], t) } };
      }
    }
    return { before: render(a, this.A), after: render(b, this.B), values: { before: x, after: y } };
  }

  /**
   * The comparison. With the same model on both sides (identical bytes, read once; F134), the
   * same checks run on that one side and are reported for "both versions": nothing is compared,
   * and nothing that would make a comparison partial is lost.
   */
  run(): Comparison {
    const { A, B } = this;
    const same = A === B;
    const sides = same ? ([[A, "both versions"]] as const) : ([[A, "previous version"], [B, "current version"]] as const);
    const leftOut = new Set([...A.dupIds, ...B.dupIds]);
    for (const [m, name] of sides) {
      if (m.dupIds.size) {
        this.problems.push(`${name}: ${plural(m.dupIds.size, "fileID is", "fileIDs are")} used by more than one document; every document with such a fileID was left out on both sides`);
        this.limit("duplicate_identity", m.dupIds.size);
      }
      if (m.repeatedKeys) {
        this.problems.push(`${name}: ${plural(m.repeatedKeys, "mapping has", "mappings have")} a repeated key; those keys were not compared`);
        this.limit("duplicate_identity", m.repeatedKeys);
      }
      if (m.malformedRefs) {
        this.problems.push(`${name}: ${plural(m.malformedRefs, "mapping has", "mappings have")} a fileID key but ${m.malformedRefs === 1 ? "is not an exact reference; it was" : "are not exact references; they were"} compared as ordinary data`);
        this.limit("compared_as_whole", m.malformedRefs);
      }
    }
    for (const m of [A, B]) this.cov.documents.leftOut += m.docs.filter(d => leftOut.has(d.fileId)).length;
    // Structures are checked on each side by themselves, added and removed objects included,
    // whatever the comparison below does with them (F135).
    for (const [m] of sides) this.validate(m, leftOut);
    if (same) this.cov.documents.matched = [...A.byId.keys()].filter(id => !leftOut.has(id)).length;
    else {
      const ids = new Set<string>();
      for (const m of [A, B]) for (const id of m.byId.keys()) if (!leftOut.has(id)) ids.add(id);
      const sorted = [...ids].sort(compareFileIds);
      for (const id of sorted) {
        const a = A.byId.get(id), b = B.byId.get(id);
        if (a && b) this.pair(a, b);
        else if (b) this.added(b);
        else if (a) this.removed(a);
      }
    }
    for (const [m, name] of sides) {
      const n = unresolved(m);
      if (n) this.notes.push(`${name}: ${plural(n, "reference points", "references point")} to an object not in this file`);
    }
    return this.result();
  }

  // ---- Structure checks, one side at a time (9.5.1, F135) ------------------------------------

  /**
   * Every modelled structure of one side, checked by itself: a placeholder's three references,
   * a modelled class's type line, the ordered lists, SceneRoots, a PrefabInstance's modification
   * structure and keys, a Material's saved properties. Each problem is a counted partial cause.
   * Documents whose fileID is ambiguous on either side are left out, as in the comparison.
   */
  private validate(m: SideModel, leftOut: ReadonlySet<string>): void {
    for (const d of m.docs) {
      if (leftOut.has(d.fileId)) continue;
      const label = new Lazy(() => m.label(d));
      const at = (path: string) => new Lazy(() => `${m.label(d)}: ${path}`);
      if (d.stripped) {
        const script = scriptPlaceholderKeys(d);
        if (d.body.keys.some(k => !PLACEHOLDER_KEYS.includes(k) && !script.includes(k))) this.partial.add("placeholderExtra", label);
        if (PLACEHOLDER_KEYS.some(k => d.body.dups?.has(k))) this.partial.add("placeholderRepeated", label);
        if (!PLACEHOLDER_KEYS.every(k => get(d.body, k)?.k === "r")) this.partial.add("placeholderMissing", label);
        continue;
      }
      const expected = MODELLED_TYPES.get(d.classId);
      if (expected !== undefined && d.type !== expected) {
        this.partial.add("typeLine", label);
        continue;
      }
      switch (d.classId) {
        case GAME_OBJECT:
          this.checkOrder(d.body, "m_Component", componentEntry, at);
          break;
        case TRANSFORM:
        case RECT_TRANSFORM:
          this.checkOrder(d.body, "m_Children", refEntry, at);
          break;
        case SCENE_ROOTS:
          this.checkKnown(d.body, SCENE_ROOTS_KEYS, "", at);
          this.checkOrder(d.body, "m_Roots", refEntry, at);
          break;
        case PREFAB_INSTANCE:
          this.checkInstance(d, label, at);
          break;
        case MATERIAL:
          this.checkMaterial(d.body, at);
          break;
        case ANIMATION_CLIP:
          for (const list of CURVE_LISTS) {
            for (const curve of this.checkKeyed(d.body, list, curveSpec(list).key, at) ?? []) {
              const keys = curveKeys(list, get(curve, "curve")!);
              if (keys === undefined) this.partial.add("curveShape", at(list));
              else this.checkList(keys, KEY_SPEC.key, at(list));
            }
          }
          this.checkKeyed(d.body, "m_Events", EVENT_SPEC.key, at);
          break;
        case ANIMATOR_CONTROLLER:
          this.checkKeyed(d.body, "m_AnimatorParameters", PARAMETER_SPEC.key, at);
          this.checkIndexed(d.body, "m_AnimatorLayers", at);
          break;
        case ANIMATOR_STATE_MACHINE:
          this.checkKeyed(d.body, "m_ChildStates", CHILD_STATE_SPEC.key, at);
          this.checkKeyed(d.body, "m_ChildStateMachines", CHILD_MACHINE_SPEC.key, at);
          for (const key of MACHINE_REF_LISTS) this.checkOrder(d.body, key, refEntry, at, false);
          break;
        case ANIMATOR_STATE:
          for (const key of STATE_REF_LISTS) this.checkOrder(d.body, key, refEntry, at, false);
          break;
        case ANIMATOR_STATE_TRANSITION:
        case ANIMATOR_TRANSITION:
          this.checkIndexed(d.body, "m_Conditions", at);
          break;
        case BLEND_TREE:
          this.checkIndexed(d.body, "m_Childs", at);
          break;
        case EDITOR_BUILD_SETTINGS: {
          if (d.body.dups?.has("m_Scenes")) break; // a repeated key: already a problem, and not compared
          const list = sceneEntries(get(d.body, "m_Scenes"));
          const n = list && ambiguousScenes(list);
          if (!list) this.partial.add("sceneList", at("m_Scenes"));
          else if (n) this.partial.add("sceneIdentity", at("m_Scenes"), n);
          break;
        }
      }
    }
  }

  /**
   * A keyed animation list (G1.5 PR 4c): not of the expected form, it is compared as a whole value
   * (`list`); entries sharing an identity are left out on both sides (`animKeyed`). Returns the
   * entries when the list is of the expected form. An absent list is not a problem here: it is
   * compared as ordinary data.
   */
  private checkKeyed(body: Mapping, key: string, keyOf: (item: Node) => string | undefined, at: (path: string) => Lazy): Mapping[] | undefined {
    const v = body.dups?.has(key) ? undefined : get(body, key);
    return v === undefined ? undefined : this.checkList(v, keyOf, at(key));
  }

  private checkList(v: Node, keyOf: (item: Node) => string | undefined, where: Lazy): Mapping[] | undefined {
    const l = keyedEntries(v, keyOf);
    if (!l) {
      this.partial.add("list", where);
      return undefined;
    }
    const n = repeatedCount(l.keys);
    if (n) this.partial.add("animKeyed", where, n);
    return l.items;
  }

  /** A list compared by position (layers, conditions, blend tree children): each entry a mapping. */
  private checkIndexed(body: Mapping, key: string, at: (path: string) => Lazy): void {
    const v = body.dups?.has(key) ? undefined : get(body, key);
    if (v !== undefined && !indexedEntries(v)) this.partial.add("list", at(key));
  }

  /**
   * An ordered reference list, which Unity always writes. An absent list is missing, never taken
   * to be an empty one. `required` false (animator lists): an absent list is ordinary data.
   */
  private checkOrder(body: Mapping, key: string, entry: (item: Node) => Ref | undefined, at: (path: string) => Lazy, required = true): void {
    if (body.dups?.has(key)) return; // a repeated key: already a problem, and not compared
    const v = get(body, key);
    if (v === undefined) return required ? this.partial.add("missing", at(key)) : undefined;
    const list = members(v, entry);
    if (!list) return this.partial.add("list", at(key));
    if (new Set(list.map(refKey)).size !== list.length) this.partial.add("duplicateMembers", at(key));
  }

  private checkKnown(map: Mapping, known: ReadonlySet<string>, prefix: string, at: (path: string) => Lazy): void {
    for (const k of map.keys) if (!known.has(k)) this.partial.add("field", at(prefix + cut(k, MAX_KEY_TEXT)));
  }

  private checkInstance(d: Doc, label: Lazy, at: (path: string) => Lazy): void {
    this.checkKnown(d.body, INSTANCE_BODY, "", at);
    const mod = get(d.body, "m_Modification");
    if (mod?.k === "m" && !mod.flow && !d.body.dups?.has("m_Modification")) this.checkKnown(mod, MODIFICATION, "m_Modification.", at);
    const shape = instanceShape(d.body);
    if (!shape.usable) return this.partial.add("modification", label);
    const keyed = (path: string, keys: string[]) => {
      const n = repeatedCount(keys);
      if (n) this.partial.add("keyed", at(path), n);
    };
    keyed("m_Modification.m_Modifications", shape.overrides.map(e => e.key));
    for (const [name, refs] of shape.removed) keyed(`m_Modification.${name}`, refs.map(refKey));
    for (const [name, added] of shape.added) keyed(`m_Modification.${name}`, added.map(e => e.key));
  }

  private checkMaterial(body: Mapping, at: (path: string) => Lazy): void {
    if (body.dups?.has("m_SavedProperties")) return;
    const saved = get(body, "m_SavedProperties");
    if (saved === undefined) return this.partial.add("missing", at("m_SavedProperties"));
    if (saved.k !== "m" || saved.flow) return this.partial.add("list", at("m_SavedProperties"));
    for (const name of MATERIAL_LISTS) {
      const v = saved.dups?.has(name) ? undefined : get(saved, name);
      if (v === undefined) continue;
      const repeated = repeatedSingleKeys(v);
      if (repeated === undefined) this.partial.add("list", at(`m_SavedProperties.${name}`));
      else if (repeated) this.partial.add("keyed", at(`m_SavedProperties.${name}`), repeated);
    }
  }

  private result(): Comparison {
    const partialReasons = [...this.problems, ...this.notCompared];
    if (this.notCompared.size) this.limit("field_not_compared", this.notCompared.size);
    if (this.notComparedMore) {
      partialReasons.push(`field not compared: ${plural(this.notComparedMore, "more field", "more fields")} (not listed)`);
      this.limit("field_not_compared", this.notComparedMore);
    }
    for (const cause of PARTIAL_ORDER) {
      const t = this.partial.get(cause);
      if (t) {
        partialReasons.push(PARTIAL_TEXT[cause](t.n, t.examples.length ? ` (for example ${t.examples.join("; ")})` : ""));
        this.limit(PARTIAL_CODE[cause], t.n);
      }
    }
    if (this.omitted) {
      partialReasons.push(`${this.omitted} more changes were found than are kept (limit ${this.max})`);
      this.limit("changes_truncated", this.omitted);
    }
    const warnings = [...partialReasons];
    if (this.zeroHits) warnings.push(`${plural(this.zeroHits, "value differs", "values differ")} only in the sign of zero and ${this.zeroHits === 1 ? "is" : "are"} treated as equal (Transform m_LocalRotation)`);
    const fallbacks = this.A.fallbacks + this.B.fallbacks;
    if (fallbacks) warnings.push(`${plural(fallbacks, "label fell", "labels fell")} back to fileIDs (a parent or transform that is missing, repeated or not in this file, a cycle, or more than 1024 levels up)`);
    if (this.unnamedOrders) warnings.push(`${plural(this.unnamedOrders, "order change was", "order changes were")} too large to name the moved members`);
    warnings.push(...this.notes);
    const limitations = [...this.codes].sort(([x], [y]) => (x < y ? -1 : 1)).map(([code, count]) => ({ code, count: Math.min(count, 1_000_000) }));
    return { changes: this.changes, omitted: this.omitted, warnings, partialReasons, limitations, records: this.records, coverage: this.cov };
  }

  // ---- Objects --------------------------------------------------------------------------------

  private added(d: Doc): void {
    this.cov.documents.added++;
    const target = new DocTarget(() => this.B.label(d), () => docSection(undefined, { m: this.B, d }), () => parentOf(this.B, d));
    if (d.stripped) this.add({ op: "added", kind: "placeholder", target, text: `${target}: added` });
    else this.add({ op: "added", kind: "object", target, text: `${target}: added (${this.describe(this.B, d)})` });
  }

  private removed(d: Doc): void {
    this.cov.documents.removed++;
    const target = new DocTarget(() => this.A.label(d), () => docSection({ m: this.A, d }, undefined), () => parentOf(this.A, d));
    if (d.stripped) this.add({ op: "removed", kind: "placeholder", target, text: `${target}: removed` });
    else this.add({ op: "removed", kind: "object", target, text: `${target}: removed (${this.describe(this.A, d)})` });
  }

  /** What an added or removed object is: its class, and for a PrefabInstance its source and override count (Y-D5). */
  private describe(m: SideModel, d: Doc): string {
    if (d.classId !== PREFAB_INSTANCE) return m.typeName(d);
    const src = get(d.body, "m_SourcePrefab");
    const shape = instanceShape(d.body);
    const what = `prefab instance of ${src?.k === "r" ? showRef(src, m) : "(unknown prefab)"}`;
    return shape.usable ? `${what}, ${plural(shape.overrides.length, "override", "overrides")}` : what;
  }

  private pair(a: Doc, b: Doc): void {
    if (a.classId !== b.classId) {
      this.removed(a);
      this.added(b);
      return;
    }
    this.cov.documents.matched++;
    this.cls = b.type;
    const target = new DocTarget(() => this.B.label(b), () => docSection({ m: this.A, d: a }, { m: this.B, d: b }));
    if (a.stripped !== b.stripped) {
      this.add({ op: "changed", kind: "placeholder", target, text: `${target}: ${b.stripped ? "became a placeholder" : "no longer a placeholder"}` });
      this.partial.add("transition", target);
      return;
    }
    // The type line is not a property: its field segment is a name Unity does not write as a key.
    if (a.type !== b.type) this.field(b.stripped ? "placeholder" : "property", target, "type", () => a.type, () => b.type, { segs: ["(type line)"], before: () => scalarValue(a.type), after: () => scalarValue(b.type) });
    if (b.stripped) {
      this.placeholder(a, b, target);
      return;
    }
    const expected = MODELLED_TYPES.get(b.classId);
    if (expected !== undefined && (a.type !== expected || b.type !== expected)) {
      this.props(a.body, b.body, target, "", {}); // counted by validate (typeLine)
      return;
    }
    switch (b.classId) {
      case GAME_OBJECT:
        this.props(a.body, b.body, target, "", { special: new Map([["m_Component", (x, y, p, s) => this.order(target, p, x, y, componentEntry, s)]]) });
        return;
      case TRANSFORM:
      case RECT_TRANSFORM: {
        const special = new Map<string, Handler>([["m_Children", (x, y, p, s) => this.order(target, p, x, y, refEntry, s)]]);
        if (b.classId === TRANSFORM) special.set("m_LocalRotation", (x, y, p, s) => this.rotation(target, p, x, y, s));
        this.props(a.body, b.body, target, "", { special });
        return;
      }
      case SCENE_ROOTS:
        this.props(a.body, b.body, target, "", { special: new Map([["m_Roots", (x, y, p, s) => this.order(target, p, x, y, refEntry, s)]]) });
        return;
      case PREFAB_INSTANCE:
        this.instance(a, b, target);
        return;
      case MATERIAL:
        this.props(a.body, b.body, target, "", { special: new Map([["m_SavedProperties", (x, y, p, s) => this.savedProperties(target, p, x, y, s)]]) });
        return;
      case ANIMATION_CLIP: {
        const special = new Map<string, Handler>(CURVE_LISTS.map(list => [list, (x, y, p, s) => this.keyedList(target, p, x, y, s, curveSpec(list), (cx, cy, at, cs) => this.curve(list, target, at, cx, cy, cs))]));
        special.set("m_Events", (x, y, p, s) => this.keyedList(target, p, x, y, s, EVENT_SPEC));
        this.props(a.body, b.body, target, "", { special });
        return;
      }
      case ANIMATOR_CONTROLLER:
        this.props(a.body, b.body, target, "", { special: new Map<string, Handler>([
          ["m_AnimatorParameters", (x, y, p, s) => this.keyedList(target, p, x, y, s, PARAMETER_SPEC)],
          ["m_AnimatorLayers", (x, y, p, s) => this.indexedList(target, p, x, y, s, "m_Name", true)],
        ]) });
        return;
      case ANIMATOR_STATE_MACHINE: {
        const special = new Map<string, Handler>([
          ["m_ChildStates", (x, y, p, s) => this.keyedList(target, p, x, y, s, CHILD_STATE_SPEC)],
          ["m_ChildStateMachines", (x, y, p, s) => this.keyedList(target, p, x, y, s, CHILD_MACHINE_SPEC)],
        ]);
        for (const key of MACHINE_REF_LISTS) special.set(key, (x, y, p, s) => this.order(target, p, x, y, refEntry, s, true));
        this.props(a.body, b.body, target, "", { special });
        return;
      }
      case ANIMATOR_STATE:
        this.props(a.body, b.body, target, "", { special: new Map<string, Handler>(STATE_REF_LISTS.map(key => [key, (x, y, p, s) => this.order(target, p, x, y, refEntry, s, true)])) });
        return;
      case ANIMATOR_STATE_TRANSITION:
      case ANIMATOR_TRANSITION:
        this.props(a.body, b.body, target, "", { special: new Map([["m_Conditions", (x, y, p, s) => this.indexedList(target, p, x, y, s, "m_ConditionEvent", true)]]) });
        return;
      case BLEND_TREE:
        this.props(a.body, b.body, target, "", { special: new Map([["m_Childs", (x, y, p, s) => this.indexedList(target, p, x, y, s, "m_Motion", false)]]) });
        return;
      case EDITOR_BUILD_SETTINGS:
        this.props(a.body, b.body, target, "", { special: new Map([["m_Scenes", (x, y, p, s) => this.scenes(target, p, x, y, s)]]) });
        return;
      case QUALITY_SETTINGS:
        this.props(a.body, b.body, target, "", { special: new Map([["m_QualitySettings", (x, y, p, s) => this.indexedList(target, p, x, y, s, "name", true)]]) });
        return;
      default:
        this.props(a.body, b.body, target, "", {});
    }
  }

  /** Properties by key: the current version's order, then keys only in the previous version. */
  private props(ma: Mapping, mb: Mapping, target: Target, prefix: string, o: PropOptions, segs: readonly string[] = []): void {
    const ea = entries(ma), eb = entries(mb);
    const repeated = (k: string) => ma.dups?.has(k) || mb.dups?.has(k);
    const visit = (k: string, va: Node | undefined, vb: Node | undefined) => {
      if (repeated(k) || o.skip?.has(k)) return;
      const path = cut(prefix + cut(k, MAX_KEY_TEXT), MAX_FIELD_TEXT);
      const at = [...segs, k];
      const special = o.special?.get(k);
      if (special && va !== undefined && vb !== undefined) special(va, vb, path, at);
      else this.value(target, path, va, vb, at, o.kind);
    };
    for (const [k, vb] of eb) visit(k, ea.get(k), vb);
    for (const [k, va] of ea) if (!eb.has(k)) visit(k, va, undefined);
  }

  /**
   * One property: block mappings by key, nested sequences that contain the compact form by
   * position (D2), anything else whole (9.4.3: arrays and blobs are not diffed by element).
   * A nested sequence without the compact form (flow `[[…]]`, or the indented form) is compared
   * whole, exactly as processor version 5 compared it, so version-5 reports of files version 5
   * could read stay true under version 6 (F167). Version 5 failed every file with the compact
   * form, and those reports are not served as current (`servableAsCurrent`).
   */
  private value(target: Target, path: string, va: Node | undefined, vb: Node | undefined, segs: readonly string[], kind: ChangeKind = "property"): void {
    if (va !== undefined && vb !== undefined) {
      if (va.k === "m" && vb.k === "m" && !va.flow && !vb.flow) {
        this.props(va, vb, target, `${path}.`, { kind }, segs);
        return;
      }
      if (equal(va, vb)) return;
      if ((isNested(va) || isNested(vb)) && (hasCompact(va) || hasCompact(vb))) {
        this.nested(target, path, va, vb, segs);
        return;
      }
    }
    this.nodeField(target, path, va, vb, segs, kind);
  }

  // ---- Nested sequences (G1.5 D2) -------------------------------------------------------------

  /**
   * A property whose value is a sequence of sequences on at least one side, both sides present
   * and different. Each level is an ordered list compared by position (no matching by content):
   * a count line where a level's length differs, then one line per changed, added or removed
   * element, depth first in index order. At most MAX_NESTED_ROWS lines are listed, fewer when
   * the per-file change limit leaves less room; one more line then says how many of the total
   * are listed (F166). Rows the local cap leaves out are not changes kept or omitted; rows the
   * per-file limit leaves out (within the first MAX_NESTED_ROWS) are counted in `omitted`, as
   * every change past that limit is, so the file is partial. Both values were read completely and validly (the reader fails
   * the file otherwise), so the fallback below is bounded by the field's own node.
   *
   * Fallback (approved design, section 8): when the two sides nest differently at some position
   * (a sequence against anything else), or either side holds more than MAX_NESTED_ELEMENTS
   * leaf elements, the field is withheld on both sides (never taken as absent, removed or
   * empty) and the file is partial with `field not compared: <class>.<field path> (<cause>)`.
   */
  private nested(target: Target, path: string, va: Node, vb: Node, segs: readonly string[]): void {
    const cause = nestingDiffers(va, vb) ? "nesting differs"
      : leafCount(va) > MAX_NESTED_ELEMENTS || leafCount(vb) > MAX_NESTED_ELEMENTS ? `over ${MAX_NESTED_ELEMENTS} elements` : undefined;
    if (cause !== undefined) {
      const reason = `field not compared: ${this.cls}.${path} (${cause})`;
      if (this.notCompared.has(reason)) return;
      if (this.notCompared.size < MAX_FIELD_REASONS) this.notCompared.add(reason);
      else this.notComparedMore++;
      return;
    }
    const rows: Line[] = [];
    let total = 0;
    const line = (c: Line) => {
      total++;
      if (rows.length < MAX_NESTED_ROWS) rows.push(c);
    };
    const show = (v: Node, m: SideModel) => (v.k === "q" ? `${plural(v.items.length, "entry", "entries")} ${render(v, m)}` : render(v, m));
    // Depth first, index order; both sides are sequences here (nestingDiffers is false).
    const walk = (a: Sequence, b: Sequence, at: string, atSegs: readonly string[]) => {
      if (a.items.length !== b.items.length) {
        const before = plural(a.items.length, "entry", "entries"), after = plural(b.items.length, "entry", "entries");
        line({ op: "changed", kind: "list", target, field: at, before, after, text: `${target}: ${at} ${before} → ${after}`, rec: { field: atSegs, values: { before: shownValue(before), after: shownValue(after) } } });
      }
      const n = Math.max(a.items.length, b.items.length);
      for (let i = 0; i < n; i++) {
        const x = a.items[i], y = b.items[i], field = `${at}[${i}]`, segs = [...atSegs, `[${i}]`];
        if (x !== undefined && y !== undefined) {
          if (x.k === "q" && y.k === "q") walk(x, y, field, segs);
          else if (!equal(x, y)) {
            const { before, after, values } = this.pairShown(x, y);
            line({ op: "changed", kind: "property", target, field, before, after, text: `${target}: ${field} ${before} → ${after}`, rec: { field: segs, values } });
          }
        } else if (y !== undefined) {
          const after = show(y, this.B);
          line({ op: "added", kind: "property", target, field, after, text: `${target}: ${field} added ${after}`, rec: { field: segs, values: { after: nodeValue(y, this.B) } } });
        } else {
          const before = show(x, this.A);
          line({ op: "removed", kind: "property", target, field, before, text: `${target}: ${field} removed (was ${before})`, rec: { field: segs, values: { before: nodeValue(x, this.A) } } });
        }
      }
    };
    walk(va as Sequence, vb as Sequence, path, segs);
    // Room left under the per-file limit; one line is kept back for the count line when not every
    // row can be listed.
    const room = this.max - this.changes.length;
    const shown = rows.length <= room && rows.length === total ? rows.length : Math.min(rows.length, Math.max(0, room - 1));
    for (const r of rows.slice(0, shown)) this.add(r);
    this.omitted += rows.length - shown; // listed under the local cap, left out by the per-file limit
    // The count line, when it is written: in the place kept for it (room left), or, with no room
    // left, only where the field has one without the limit (more rows than the local cap), so
    // add() then counts it as omitted: a field gives as many omitted as lines it has (F166).
    // Its record has no field and no values: it is a note about the rows above, not a field change.
    if (total > shown && (room > 0 || total > rows.length)) this.add({ op: "changed", kind: "list", target, field: path, text: `${target}: ${path}: ${plural(total - shown, "more element change", "more element changes")} not listed (${shown} of ${total} listed)`, rec: { field: null, values: {} } });
  }

  /** Transform m_LocalRotation: a plain -0 equals 0 in its x, y, z and w (9.4.2), counted. */
  private rotation(target: Target, path: string, va: Node, vb: Node, segs: readonly string[]): void {
    if (va.k !== "m" || vb.k !== "m") return this.value(target, path, va, vb, segs);
    let hits = 0;
    const same = equalMappings(va, vb, (key, x, y) => {
      if (ZERO_SIGN_FIELDS.has(key) && ((x === "-0" && y === "0") || (x === "0" && y === "-0"))) {
        hits++;
        return true;
      }
      return false;
    });
    if (same) this.zeroHits += hits;
    else this.nodeField(target, path, va, vb, segs);
  }

  // ---- Ordered reference lists (9.6) ----------------------------------------------------------

  /**
   * `positions` (animator lists, whose order is evaluation priority): each added member is named
   * with its position in the current list, so an insertion is told apart from an append.
   */
  private order(target: Target, path: string, va: Node, vb: Node, entry: (item: Node) => Ref | undefined, segs: readonly string[], positions = false): void {
    // A malformed list or a repeated member on either side (counted by validate): compared whole.
    const la = members(va, entry), lb = members(vb, entry);
    if (!la || !lb) {
      if (!equal(va, vb)) this.nodeField(target, path, va, vb, segs);
      return;
    }
    const ka = la.map(refKey), kb = lb.map(refKey);
    const sa = new Set(ka), sb = new Set(kb);
    if (sa.size !== ka.length || sb.size !== kb.length) {
      if (!equal(va, vb)) this.nodeField(target, path, va, vb, segs);
      return;
    }
    const rec: RecordInfo = { field: segs, values: {} };
    const added = lb.filter((_, i) => !sa.has(kb[i]));
    const removed = la.filter((_, i) => !sb.has(ka[i]));
    if (added.length || removed.length) {
      if (this.full) this.omitted++;
      else {
        const parts: string[] = [];
        if (added.length) parts.push(`added ${positions ? this.positioned(lb, kb, sa) : this.names(added, this.B)}`);
        if (removed.length) parts.push(`removed ${this.names(removed, this.A)}`);
        const text = parts.join("; ");
        this.add({ op: "membership", kind: "list", target, field: path, text: `${target}: ${path} ${text}`, rec });
      }
    }
    const ca = ka.filter(k => sb.has(k)), cb = kb.filter(k => sa.has(k));
    if (ca.every((k, i) => k === cb[i])) return;
    if (this.full) {
      this.omitted++;
      return;
    }
    if (ca.length * cb.length > MAX_ORDER_CELLS || this.orderMembers + ca.length > MAX_ORDER_MEMBERS) {
      this.unnamedOrders++;
      this.add({ op: "reordered", kind: "list", target, field: path, text: `${target}: ${path} order changed`, rec });
      return;
    }
    this.orderMembers += ca.length;
    const byKey = new Map(lb.map((r, i) => [kb[i], r]));
    const moved = movedMembers(ca, cb).map(k => byKey.get(k)!);
    this.add({ op: "reordered", kind: "list", target, field: path, text: `${target}: ${path} order changed (moved ${this.names(moved, this.B)})`, rec });
  }

  /** The members of `list` not in `before`, each with its position: `X (1 of 2)`. */
  private positioned(list: Ref[], keys: string[], before: ReadonlySet<string>): string {
    const shown: string[] = [];
    let more = 0;
    list.forEach((r, i) => {
      if (before.has(keys[i])) return;
      if (shown.length < MAX_NAMED_MEMBERS) shown.push(`${showRef(r, this.B)} (${i + 1} of ${list.length})`);
      else more++;
    });
    return shown.join(", ") + (more > 0 ? ` and ${more} more` : "");
  }

  private names(refs: Ref[], m: SideModel): string {
    const shown = refs.slice(0, MAX_NAMED_MEMBERS).map(r => showRef(r, m));
    const more = refs.length - shown.length;
    return shown.join(", ") + (more > 0 ? ` and ${more} more` : "");
  }

  // ---- Material (keyed lists, 9.4.4) ----------------------------------------------------------

  private savedProperties(target: Target, path: string, va: Node, vb: Node, segs: readonly string[]): void {
    if (va.k !== "m" || vb.k !== "m" || va.flow || vb.flow) return this.value(target, path, va, vb, segs); // counted by validate
    const special = new Map<string, Handler>(MATERIAL_LISTS.map(name => [name, (x, y, p, s) => this.materialList(target, p, x, y, s)]));
    this.props(va, vb, target, `${path}.`, { special }, segs);
  }

  /** A Material property list: entries keyed by their single key; a repeated key is left out on both sides. */
  private materialList(target: Target, path: string, va: Node, vb: Node, segs: readonly string[]): void {
    // Malformed lists and repeated keys are counted by validate; a key repeated on either side
    // is left out on both.
    const la = singleKeyEntries(va), lb = singleKeyEntries(vb);
    if (!la || !lb) {
      if (!equal(va, vb)) this.nodeField(target, path, va, vb, segs);
      return;
    }
    for (const k of [...la.repeated, ...lb.repeated]) {
      la.map.delete(k);
      lb.map.delete(k);
    }
    const ma = la.map, mb = lb.map;
    const at = (k: string) => cut(`${path}.${cut(k, MAX_KEY_TEXT)}`, MAX_FIELD_TEXT);
    for (const [k, v] of mb) this.value(target, at(k), ma.get(k), v, [...segs, k]);
    for (const [k, w] of ma) if (!mb.has(k)) this.value(target, at(k), w, undefined, [...segs, k]);
  }

  // ---- Animation (G1.5 PR 4c) -----------------------------------------------------------------

  /**
   * A list whose entries have an identity (KeyedSpec): entries matched by it, then rows for
   * entries added and removed, and one row when the order of the entries on both sides changed.
   * A list not of the expected form on either side is compared whole; an identity repeated on
   * either side leaves its entries out on both (both counted by validate). A matched pair is
   * compared by `compare`, else key by key, with rows of the spec's kind.
   */
  private keyedList(target: Target, path: string, va: Node, vb: Node, segs: readonly string[], spec: KeyedSpec,
    compare?: (x: Mapping, y: Mapping, at: string, segs: readonly string[]) => void): void {
    const la = keyedEntries(va, spec.key), lb = keyedEntries(vb, spec.key);
    if (!la || !lb) {
      if (!equal(va, vb)) this.nodeField(target, path, va, vb, segs, spec.kind);
      return;
    }
    const repeated = repeatedKeys([la.keys, lb.keys]);
    const ma = new Map<string, Mapping>(), mb = new Map<string, Mapping>();
    la.keys.forEach((k, i) => repeated.has(k) || ma.set(k, la.items[i]));
    lb.keys.forEach((k, i) => repeated.has(k) || mb.set(k, lb.items[i]));
    const entrySegs = (e: Mapping) => [...segs, ...spec.segs(e)];
    for (const [k, y] of mb) {
      const x = ma.get(k);
      if (!x) this.entryLine("added", spec, target, path, y, this.B, entrySegs(y));
      else if (!equal(x, y)) {
        const at = `${path} ${spec.label(y, this.B)}`;
        if (compare) compare(x, y, at, entrySegs(y));
        else this.props(x, y, target, `${at} `, { kind: spec.kind }, entrySegs(y));
      }
    }
    for (const [k, x] of ma) if (!mb.has(k)) this.entryLine("removed", spec, target, path, x, this.A, entrySegs(x));
    const ca = [...ma.keys()].filter(k => mb.has(k)), cb = [...mb.keys()].filter(k => ma.has(k));
    if (ca.every((k, i) => k === cb[i])) return;
    const rec: RecordInfo = { field: segs, values: {} };
    if (this.full) {
      this.omitted++;
      return;
    }
    if (this.orderMembers + ca.length > MAX_ORDER_MEMBERS) {
      this.unnamedOrders++;
      this.add({ op: "reordered", kind: "list", target, field: path, text: `${target}: ${path} order changed`, rec });
      return;
    }
    this.orderMembers += ca.length;
    const moved = movedMembers(ca, cb);
    const shown = moved.slice(0, MAX_NAMED_MEMBERS).map(k => spec.label(mb.get(k)!, this.B));
    const more = moved.length - shown.length;
    this.add({ op: "reordered", kind: "list", target, field: path, text: `${target}: ${path} order changed (moved ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""})`, rec });
  }

  /** An entry added or removed: its label and what it was; display values only. */
  private entryLine(op: "added" | "removed", spec: KeyedSpec, target: Target, path: string, e: Mapping, m: SideModel, segs: readonly string[]): void {
    if (this.full) {
      this.omitted++;
      return;
    }
    const member = `${spec.label(e, m)}${spec.describe ? spec.describe(e, m) : ""}`;
    const v = shownValue(member);
    this.add({ op, kind: spec.kind, target, field: path, [op === "added" ? "after" : "before"]: member, text: `${target}: ${path} ${op} ${member}`, rec: { field: segs, values: op === "added" ? { after: v } : { before: v } } });
  }

  /**
   * A matched curve: its fields other than the ones it was matched on (`flags`,
   * `serializedVersion`; a vector curve's `attribute`, `classID` or `script` when written), the
   * curve's fields (`m_PreInfinity`, `m_PostInfinity`, `m_RotationOrder`), its key count when
   * that changed, and its keys, matched by time. An object reference curve's `curve` is the list
   * of keys itself. A curve not of that shape on either side (validate: `curveShape`) is compared
   * whole (R60-3).
   */
  private curve(list: string, target: Target, at: string, x: Mapping, y: Mapping, segs: readonly string[]): void {
    this.props(x, y, target, `${at} `, { kind: "curve", skip: FLOAT_CURVES.includes(list) ? CURVE_IDENTITY : VECTOR_IDENTITY }, segs);
    const cx = get(x, "curve")!, cy = get(y, "curve")!;
    const keysAt = [...segs, "curve"];
    const kx = curveKeys(list, cx), ky = curveKeys(list, cy);
    if (kx === undefined || ky === undefined) {
      if (!equal(cx, cy)) this.nodeField(target, `${at} curve`, cx, cy, keysAt, "curve");
      return;
    }
    const listAt = cx.k === "m" ? [...keysAt, "m_Curve"] : keysAt;
    if (cx.k === "m" && cy.k === "m") this.props(cx, cy, target, `${at} `, { kind: "curve", skip: M_CURVE }, keysAt);
    // The key count, where it changed (R60-5); the keys added and removed follow.
    if (kx.items.length !== ky.items.length) {
      const before = plural(kx.items.length, "key", "keys"), after = plural(ky.items.length, "key", "keys");
      this.field("curve", target, at, () => before, () => after, { segs: listAt });
    }
    this.keyedList(target, at, kx, ky, listAt, KEY_SPEC);
  }

  /**
   * A list Unity addresses by position, whose entries have no fileID or other identity: layers,
   * transition conditions, blend-tree children, quality levels (#73). Entries are compared field
   * by field, under their name, only when the correspondence is certain: at every position both
   * sides have, the same `identity` field (a layer's or level's name, a condition's parameter, a
   * child's motion), and, when the lengths differ, no identity repeated in the longer list (so an
   * entry added or removed at the end cannot hide a shift). Otherwise (an insertion or removal before the end, a replacement;
   * R60-2) every position that differs is shown whole, old entry → new entry, and the positions
   * past the shorter side as added or removed, under the position alone: no value is attributed
   * to a name or entry that may not be the one that changed.
   */
  private indexedList(target: Target, path: string, va: Node, vb: Node, segs: readonly string[], identity: string, named: boolean): void {
    const la = indexedEntries(va), lb = indexedEntries(vb);
    if (!la || !lb) {
      if (!equal(va, vb)) this.nodeField(target, path, va, vb, segs, "entry");
      return;
    }
    const same = (x: Mapping, y: Mapping) => {
      const nx = get(x, identity), ny = get(y, identity);
      return nx === undefined || ny === undefined ? nx === ny : equal(nx, ny);
    };
    const [short, long] = la.length <= lb.length ? [la, lb] : [lb, la];
    const lm = long === la ? this.A : this.B;
    const ids = long.map(e => { const n = get(e, identity); return n === undefined ? "" : render(n, lm); });
    const certain = short.every((x, i) => (short === la ? same(x, lb[i]!) : same(la[i]!, x)))
      && (la.length === lb.length || new Set(ids).size === ids.length);
    const spec: KeyedSpec = {
      kind: "entry", key: () => undefined, segs: () => [],
      label: (e, m) => {
        const n = named && certain ? get(e, identity) : undefined;
        return n === undefined ? "" : ` (${n.k === "s" ? showScalar(n.text) : render(n, m)})`;
      },
      describe: (e, m) => ` ${render(e, m)}`,
    };
    for (let i = 0; i < Math.max(la.length, lb.length); i++) {
      const x = la[i], y = lb[i], at = [...segs, `[${i}]`];
      if (x && y) {
        if (equal(x, y)) continue;
        if (certain) this.props(x, y, target, `${path}[${i}]${spec.label(y, this.B)} `, { kind: "entry" }, at);
        else this.nodeField(target, `${path}[${i}]`, x, y, at, "entry");
      } else this.entryLine(y ? "added" : "removed", { ...spec, label: (e, m) => `[${i}]${spec.label(e, m)}` }, target, path, (y ?? x)!, y ? this.B : this.A, at);
    }
  }

  // ---- Build scene list (W5) ------------------------------------------------------------------

  /**
   * EditorBuildSettings `m_Scenes`, matched as scenes.ts says: a row per scene added, removed,
   * enabled or disabled, one per other changed field (its path, when the scene file was moved or
   * renamed), and one per scene that moved among the scenes both versions list, with its position in
   * each whole list and the scene it follows among those that kept their order. A shift that only follows from an addition or removal is not a move. A list not
   * of the expected form is compared whole; one with an ambiguous scene, position by position, each
   * position shown whole, so no change is attributed to a scene it may not concern.
   */
  private scenes(target: Target, path: string, va: Node, vb: Node, segs: readonly string[]): void {
    if (equal(va, vb)) return;
    const la = sceneEntries(va), lb = sceneEntries(vb);
    if (!la || !lb) return this.nodeField(target, path, va, vb, segs, "scene"); // counted by validate
    const m = matchScenes(la, lb);
    if (!m) {
      // An ambiguity only the two versions together show; one within a version is counted by validate.
      if (!ambiguousScenes(la) && !ambiguousScenes(lb)) this.partial.add("sceneIdentity", `${target}: ${path}`, ambiguousScenes(la, lb) + ambiguousScenes(lb, la));
      return this.scenePositions(target, path, la, lb, segs);
    }
    const na = la.filter(e => e.guid === undefined).length, nb = lb.filter(e => e.guid === undefined).length;
    if (na || nb) this.notes.push(`${path}: entries without a scene guid (${na} in the previous version, ${nb} in the current one) are matched by path, so a renamed scene there reads as a removal and an addition`);
    // A scene is named by its path; also by its guid when another scene of either version has that path.
    const current = new Map(m.pairs.map(p => [p.before, p.after]));
    const owners = new Map<string, Set<SceneEntry>>();
    for (const e of [...la, ...lb]) owners.set(e.path, (owners.get(e.path) ?? new Set()).add(current.get(e) ?? e));
    const name = (e: SceneEntry) => {
      const shown = showScalar(e.path);
      return e.guid !== undefined && (e.path === "" || owners.get(e.path)!.size > 1) ? `${shown} (guid ${e.guid})` : shown;
    };
    const at = (e: SceneEntry, ...rest: string[]) => [...segs, e.guid ?? e.path, ...rest];
    const place = (e: SceneEntry, list: SceneEntry[]) => `position ${e.index + 1} of ${list.length}`;
    const line = (op: ChangeOp, what: string, e: SceneEntry, before: string | undefined, after: string | undefined, detail: string) => {
      if (this.full) this.omitted++;
      else this.add({ op, kind: "scene", target, field: path, ...(before !== undefined && { before }), ...(after !== undefined && { after }), text: `${target}: scene ${what}: ${name(e)} (${detail})`,
        rec: { field: at(e), values: { ...(before !== undefined && { before: shownValue(before) }), ...(after !== undefined && { after: shownValue(after) }) } } });
    };
    const before = new Map(m.pairs.map(p => [p.after, p.before])), isNew = new Set(m.added);
    for (const e of lb) {
      const x = before.get(e);
      if (isNew.has(e)) {
        const detail = `${sceneState(e)}, ${place(e, lb)}`;
        line("added", "added", e, undefined, `${name(e)} (${detail})`, detail);
      } else if (x && !equal(x.body, e.body)) this.sceneFields(target, path, x, e, name(e), at(e));
    }
    for (const e of m.removed) {
      const detail = `${sceneState(e)}, ${place(e, la)}`;
      line("removed", "removed", e, `${name(e)} (${detail})`, undefined, `was ${detail}`);
    }
    // Scenes of both versions, by their index in the previous one: the moved ones are the fewest
    // that explain the new order (movedMembers), as in every other ordered list.
    type Pair = (typeof m.pairs)[number];
    const key = (p: Pair) => String(p.before.index);
    const previous = [...m.pairs].sort((x, y) => x.before.index - y.before.index);
    const moved = new Set(movedMembers(previous.map(key), m.pairs.map(key)));
    if (!moved.size) return;
    // A position in the whole list can be the same in both versions although the order changed
    // (PR #69 review F1), and so can the rank among the scenes of both. The scene a moved one
    // follows among those that kept their order cannot: with the same one in both versions, the
    // moved scene would have kept its order too, and movedMembers keeps as many as possible.
    const anchors = (list: readonly Pair[]) => {
      const out = new Map<Pair, { side: "after" | "before"; kept: Pair }>();
      const first = list.find(p => !moved.has(key(p)))!;
      let last: Pair | undefined;
      for (const p of list) {
        if (!moved.has(key(p))) last = p;
        else out.set(p, last ? { side: "after", kept: last } : { side: "before", kept: first });
      }
      return out;
    };
    const was = anchors(previous), is = anchors(m.pairs);
    // The kept scene has its current name on both sides. A long path keeps its end, and its guid.
    const where = (p: Pair, side: "before" | "after"): { text: string; long: boolean } => {
      const a = (side === "before" ? was : is).get(p)!, e = a.kept.after;
      const long = e.path.length > MAX_ANCHOR_TEXT;
      const shown = long ? `${showScalar(cutTail(e.path, MAX_ANCHOR_TEXT))}${e.guid !== undefined ? ` (guid ${e.guid})` : ""}` : name(e);
      return { text: `${side === "before" ? place(p.before, la) : place(p.after, lb)}, ${a.side} ${shown}`, long };
    };
    for (const p of m.pairs) {
      if (!moved.has(key(p))) continue;
      if (this.full) {
        this.omitted++;
        continue;
      }
      const x = where(p, "before"), y = where(p, "after");
      const value = (w: typeof x): RecordValue => ({ ...shownValue(w.text), ...(w.long && { cut: true as const }) });
      this.add({ op: "reordered", kind: "scene", target, field: path, before: x.text, after: y.text, text: `${target}: scene reordered: ${name(p.after)} (${x.text} → ${y.text})`, rec: { field: at(p.after), values: { before: value(x), after: value(y) } } });
    }
  }

  /** A matched scene's changed fields: `enabled` 0 or 1 and `path` in words, everything else as written. */
  private sceneFields(target: Target, path: string, x: SceneEntry, y: SceneEntry, name: string, segs: readonly string[]): void {
    const from = scalarOf(x.body, "enabled"), to = scalarOf(y.body, "enabled");
    const skip = new Set<string>();
    if (from !== to && isFlag(from) && isFlag(to)) {
      skip.add("enabled");
      if (this.full) this.omitted++;
      else this.add({ op: "changed", kind: "scene", target, field: `${path} ${name} enabled`, before: from, after: to, text: `${target}: scene ${to === "1" ? "enabled" : "disabled"}: ${name} (enabled ${from} → ${to})`,
        rec: { field: [...segs, "enabled"], values: { before: scalarValue(from), after: scalarValue(to) } } });
    }
    // Another path under the same guid: the scene file was moved or renamed.
    if (x.path !== y.path) {
      skip.add("path");
      if (this.full) this.omitted++;
      else this.add({ op: "changed", kind: "scene", target, field: `${path} ${name} path`, before: showScalar(x.path), after: showScalar(y.path), text: `${target}: scene file moved or renamed: ${showScalar(x.path)} → ${showScalar(y.path)}`,
        rec: { field: [...segs, "path"], values: { before: scalarValue(x.path), after: scalarValue(y.path) } } });
    }
    this.props(x.body, y.body, target, `scene ${name} `, { kind: "scene", skip }, segs);
  }

  /** A list with an ambiguous scene: each position that differs, shown whole. */
  private scenePositions(target: Target, path: string, la: SceneEntry[], lb: SceneEntry[], segs: readonly string[]): void {
    for (let i = 0; i < Math.max(la.length, lb.length); i++) {
      const x = la[i]?.body, y = lb[i]?.body, at = [...segs, `[${i}]`], field = `${path}[${i}]`;
      if (x && y) {
        if (!equal(x, y)) this.nodeField(target, field, x, y, at, "scene");
        continue;
      }
      if (this.full) {
        this.omitted++;
        continue;
      }
      const text = render((y ?? x)!, y ? this.B : this.A), v = shownValue(text);
      if (y) this.add({ op: "added", kind: "scene", target, field, after: text, text: `${target}: ${field} added ${text}`, rec: { field: at, values: { after: v } } });
      else this.add({ op: "removed", kind: "scene", target, field, before: text, text: `${target}: ${field} removed (was ${text})`, rec: { field: at, values: { before: v } } });
    }
  }

  // ---- Prefab instances (9.5) -----------------------------------------------------------------

  private instance(a: Doc, b: Doc, target: Target): void {
    const sa = instanceShape(a.body), sb = instanceShape(b.body);
    const modification: Handler = (x, y, path, segs) => {
      if (!sa.usable || !sb.usable || x.k !== "m" || y.k !== "m") {
        this.cov.prefabInstances.notCompared++; // counted by validate (modification)
        return;
      }
      const skip = new Set<string>();
      for (const name of [...REMOVED_SETS, ...ADDED_SETS]) {
        if ((get(x, name) === undefined) !== (get(y, name) === undefined)) {
          skip.add(name);
          this.partial.add("oneSidedSet", `${target}: ${name}`);
        }
      }
      const special = new Map<string, Handler>([["m_Modifications", (_x, _y, _p, s) => this.overrides(target, sa.overrides, sb.overrides, s)]]);
      for (const name of REMOVED_SETS) special.set(name, (_x, _y, p, s) => this.removedSet(target, p, sa.removed.get(name)!, sb.removed.get(name)!, s));
      for (const name of ADDED_SETS) special.set(name, (_x, _y, p, s) => this.addedSet(target, p, sa.added.get(name)!, sb.added.get(name)!, s));
      this.props(x, y, target, `${path}.`, { special, skip }, segs);
    };
    const oneSided = get(a.body, "m_Modification") === undefined || get(b.body, "m_Modification") === undefined;
    if (oneSided) this.cov.prefabInstances.notCompared++;
    const skip = new Set<string>(oneSided ? ["m_Modification"] : []);
    this.props(a.body, b.body, target, "", { special: new Map([["m_Modification", modification]]), skip });
  }

  private overrides(target: Target, ea: Override[], eb: Override[], segs: readonly string[]): void {
    const repeated = repeatedKeys([ea.map(e => e.key), eb.map(e => e.key)]); // counted by validate; left out on both sides
    const ma = new Map(ea.filter(e => !repeated.has(e.key)).map(e => [e.key, e]));
    const mb = new Map(eb.filter(e => !repeated.has(e.key)).map(e => [e.key, e]));
    this.cov.prefabInstances.overridesCompared += mb.size; // left-out entries are not compared
    const where = (e: Override) => `${cut(e.path, MAX_VALUE_TEXT)} on ${showRef(e.target, null)}`;
    const none = (r: Ref) => r.fileID === "0" && r.guid === undefined;
    // An override sets a value or a reference, and Unity leaves the other one empty. When it sets a
    // reference, that is what an added or removed override's line shows as its value (#81), marked with
    // the field it is in. A value and a reference together (Unity does not write that) show both.
    const setsReference = (e: Override) => e.value.text === "" && !none(e.objectReference);
    const shown = (e: Override, m: SideModel) => (setsReference(e) ? showRef(e.objectReference, m) : showScalar(e.value.text));
    const line = (e: Override, m: SideModel) => `${shown(e, m)}${setsReference(e) ? " (objectReference)" : none(e.objectReference) ? "" : ` (objectReference ${showRef(e.objectReference, m)})`}`;
    // An override is keyed by (target, propertyPath): both are exact segments of its record field.
    const at = (e: Override, ...rest: string[]) => [...segs, canonicalRef(e.target), e.path, ...rest];
    // The record value of an added or removed override is what its line shows: the value, or the
    // reference it sets (type `ref`, so its value is empty). With both (F171), the text shows both, as
    // the line does: never exact (so never folded), and cut whenever any part of it was cut (so never
    // reworded from partial text); whether a part was cut comes from the bounded renderers, never
    // from a whole rendering.
    const value = (e: Override, m: SideModel): RecordValue => {
      if (none(e.objectReference)) return scalarValue(e.value.text);
      if (setsReference(e)) return refValue(e.objectReference, m);
      const ref = showRefBounded(e.objectReference, m);
      const suffix = ` (objectReference ${ref.text})`;
      // The scalar gets the room the reference leaves (its cut mark included), so a long value is
      // cut before the reference is; a reference too long for that is cut by shownValue instead.
      const room = RECORD_TEXT - suffix.length - 1;
      const scalar = showScalarBounded(e.value.text, room >= 1 ? Math.min(room, MAX_VALUE_TEXT) : MAX_VALUE_TEXT);
      const v = shownValue(`${scalar.text}${suffix}`);
      return scalar.cut || ref.cut ? { type: v.type, text: v.text, cut: true } : v;
    };
    for (const [k, e] of mb) {
      const o = ma.get(k);
      if (!o) {
        if (this.full) this.omitted++;
        else this.add({ op: "added", kind: "override", target, field: cut(e.path, MAX_VALUE_TEXT), after: shown(e, this.B), text: `${target}: override added: ${where(e)} = ${line(e, this.B)}`, rec: { field: at(e), values: { after: value(e, this.B) } } });
        continue;
      }
      if (o.value.text !== e.value.text) {
        this.nodeField(target, `override ${where(e)}`, o.value, e.value, at(e, "value"), "override");
      }
      if (!equal(o.objectReference, e.objectReference)) {
        this.field("override", target, `override ${where(e)} objectReference`, () => showRef(o.objectReference, this.A), () => showRef(e.objectReference, this.B), { segs: at(e, "objectReference"), before: () => refValue(o.objectReference, this.A), after: () => refValue(e.objectReference, this.B) });
      }
    }
    for (const [k, o] of ma) {
      if (mb.has(k)) continue;
      if (this.full) this.omitted++;
      else this.add({ op: "removed", kind: "override", target, field: cut(o.path, MAX_VALUE_TEXT), before: shown(o, this.A), text: `${target}: override removed: ${where(o)} (was ${line(o, this.A)})`, rec: { field: at(o), values: { before: value(o, this.A) } } });
    }
  }

  private removedSet(target: Target, path: string, la: Ref[], lb: Ref[], segs: readonly string[]): void {
    const ka = la.map(refKey), kb = lb.map(refKey);
    const repeated = repeatedKeys([ka, kb]); // counted by validate; left out on both sides
    const sa = new Set(ka), sb = new Set(kb);
    lb.forEach((r, i) => {
      if (!repeated.has(kb[i]) && !sa.has(kb[i])) this.setLine("added", target, path, showRef(r, null), segs, refValue(r, null));
    });
    la.forEach((r, i) => {
      if (!repeated.has(ka[i]) && !sb.has(ka[i])) this.setLine("removed", target, path, showRef(r, null), segs, refValue(r, null));
    });
  }

  private addedSet(target: Target, path: string, la: Added[], lb: Added[], segs: readonly string[]): void {
    const repeated = repeatedKeys([la.map(e => e.key), lb.map(e => e.key)]); // counted by validate; left out on both sides
    const ma = new Map(la.filter(e => !repeated.has(e.key)).map(e => [e.key, e]));
    const mb = new Map(lb.filter(e => !repeated.has(e.key)).map(e => [e.key, e]));
    const describe = (e: Added, m: SideModel) => `${showRef(e.addedObject, m)} (target ${showRef(e.target, null)}, insertIndex ${showScalar(e.insertIndex.text)})`;
    for (const [k, e] of mb) {
      const o = ma.get(k);
      if (!o) {
        this.setLine("added", target, path, describe(e, this.B), segs);
        continue;
      }
      const entry = `${path} ${showRef(e.addedObject, this.B)}`;
      // An added object is keyed by its fileID (addedObject): an exact segment of the record field.
      const key = [...segs, canonicalRef(e.addedObject)];
      if (!equal(o.target, e.target)) this.field("set", target, `${entry} targetCorrespondingSourceObject`, () => showRef(o.target, null), () => showRef(e.target, null), { segs: [...key, "targetCorrespondingSourceObject"], before: () => refValue(o.target, null), after: () => refValue(e.target, null) });
      if (o.insertIndex.text !== e.insertIndex.text) this.field("set", target, `${entry} insertIndex`, () => showScalar(o.insertIndex.text), () => showScalar(e.insertIndex.text), { segs: [...key, "insertIndex"], before: () => scalarValue(o.insertIndex.text), after: () => scalarValue(e.insertIndex.text) });
    }
    for (const [k, o] of ma) if (!mb.has(k)) this.setLine("removed", target, path, describe(o, this.A), segs);
  }

  /** `value`: the member as a record value; without it the member text stands in, display only. */
  private setLine(op: "added" | "removed", target: Target, path: string, member: string, segs: readonly string[], value?: RecordValue): void {
    const v = value ?? shownValue(member);
    this.add({ op, kind: "set", target, field: path, [op === "added" ? "after" : "before"]: member, text: `${target}: ${path} ${op} ${member}`, rec: { field: segs, values: op === "added" ? { after: v } : { before: v } } });
  }

  // ---- Placeholders ---------------------------------------------------------------------------

  /**
   * Stripped documents: their three placeholder references (9.5.1), and on a MonoBehaviour the six
   * fields Unity also writes there (#78). Every field `validate` accepts is compared here (the type
   * line by `pair`), so one that differs is a row and never a silent difference in a complete result.
   */
  private placeholder(a: Doc, b: Doc, target: Target): void {
    // Extra, missing and repeated fields are counted by validate; an incomplete placeholder is not
    // compared, and a reference repeated on either side is compared on neither (Y-D11).
    const complete = (d: Doc) => PLACEHOLDER_KEYS.every(k => get(d.body, k)?.k === "r");
    if (!complete(a) || !complete(b)) return;
    for (const k of PLACEHOLDER_KEYS) {
      if (a.body.dups?.has(k) || b.body.dups?.has(k)) continue;
      const x = get(a.body, k)!, y = get(b.body, k)!;
      if (!equal(x, y)) this.field("placeholder", target, k, () => showRef(x as Ref, this.A), () => showRef(y as Ref, this.B), { segs: [k], before: () => refValue(x as Ref, this.A), after: () => refValue(y as Ref, this.B) });
    }
    // Accepted on either side is enough: a field one side lacks is then shown as not stored there.
    for (const k of new Set([...scriptPlaceholderKeys(b), ...scriptPlaceholderKeys(a)])) {
      if (a.body.dups?.has(k) || b.body.dups?.has(k)) continue; // a repeated key: already a problem
      const x = get(a.body, k), y = get(b.body, k);
      if (x === undefined ? y !== undefined : y === undefined || !equal(x, y)) this.nodeField(target, k, x, y, [k], "placeholder");
    }
  }
}

/** The fields besides the three references that a stripped document may have: a MonoBehaviour's six (#78). */
const scriptPlaceholderKeys = (d: Doc): readonly string[] => (d.classId === MONO_BEHAVIOUR && d.type === MODELLED_TYPES.get(MONO_BEHAVIOUR) ? SCRIPT_PLACEHOLDER_KEYS : []);

/** Partial causes in output order, with their texts. */
const PARTIAL_TEXT: Readonly<Record<string, (n: number, ex: string) => string>> = {
  transition: (n, ex) => `${plural(n, "object", "objects")} changed between a placeholder (stripped) and a full object; their contents were not compared${ex}`,
  placeholderMissing: (n, ex) => `${plural(n, "placeholder lacks", "placeholders lack")} one of its three references; ${n === 1 ? "its" : "their"} fields were not compared${ex}`,
  placeholderRepeated: (n, ex) => `${plural(n, "placeholder repeats", "placeholders repeat")} one of its three references; a repeated reference was compared on neither side${ex}`,
  placeholderExtra: (n, ex) => `${plural(n, "placeholder has", "placeholders have")} an unrecognized field, which was not compared${ex}`,
  missing: (n, ex) => `${plural(n, "modelled object lacks", "modelled objects lack")} a field Unity always writes (m_Component, m_Children, m_Roots or m_SavedProperties); not taken to be empty, and compared as ordinary data${ex}`,
  typeLine: (n, ex) => `${plural(n, "object has", "objects have")} a type line that does not match ${n === 1 ? "its" : "their"} class; compared as unmodelled data${ex}`,
  modification: (n, ex) => `${plural(n, "prefab instance has", "prefab instances have")} an unrecognized prefab modification structure; ${n === 1 ? "its" : "their"} overrides and sets were not compared${ex}`,
  oneSidedSet: (n, ex) => `${plural(n, "added or removed set is", "added or removed sets are")} present on one side only and ${n === 1 ? "was" : "were"} not compared${ex}`,
  field: (n, ex) => `${plural(n, "unrecognized field", "unrecognized fields")} in modelled structures ${n === 1 ? "was" : "were"} compared as ordinary data${ex}`,
  keyed: (n, ex) => `${plural(n, "entry", "entries")} of overrides, sets or Material property lists share a key with another entry of the same list; entries with such keys were left out on both sides${ex}`,
  animKeyed: (n, ex) => `${plural(n, "entry", "entries")} of animation lists (curves, keys, events, parameters, child states or child state machines) share an identity with another entry of the same list; entries with such identities were left out on both sides${ex}`,
  duplicateMembers: (n, ex) => `${plural(n, "ordered list has", "ordered lists have")} a repeated member; compared as ${n === 1 ? "a whole list" : "whole lists"}${ex}`,
  list: (n, ex) => `${plural(n, "list has", "lists have")} an unrecognized structure; compared as ${n === 1 ? "a whole value" : "whole values"}${ex}`,
  curveShape: (n, ex) => `${plural(n, "animation curve has", "animation curves have")} no single list of keys where Unity writes one; compared as ${n === 1 ? "a whole value" : "whole values"}${ex}`,
  sceneList: (n, ex) => `${plural(n, "build scene list is", "build scene lists are")} missing or not a list of entries with a path; compared as ${n === 1 ? "a whole value" : "whole values"}${ex}`,
  sceneIdentity: (n, ex) => `${plural(n, "entry", "entries")} of the build's scene list cannot be told apart from another (the same scene listed twice, or no guid and no path of its own); the list was compared position by position, not scene by scene${ex}`,
};
const PARTIAL_ORDER = Object.keys(PARTIAL_TEXT);

/** The typed code of each partial cause (processor version 7); a test keeps it complete. */
export const PARTIAL_CODE: Readonly<Record<string, LimitationCode>> = {
  transition: "class_changed",
  placeholderMissing: "placeholder_unrecognized",
  placeholderRepeated: "placeholder_unrecognized",
  placeholderExtra: "placeholder_unrecognized",
  missing: "compared_as_whole",
  typeLine: "compared_as_whole",
  modification: "field_not_compared",
  oneSidedSet: "field_not_compared",
  field: "compared_as_whole",
  keyed: "duplicate_identity",
  animKeyed: "duplicate_identity",
  duplicateMembers: "compared_as_whole",
  list: "compared_as_whole",
  curveShape: "compared_as_whole",
  sceneList: "compared_as_whole",
  sceneIdentity: "duplicate_identity",
};
export const PARTIAL_CAUSES: readonly string[] = PARTIAL_ORDER;

// ---- Animation lists (G1.5 PR 4c; docs/unity-diff.md, "Animation clips and animator controllers") --

/** A list whose entries have an identity: how it is found, shown and recorded. */
interface KeyedSpec {
  kind: ChangeKind;
  /** The entry's exact identity; undefined when the entry is not of the expected form. */
  key: (item: Node) => string | undefined;
  /** The entry as rows name it (display only). */
  label: (item: Mapping, m: SideModel) => string;
  /** The entry's identity as exact record segments. */
  segs: (item: Mapping) => string[];
  /** What an added or removed entry was, after its label (display only). */
  describe?: (item: Mapping, m: SideModel) => string;
}

/** An AnimationClip's curve lists: each binding (path, attribute, class, script) has one curve. */
const FLOAT_CURVES = ["m_FloatCurves", "m_PPtrCurves", "m_EditorCurves", "m_EulerEditorCurves"];
/** Curve lists of Transform vectors and quaternions: one curve per path. */
const VECTOR_CURVES = ["m_RotationCurves", "m_EulerCurves", "m_PositionCurves", "m_ScaleCurves"];
const CURVE_LISTS = [...FLOAT_CURVES, ...VECTOR_CURVES];
/** A curve entry's identity keys and its keys, compared apart from its other fields. */
const CURVE_IDENTITY = new Set(["path", "attribute", "classID", "script", "curve"]);
/** A vector curve is matched on its path alone: its other fields, when written, are compared (R60-3). */
const VECTOR_IDENTITY = new Set(["path", "curve"]);
const M_CURVE = new Set(["m_Curve"]);
const MACHINE_REF_LISTS = ["m_AnyStateTransitions", "m_EntryTransitions", "m_StateMachineBehaviours"];
const STATE_REF_LISTS = ["m_Transitions", "m_StateMachineBehaviours"];
/** AnimatorControllerParameterType (Unity scripting reference). */
const PARAMETER_TYPES: Readonly<Record<string, string>> = { 1: "Float", 3: "Int", 4: "Bool", 9: "Trigger" };

/** A mapping entry of a list: one written once, without a repeated key or a malformed reference. */
const entry = (item: Node): Mapping | undefined => (item.k === "m" && !item.dups && !item.malformedRef ? item : undefined);
const scalarOf = (m: Mapping, key: string): string | undefined => {
  const v = get(m, key);
  return v?.k === "s" ? v.text : undefined;
};
/** A scene's path where a reordered scene's place names it, so that the whole place fits a record value. */
const MAX_ANCHOR_TEXT = 110;
/** A flag as Unity writes it. */
const isFlag = (v: string | undefined): v is "0" | "1" => v === "0" || v === "1";
/** A build scene's state in words; anything but 0 or 1 as written. */
const sceneState = (e: SceneEntry): string => {
  const v = scalarOf(e.body, "enabled");
  return v === "1" ? "enabled" : v === "0" ? "disabled" : v === undefined ? "enabled not stored" : `enabled: ${showScalar(v)}`;
};
const pathText = (path: string) => (path === "" ? "(root)" : showScalar(path));

const curveSpecs = new Map<string, KeyedSpec>(CURVE_LISTS.map(list => {
  const float = FLOAT_CURVES.includes(list);
  const spec: KeyedSpec = {
    kind: "curve",
    key: item => {
      const e = entry(item);
      const path = e && scalarOf(e, "path");
      if (!e || path === undefined || get(e, "curve") === undefined) return undefined;
      if (!float) return tupleKey([path]);
      const attribute = scalarOf(e, "attribute"), classID = scalarOf(e, "classID"), script = get(e, "script");
      return attribute === undefined || classID === undefined || script?.k !== "r" ? undefined : tupleKey([path, attribute, classID, refKey(script)]);
    },
    label: (e, m) => {
      const path = pathText(scalarOf(e, "path")!);
      if (!float) return path;
      const script = get(e, "script") as Ref;
      const shown = script.fileID === "0" && script.guid === undefined ? "" : `, script ${showRef(script, m)}`;
      return `${path} ${showScalar(scalarOf(e, "attribute")!)} (classID ${showScalar(scalarOf(e, "classID")!)}${shown})`;
    },
    segs: e => (float ? [scalarOf(e, "path")!, scalarOf(e, "attribute")!, scalarOf(e, "classID")!, canonicalRef(get(e, "script") as Ref)] : [scalarOf(e, "path")!]),
    describe: e => {
      const c = get(e, "curve")!;
      const keys = c.k === "q" ? c : c.k === "m" ? get(c, "m_Curve") : undefined;
      return keys?.k === "q" ? ` (${plural(keys.items.length, "key", "keys")})` : "";
    },
  };
  return [list, spec];
}));
const curveSpec = (list: string): KeyedSpec => curveSpecs.get(list)!;

/**
 * A curve's list of keys, when the curve has the shape Unity writes: for `m_PPtrCurves` the
 * `curve` is that sequence; for the others a block mapping with one `m_Curve` sequence beside
 * `m_PreInfinity`, `m_PostInfinity` and `m_RotationOrder`. Otherwise undefined (`curveShape`).
 */
function curveKeys(list: string, c: Node): Sequence | undefined {
  if (list === "m_PPtrCurves") return c.k === "q" ? c : undefined;
  if (c.k !== "m" || c.flow || c.dups?.has("m_Curve")) return undefined;
  const keys = get(c, "m_Curve");
  return keys?.k === "q" ? keys : undefined;
}

/** Keys of a curve, by their exact time: Unity keeps one key per time, in time order. */
const KEY_SPEC: KeyedSpec = {
  kind: "key",
  key: item => {
    const e = entry(item);
    return e && scalarOf(e, "time");
  },
  label: e => `key at ${showScalar(scalarOf(e, "time")!)}`,
  segs: e => [scalarOf(e, "time")!],
  describe: (e, m) => {
    const v = get(e, "value");
    return v === undefined ? "" : ` (value ${render(v, m)})`;
  },
};

/** Events, by their time and function name. */
const EVENT_SPEC: KeyedSpec = {
  kind: "event",
  key: item => {
    const e = entry(item);
    const time = e && scalarOf(e, "time"), fn = e && scalarOf(e, "functionName");
    return time === undefined || fn === undefined ? undefined : tupleKey([time, fn]);
  },
  label: e => `${showScalar(scalarOf(e, "functionName")!)} at ${showScalar(scalarOf(e, "time")!)}`,
  segs: e => [scalarOf(e, "time")!, scalarOf(e, "functionName")!],
  describe: (e, m) => {
    const rest = e.keys.map((k, i) => (k === "time" || k === "functionName" ? undefined : `${cut(k, MAX_KEY_TEXT)}: ${render(e.values[i], m)}`)).filter(Boolean);
    return rest.length ? ` (${cut(rest.join(", "), MAX_VALUE_TEXT)})` : "";
  },
};

/** Controller parameters, by name: Unity keeps names unique, and conditions name parameters. */
const PARAMETER_SPEC: KeyedSpec = {
  kind: "entry",
  key: item => {
    const e = entry(item);
    return e && scalarOf(e, "m_Name");
  },
  label: e => showScalar(scalarOf(e, "m_Name")!),
  segs: e => [scalarOf(e, "m_Name")!],
  describe: e => {
    const t = scalarOf(e, "m_Type");
    return t === undefined ? "" : ` (${PARAMETER_TYPES[t] ?? `type ${showScalar(t)}`})`;
  },
};

/** A state machine's child states and machines, by the fileID they reference (9.3). */
const childSpec = (key: string): KeyedSpec => ({
  kind: "entry",
  key: item => {
    const e = entry(item);
    const r = e && get(e, key);
    return r?.k === "r" && isLocal(r) ? refKey(r) : undefined;
  },
  label: (e, m) => showRef(get(e, key) as Ref, m),
  segs: e => [canonicalRef(get(e, key) as Ref)],
});
const CHILD_STATE_SPEC = childSpec("m_State");
const CHILD_MACHINE_SPEC = childSpec("m_StateMachine");

/** A keyed list's entries and their identities, in order; undefined when it is not of the expected form. */
function keyedEntries(v: Node, keyOf: (item: Node) => string | undefined): { keys: string[]; items: Mapping[] } | undefined {
  if (v.k !== "q") return undefined;
  const keys: string[] = [], items: Mapping[] = [];
  for (const item of v.items) {
    const k = keyOf(item);
    if (k === undefined) return undefined;
    keys.push(k);
    items.push(item as Mapping);
  }
  return { keys, items };
}

/** A list compared by position: undefined unless every entry is a mapping (`entry`). */
function indexedEntries(v: Node): Mapping[] | undefined {
  if (v.k !== "q") return undefined;
  return v.items.every(i => entry(i) !== undefined) ? (v.items as Mapping[]) : undefined;
}

/** Members of an ordered reference list, or undefined when an entry is not of the expected form. */
function members(v: Node, entry: (item: Node) => Ref | undefined): Ref[] | undefined {
  if (v.k !== "q") return undefined;
  const out: Ref[] = [];
  for (const item of v.items) {
    const r = entry(item);
    if (!r) return undefined;
    out.push(r);
  }
  return out;
}

const refEntry = (item: Node): Ref | undefined => (item.k === "r" ? item : undefined);

/** A sequence with a sequence among its items (D2). */
const isNested = (v: Node): boolean => v.k === "q" && v.items.some(i => i.k === "q");

/** Whether a value contains a sequence written in the compact nested form (`- - …`). */
function hasCompact(v: Node): boolean {
  const stack: Node[] = [v];
  while (stack.length) {
    const x = stack.pop()!;
    if (x.k === "q") {
      if (x.compact) return true;
      for (const i of x.items) stack.push(i); // a loop: a spread fails on very long sequences
    } else if (x.k === "m") for (const i of x.values) stack.push(i);
  }
  return false;
}

/**
 * Whether two values nest differently: at some position present on both sides, one is a
 * sequence and the other is not. Positions present on one side only are additions or removals.
 * Iterative; the values were read within the reader's depth and node limits.
 */
function nestingDiffers(a: Node, b: Node): boolean {
  const stack: [Node, Node][] = [[a, b]];
  while (stack.length) {
    const [x, y] = stack.pop()!;
    if ((x.k === "q") !== (y.k === "q")) return true;
    if (x.k !== "q" || y.k !== "q") continue;
    const n = Math.min(x.items.length, y.items.length);
    for (let i = 0; i < n; i++) stack.push([x.items[i], y.items[i]]);
  }
  return false;
}

/** Elements of a nested sequence that are not sequences themselves, at every level. */
function leafCount(v: Node): number {
  let n = 0;
  const stack: Node[] = [v];
  while (stack.length) {
    const x = stack.pop()!;
    if (x.k !== "q") n++;
    else for (const i of x.items) stack.push(i);
  }
  return n;
}

/** `- component: {fileID: …}` */
function componentEntry(item: Node): Ref | undefined {
  if (item.k !== "m" || item.malformedRef || item.dups || item.keys.length !== 1 || item.keys[0] !== "component") return undefined;
  const r = item.values[0];
  return r.k === "r" ? r : undefined;
}

/**
 * A list of one-key mappings by key, first entry kept: built directly, without an entry array
 * (the list can hold a million entries). `repeated`: keys found more than once;
 * `repeatedEntries`: the entries after the first for those keys.
 */
function singleKeyEntries(v: Node): { map: Map<string, Node>; repeated: Set<string>; repeatedEntries: number } | undefined {
  if (v.k !== "q") return undefined;
  const map = new Map<string, Node>(), repeated = new Set<string>();
  let repeatedEntries = 0;
  for (const item of v.items) {
    if (item.k !== "m" || item.malformedRef || item.dups || item.keys.length !== 1) return undefined;
    const k = item.keys[0];
    if (map.has(k)) {
      repeated.add(k);
      repeatedEntries++;
    } else map.set(k, item.values[0]);
  }
  return { map, repeated, repeatedEntries };
}

/**
 * A Material property list's shape, as singleKeyEntries reads it, without building its map
 * (validation must not add a second copy to the comparison's peak): undefined if it is not a
 * list of one-key mappings, else how many entries share their key with another.
 */
function repeatedSingleKeys(v: Node): number | undefined {
  if (v.k !== "q") return undefined;
  const seen = new Set<string>();
  let repeatedEntries = 0;
  let repeated: Set<string> | undefined;
  for (const item of v.items) {
    if (item.k !== "m" || item.malformedRef || item.dups || item.keys.length !== 1) return undefined;
    const k = item.keys[0];
    if (seen.has(k)) {
      (repeated ??= new Set()).add(k);
      repeatedEntries++;
    } else seen.add(k);
  }
  return repeatedEntries + (repeated?.size ?? 0);
}

/** How many entries share their key with another entry of the same list. */
function repeatedCount(keys: string[]): number {
  const counts = new Map<string, number>();
  for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
  let n = 0;
  for (const c of counts.values()) if (c > 1) n += c;
  return n;
}

/** Keys that occur more than once on either side. */
function repeatedKeys(sides: string[][]): Set<string> {
  const out = new Set<string>();
  for (const keys of sides) {
    const seen = new Set<string>();
    for (const k of keys) {
      if (seen.has(k)) out.add(k);
      seen.add(k);
    }
  }
  return out;
}

function exactKeys(m: Mapping, keys: readonly string[]): boolean {
  return !m.dups && !m.malformedRef && m.keys.length === keys.length && keys.every(k => m.keys.includes(k));
}

/** The modelled structure of a PrefabInstance body, or usable: false (9.5.1). */
export function instanceShape(body: Mapping): InstanceShape {
  const shape: InstanceShape = { usable: false, overrides: [], removed: new Map(), added: new Map() };
  const mod = get(body, "m_Modification");
  const src = get(body, "m_SourcePrefab");
  if (body.dups?.has("m_Modification") || body.dups?.has("m_SourcePrefab")) return shape;
  if (mod?.k !== "m" || mod.malformedRef || mod.dups || src?.k !== "r") return shape;
  if (get(mod, "m_TransformParent")?.k !== "r") return shape;
  const list = get(mod, "m_Modifications");
  if (list?.k !== "q") return shape;
  for (const item of list.items) {
    if (item.k !== "m" || !exactKeys(item, OVERRIDE_KEYS)) return shape;
    const target = get(item, "target")!, path = get(item, "propertyPath")!, value = get(item, "value")!, objectReference = get(item, "objectReference")!;
    if (target.k !== "r" || path.k !== "s" || value.k !== "s" || objectReference.k !== "r") return shape;
    shape.overrides.push({ key: tupleKey([target.fileID, target.guid, target.type, path.text]), target, path: path.text, value, objectReference });
  }
  for (const name of REMOVED_SETS) {
    const set = get(mod, name);
    if (set === undefined) continue;
    if (set.k !== "q" || !set.items.every(i => i.k === "r")) return shape;
    shape.removed.set(name, set.items as Ref[]);
  }
  for (const name of ADDED_SETS) {
    const set = get(mod, name);
    if (set === undefined) continue;
    if (set.k !== "q") return shape;
    const out: Added[] = [];
    for (const item of set.items) {
      if (item.k !== "m" || !exactKeys(item, ADDED_KEYS)) return shape;
      const t = get(item, "targetCorrespondingSourceObject")!, idx = get(item, "insertIndex")!, obj = get(item, "addedObject")!;
      if (t.k !== "r" || idx.k !== "s" || obj.k !== "r" || obj.guid !== undefined) return shape;
      out.push({ key: obj.fileID, addedObject: obj, target: t, insertIndex: idx });
    }
    shape.added.set(name, out);
  }
  shape.usable = true;
  return shape;
}

/**
 * The members that moved: those outside a longest increasing run of positions, which for two
 * orders of the same members is a longest common subsequence (O(n log n), deterministic).
 */
function movedMembers(before: string[], after: string[]): string[] {
  const pos = new Map(before.map((k, i) => [k, i]));
  const seq = after.map(k => pos.get(k)!);
  const tails: number[] = [], tailAt: number[] = [];
  const prev = new Int32Array(seq.length);
  for (let i = 0; i < seq.length; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < seq[i]) lo = mid + 1;
      else hi = mid;
    }
    prev[i] = lo > 0 ? tailAt[lo - 1] : -1;
    tails[lo] = seq[i];
    tailAt[lo] = i;
  }
  const keep = new Uint8Array(seq.length);
  for (let i = tails.length ? tailAt[tails.length - 1] : -1; i >= 0; i = prev[i]) keep[i] = 1;
  return after.filter((_, i) => !keep[i]);
}

/** Local references to fileIDs no document in the file has (9.4.3), counted iteratively. */
function unresolved(m: SideModel): number {
  let n = 0;
  const stack: Node[] = m.docs.map(d => d.body);
  while (stack.length) {
    const v = stack.pop()!;
    if (v.k === "r") {
      if (isLocal(v) && !m.has(v.fileID)) n++;
    } else if (v.k === "m") for (const x of v.values) stack.push(x);
    else if (v.k === "q") for (const x of v.items) stack.push(x);
  }
  return n;
}
