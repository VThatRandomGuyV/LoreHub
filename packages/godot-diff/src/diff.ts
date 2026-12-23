/**
 * Comparing two Godot documents: matching, then change events.
 *
 * Identity (docs/godot-diff.md):
 * - Scene-owned nodes (declared with `type=`): by `unique_id` when both sides have one; two
 *   different known ids are never matched. When one side has no id (first 4.6 save of an older
 *   scene) or neither has, by path, only if unique on both sides; the mixed case is counted in
 *   one warning.
 * - Instance roots and override entries: by path only (Godot re-assigns their ids).
 * - "Path" means the same name under the matched parent, so renaming or moving an ancestor does
 *   not by itself make its descendants removed and added.
 * - A duplicate path, a duplicate or malformed id among owned nodes: those nodes are left out
 *   and the comparison is partial. Nothing is ever matched by content.
 * - External resources: by `uid`, else by `path` (never by path when both have different uids).
 * - Sub-resources: through their single reference from the same matched owner and property,
 *   else by equal local id and type, else removed and added.
 * - Uid paths into instanced scenes (`parent_id_path`, `owner_uid_path`, `from_uid_path`,
 *   `to_uid_path`) are not resolved: where they could make two unmatched entries the same, neither
 *   is claimed, and the comparison is partial (F128).
 * Local resource ids are never compared: references compare by what they resolve to.
 */
import type { ChangeRecord, Limitation, LimitationCode, RecordSegment, RecordValue } from "@lorehub/core";
import type { Connection, ExtResource, GodotDocument, SceneNode, SubResource } from "./model.ts";
import type { Prop, Value } from "./parse.ts";
import { changedValue, fieldOf, godotValue, labelSection, segment, shownValue, textValue } from "./records.ts";
import { cellBox, decodeTiles, diffTiles, MAX_TILE_REASONS, showBox, showCell, type TileDecode } from "./tiles.ts";
import { cut, equal, hasReference, identityText, MAX_COMPARED_TOTAL, MAX_LABEL_TEXT, MAX_VALUE_TEXT, refId, render, quote, type Resolver, type Side } from "./values.ts";

export type ChangeOp = "added" | "removed" | "changed" | "renamed" | "moved" | "reordered";
/** project.godot (project.ts) adds `setting`, `input_action`, `input_event` and `autoload`. */
export type ChangeKind = "file" | "ext_resource" | "sub_resource" | "resource" | "node" | "group" | "connection" | "editable"
  | "setting" | "input_action" | "input_event" | "autoload";

/**
 * One change. `text` is its summary line; `target`, `field`, `before` and `after` are bounded
 * display texts (F127): matching never uses them.
 */
export interface GodotChange {
  op: ChangeOp;
  kind: ChangeKind;
  /** What changed: a node path, a resource label, a connection. */
  target: string;
  /** The property or attribute, for a field change. */
  field?: string;
  before?: string;
  after?: string;
  text: string;
}

export interface Coverage {
  nodes: { before: number; after: number; matchedById: number; matchedByPath: number; leftOut: number };
  extResources: { before: number; after: number; matched: number; leftOut: number };
  subResources: { before: number; after: number; matchedByReference: number; matchedById: number; leftOut: number };
  connections: { before: number; after: number; matched: number; leftOut: number };
}

export interface Comparison {
  /** At most the comparison's limit, in a fixed order. */
  changes: GodotChange[];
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

/**
 * What a change's record carries besides its op and kind. `section`: default, one segment of the
 * change's target without an id. `field`: exact segments (null: none); default, the change's
 * field as one display segment marked cut. `values`: given, as they are (an absent side was not
 * saved); default, the change's display texts, display only.
 */
interface RecordInfo {
  section?: RecordSegment[];
  field?: readonly string[] | null;
  values?: { before?: RecordValue; after?: RecordValue };
}

/** Record data for a field line: values given only for the sides that saved one. */
interface FieldInfo { section?: RecordSegment[]; segs?: readonly string[]; before?: RecordValue; after?: RecordValue }

const FILE_SECTION: RecordSegment[] = [{ id: "file", label: "file" }];
const RESOURCE_SECTION: RecordSegment[] = [{ id: "resource", label: "resource" }];

const NOT_STORED = "(not stored)";
/** The most changes kept for one file. */
export const MAX_CHANGES = 1000;
/** Above this many sibling pairs, a parent's child order is not compared. */
const MAX_ORDER_CELLS = 4_000_000;
/** The longest summary line; a backstop, since its parts are bounded already. */
const MAX_CHANGE_TEXT = 1000;
/** A dictionary key shown in a sub-resource label. */
const MAX_KEY_TEXT = 40;
/** The node class whose `tile_map_data` is decoded into cells (G1.5 PR 1; tiles.ts). */
const TILE_LAYER = "TileMapLayer";
const TILE_DATA = "tile_map_data";

/** A property compared by its own rules: returns false to fall back to the generic comparison. */
type Special = (key: string, before: Value | undefined, after: Value | undefined) => boolean;

/** A label for display: node paths, names, resource labels, field names (F127). */
function shown(s: string): string {
  return cut(s, MAX_LABEL_TEXT);
}

/** Compare `a` (previous version) with `b` (current version). */
export function compareDocuments(a: GodotDocument, b: GodotDocument, maxChanges = MAX_CHANGES): Comparison {
  return new Comparer(a, b, maxChanges).run();
}

/** Who holds a value: a node, a sub-resource, the `[resource]` section, or null (a connection, a left-out entry: no reliable identity). */
type Owner = SceneNode | SubResource | "resource" | null;

/**
 * One reference to a sub-resource. `owner` null or `at` null: counted (so the sub-resource is
 * not "referenced once"), but never used to match. `at` is the exact position inside the value
 * (lossless, F121); `shownAt` is the same position for display only, with keys shortened (F127).
 */
interface Site {
  owner: Owner;
  key: string;
  at: string | null;
  shownAt: string;
  sub: SubResource;
}

class Comparer {
  private readonly docs: [GodotDocument, GodotDocument];
  private readonly changes: GodotChange[] = [];
  private readonly records: ChangeRecord[] = [];
  /** Typed codes of the partial reasons, with counts; set wherever a reason is emitted. */
  private readonly codes = new Map<LimitationCode, number>();
  private readonly max: number;
  private omitted = 0;
  private readonly compared = { left: MAX_COMPARED_TOTAL };
  private unresolvedKeys = 0;
  private readonly warnings: string[] = [];
  private readonly partial: string[] = [];
  /** `tile data not decoded: …` reasons, each once. */
  private tileReasons = 0; // `tile data not decoded` reasons listed, at most MAX_TILE_REASONS
  private tileReasonsMore = 0; // further failed layers, counted in one more reason
  private readonly cov: Coverage;

  // Matching state.
  private readonly extPair = [new Map<ExtResource, ExtResource>(), new Map<ExtResource, ExtResource>()] as const;
  private readonly extById: [Map<string, ExtResource>, Map<string, ExtResource>] = [new Map(), new Map()];
  private readonly nodePair = [new Map<SceneNode, SceneNode>(), new Map<SceneNode, SceneNode>()] as const;
  private readonly nodeLeftOut: [Set<SceneNode>, Set<SceneNode>] = [new Set(), new Set()];
  private readonly byPath: [Map<string, SceneNode[]>, Map<string, SceneNode[]>] = [new Map(), new Map()];
  private readonly subPair = [new Map<SubResource, SubResource>(), new Map<SubResource, SubResource>()] as const;
  private readonly subById: [Map<string, SubResource>, Map<string, SubResource>] = [new Map(), new Map()];
  private readonly subLeftOut: [Set<SubResource>, Set<SubResource>] = [new Set(), new Set()];
  private readonly sites: [Site[], Site[]] = [[], []];
  private readonly firstSite: [Map<SubResource, Site>, Map<SubResource, Site>] = [new Map(), new Map()];
  private readonly objIds = new Map<object, number>();
  private readonly reordered = new Map<SceneNode, string>();
  private readonly uncertain: [Set<SceneNode>, Set<SceneNode>] = [new Set(), new Set()];
  /** Unmatched nodes left unclaimed because of a `parent_id_path` (F128); also in `uncertain`. */
  private readonly idPathUncertain: [Set<SceneNode>, Set<SceneNode>] = [new Set(), new Set()];
  /** Matched nodes whose parent or owner path changed beside a uid path (F128). */
  private idPathChanges = 0;

  private readonly resolver: Resolver;
  private readonly sides: [Side, Side];

  constructor(a: GodotDocument, b: GodotDocument, max: number) {
    this.docs = [a, b];
    this.max = max;
    this.cov = {
      nodes: { before: a.nodes.length, after: b.nodes.length, matchedById: 0, matchedByPath: 0, leftOut: 0 },
      extResources: { before: a.ext.length, after: b.ext.length, matched: 0, leftOut: 0 },
      subResources: { before: a.sub.length, after: b.sub.length, matchedByReference: 0, matchedById: 0, leftOut: 0 },
      connections: { before: a.connections.length, after: b.connections.length, matched: 0, leftOut: 0 },
    };
    const self = this;
    this.resolver = {
      ext(side, id) {
        const e = self.extById[side].get(id);
        if (!e) return undefined;
        const theirs = side === 0 ? self.extPair[0].get(e) : e;
        return theirs ? `e${self.objId(theirs)}` : `e${side}:${self.objId(e)}`;
      },
      sub(side, id) {
        const s = self.subById[side].get(id);
        if (!s) return undefined;
        const theirs = side === 0 ? self.subPair[0].get(s) : s;
        return theirs ? `s${self.objId(theirs)}` : `s${side}:${self.objId(s)}`;
      },
      unresolvedKey() {
        self.unresolvedKeys++;
      },
    };
    const side = (i: 0 | 1): Side => ({
      extLabel: id => {
        const e = self.extById[i].get(id);
        return e ? e.path ?? e.uid ?? e.id : undefined;
      },
      subLabel: id => id,
    });
    this.sides = [side(0), side(1)];
  }

  private objId(o: object): number {
    let id = this.objIds.get(o);
    if (id === undefined) {
      id = this.objIds.size + 1;
      this.objIds.set(o, id);
    }
    return id;
  }

  /** Whether the limit is reached: further changes are only counted. */
  private get full(): boolean {
    return this.changes.length >= this.max;
  }

  private add(change: GodotChange, info: RecordInfo = {}): void {
    if (this.full) {
      this.omitted++;
      return;
    }
    const text = change.text;
    change.target = shown(change.target);
    change.text = cut(change.text, MAX_CHANGE_TEXT);
    this.changes.push(change);
    const r: ChangeRecord = { op: change.op, kind: change.kind, section: info.section ?? labelSection(change.target) };
    if (info.field !== undefined) {
      if (info.field !== null) Object.assign(r, fieldOf(info.field));
    } else if (change.field !== undefined) {
      // Only display text is known: one segment, marked cut so that it is never used as a key.
      Object.assign(r, { field: [cut(change.field, MAX_LABEL_TEXT)], fieldCut: true });
    }
    const values = info.values ?? {
      ...(change.before !== undefined && { before: shownValue(change.before) }),
      ...(change.after !== undefined && { after: shownValue(change.after) }),
    };
    if (values.before) r.before = values.before;
    if (values.after) r.after = values.after;
    if (change.text !== text) r.textCut = true;
    this.records.push(r);
  }

  /** A partial reason with its typed code (every reason goes through here). */
  private leaveOut(code: LimitationCode, reason: string, n = 1): void {
    this.partial.push(reason);
    this.warnings.push(reason);
    this.codes.set(code, (this.codes.get(code) ?? 0) + Math.max(1, n));
  }

  run(): Comparison {
    const [a, b] = this.docs;
    a.problems.forEach(p => this.leaveOut(p.code, `previous version: ${p.text}`));
    b.problems.forEach(p => this.leaveOut(p.code, `current version: ${p.text}`));
    if (a.kind !== b.kind) {
      this.add({ op: "changed", kind: "file", target: "file", field: "kind", before: a.kind, after: b.kind, text: `file: changed from a ${a.kind} to a ${b.kind}` },
        { section: FILE_SECTION, field: ["(kind)"], values: { before: textValue(a.kind), after: textValue(b.kind) } });
      this.leaveOut("class_changed", "the file changed between a scene and a resource, so its contents were not compared");
      return this.result();
    }
    this.header();
    this.matchExt();
    this.matchNodes();
    this.collectSites();
    this.matchSubs();
    this.order();
    this.extChanges();
    if (a.kind === "resource") this.props(a.resource ?? [], b.resource ?? [], "resource", "resource", undefined, RESOURCE_SECTION);
    this.nodeChanges();
    this.subChanges();
    this.connections();
    this.editables();
    if (this.idPathChanges) this.leaveOut("identity_unresolved", `${this.idPathChanges} parent or owner paths changed on nodes that also store a uid path into an instanced scene (parent_id_path, owner_uid_path); LoreHub does not resolve those, so the parent or owner may be the same node, renamed inside that scene`, this.idPathChanges);
    if (this.unresolvedKeys) this.leaveOut("compared_as_whole", `${this.unresolvedKeys} dictionary keys refer to resources that could not be resolved; their dictionaries were compared as different`, this.unresolvedKeys);
    return this.result();
  }

  private result(): Comparison {
    if (this.tileReasonsMore) this.leaveOut("tile_data_not_decoded", `tile data not decoded: ${this.tileReasonsMore} more layer${this.tileReasonsMore === 1 ? "" : "s"} (not listed)`, this.tileReasonsMore);
    if (this.omitted) this.leaveOut("changes_truncated", `${this.omitted} more changes were found than are kept (limit ${this.max})`, this.omitted);
    const limitations = [...this.codes].sort(([x], [y]) => (x < y ? -1 : 1)).map(([code, count]) => ({ code, count: Math.min(count, 1_000_000) }));
    return { changes: this.changes, omitted: this.omitted, warnings: this.warnings, partialReasons: this.partial, limitations, records: this.records, coverage: this.cov };
  }

  private field(kind: ChangeKind, target: string, field: string, before: string | undefined, after: string | undefined, info: FieldInfo = {}): void {
    const b = before === undefined ? NOT_STORED : cut(before, MAX_VALUE_TEXT);
    const c = after === undefined ? NOT_STORED : cut(after, MAX_VALUE_TEXT);
    const f = shown(field);
    // A side that did not store the value has no record value (not the "(not stored)" text).
    this.add({ op: "changed", kind, target, field: f, before: b, after: c, text: `${target}: ${f} ${b} → ${c}` }, {
      ...(info.section && { section: info.section }),
      ...(info.segs && { field: info.segs }),
      values: {
        ...(before !== undefined && { before: info.before ?? shownValue(before) }),
        ...(after !== undefined && { after: info.after ?? shownValue(after) }),
      },
    });
  }

  /** A field line of two values; absent: that side did not store one. Rendered only when the line is kept. */
  private valueField(kind: ChangeKind, target: string, field: string, a: Value | undefined, b: Value | undefined, info: FieldInfo): void {
    if (this.full) return void this.omitted++;
    const [A, B] = this.sides;
    if (a && b) {
      const { before, after, values } = changedValue(a, A, b, B, this.compared);
      this.field(kind, target, field, before, after, { ...info, ...values });
    } else this.field(kind, target, field, a && render(a, A), b && render(b, B), { ...info, ...(a && { before: godotValue(a, A) }), ...(b && { after: godotValue(b, B) }) });
  }

  // ---- File header ------------------------------------------------------------------------

  private header(): void {
    const [a, b] = this.docs;
    // load_steps and format are loader hints (4.6 drops load_steps; 4 marks base64 byte arrays): not compared.
    const head = (key: string, x: string | undefined, y: string | undefined): FieldInfo => ({
      section: FILE_SECTION, segs: [`@${key}`], ...(x !== undefined && { before: textValue(x) }), ...(y !== undefined && { after: textValue(y) }),
    });
    if (a.uid !== b.uid) this.field("file", "file", "uid", a.uid, b.uid, head("uid", a.uid, b.uid));
    if (a.kind === "resource") {
      if (a.type !== b.type) this.field("file", "file", "type", a.type, b.type, head("type", a.type, b.type));
      if (a.scriptClass !== b.scriptClass) this.field("file", "file", "script_class", a.scriptClass, b.scriptClass, head("script_class", a.scriptClass, b.scriptClass));
    }
  }

  // ---- External resources -----------------------------------------------------------------

  private matchExt(): void {
    const usable: [ExtResource[], ExtResource[]] = [[], []];
    for (const side of [0, 1] as const) {
      const doc = this.docs[side];
      const ids = counts(doc.ext, e => e.id);
      const uids = counts(doc.ext.filter(e => e.uid !== undefined), e => e.uid!);
      let dupIds = 0, dupUids = 0;
      for (const e of doc.ext) {
        if (ids.get(e.id)! > 1) { dupIds++; continue; }
        this.extById[side].set(e.id, e);
        if (e.uid !== undefined && uids.get(e.uid)! > 1) { dupUids++; continue; }
        usable[side].push(e);
      }
      const name = side === 0 ? "previous version" : "current version";
      if (dupIds) this.leaveOut("duplicate_identity", `${name}: ${dupIds} external resources share an id and were left out`, dupIds);
      if (dupUids) this.leaveOut("duplicate_identity", `${name}: ${dupUids} external resources share a uid and were left out`, dupUids);
      this.cov.extResources.leftOut += dupIds + dupUids;
    }
    const pair = (x: ExtResource, y: ExtResource) => {
      this.extPair[0].set(x, y);
      this.extPair[1].set(y, x);
      this.cov.extResources.matched++;
    };
    const byUid = new Map(usable[1].filter(e => e.uid !== undefined).map(e => [e.uid!, e]));
    for (const e of usable[0]) {
      const o = e.uid !== undefined ? byUid.get(e.uid) : undefined;
      if (o) pair(e, o);
    }
    const free = (side: 0 | 1) => usable[side].filter(e => !this.extPair[side].has(e) && e.path !== undefined);
    const paths = [counts(free(0), e => e.path!), counts(free(1), e => e.path!)];
    const byPath = new Map(free(1).filter(e => paths[1].get(e.path!) === 1).map(e => [e.path!, e]));
    for (const e of free(0)) {
      if (paths[0].get(e.path!) !== 1) continue;
      const o = byPath.get(e.path!);
      // Two different known uids are two resources, whatever their paths.
      if (o && !(e.uid !== undefined && o.uid !== undefined)) pair(e, o);
    }
  }

  private extChanges(): void {
    const label = (e: ExtResource) => shown(e.path ?? e.uid ?? e.id);
    const desc = (e: ExtResource) => `external resource ${label(e)}${e.type ? ` (${shown(e.type)})` : ""}`;
    for (const e of this.docs[1].ext) {
      if (!this.extById[1].has(e.id)) continue;
      const old = this.extPair[1].get(e);
      if (!old) {
        if (!this.leftOutExt(1, e)) this.add({ op: "added", kind: "ext_resource", target: label(e), text: `${desc(e)}: added` }, { section: [extSegment(e, e, label(e))] });
        continue;
      }
      const target = `external resource ${e.uid !== undefined ? shown(e.uid) : label(e)}`;
      const at = (key: string, x: string | undefined, y: string | undefined): FieldInfo => ({
        section: [extSegment(old, e, target)], segs: [`@${key}`], ...(x !== undefined && { before: textValue(x) }), ...(y !== undefined && { after: textValue(y) }),
      });
      if (old.path !== e.path) this.field("ext_resource", target, "path", old.path, e.path, at("path", old.path, e.path));
      if (old.type !== e.type) this.field("ext_resource", target, "type", old.type, e.type, at("type", old.type, e.type));
    }
    for (const e of this.docs[0].ext) {
      if (this.extById[0].has(e.id) && !this.extPair[0].has(e) && !this.leftOutExt(0, e)) {
        this.add({ op: "removed", kind: "ext_resource", target: label(e), text: `${desc(e)}: removed` });
      }
    }
  }

  /** Left out for a shared uid (counted already): neither added nor removed. */
  private leftOutExt(side: 0 | 1, e: ExtResource): boolean {
    return e.uid !== undefined && this.docs[side].ext.filter(x => x.uid === e.uid).length > 1;
  }

  // ---- Nodes ------------------------------------------------------------------------------

  private resolveNode(side: 0 | 1, path: string): SceneNode | undefined {
    const found = this.byPath[side].get(path);
    return found && found.length === 1 && !this.nodeLeftOut[side].has(found[0]) ? found[0] : undefined;
  }

  private parentOf(side: 0 | 1, n: SceneNode): SceneNode | undefined {
    return n.parent === undefined ? undefined : this.resolveNode(side, n.parent === "." ? "." : n.parent);
  }

  private pairNodes(x: SceneNode, y: SceneNode): void {
    this.nodePair[0].set(x, y);
    this.nodePair[1].set(y, x);
  }

  private matchNodes(): void {
    for (const side of [0, 1] as const) {
      const doc = this.docs[side];
      const name = side === 0 ? "previous version" : "current version";
      for (const n of doc.nodes) {
        const list = this.byPath[side].get(n.path);
        if (list) list.push(n);
        else this.byPath[side].set(n.path, [n]);
      }
      let dupPaths = 0;
      for (const list of this.byPath[side].values()) {
        if (list.length > 1) for (const n of list) { this.nodeLeftOut[side].add(n); dupPaths++; }
      }
      if (dupPaths) this.leaveOut("duplicate_identity", `${name}: ${dupPaths} nodes share a path and were left out`, dupPaths);
      // Ids are checked over every owned node, also those left out for their path: a conflict
      // with a left-out node must not make the other node's id look unique.
      const owned = doc.nodes.filter(n => n.kind === "owned");
      const malformed = owned.filter(n => n.uniqueId === "malformed");
      malformed.forEach(n => this.nodeLeftOut[side].add(n));
      if (malformed.length) this.leaveOut("identity_unresolved", `${name}: ${malformed.length} nodes have a malformed unique_id and were left out`, malformed.length);
      const ids = counts(owned.filter(n => typeof n.uniqueId === "number"), n => String(n.uniqueId));
      const dup = owned.filter(n => typeof n.uniqueId === "number" && ids.get(String(n.uniqueId))! > 1);
      dup.forEach(n => this.nodeLeftOut[side].add(n));
      if (dup.length) this.leaveOut("duplicate_identity", `${name}: ${dup.length} nodes share a unique_id and were left out`, dup.length);
      this.cov.nodes.leftOut += this.nodeLeftOut[side].size;
    }

    // 1. Owned nodes with ids on both sides: by id only.
    const ownedById = new Map<number, SceneNode>();
    for (const n of this.docs[1].nodes) {
      if (n.kind === "owned" && typeof n.uniqueId === "number" && !this.nodeLeftOut[1].has(n)) ownedById.set(n.uniqueId, n);
    }
    for (const n of this.docs[0].nodes) {
      if (n.kind !== "owned" || typeof n.uniqueId !== "number" || this.nodeLeftOut[0].has(n)) continue;
      const o = ownedById.get(n.uniqueId);
      if (o) {
        this.pairNodes(n, o);
        this.cov.nodes.matchedById++;
      }
    }

    // 2. Everything else: the same name under the matched parent, unique on both sides, same kind.
    const keyB = new Map<string, SceneNode[]>();
    for (const n of this.docs[1].nodes) {
      if (this.nodeLeftOut[1].has(n)) continue;
      const k = this.placeKey(1, n);
      const list = keyB.get(k);
      if (list) list.push(n);
      else keyB.set(k, [n]);
    }
    let idsAdded = 0, idsRemoved = 0;
    for (const n of this.docs[0].nodes) {
      if (this.nodeLeftOut[0].has(n) || this.nodePair[0].has(n)) continue;
      const list = keyB.get(this.placeKey(0, n));
      if (!list || list.length !== 1) continue;
      const o = list[0];
      if (o.kind !== n.kind || this.nodePair[1].has(o)) continue;
      if (n.kind === "owned") {
        const ha = typeof n.uniqueId === "number", hb = typeof o.uniqueId === "number";
        if (ha && hb) continue; // two different known ids: never matched by path
        if (hb && !ha) idsAdded++;
        if (ha && !hb) idsRemoved++;
      }
      this.pairNodes(n, o);
      this.cov.nodes.matchedByPath++;
    }
    // A node left out on one side may be any unmatched node of its kind on the other: those are
    // uncertain, never claimed added or removed, and paths naming them compare as text.
    for (const side of [0, 1] as const) {
      const kinds = new Set([...this.nodeLeftOut[side === 0 ? 1 : 0]].map(n => n.kind));
      for (const n of this.docs[side].nodes) {
        if (!this.nodeLeftOut[side].has(n) && !this.nodePair[side].has(n) && kinds.has(n.kind)) this.uncertain[side].add(n);
      }
    }
    if (idsAdded) this.warnings.push(`${idsAdded} node${idsAdded === 1 ? "" : "s"} matched by path: unique ids added in this revision`);
    if (idsRemoved) this.warnings.push(`${idsRemoved} node${idsRemoved === 1 ? "" : "s"} matched by path: unique ids removed in this revision`);
    this.idPathNodes();
  }

  /**
   * F128. Godot 4.6 writes `parent_id_path` beside a parent path that reaches into an instanced
   * scene (a chain of unique ids from this scene through instances). Godot resolves the path first
   * and uses the ids only when the path no longer exists there (SceneState::
   * _recover_node_path_index), so a rename inside the instanced scene can change the parent path
   * of what is still the same node. LoreHub does not read other files: an unmatched node with a
   * `parent_id_path`, and unmatched nodes of the same name and kind on the other side, are not
   * claimed added or removed, and paths naming them compare as text.
   */
  private idPathNodes(): void {
    const unmatched = (side: 0 | 1) => this.docs[side].nodes.filter(n => !this.nodeLeftOut[side].has(n) && !this.nodePair[side].has(n));
    const u = [unmatched(0), unmatched(1)] as const;
    const byName = u.map(list => {
      const m = new Map<string, SceneNode[]>();
      for (const n of list) {
        const k = `${n.kind}\0${n.name}`;
        const l = m.get(k);
        if (l) l.push(n);
        else m.set(k, [n]);
      }
      return m;
    });
    for (const side of [0, 1] as const) {
      const other = side === 0 ? 1 : 0;
      for (const n of u[side]) {
        if (!n.attrs.has("parent_id_path")) continue;
        this.idPathUncertain[side].add(n);
        for (const m of byName[other].get(`${n.kind}\0${n.name}`) ?? []) this.idPathUncertain[other].add(m);
      }
    }
    for (const side of [0, 1] as const) for (const n of this.idPathUncertain[side]) this.uncertain[side].add(n);
  }

  /** Where a node is: its parent (as matched on the current side) and its name. */
  private placeKey(side: 0 | 1, n: SceneNode): string {
    if (n.parent === undefined) return "root";
    const p = this.parentOf(side, n);
    let parent: string;
    if (!p) parent = `p:${n.parent}`;
    else if (side === 1) parent = `n:${this.objId(p)}`;
    else {
      const theirs = this.nodePair[0].get(p);
      parent = theirs ? `n:${this.objId(theirs)}` : `u:${this.objId(p)}`;
    }
    return `${parent}\0${n.name}`;
  }

  /** A node's record segment: its path in the current version (the matched node's, or an added one's). */
  private nodeSegment(n: SceneNode): RecordSegment {
    return segment(`node:${n.path}`, this.label(1, n));
  }

  private label(side: 0 | 1, n: SceneNode): string {
    return shown(n.parent === undefined ? n.name : n.path);
  }

  private pathLabel(side: 0 | 1, path: string): string {
    if (path !== ".") return shown(path);
    const root = this.docs[side].nodes.find(n => n.parent === undefined);
    return root ? shown(root.name) : ".";
  }

  /** Sibling order under owned parents (all of whose children are in the file): moves of matched siblings. */
  private order(): void {
    const children = (side: 0 | 1) => {
      const m = new Map<SceneNode, SceneNode[]>();
      for (const n of this.docs[side].nodes) {
        const p = this.nodeLeftOut[side].has(n) ? undefined : this.parentOf(side, n);
        if (!p) continue;
        const list = m.get(p);
        if (list) list.push(n);
        else m.set(p, [n]);
      }
      return m;
    };
    const kids = [children(0), children(1)];
    for (const [pa, pb] of this.nodePair[0]) {
      if (pa.kind !== "owned" || pb.kind !== "owned") continue;
      const kidsA = kids[0].get(pa) ?? [];
      const kidsB = kids[1].get(pb) ?? [];
      const seqA = kidsA.map(n => this.nodePair[0].get(n)).filter((n): n is SceneNode => n !== undefined && this.parentOf(1, n) === pb);
      const inA = new Set(seqA);
      const seqB = kidsB.filter(n => inA.has(n));
      if (seqA.length < 2) continue;
      if (seqA.length * seqB.length > MAX_ORDER_CELLS) {
        this.leaveOut("field_not_compared", `the child order of ${this.label(1, pb)} (${seqB.length} children) was not compared`);
        continue;
      }
      const kept = lcs(seqA, seqB);
      for (const n of seqB) {
        if (!kept.has(n)) this.reordered.set(n, `moved to position ${kidsB.indexOf(n)} among the children of ${this.label(1, pb)}`);
      }
    }
  }

  private nodeChanges(): void {
    const [a, b] = this.docs;
    let unclaimed = 0, unclaimedIdPath = 0;
    for (const n of b.nodes) {
      if (this.nodeLeftOut[1].has(n)) continue;
      const old = this.nodePair[1].get(n);
      const label = this.label(1, n);
      if (!old && this.uncertain[1].has(n)) {
        if (this.idPathUncertain[1].has(n)) unclaimedIdPath++;
        else unclaimed++;
        continue;
      }
      if (!old) {
        const what = n.kind === "instance" ? `instance of ${this.instanceText(1, n)}` : n.kind === "owned" ? shown(n.type!) : "overrides on an instanced node";
        this.add({ op: "added", kind: "node", target: label, text: `node ${label}: added (${what})` }, { section: [this.nodeSegment(n)] });
        continue;
      }
      this.compareNode(old, n, label);
    }
    for (const n of a.nodes) {
      if (this.nodeLeftOut[0].has(n) || this.nodePair[0].has(n)) continue;
      if (this.uncertain[0].has(n)) {
        if (this.idPathUncertain[0].has(n)) unclaimedIdPath++;
        else unclaimed++;
        continue;
      }
      const label = this.label(0, n);
      const what = n.kind === "instance" ? `instance of ${this.instanceText(0, n)}` : n.kind === "owned" ? shown(n.type!) : "overrides on an instanced node";
      this.add({ op: "removed", kind: "node", target: label, text: `node ${label}: removed (${what})` });
    }
    if (unclaimed) this.leaveOut("identity_unresolved", `${unclaimed} unmatched node${unclaimed === 1 ? " was" : "s were"} not reported added or removed, because they may be nodes that were left out`, unclaimed);
    if (unclaimedIdPath) this.leaveOut("identity_unresolved", `${unclaimedIdPath} unmatched node${unclaimedIdPath === 1 ? " was" : "s were"} not reported added or removed, because a parent stored with parent_id_path (a uid path into an instanced scene, which LoreHub does not resolve) may make them the same node`, unclaimedIdPath);
  }

  private instanceText(side: 0 | 1, n: SceneNode): string {
    if (n.instance) {
      const id = refId(n.instance, "ExtResource");
      const label = id !== undefined ? this.sides[side].extLabel(id) : undefined;
      return label !== undefined ? shown(label) : render(n.instance, this.sides[side]);
    }
    const placeholder = n.attrs.get("instance_placeholder");
    return placeholder ? render(placeholder, null) : "(unknown)";
  }

  private compareNode(a: SceneNode, b: SceneNode, label: string): void {
    const target = `node ${label}`;
    const section = [this.nodeSegment(b)];
    if (a.name !== b.name) this.add({ op: "renamed", kind: "node", target: label, before: shown(a.name), after: shown(b.name), text: `${target}: renamed from ${shown(a.name)}` },
      { section, field: ["@name"], values: { before: textValue(a.name), after: textValue(b.name) } });
    const pa = this.parentOf(0, a), pb = this.parentOf(1, b);
    const moved = pa && pb ? this.nodePair[0].get(pa) !== pb : a.parent !== b.parent;
    if (moved) {
      const from = this.pathLabel(0, a.parent ?? "."), to = this.pathLabel(1, b.parent ?? ".");
      this.add({ op: "moved", kind: "node", target: label, before: from, after: to, text: `${target}: moved from ${from} to ${to}` },
        { section, field: ["@parent"], values: { before: shownValue(from), after: shownValue(to) } });
    }
    // F128: a changed parent or owner path beside a uid path may be a rename inside an instanced scene.
    if (moved && (a.attrs.has("parent_id_path") || b.attrs.has("parent_id_path"))) this.idPathChanges++;
    const oa = a.attrs.get("owner"), ob = b.attrs.get("owner");
    if ((oa || ob) && !(oa && ob && equal(oa, ob, this.resolver)) && (a.attrs.has("owner_uid_path") || b.attrs.has("owner_uid_path"))) this.idPathChanges++;
    const order = this.reordered.get(b);
    if (order) this.add({ op: "reordered", kind: "node", target: label, text: `${target}: ${order}` }, { section, field: null, values: {} });
    if (a.type !== b.type) {
      this.field("node", target, "type", a.type, b.type, { section, segs: ["@type"], ...(a.type !== undefined && { before: textValue(a.type) }), ...(b.type !== undefined && { after: textValue(b.type) }) });
    }
    if ((a.instance || b.instance) && !(a.instance && b.instance && equal(a.instance, b.instance, this.resolver))) {
      this.valueField("node", target, "instance", a.instance, b.instance, { section, segs: ["@instance"] });
    }
    this.groups(a, b, target, label, section);
    this.attrs(a.attrs, b.attrs, "node", target, undefined, section, "@");
    // Only a node both versions declare as a TileMapLayer: an instanced or overridden node has no
    // declared class here, so its tile_map_data stays a whole value.
    const tiles: Special | undefined = a.type === TILE_LAYER && b.type === TILE_LAYER
      ? (key, before, after) => key === TILE_DATA && this.tiles(target, label, before, after, section)
      : undefined;
    this.props(a.props, b.props, "node", target, tiles, section);
  }

  // ---- Tile map layers (tiles.ts) ---------------------------------------------------------

  /**
   * A TileMapLayer's `tile_map_data` that differs: cells compared by coordinate. One summary
   * line with the counts and the box of changed cells, then up to MAX_TILE_ROWS cell lines by y
   * then x. A side that does not decode makes the file partial with `tile data not decoded:
   * <node path> (<cause>)` and one byte-length line: no cell is invented. A property one side
   * does not store is not taken to be empty: only the stored side's cell count is shown.
   */
  private tiles(target: string, label: string, before: Value | undefined, after: Value | undefined, section: RecordSegment[]): boolean {
    // Record values: what each row shows, display only; absent where the side does not store the property.
    const rec = (b: string, c: string, field: string[] = [TILE_DATA]): RecordInfo => ({
      section, field, values: { ...(before !== undefined && { before: shownValue(b) }), ...(after !== undefined && { after: shownValue(c) }) },
    });
    const da = before && decodeTiles(before), db = after && decodeTiles(after);
    const fail = (d: TileDecode | undefined) => (d && !d.ok ? d : undefined);
    const fa = fail(da), fb = fail(db);
    if (fa || fb) {
      // One reason per cause of this layer (both sides with the same cause give one). This runs
      // once per matched layer, so layers are never merged by their (cut) display label (F168).
      // Past MAX_TILE_REASONS, the layer is counted once in one more reason.
      let overflow = false;
      for (const cause of new Set([fa, fb].flatMap(f => (f ? [f.cause] : [])))) {
        if (this.tileReasons < MAX_TILE_REASONS) {
          this.tileReasons++;
          this.leaveOut("tile_data_not_decoded", `tile data not decoded: ${label} (${cause})`);
        } else overflow = true;
      }
      if (overflow) this.tileReasonsMore++;
      const size = (d: TileDecode | undefined) => (d === undefined ? undefined : d.ok ? `${d.cells.length} bytes` : d.length !== undefined ? `${d.length} bytes` : "a value that is not a byte array");
      const b = size(da) ?? NOT_STORED, c = size(db) ?? NOT_STORED;
      this.add({ op: "changed", kind: "node", target, field: TILE_DATA, before: b, after: c, text: `${target}: ${TILE_DATA} ${b} → ${c} (not decoded)` }, rec(b, c));
      return true;
    }
    const cells = (n: number) => `${n} cell${n === 1 ? "" : "s"}`;
    if (!da?.ok || !db?.ok) {
      // One side not stored (the other decoded).
      const d = (da ?? db) as Extract<TileDecode, { ok: true }>;
      const box = cellBox(d.cells);
      const shownCells = `${cells(d.cells.count)}${box ? ` in ${showBox(box)}` : ""}`;
      const b = da ? shownCells : NOT_STORED, c = db ? shownCells : NOT_STORED;
      this.add({ op: "changed", kind: "node", target, field: TILE_DATA, before: b, after: c, text: `${target}: ${TILE_DATA} ${b} → ${c}` }, rec(b, c));
      return true;
    }
    const diff = diffTiles(da.cells, db.cells);
    const total = diff.added + diff.removed + diff.changed;
    const counts = `${cells(da.cells.count)} → ${cells(db.cells.count)}`;
    if (!total) {
      this.add({ op: "changed", kind: "node", target, field: TILE_DATA, before: cells(da.cells.count), after: cells(db.cells.count), text: `${target}: ${TILE_DATA} re-serialized, no cell changes (${cells(db.cells.count)})` },
        rec(cells(da.cells.count), cells(db.cells.count)));
      return true;
    }
    const parts = [diff.added && `${diff.added} added`, diff.removed && `${diff.removed} removed`, diff.changed && `${diff.changed} changed`].filter(Boolean).join(", ");
    // Rows that fit under the per-file limit after the summary line (F166). The summary says how
    // many are listed; rows within the local cap that the limit leaves out are counted in
    // `omitted` by add(), as every change past the limit is, and the file is partial.
    const shownRows = Math.min(diff.rows.length, Math.max(0, this.max - this.changes.length - 1));
    const listed = total > shownRows ? `; ${shownRows} of ${total} listed` : "";
    this.add({
      op: "changed", kind: "node", target, field: TILE_DATA, before: cells(da.cells.count), after: cells(db.cells.count),
      text: `${target}: ${TILE_DATA} cells ${parts} (${counts}; changed area ${showBox(diff.box!)}${listed})`,
    }, rec(cells(da.cells.count), cells(db.cells.count)));
    for (const r of diff.rows) {
      const at = r.op === "removed" ? r.before : r.after;
      const field = `${TILE_DATA} (${at.x}, ${at.y})`;
      // A cell is keyed by its coordinates: an exact segment of the record field.
      const cell = { section, field: [TILE_DATA, `(${at.x}, ${at.y})`] };
      if (r.op === "added") this.add({ op: "added", kind: "node", target, field, after: showCell(r.after), text: `${target}: cell (${at.x}, ${at.y}) added: ${showCell(r.after)}` }, { ...cell, values: { after: shownValue(showCell(r.after)) } });
      else if (r.op === "removed") this.add({ op: "removed", kind: "node", target, field, before: showCell(r.before), text: `${target}: cell (${at.x}, ${at.y}) removed (was ${showCell(r.before)})` }, { ...cell, values: { before: shownValue(showCell(r.before)) } });
      else this.add({ op: "changed", kind: "node", target, field, before: showCell(r.before), after: showCell(r.after), text: `${target}: cell (${at.x}, ${at.y}) ${showCell(r.before)} → ${showCell(r.after)}` }, { ...cell, values: { before: shownValue(showCell(r.before)), after: shownValue(showCell(r.after)) } });
    }
    return true;
  }

  private groups(a: SceneNode, b: SceneNode, target: string, label: string, section: RecordSegment[]): void {
    const names = (n: SceneNode) => (n.groups ?? []).map(v => (v.t === "str" ? quote(v.v) : render(v, null)));
    const show = (g: string) => cut(g, MAX_VALUE_TEXT);
    // A group as its value's text: exact for a string group (quote is injective), else display only.
    const value = (n: SceneNode, g: string): RecordValue => {
      const v = (n.groups ?? []).find(x => (x.t === "str" ? quote(x.v) : render(x, null)) === g);
      return v?.t === "str" && g.length <= MAX_VALUE_TEXT ? { type: "string", text: g, exact: true } : shownValue(show(g));
    };
    const ga = names(a), gb = names(b);
    for (const g of gb) if (!ga.includes(g)) this.add({ op: "added", kind: "group", target: label, field: "groups", after: show(g), text: `${target}: added to group ${show(g)}` }, { section, field: ["@groups"], values: { after: value(b, g) } });
    for (const g of ga) if (!gb.includes(g)) this.add({ op: "removed", kind: "group", target: label, field: "groups", before: show(g), text: `${target}: removed from group ${show(g)}` }, { section, field: ["@groups"], values: { before: value(a, g) } });
  }

  /**
   * `section`: the owner's record section; `prefix`: `@` for a section header's attributes, so
   * that they never share a record field with a property of the same name.
   */
  private attrs(a: Map<string, Value>, b: Map<string, Value>, kind: ChangeKind, target: string, special?: Special, section?: RecordSegment[], prefix = ""): void {
    for (const [k, v] of b) {
      const w = a.get(k);
      if (w && equal(w, v, this.resolver)) continue;
      if (special?.(k, w, v)) continue;
      this.valueField(kind, target, k, w, v, { ...(section && { section }), segs: [prefix + k] });
    }
    for (const [k, w] of a) {
      if (b.has(k)) continue;
      if (special?.(k, w, undefined)) continue;
      this.valueField(kind, target, k, w, undefined, { ...(section && { section }), segs: [prefix + k] });
    }
  }

  /** Properties by name. A property Godot did not store has its default value, which this file does not say. */
  private props(a: Prop[], b: Prop[], kind: ChangeKind, target: string, special?: Special, section?: RecordSegment[]): void {
    const ma = new Map(a.map(p => [p.key, p.value]));
    const mb = new Map(b.map(p => [p.key, p.value]));
    this.attrs(ma, mb, kind, target, special, section);
  }

  // ---- Sub-resources ----------------------------------------------------------------------

  private collectSites(): void {
    for (const side of [0, 1] as const) {
      const doc = this.docs[side];
      const ids = counts(doc.sub, s => s.id);
      let dup = 0;
      for (const s of doc.sub) {
        if (ids.get(s.id)! > 1) { this.subLeftOut[side].add(s); dup++; }
        else this.subById[side].set(s.id, s);
      }
      if (dup) this.leaveOut("duplicate_identity", `${side === 0 ? "previous" : "current"} version: ${dup} sub-resources share an id and were left out`, dup);
      this.cov.subResources.leftOut += dup;
      this.forEachValue(side, (owner, key, value) => this.walkRefs(value, owner === null ? null : "", "", (id, at, shownAt) => {
        const sub = this.subById[side].get(id);
        if (!sub) return;
        const site = { owner, key, at, shownAt, sub };
        this.sites[side].push(site);
        if (owner !== null && at !== null && !this.firstSite[side].has(sub)) this.firstSite[side].set(sub, site);
      }));
      const dangling = this.dangling(side);
      if (dangling) this.leaveOut("identity_unresolved", `${side === 0 ? "previous" : "current"} version: ${dangling} references to resources the file does not declare`, dangling);
    }
  }

  private dangling(side: 0 | 1): number {
    const doc = this.docs[side];
    const subs = new Set(doc.sub.map(s => s.id)), exts = new Set(doc.ext.map(e => e.id));
    let n = 0;
    this.forEachValue(side, (_owner, _key, v) => this.walkRefs(v, null, "", id => { if (!subs.has(id)) n++; }, id => { if (!exts.has(id)) n++; }));
    return n;
  }

  /**
   * Every value in a document that may hold a resource reference, with its owner and key:
   * node properties, attributes, `instance` and groups; the `[resource]` section;
   * sub-resource properties; connection attributes (binds, ...). Values of left-out entries and
   * of connections have no reliable owner (null).
   */
  private forEachValue(side: 0 | 1, visit: (owner: Owner, key: string, value: Value) => void): void {
    const doc = this.docs[side];
    for (const n of doc.nodes) {
      const owner = this.nodeLeftOut[side].has(n) ? null : n;
      for (const p of n.props) visit(owner, p.key, p.value);
      for (const [k, v] of n.attrs) visit(owner, `@${k}`, v);
      if (n.instance) visit(owner, "@instance", n.instance);
      for (const g of n.groups ?? []) visit(owner, "@groups", g);
    }
    for (const p of doc.resource ?? []) visit("resource", p.key, p.value);
    for (const s of doc.sub) {
      const owner = this.subLeftOut[side].has(s) ? null : s;
      for (const p of s.props) visit(owner, p.key, p.value);
    }
    for (const c of doc.connections) for (const [k, v] of c.attrs) visit(null, `@${k}`, v);
  }

  /**
   * Calls `onSub` (and `onExt`) for each reference in `v`, with its position inside the value.
   * Not expanded: a reference is a leaf. `at` is lossless (F121) and is the only position used to
   * match; under a dictionary key that holds a reference it is null: its identity is side-local,
   * never matched. `shownAt` is for labels only: dictionary keys are shortened (F127).
   */
  private walkRefs(v: Value, at: string | null, shownAt: string, onSub: (id: string, at: string | null, shownAt: string) => void, onExt?: (id: string) => void): void {
    const sub = refId(v, "SubResource");
    if (sub !== undefined) return onSub(sub, at, shownAt);
    const ext = refId(v, "ExtResource");
    if (ext !== undefined) return onExt?.(ext);
    const step = (x: Value, s: string) => this.walkRefs(x, at === null ? null : at + s, shownAt + s, onSub, onExt);
    switch (v.t) {
      case "arr": v.items.forEach((x, i) => step(x, `[${i}]`)); return;
      case "call":
        v.typeArgs?.forEach((x, i) => step(x, `<${i}>`));
        v.args.forEach((x, i) => step(x, `(${i})`));
        return;
      case "pair": step(v.k, ":k"); step(v.v, ":v"); return;
      case "dict":
        for (const [k, x] of v.entries) {
          const key = at === null || hasReference(k) ? null : `${at}{${identityText(k)}}`;
          const shownKey = `${shownAt}{${render(k, null, MAX_KEY_TEXT)}}`;
          this.walkRefs(k, key === null ? null : `${key}k`, `${shownKey}k`, onSub, onExt);
          this.walkRefs(x, key, shownKey, onSub, onExt);
        }
        return;
      default:
    }
  }

  private ownerToken(side: 0 | 1, o: Owner): string | undefined {
    if (o === null) return undefined;
    if (o === "resource") return "resource";
    if (side === 1) return `o${this.objId(o)}`;
    const theirs = "kind" in o ? this.nodePair[0].get(o) : this.subPair[0].get(o);
    return theirs ? `o${this.objId(theirs)}` : undefined;
  }

  private matchSubs(): void {
    const refs = [counts(this.sites[0], s => s.sub.id), counts(this.sites[1], s => s.sub.id)];
    const at = new Map<string, Site[]>();
    for (const s of this.sites[1]) {
      if (s.owner === null || s.at === null) continue; // counted, never matched
      const k = `${this.ownerToken(1, s.owner)}\0${s.key}\0${s.at}`;
      const list = at.get(k);
      if (list) list.push(s);
      else at.set(k, [s]);
    }
    const pair = (x: SubResource, y: SubResource) => {
      this.subPair[0].set(x, y);
      this.subPair[1].set(y, x);
    };
    const free = (side: 0 | 1, s: SubResource) => !this.subPair[side].has(s) && !this.subLeftOut[side].has(s);
    const byReference = () => {
      for (let changed = true; changed;) {
        changed = false;
        for (const site of this.sites[0]) {
          const s = site.sub;
          if (site.at === null || !free(0, s) || refs[0].get(s.id) !== 1) continue;
          const owner = this.ownerToken(0, site.owner);
          if (owner === undefined) continue;
          const there = at.get(`${owner}\0${site.key}\0${site.at}`);
          if (!there || there.length !== 1) continue;
          const t = there[0].sub;
          if (!free(1, t) || refs[1].get(t.id) !== 1 || t.type !== s.type) continue;
          pair(s, t);
          this.cov.subResources.matchedByReference++;
          changed = true;
        }
      }
    };
    byReference();
    for (const s of this.docs[0].sub) {
      if (!free(0, s)) continue;
      const t = this.subById[1].get(s.id);
      if (t && free(1, t) && t.type === s.type) {
        pair(s, t);
        this.cov.subResources.matchedById++;
      }
    }
    byReference(); // sub-resources owned by ones just matched by id
  }

  /** A sub-resource for display, from its first reference: bounded, never used to match (F127). */
  private subLabel(side: 0 | 1, s: SubResource, depth = 0): string {
    const site = this.firstSite[side].get(s);
    if (!site || site.owner === null || site.at === null || depth > 4) return shown(`${s.type} ${s.id}`);
    const o = site.owner;
    const owner = o === "resource" ? "resource" : "kind" in o ? this.label(side, o) : this.subLabel(side, o, depth + 1);
    return shown(`${s.type} (${owner}.${site.key}${site.shownAt})`);
  }

  private subChanges(): void {
    for (const s of this.docs[1].sub) {
      if (this.subLeftOut[1].has(s)) continue;
      const old = this.subPair[1].get(s);
      const label = `sub-resource ${this.subLabel(1, s)}`;
      // Its id in the current version: unique there (shared ids are left out).
      const section = [segment(`sub:${s.id}`, label)];
      if (!old) this.add({ op: "added", kind: "sub_resource", target: label, text: `${label}: added` }, { section });
      else this.props(old.props, s.props, "sub_resource", label, undefined, section);
    }
    for (const s of this.docs[0].sub) {
      if (this.subLeftOut[0].has(s) || this.subPair[0].has(s)) continue;
      const label = `sub-resource ${this.subLabel(0, s)}`;
      this.add({ op: "removed", kind: "sub_resource", target: label, text: `${label}: removed` });
    }
  }

  // ---- Connections and editable paths -----------------------------------------------------

  /** A node path as an identity token: the matched node when the path names one, else the path text. */
  private pathToken(side: 0 | 1, path: string): string {
    const n = this.resolveNode(side, path);
    if (!n || this.uncertain[side].has(n)) return `p:${path}`;
    if (side === 1) return `n:${this.objId(n)}`;
    const theirs = this.nodePair[0].get(n);
    return theirs ? `n:${this.objId(theirs)}` : `gone:${this.objId(n)}`;
  }

  private connections(): void {
    const keyed: [Map<string, Connection>, Map<string, Connection>] = [new Map(), new Map()];
    const keys = ([0, 1] as const).map(side => this.docs[side].connections.map(c => `${this.pathToken(side, c.from)}\0${c.signal}\0${this.pathToken(side, c.to)}\0${c.method}`));
    // A key repeated on either side is ambiguous on both: its connections are left out there and
    // here, so none is claimed added, removed or changed.
    const repeated = new Set<string>();
    for (const list of keys) for (const [k, n] of counts(list, k => k)) if (n > 1) repeated.add(k);
    for (const side of [0, 1] as const) {
      let left = 0;
      this.docs[side].connections.forEach((c, i) => {
        const k = keys[side][i];
        if (repeated.has(k)) left++;
        else keyed[side].set(k, c);
      });
      if (left) this.leaveOut("duplicate_identity", `${side === 0 ? "previous" : "current"} version: ${left} connections share a signal, source, target and method with another connection (on either side) and were left out`, left);
      this.cov.connections.leftOut += left;
    }
    // F128: an endpoint stored with from_uid_path / to_uid_path reaches into an instanced scene, and
    // Godot falls back to those ids when the path is gone there. An unmatched connection with one
    // may be the same connection as an unmatched one with the same signal and method on the other
    // side: none of those is claimed added or removed.
    const hasUidPath = (c: Connection) => c.attrs.has("from_uid_path") || c.attrs.has("to_uid_path");
    const group = (c: Connection) => `${c.signal}\0${c.method}`;
    const unsure = new Set<string>();
    for (const [k, c] of keyed[1]) if (!keyed[0].has(k) && hasUidPath(c)) unsure.add(group(c));
    for (const [k, c] of keyed[0]) if (!keyed[1].has(k) && hasUidPath(c)) unsure.add(group(c));
    let unclaimed = 0;
    const label = (side: 0 | 1, c: Connection) => shown(`connection ${this.pathLabel(side, c.from)}.${c.signal} → ${this.pathLabel(side, c.to)}.${c.method}`);
    // A connection in the current version, by its four parts (unique there: repeated keys are left out).
    const section = (c: Connection) => [segment(`conn:${JSON.stringify([c.from, c.signal, c.to, c.method])}`, label(1, c))];
    for (const [k, c] of keyed[1]) {
      const old = keyed[0].get(k);
      if (!old) {
        if (unsure.has(group(c))) unclaimed++;
        else this.add({ op: "added", kind: "connection", target: label(1, c), text: `${label(1, c)}: added` }, { section: section(c) });
        continue;
      }
      this.cov.connections.matched++;
      this.attrs(old.attrs, c.attrs, "connection", label(1, c), undefined, section(c), "@");
    }
    for (const [k, c] of keyed[0]) {
      if (keyed[1].has(k)) continue;
      if (unsure.has(group(c))) unclaimed++;
      else this.add({ op: "removed", kind: "connection", target: label(0, c), text: `${label(0, c)}: removed` });
    }
    if (unclaimed) this.leaveOut("identity_unresolved", `${unclaimed} unmatched connection${unclaimed === 1 ? " was" : "s were"} not reported added or removed, because an endpoint stored with from_uid_path or to_uid_path (a uid path into an instanced scene, which LoreHub does not resolve) may make them the same connection`, unclaimed);
  }

  private editables(): void {
    const tokens = (side: 0 | 1) => new Map(this.docs[side].editable.map(p => [this.pathToken(side, p), p]));
    const ea = tokens(0), eb = tokens(1);
    for (const [t, p] of eb) if (!ea.has(t)) this.add({ op: "added", kind: "editable", target: this.pathLabel(1, p), text: `editable children: ${this.pathLabel(1, p)} enabled` });
    for (const [t, p] of ea) if (!eb.has(t)) this.add({ op: "removed", kind: "editable", target: this.pathLabel(0, p), text: `editable children: ${this.pathLabel(0, p)} disabled` });
  }
}

/**
 * An external resource's segment, by what the pair was matched on: the uid when both sides have the
 * same one, else the current path. Without a uid or path it has no id.
 */
function extSegment(old: ExtResource, e: ExtResource, label: string): RecordSegment {
  const id = old.uid !== undefined && old.uid === e.uid ? `ext:uid:${e.uid}` : e.path !== undefined ? `ext:path:${e.path}` : e.uid !== undefined ? `ext:uid:${e.uid}` : undefined;
  return segment(id, label);
}

function counts<T>(items: T[], key: (t: T) => string): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of items) {
    const k = key(t);
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

/** The elements of a longest common subsequence of two orderings of the same items (deterministic). */
function lcs<T>(a: T[], b: T[]): Set<T> {
  const n = a.length, m = b.length;
  const w = m + 1;
  const len = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      len[i * w + j] = a[i] === b[j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
    }
  }
  const kept = new Set<T>();
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[i] === b[j]) { kept.add(a[i]); i++; j++; }
    // On a tie, skip the current version's element: the node reported is the one that moved earlier.
    else if (len[(i + 1) * w + j] > len[i * w + j + 1]) i++;
    else j++;
  }
  return kept;
}
