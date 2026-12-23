/**
 * Generic comparison: any editor-saved package whose asset class has no dedicated snapshot
 * (Blueprint, Anim Blueprint and Blackboard keep theirs). See docs/format-support.md,
 * "Generic comparison", for the rules this file implements.
 *
 * Declared comparison domains, per side:
 * - Export identity: each export by its full object path. A path that occurs more than once
 *   on either side is left out (never guessed), and the result is partial. A renamed or moved
 *   object is removed plus added: no rename is ever inferred.
 * - Tagged properties: decoded values. A value the decoder cannot read is kept as its byte hash.
 *   An array longer than LARGE_ARRAY elements is compared as a whole (length and hash).
 * - Export native data: the export's bytes outside its decoded tagged properties, as one hash.
 * - Regions outside the exports (layout.ts): the data after the exports and the package
 *   trailer, each as one hash. Bytes no export claims (gaps) likewise, and they make the
 *   result partial.
 * - The package header is not compared: its effect shows through decoded names and references.
 *
 * Nothing is inferred: a property saved on one side only has an unknown value on the other
 * (Unreal does not save a value equal to the class default, which this comparison does not know).
 *
 * Status (first that applies): error (a side unreadable, or its byte layout invalid);
 * unsupported (format gate, before this file is reached); partial (anything decoded only as
 * bytes, an object that failed, a duplicate path, changed opaque data, unclaimed bytes, a class
 * change, or a class not on the verified list); ok otherwise. The verified list starts empty.
 */
import { createHash } from "node:crypto";
import type { Package, UObject } from "./uasset/package.ts";
import { packageLayout, REGION_LABEL, type RegionKind } from "./uasset/layout.ts";
import type { Props, Value } from "./uasset/props.ts";
import type { ChangeEvent, Kind, Op, Opaque } from "./events.ts";
import type { Limitation } from "@lorehub/core";

/**
 * Asset classes (full class paths) whose generic result may be `ok`. A class is added only with
 * the evidence docs/format-support.md asks for (an authorized one-edit pair and a plain resave
 * pair, both saved by the same editor), recorded there. Empty: no class is verified yet.
 */
export const VERIFIED_GENERIC_CLASSES: ReadonlySet<string> = new Set();

/** Arrays longer than this are compared as a whole: their length and a hash of their decoded elements. */
export const LARGE_ARRAY = 128;

/**
 * The most change events (and warning lines) one generic result keeps: the API shows no more than
 * this per file (docs/report-api.md, "Events per file"). A result over it lists the most telling
 * ones (`mostTelling`), says how many of which kind it left out and is partial. Without it one
 * package (a Niagara system resaved by a newer engine: 11,669 events, 6.5 MiB) could take most of
 * the 16 MiB stored-report limit and fail the whole report.
 */
export const MAX_GENERIC_EVENTS = 1000;

/** What a result over the limit left out: changes of one op and kind, for whole objects also of one class. */
export interface OmittedKind { op: Op; kind: Kind; class?: string; count: number }

/** The most kinds listed one by one; the smallest ones after them are added up without their class. */
export const MAX_OMITTED_KINDS = 40;

/** The longest class name an OmittedKind keeps. Real ones are far shorter. */
const OMITTED_CLASS = 200;

/**
 * Arrays matched by a declared stable key instead of by index, per object class and property.
 * Each is listed in docs/format-support.md with its reason. A list that can't be keyed (a key
 * missing or repeated, an undecoded entry) is compared by index as usual. Keys are written
 * "[key]", which the property comparison treats like array elements (added / removed).
 */
const PARAMETER_KEY = (entry: Value): string | null => {
  const info = isObj(entry) ? entry.ParameterInfo : undefined;
  if (!isObj(info) || typeof info.Name !== "string" || !info.Name) return null;
  // A layer or blend parameter has the same name as the global one it shadows: keep them apart.
  return info.Association === "GlobalParameter" || info.Association === undefined ? info.Name : `${info.Name}@${String(info.Association)}#${String(info.Index)}`;
};
export const KEYED_ARRAYS: Readonly<Record<string, Readonly<Record<string, (entry: Value) => string | null>>>> = {
  // UMaterialInstance's parameter overrides (MaterialInstanceBasePropertyOverrides aside): each
  // entry is one parameter, identified by its FMaterialParameterInfo. Order is not meaningful.
  "/Script/Engine.MaterialInstanceConstant": Object.fromEntries([
    "ScalarParameterValues", "VectorParameterValues", "DoubleVectorParameterValues", "TextureParameterValues",
    "TextureCollectionParameterValues", "RuntimeVirtualTextureParameterValues", "SparseVolumeTextureParameterValues",
    "FontParameterValues",
  ].map(p => [p, PARAMETER_KEY])),
};

/** `v` keyed by `key`, or unchanged when any entry has no key, a repeated key or is undecoded. */
function keyed(v: Value, key: (entry: Value) => string | null): Value {
  if (!Array.isArray(v)) return v;
  const keys = v.map(e => (isUnparsed(e) ? null : key(e)));
  if (keys.some(k => k === null) || new Set(keys).size !== keys.length) return v;
  return Object.fromEntries(v.map((e, i) => [`[${keys[i]}]`, e]));
}

/**
 * A large array as the comparison keeps it. `undecoded` counts the values inside it the decoder
 * could not read (kept as hashes): collapsing the array must not hide them (F091).
 */
export interface LargeArray { $array: number; hash: string; undecoded?: number; [key: string]: Value | undefined }

export interface GenericObject {
  path: string;
  class: string;
  classPath: string;
  /** Decoded tagged properties, large arrays replaced (absent when they could not be decoded). */
  props?: Props;
  /** Properties `props` holds keyed (KEYED_ARRAYS), as their plain arrays: used when the other side could not be keyed. */
  byIndex?: Props;
  /** The export's bytes outside its decoded tagged properties (all of them, when those failed). */
  native: Opaque;
  /** The tagged properties could not be decoded: the object is compared only as `raw`. */
  error?: string;
  /** The whole export's bytes. Compared instead of everything else when either side's properties failed. */
  raw: Opaque;
  /** The object has values the decoder could not read (kept as hashes). */
  undecoded?: boolean;
}

/** What one side's bytes are, so coverage is data rather than a claim. Sums to `bytes` when the layout is valid. */
export interface SideCoverage {
  bytes: number;
  /** Package header: not compared. */
  header: number;
  /** Tagged property bytes decoded and compared value by value (large arrays included). */
  properties: number;
  /** Tagged property bytes compared only as hashes: undecoded values, objects whose properties failed. */
  undecodedProperties: number;
  /** Export bytes outside the tagged properties, compared as hashes. */
  native: number;
  /** After the exports and the package trailer, compared as hashes. */
  afterExports: number;
  trailer: number;
  /** Bytes no export or region claims, compared as a hash. */
  gaps: number;
  objects: number;
  failedObjects: number;
  largeArrays: number;
}

export interface GenericSnapshot {
  classPath: string;
  objects: GenericObject[];
  regions: Partial<Record<Exclude<RegionKind, "header">, Opaque>>;
  /** Why the byte layout is not usable; empty when it is. */
  layoutProblems: string[];
  coverage: SideCoverage;
}

const hash = (...parts: Uint8Array[]): string => {
  const h = createHash("sha256");
  for (const p of parts) { h.update(new Uint8Array(new Uint32Array([p.byteLength]).buffer)); h.update(p); }
  return h.digest("hex").slice(0, 32);
};
const opaque = (...parts: Uint8Array[]): Opaque => ({ bytes: parts.reduce((n, p) => n + p.byteLength, 0), hash: hash(...parts) });

const isObj = (v: unknown): v is Record<string, Value> => !!v && typeof v === "object" && !Array.isArray(v);
export const isLargeArray = (v: unknown): v is LargeArray => isObj(v) && typeof v.$array === "number" && typeof v.hash === "string";
const isUnparsed = (v: unknown): v is { $unparsed: string; bytes: number; hash: string } => isObj(v) && "$unparsed" in v;

interface PrepareStats {
  /** Large arrays replaced by their hash. */
  large: number;
  /** Bytes of undecoded values, including those inside large arrays. */
  undecoded: number;
  /** How many undecoded values, including those inside large arrays. */
  undecodedValues: number;
}
const newStats = (): PrepareStats => ({ large: 0, undecoded: 0, undecodedValues: 0 });

/**
 * Replaces large arrays, counting them; counts undecoded values and their bytes. A large array
 * is walked before it is replaced, so the undecoded values inside it still count (F091), and
 * the replacement records how many there were.
 */
function prepare(v: Value, stats: PrepareStats): Value {
  if (Array.isArray(v)) {
    if (v.length > LARGE_ARRAY) {
      stats.large++;
      const inner = newStats();
      for (const x of v) prepare(x, inner);
      stats.large += inner.large;
      stats.undecoded += inner.undecoded;
      stats.undecodedValues += inner.undecodedValues;
      const json = JSON.stringify(v);
      return { $array: v.length, hash: hash(new TextEncoder().encode(json)), ...(inner.undecodedValues > 0 && { undecoded: inner.undecodedValues }) };
    }
    return v.map(x => prepare(x, stats));
  }
  if (isUnparsed(v)) {
    stats.undecoded += typeof v.bytes === "number" ? v.bytes : 0;
    stats.undecodedValues++;
    return v;
  }
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, prepare(x, stats)]));
  return v;
}

export function buildGeneric(pkg: Package, asset: UObject | undefined): GenericSnapshot {
  const layout = packageLayout(pkg);
  const size = pkg.bytes.byteLength;
  const coverage: SideCoverage = {
    bytes: size, header: 0, properties: 0, undecodedProperties: 0, native: 0, afterExports: 0, trailer: 0, gaps: 0,
    objects: pkg.objects.length, failedObjects: 0, largeArrays: 0,
  };
  const snap: GenericSnapshot = { classPath: asset?.classPath ?? "", objects: [], regions: {}, layoutProblems: layout.problems, coverage };
  // With an invalid layout no byte range can be trusted: nothing is hashed or claimed.
  if (layout.problems.length) return snap;

  const slice = (a: number, b: number) => pkg.bytes.subarray(a, Math.max(a, b));
  const gaps: Uint8Array[] = [];
  for (const r of layout.regions) {
    const bytes = slice(r.start, r.end);
    if (r.kind === "header") coverage.header += bytes.byteLength;
    else if (r.kind === "gap") { coverage.gaps += bytes.byteLength; gaps.push(bytes); }
    else if (r.kind === "after-exports") { coverage.afterExports += bytes.byteLength; snap.regions["after-exports"] = opaque(bytes); }
    else { coverage.trailer += bytes.byteLength; snap.regions.trailer = opaque(bytes); }
  }
  if (gaps.length) snap.regions.gap = opaque(...gaps);

  for (const o of pkg.objects) {
    const { start, scriptStart, scriptEnd, end } = o.range;
    const base = { path: o.path, class: o.className, classPath: o.classPath };
    const hasScript = scriptEnd > scriptStart;
    // F090: the reader must have stopped inside the properties' declared range. A position
    // outside it means the bytes were not what they claimed to be: compare the export as bytes.
    const consumedOutside = hasScript && o.propsEnd !== undefined && !(o.propsEnd >= scriptStart && o.propsEnd <= scriptEnd);
    if (hasScript && (o.propsEnd === undefined || consumedOutside)) {
      // The tagged properties failed: the whole export is compared as bytes only.
      coverage.failedObjects++;
      coverage.undecodedProperties += scriptEnd - scriptStart;
      coverage.native += (scriptStart - start) + (end - scriptEnd);
      snap.objects.push({
        ...base, error: consumedOutside ? "the properties were read past their byte range" : o.error ?? "properties not decoded",
        native: opaque(slice(start, scriptStart), slice(scriptEnd, end)), raw: opaque(slice(start, end)),
      });
      continue;
    }
    // Native data: everything in the export outside the bytes the property reader consumed.
    const propsEnd = hasScript ? o.propsEnd! : scriptStart;
    const stats = newStats();
    const keys = KEYED_ARRAYS[o.classPath] ?? {};
    const byIndex: Props = {};
    const own = Object.fromEntries(Object.entries(o.props).map(([k, v]) => {
      const kv = keys[k] ? keyed(v, keys[k]) : v;
      if (kv !== v) byIndex[k] = prepare(v, newStats());
      return [k, kv];
    }));
    const props = prepare(own, stats) as Props;
    coverage.largeArrays += stats.large;
    coverage.undecodedProperties += stats.undecoded;
    coverage.properties += (propsEnd - scriptStart) - stats.undecoded;
    coverage.native += (scriptStart - start) + (end - propsEnd);
    snap.objects.push({
      ...base, props, native: opaque(slice(start, scriptStart), slice(propsEnd, end)), raw: opaque(slice(start, end)),
      ...(Object.keys(byIndex).length && { byIndex }),
      ...(stats.undecodedValues > 0 && { undecoded: true }),
    });
  }
  return snap;
}

/** Both sides' properties, keyed (KEYED_ARRAYS) only where both sides could be keyed: otherwise both by index. */
function aligned(x: GenericObject, y: GenericObject): [Props, Props] {
  const px = { ...(x.props ?? {}) }, py = { ...(y.props ?? {}) };
  for (const k of new Set([...Object.keys(x.byIndex ?? {}), ...Object.keys(y.byIndex ?? {})])) {
    if (x.byIndex && k in x.byIndex && y.byIndex && k in y.byIndex) continue;
    if (x.byIndex && k in x.byIndex) px[k] = x.byIndex[k]!;
    if (y.byIndex && k in y.byIndex) py[k] = y.byIndex[k]!;
  }
  return [px, py];
}

/** Paths that occur more than once among `objects`. */
function duplicatePaths(objects: GenericObject[]): Set<string> {
  const seen = new Set<string>(), dup = new Set<string>();
  for (const o of objects) (seen.has(o.path) ? dup : seen).add(o.path);
  return dup;
}

export interface GenericComparison {
  events: ChangeEvent[];
  /** Short reasons the result is partial, for its summary line. Empty: nothing left out or unknown. */
  partial: string[];
  /** `partial` as typed codes with counts (core LimitationCode), sorted by code; empty when not partial. */
  limitations: Limitation[];
  /** Per-side detail lines ("before: ..."), for the result's warnings. */
  warnings: string[];
  /** How many events were found; more than `events.length` when MAX_GENERIC_EVENTS cut them. */
  found: number;
  /** The events MAX_GENERIC_EVENTS cut, by kind, the most first; their counts add up to `found` minus `events.length`. */
  omitted: OmittedKind[];
}

/** A whole object added or removed, not an edit of an object both sides have. */
const isWholeObject = (e: ChangeEvent) => e.kind === "object" && e.op !== "changed";

/**
 * The events a result over MAX_GENERIC_EVENTS keeps (issue #74: a level's edits were found after its
 * added and removed objects, and none was left). Edits of objects both sides have come first: decoded
 * ones before undecoded data, and the first edits of every object before the later ones of any, so
 * that one object with many can't hide the others. Then whole objects, the outermost first: an actor
 * says more than its components. Package data is always kept, last as usual.
 */
function mostTelling(events: ChangeEvent[]): ChangeEvent[] {
  const packageData = events.filter(e => e.kind === "package"), whole = events.filter(isWholeObject);
  const edits = events.filter(e => e.kind !== "package" && !isWholeObject(e));
  const seen = new Map<string, number>();
  /** How many edits of its object come before this one. */
  const nth = (e: ChangeEvent) => {
    if (e.name === "$native" || e.name === "$object" || (e.kind === "property" && (isUnparsed(e.before) || isUnparsed(e.after)))) return Number.MAX_SAFE_INTEGER;
    const object = e.kind === "property" && e.owner ? e.owner.name : e.name, n = seen.get(object) ?? 0;
    seen.set(object, n + 1);
    return n;
  };
  const sorted = (list: ChangeEvent[], rank: (e: ChangeEvent) => number) => list.map(e => ({ e, r: rank(e) })).sort((x, y) => x.r - y.r).map(x => x.e);
  const keep = new Set([...sorted(edits, nth), ...sorted(whole, e => e.name.split(".").length)].slice(0, MAX_GENERIC_EVENTS - packageData.length));
  return [...[...edits, ...whole].filter(e => keep.has(e)), ...packageData];
}

/** `events` counted by kind, the most first: at most MAX_OMITTED_KINDS, and one more for each op and kind. */
function byKind(events: ChangeEvent[]): OmittedKind[] {
  const count = (kinds: OmittedKind[]) => {
    const groups = new Map<string, OmittedKind>();
    for (const k of kinds) {
      const key = JSON.stringify([k.op, k.kind, k.class]), g = groups.get(key);
      if (g) g.count += k.count; else groups.set(key, { ...k });
    }
    return [...groups.values()].sort((x, y) => y.count - x.count);
  };
  const named = (e: ChangeEvent) => {
    const name = isWholeObject(e) && "class" in e ? e.class : undefined;
    return name !== undefined && { class: name.length > OMITTED_CLASS ? `${name.slice(0, OMITTED_CLASS - 1)}…` : name };
  };
  const kinds = count(events.map(e => ({ op: e.op, kind: e.kind, ...named(e), count: 1 })));
  return [...kinds.slice(0, MAX_OMITTED_KINDS), ...count(kinds.slice(MAX_OMITTED_KINDS).map(({ op, kind, count }) => ({ op, kind, count })))];
}

/**
 * Compares two generic snapshots. `diffProps` is the property comparison of diff.ts, called
 * with absent values reported as unknown (never inferred).
 */
export function compareGeneric(
  a: GenericSnapshot, b: GenericSnapshot, verified: ReadonlySet<string>,
  diffProps: (out: ChangeEvent[], owner: string, x: Props, y: Props) => void,
): GenericComparison {
  const events: ChangeEvent[] = [];
  const warnings: string[] = [];
  const partial: string[] = [];
  const limitations: Limitation[] = [];
  const limit = (code: Limitation["code"], count: number) => { limitations.push({ code, count: Math.min(Math.max(count, 1), 1_000_000) }); };

  const dupA = duplicatePaths(a.objects), dupB = duplicatePaths(b.objects);
  const dup = new Set([...dupA, ...dupB]);
  for (const [side, d, s] of [["before", dupA, a], ["after", dupB, b]] as const) {
    for (const path of d) warnings.push(`${side}: duplicate object path ${path} (${s.objects.filter(o => o.path === path).length} objects): left out of the diff`);
  }
  if (dup.size) {
    partial.push(`${dup.size === 1 ? "an object path" : `${dup.size} object paths`} not unique, left out`);
    limit("duplicate_identity", dup.size);
  }

  const byPath = (s: GenericSnapshot) => new Map(s.objects.filter(o => !dup.has(o.path)).map(o => [o.path, o]));
  const mapA = byPath(a), mapB = byPath(b);
  for (const [path, o] of mapA) if (!mapB.has(path)) events.push({ op: "removed", kind: "object", id: path, name: path, class: o.class });
  for (const [path, o] of mapB) if (!mapA.has(path)) events.push({ op: "added", kind: "object", id: path, name: path, class: o.class });

  let opaqueChanged = 0, largeChanged = 0;
  for (const [path, y] of mapB) {
    const x = mapA.get(path);
    if (!x) continue;
    const owner = { kind: "object" as const, id: path, name: path };
    if (x.classPath !== y.classPath) {
      events.push({ op: "changed", kind: "object", id: path, name: path, field: "class", before: x.classPath, after: y.classPath });
    }
    if (x.error || y.error) {
      // Either side's properties failed: the object is compared only as its whole export's bytes.
      if (x.raw.hash !== y.raw.hash) {
        events.push({ op: "changed", kind: "property", owner, name: "$object", before: x.raw, after: y.raw });
        opaqueChanged++;
      }
      continue;
    }
    const start = events.length;
    const [px, py] = aligned(x, y);
    diffProps(events, path, px, py);
    for (const e of events.slice(start)) if (e.kind === "property" && (isLargeArray(e.before) || isLargeArray(e.after))) largeChanged++;
    if (x.native.hash !== y.native.hash) {
      events.push({ op: "changed", kind: "property", owner, name: "$native", before: x.native, after: y.native });
      opaqueChanged++;
    }
  }

  for (const kind of ["after-exports", "trailer", "gap"] as const) {
    const x = a.regions[kind], y = b.regions[kind];
    if (!x && !y) continue;
    if (x && y && x.hash === y.hash) continue;
    const op = !x ? "added" : !y ? "removed" : "changed";
    events.push({ op, kind: "package", name: REGION_LABEL[kind], region: kind, ...(x && { before: x }), ...(y && { after: y }) });
    opaqueChanged++;
  }

  // Why this is partial, in the order a reader needs it.
  for (const [side, s] of [["before", a], ["after", b]] as const) {
    for (const o of s.objects) {
      if (dup.has(o.path)) continue;
      if (o.error) warnings.push(`${side}: ${o.path}: ${o.error} (compared as bytes only)`);
      else if (o.undecoded) warnings.push(`${side}: ${o.path}: some properties not decoded (compared as bytes)`);
    }
  }
  const failed = new Set([...a.objects, ...b.objects].filter(o => o.error && !dup.has(o.path)).map(o => o.path)).size;
  const undecoded = new Set([...a.objects, ...b.objects].filter(o => o.undecoded && !dup.has(o.path)).map(o => o.path)).size;
  if (failed) { partial.push(`${plural(failed, "object")} not decoded, compared as bytes`); limit("failed_objects", failed); }
  if (undecoded) { partial.push(`values in ${plural(undecoded, "object")} not decoded, compared as bytes`); limit("undecoded_properties", undecoded); }
  if (largeChanged) { partial.push(`${plural(largeChanged, "large array")} compared only as a whole changed`); limit("compared_as_whole", largeChanged); }
  if (opaqueChanged) { partial.push(`data LoreHub does not decode changed in ${plural(opaqueChanged, "place")}`); limit("opaque_data_changed", opaqueChanged); }
  if (a.regions.gap || b.regions.gap) {
    partial.push("bytes outside every export, compared as a hash");
    limit("unclaimed_bytes", (a.regions.gap ? 1 : 0) + (b.regions.gap ? 1 : 0));
    for (const [side, s] of [["before", a], ["after", b]] as const) if (s.regions.gap) warnings.push(`${side}: ${s.coverage.gaps} bytes between exports belong to no export`);
  }
  let kept = events;
  let omitted: OmittedKind[] = [];
  if (events.length > MAX_GENERIC_EVENTS) {
    kept = mostTelling(events);
    const listed = new Set(kept);
    const left = events.filter(e => !listed.has(e)), whole = left.filter(isWholeObject), added = whole.filter(e => e.op === "added").length;
    omitted = byKind(left);
    const counts = [[left.length - whole.length, "edit"], [added, "added object"], [whole.length - added, "removed object"]] as const;
    partial.push(`${events.length} changes found, ${kept.length} listed, edits to existing objects first; not listed: ${counts.filter(([n]) => n > 0).map(([n, what]) => plural(n, what)).join(", ")}`);
    limit("changes_truncated", left.length);
  }
  const cls = b.classPath || a.classPath;
  if (!verified.has(a.classPath) || !verified.has(b.classPath)) {
    partial.push(`generic comparison of ${shortName(cls)} is not verified`);
    limit("unverified_class", 1);
    warnings.push(`${shortName(cls)} is not on the verified list: its comparison is generic, with no edit or resave evidence yet that the decoded properties are all that matters`);
  }
  if (warnings.length > MAX_GENERIC_EVENTS) {
    const more = warnings.length - (MAX_GENERIC_EVENTS - 1);
    warnings.splice(MAX_GENERIC_EVENTS - 1, Infinity, `${more} more warnings not listed`);
  }
  limitations.sort((x, y) => (x.code < y.code ? -1 : x.code > y.code ? 1 : 0));
  return { events: kept, partial, limitations, warnings, found: events.length, omitted };
}

const plural = (n: number, one: string) => (n === 1 ? `1 ${one}` : `${n} ${one}s`);
const shortName = (path: string) => path.split(/[.:]/).pop() || path || "(unknown class)";
