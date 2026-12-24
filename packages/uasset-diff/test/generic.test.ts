/**
 * Generic comparison (Track U): synthetic packages, so these run without local samples.
 * A package here is built from its objects' decoded properties plus real bytes for every
 * region, so the layout check and the hashes run on actual byte ranges.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compareSnapshots, diffBytes, formatText, type DiffOptions } from "../src/files.ts";
import { buildSnapshot } from "../src/snapshot.ts";
import { LARGE_ARRAY, MAX_GENERIC_EVENTS, MAX_OMITTED_KINDS } from "../src/generic.ts";
import { eventRecord } from "../src/records.ts";
import { packageLayout } from "../src/uasset/layout.ts";
import { loadPackage, type Package, type UObject } from "../src/uasset/package.ts";
import { readTaggedProps, type DecodeContext, type Props, type Value } from "../src/uasset/props.ts";
import { Cursor } from "../src/uasset/cursor.ts";

interface Spec {
  /** Path inside the package, e.g. "MI_Rock" or "MI_Rock.Sub". The first is the asset. */
  path: string;
  className?: string;
  props?: Props;
  /** Native bytes before and after the tagged properties. */
  head?: number[];
  tail?: number[];
  /** Size of the (fake) tagged-property bytes. */
  script?: number;
  /** The tagged properties failed to decode. */
  failed?: boolean;
}

interface Layout { header?: number; after?: number[]; trailer?: number[]; gapAfterFirst?: number[] }

/** A Package with real bytes: header, exports back to back, then the data after them and the trailer. */
function pkg(specs: Spec[], layout: Layout = {}): Package {
  const parts: number[] = new Array(layout.header ?? 32).fill(7);
  const objects: UObject[] = [];
  specs.forEach((s, i) => {
    if (i === 1 && layout.gapAfterFirst) parts.push(...layout.gapAfterFirst);
    const start = parts.length;
    parts.push(...(s.head ?? []));
    const scriptStart = parts.length;
    parts.push(...new Array(s.script ?? 8).fill(i + 1));
    const scriptEnd = parts.length;
    parts.push(...(s.tail ?? [0, 0, 0, 0]));
    const name = s.path.split(".").pop()!;
    const outerPath = s.path.includes(".") ? s.path.slice(0, s.path.lastIndexOf(".")) : null;
    const cls = s.className ?? "MaterialInstanceConstant";
    objects.push({
      index: i + 1, name, className: cls, classPath: `/Script/Engine.${cls}`, path: s.path,
      outer: outerPath === null ? null : objects.find(o => o.path === outerPath) ?? null,
      props: s.failed ? {} : (s.props ?? {}),
      range: { start, scriptStart, scriptEnd, end: parts.length },
      ...(s.failed ? { error: "bad tag" } : { propsEnd: scriptEnd }),
    });
  });
  parts.push(...(layout.after ?? [0xc1, 0x83, 0x2a, 0x9e]));
  const toc = parts.length;
  parts.push(...(layout.trailer ?? [1, 2, 3, 4, 5, 6]));
  const asset = specs[0]!.path;
  return {
    packageName: `/Game/${asset}`, engineVersion: "5.8.4", fileVersionUE5: 1018, objects,
    byPath: new Map(objects.map(o => [o.path, o])), bytes: Uint8Array.from(parts),
    offsets: { exportOffset: 16, bulkDataStartOffset: toc - 4, payloadTocOffset: toc, totalHeaderSize: layout.header ?? 32 },
  };
}

const verified: DiffOptions = { verifiedClasses: new Set(["/Script/Engine.MaterialInstanceConstant"]) };
const compare = (a: Package, b: Package, options: DiffOptions = {}) => {
  const identical = Buffer.from(a.bytes).equals(Buffer.from(b.bytes));
  return compareSnapshots(buildSnapshot(a), buildSnapshot(b), identical, options);
};
const MI = "MI_Rock";
const texts = (r: { changes: { text: string }[] }) => r.changes.map(c => c.text);

test("generic: a changed decoded property is one event naming the object and property", () => {
  const a = pkg([{ path: MI, props: { ScalarParameterValues: [{ ParameterValue: 0.5 }] } }]);
  const b = pkg([{ path: MI, props: { ScalarParameterValues: [{ ParameterValue: 0.8 }] } }]);
  const r = compare(a, b, verified);
  assert.equal(r.status, "ok");
  assert.deepEqual(formatText(r), ["Object MI_Rock: ScalarParameterValues[0].ParameterValue 0.5 → 0.8"]);
  // Unverified (the default list is empty): the same diff, partial, with the reason said.
  const plain = compare(a, b);
  assert.equal(plain.status, "partial");
  assert.deepEqual(formatText(plain), [
    "Object MI_Rock: ScalarParameterValues[0].ParameterValue 0.5 → 0.8",
    "Partial comparison: generic comparison of MaterialInstanceConstant is not verified (see warnings)",
  ]);
});

test("generic: a value saved on one side only is unknown on the other, never inferred (not even a bool)", () => {
  const a = pkg([{ path: MI, props: { bOverrideSubsurfaceProfile: true, Depth: 3 } }]);
  const b = pkg([{ path: MI, props: {} }]);
  const r = compare(a, b, verified);
  assert.deepEqual(formatText(r), [
    "Object MI_Rock: Depth no longer saved (was 3; now the class default, value unknown)",
    "Object MI_Rock: bOverrideSubsurfaceProfile no longer saved (was true; now the class default, value unknown)",
  ]);
  const back = compare(b, a, verified);
  assert.deepEqual(formatText(back), [
    "Object MI_Rock: Depth = 3 (previously not saved: the class default, value unknown)",
    "Object MI_Rock: bOverrideSubsurfaceProfile = true (previously not saved: the class default, value unknown)",
  ]);
  for (const c of [...r.changes, ...back.changes]) {
    assert.equal(c.kind === "property" && c.unsaved, "unknown");
    // The unsaved side has no value at all.
    assert.ok(c.kind === "property" && (c.before === undefined || c.after === undefined));
  }
});

test("generic: a duplicated object path is left out on both sides, partial, with no lifecycle event", () => {
  const dup = (v: number) => pkg([{ path: MI, props: { A: 1 } }, { path: `${MI}.Sub`, props: { X: v } }, { path: `${MI}.Sub`, props: { X: v + 1 } }]);
  const one = (v: number) => pkg([{ path: MI, props: { A: 1 } }, { path: `${MI}.Sub`, props: { X: v } }]);
  // Duplicate on one side only: the other side's single object is not matched to either copy,
  // and is not reported as removed or added either.
  for (const [a, b] of [[one(1), dup(5)], [dup(5), one(1)], [dup(1), dup(5)]]) {
    const r = compare(a!, b!, verified);
    assert.equal(r.status, "partial");
    assert.deepEqual(r.changes, []);
    assert.match(r.partialReasons!.join(), /an object path not unique, left out/);
    assert.ok(r.warnings.some(w => /duplicate object path MI_Rock\.Sub \(2 objects\): left out of the diff/.test(w)));
  }
});

test("generic: a renamed export is removed plus added; a class change at one path is said", () => {
  const a = pkg([{ path: MI }, { path: `${MI}.OldName`, className: "Foo" }]);
  const b = pkg([{ path: MI }, { path: `${MI}.NewName`, className: "Foo" }]);
  assert.deepEqual(formatText(compare(a, b, verified)), [
    "Object removed: MI_Rock.OldName (Foo)",
    "Object added: MI_Rock.NewName (Foo)",
  ]);
  const c = pkg([{ path: MI }, { path: `${MI}.OldName`, className: "Bar" }]);
  assert.deepEqual(formatText(compare(a, c, verified)), ["Object MI_Rock.OldName: class Foo → Bar"]);
});

test("generic: data only in the package trailer is opaque: partial, said as such, never 'No changes'", () => {
  const a = pkg([{ path: MI, props: { A: 1 } }], { trailer: [1, 2, 3, 4] });
  const b = pkg([{ path: MI, props: { A: 1 } }], { trailer: [1, 2, 3, 5, 6] });
  const r = compare(a, b, verified);
  assert.equal(r.status, "partial");
  assert.deepEqual(formatText(r), [
    "Package data changed, not decoded: package trailer (payload table and the payloads stored in this file) (4 bytes → 5 bytes)",
    "Partial comparison: data LoreHub does not decode changed in 1 place (see warnings)",
  ]);
  // Native data of an object likewise.
  const n = compare(pkg([{ path: MI, tail: [0, 0, 0, 0] }]), pkg([{ path: MI, tail: [0, 0, 0, 1] }]), verified);
  assert.equal(n.status, "partial");
  assert.deepEqual(formatText(n).slice(0, 1), ["Object MI_Rock: native data changed, not decoded (4 bytes → 4 bytes)"]);
});

test("generic: bytes differing only where nothing is compared read 'No semantic changes', never 'No changes'", () => {
  const a = pkg([{ path: MI, props: { A: 1 } }], { header: 32 });
  const b = pkg([{ path: MI, props: { A: 1 } }], { header: 40 });
  const r = compare(a, b, verified);
  // A verified class with every compared domain equal: ok, and the text says bytes differ.
  assert.equal(r.status, "ok");
  assert.equal(r.identical, false);
  assert.deepEqual(formatText(r), ["No semantic changes (bytes differ in data LoreHub does not compare)"]);
  const same = compare(a, a, verified);
  assert.deepEqual(formatText(same), ["No changes"]);
});

test("generic: ok needs a verified class, everything decoded and no opaque change", () => {
  const undecoded = { $unparsed: "StructProperty", bytes: 4, hash: "h1" };
  const a = pkg([{ path: MI, props: { A: 1, Raw: undecoded } }]);
  const b = pkg([{ path: MI, props: { A: 2, Raw: undecoded } }]);
  const r = compare(a, b, verified);
  // An undecoded value, even unchanged, means the properties were not all examined.
  assert.equal(r.status, "partial");
  assert.deepEqual(r.partialReasons, ["values in 1 object not decoded, compared as bytes"]);
  assert.deepEqual(r.warnings, ["before: MI_Rock: some properties not decoded (compared as bytes)", "after: MI_Rock: some properties not decoded (compared as bytes)"]);
});

test("generic: an object whose properties failed is compared as its bytes, and the result is partial", () => {
  const a = pkg([{ path: MI, props: { A: 1 } }, { path: `${MI}.Sub`, failed: true, script: 8 }]);
  const same = compare(a, a, verified);
  assert.equal(same.status, "partial");
  assert.deepEqual(same.changes, []);
  assert.equal(same.coverage!.before.failedObjects, 1);
  const b = pkg([{ path: MI, props: { A: 1 } }, { path: `${MI}.Sub`, failed: true, script: 9 }]);
  assert.deepEqual(formatText(compare(a, b, verified)), [
    "Object MI_Rock.Sub: changed, compared as bytes because its properties could not be decoded (12 bytes → 13 bytes)",
    "Partial comparison: 1 object not decoded, compared as bytes; data LoreHub does not decode changed in 1 place (see warnings)",
  ]);
});

test("generic: a large array is compared as a whole: one event with its lengths", () => {
  const keys = (n: number, last: number) => Array.from({ length: n }, (_, i) => (i === n - 1 ? last : i));
  const a = pkg([{ path: MI, props: { Keys: keys(LARGE_ARRAY + 10, 0), Small: [1, 2] } }]);
  const b = pkg([{ path: MI, props: { Keys: keys(LARGE_ARRAY + 12, 1), Small: [1, 2] } }]);
  const r = compare(a, b, verified);
  assert.equal(r.status, "partial");
  assert.deepEqual(formatText(r), [
    `Object MI_Rock: Keys changed (${LARGE_ARRAY + 10} → ${LARGE_ARRAY + 12} elements; compared as a whole)`,
    "Partial comparison: 1 large array compared only as a whole changed (see warnings)",
  ]);
  assert.equal(r.coverage!.after.largeArrays, 1);
  // Unchanged large arrays are equal, so they leave a verified result ok.
  assert.equal(compare(a, a, verified).status, "ok");
  // Crossing the limit: the shorter side is summarized too, so no event carries a large value.
  const c = pkg([{ path: MI, props: { Keys: keys(LARGE_ARRAY, 0) } }]);
  const crossing = compare(c, b, verified).changes[0]!;
  assert.deepEqual(crossing.kind === "property" && crossing.before, { $array: LARGE_ARRAY });
});

test("generic (F091): undecoded values inside an unchanged large array still count: coverage, warning, partial even when verified", () => {
  const undecoded = (i: number) => ({ $unparsed: "StructProperty", bytes: 5, hash: `h${i}` });
  const big = Array.from({ length: LARGE_ARRAY + 1 }, (_, i) => (i % 2 ? { Key: i } as Value : { Key: i, Curve: undecoded(i) }));
  const a = pkg([{ path: MI, props: { Keys: big }, script: 2000 }]);
  const r = compare(a, a, verified);
  assert.equal(r.status, "partial", "a verified class is not ok while values inside a hashed array were never decoded");
  assert.deepEqual(r.partialReasons, ["values in 1 object not decoded, compared as bytes"]);
  assert.ok(r.warnings.some(w => /MI_Rock: some properties not decoded/.test(w)), r.warnings.join(" | "));
  const n = Math.ceil((LARGE_ARRAY + 1) / 2);
  assert.equal(r.coverage!.before.undecodedProperties, 5 * n);
  assert.equal(r.coverage!.before.largeArrays, 1);
  const kept = buildSnapshot(a).generic!.objects[0]!.props!.Keys;
  assert.deepEqual(kept && typeof kept === "object" && !Array.isArray(kept) && kept.undecoded, n, "the collapsed array records its undecoded values");
});

test("generic: malformed byte ranges are an error, never guessed", () => {
  const good = pkg([{ path: MI, props: { A: 1 } }, { path: `${MI}.Sub`, props: { B: 1 } }]);
  const broken = (edit: (p: Package) => void, message: RegExp) => {
    const p = pkg([{ path: MI, props: { A: 1 } }, { path: `${MI}.Sub`, props: { B: 1 } }]);
    edit(p);
    assert.match(packageLayout(p).problems.join(), message);
    const r = compare(good, p, verified);
    assert.equal(r.status, "error");
    assert.match(r.error!, /^after: package byte layout is not valid/);
    assert.deepEqual(formatText(r), [`Error: ${r.error}`]);
  };
  broken(p => { p.objects[1]!.range.end = p.bytes.byteLength + 1; }, /export 2 has a byte range outside the file/);
  broken(p => { p.objects[1]!.range.scriptEnd = p.objects[1]!.range.end + 1; }, /export 2 has property offsets outside its byte range/);
  broken(p => { p.objects[1]!.range.start -= 2; }, /two exports overlap/);
  broken(p => { p.objects[0]!.range.start = 0; }, /an export starts inside the package header/);
  // F090: the header ends at the summary's TotalHeaderSize, not where the export table starts.
  broken(p => { p.offsets.totalHeaderSize = p.objects[0]!.range.start + 1; }, /an export starts inside the package header/);
  broken(p => { p.offsets.totalHeaderSize = p.offsets.exportOffset - 1; }, /the package header size is not valid/);
  broken(p => { p.offsets.totalHeaderSize = p.bytes.byteLength + 1; }, /the package header size is not valid/);
  broken(p => { p.offsets.totalHeaderSize = -1; }, /the package header size is not valid/);
});

test("generic (F090): a property reader that stopped outside its range makes that object bytes-only, never negative coverage", () => {
  const p = pkg([{ path: MI, props: { A: 1 } }, { path: `${MI}.Sub`, props: { B: 1 } }]);
  const o = p.objects[1]!;
  o.propsEnd = o.range.scriptEnd + 3; // read into the native tail
  const snap = buildSnapshot(p).generic!;
  const sub = snap.objects.find(x => x.path === `${MI}.Sub`)!;
  assert.equal(sub.error, "the properties were read past their byte range");
  assert.equal(sub.props, undefined);
  const c = snap.coverage;
  for (const v of [c.header, c.properties, c.undecodedProperties, c.native, c.afterExports, c.trailer, c.gaps]) assert.ok(v >= 0);
  assert.equal(c.header + c.properties + c.undecodedProperties + c.native + c.afterExports + c.trailer + c.gaps, c.bytes);
  assert.equal(c.failedObjects, 1);
  o.propsEnd = o.range.scriptStart - 1; // before its own properties
  assert.equal(buildSnapshot(p).generic!.objects.find(x => x.path === `${MI}.Sub`)!.error, "the properties were read past their byte range");
});

test("generic: bytes between exports belong to nothing: kept as a hash and partial", () => {
  const a = pkg([{ path: MI }, { path: `${MI}.Sub` }], { gapAfterFirst: [9, 9] });
  const r = compare(a, a, verified);
  assert.equal(r.status, "partial");
  assert.equal(r.coverage!.before.gaps, 2);
  assert.deepEqual(r.partialReasons, ["bytes outside every export, compared as a hash"]);
});

test("generic: coverage accounts for every byte exactly once", () => {
  const undecoded = { $unparsed: "StructProperty", bytes: 3, hash: "h" };
  const p = pkg([
    { path: MI, props: { A: 1, U: undecoded }, head: [1, 2], tail: [3, 4, 5] },
    { path: `${MI}.Sub`, failed: true, head: [6], script: 10 },
  ], { gapAfterFirst: [0] });
  const c = compare(p, p).coverage!.before;
  assert.deepEqual(
    { header: c.header, properties: c.properties, undecoded: c.undecodedProperties, native: c.native, gaps: c.gaps, after: c.afterExports, trailer: c.trailer },
    { header: 32, properties: 5, undecoded: 3 + 10, native: 2 + 3 + 1 + 4, gaps: 1, after: 4, trailer: 6 },
  );
  assert.equal(c.header + c.properties + c.undecodedProperties + c.native + c.afterExports + c.trailer + c.gaps, c.bytes);
});

test("generic: a changed asset class is said alone, and the contents are not claimed compared", () => {
  const a = pkg([{ path: MI }]);
  const b = pkg([{ path: MI, className: "Texture2D" }]);
  const r = compare(a, b, verified);
  assert.equal(r.status, "partial");
  assert.deepEqual(formatText(r), [
    "Asset class changed: MaterialInstanceConstant → Texture2D",
    "Partial comparison: asset class changed: contents not compared (see warnings)",
  ]);
});

test("generic: material instance parameters are matched by parameter name, not position; unkeyable lists by index", () => {
  const param = (name: string, value: number, association = "GlobalParameter") =>
    ({ ParameterInfo: { Name: name, Association: association, Index: -1 }, ParameterValue: value });
  const a = pkg([{ path: MI, props: { ScalarParameterValues: [param("Roughness", 0.1), param("Metallic", 0)] } }]);
  // Reordered, one value changed, one parameter added.
  const b = pkg([{ path: MI, props: { ScalarParameterValues: [param("Metallic", 0), param("Tint", 1), param("Roughness", 0.5)] } }]);
  assert.deepEqual(texts(compare(a, b, verified)), [
    "Object MI_Rock: ScalarParameterValues[Roughness].ParameterValue 0.1 → 0.5",
    'Object MI_Rock: ScalarParameterValues[Tint] added: {"ParameterInfo":{"Name":"Tint","Association":"GlobalParameter","Index":-1},"ParameterValue":1}',
  ]);
  // A repeated key: compared by index, nothing guessed.
  const dup = pkg([{ path: MI, props: { ScalarParameterValues: [param("Roughness", 0.1), param("Roughness", 0.2)] } }]);
  assert.deepEqual(texts(compare(a, dup, verified)), [
    "Object MI_Rock: ScalarParameterValues[1].ParameterInfo.Name Metallic → Roughness",
    "Object MI_Rock: ScalarParameterValues[1].ParameterValue 0 → 0.2",
  ]);
  // The key is declared for material instances only.
  const other = (v: number) => pkg([{ path: MI, className: "Foo", props: { ScalarParameterValues: [param("Roughness", v)] } }]);
  assert.deepEqual(texts(compare(other(0.1), other(0.2), verified)), ["Object MI_Rock: ScalarParameterValues[0].ParameterValue 0.1 → 0.2"]);
});

test("generic: a result is bounded: at most MAX_GENERIC_EVENTS events, package data kept, the rest counted and partial", () => {
  const many = (v: number) => Object.fromEntries(Array.from({ length: MAX_GENERIC_EVENTS + 50 }, (_, i) => [`P${String(i).padStart(4, "0")}`, v]));
  const a = pkg([{ path: MI, props: many(1) }], { trailer: [1] });
  const b = pkg([{ path: MI, props: many(2) }], { trailer: [2] });
  const r = compare(a, b, verified);
  assert.equal(r.changes.length, MAX_GENERIC_EVENTS);
  assert.equal(r.omittedChanges, 51);
  assert.ok(r.changes.some(c => c.kind === "package"));
  assert.equal(r.status, "partial");
  assert.deepEqual(r.omittedByKind, [{ op: "changed", kind: "property", count: 51 }]);
  assert.ok(r.partialReasons!.includes(`${MAX_GENERIC_EVENTS + 51} changes found, ${MAX_GENERIC_EVENTS} listed, edits to existing objects first; not listed: 51 edits`));
});

test("generic: over the limit, edits to existing objects are kept before whole objects, and what is left out is typed (issue #74)", () => {
  // A level: the added and removed objects are found first, and there are more of them than the limit.
  const level = (side: "a" | "b") => pkg([
    { path: "Map", className: "World" }, { path: "Map.Level", className: "Level" },
    { path: "Map.Level.Sun", className: "Light", props: { Intensity: side === "a" ? 6 : 4 } },
    ...Array.from({ length: 700 }, (_, i) => [
      // Components first, as an export table may have them.
      { path: `Map.Level.${side}${i}.Mesh`, className: i < 20 ? `Rare${i}` : "Mesh" }, { path: `Map.Level.${side}${i}`, className: "Actor" },
    ]).flat(),
    { path: "Map.Level.Player", className: "Player", props: { Scale: side === "a" ? 1 : 0.5 }, tail: side === "a" ? [1] : [2] },
  ], { trailer: [side === "a" ? 1 : 2] });
  const r = compare(level("a"), level("b"));
  const found = 4 * 700 + 4;
  assert.deepEqual([r.changes.length, r.omittedChanges], [MAX_GENERIC_EVENTS, found - MAX_GENERIC_EVENTS], "the limit and the total stay");
  assert.deepEqual(texts(r).slice(0, 4), [
    "Object Map.Level.Sun: Intensity 6 → 4", "Object Map.Level.Player: Scale 1 → 0.5", "Object Map.Level.Player: native data changed, not decoded (1 bytes → 1 bytes)",
    "Object removed: Map.Level.a0 (Actor)",
  ], "edits first, and an actor before any component");
  assert.equal(r.changes.at(-1)!.kind, "package");
  const omitted = r.omittedByKind!;
  assert.equal(omitted.reduce((n, k) => n + k.count, 0), r.omittedChanges, "the counts add up");
  assert.deepEqual(omitted.slice(0, 3), [
    { op: "removed", kind: "object", class: "Mesh", count: 680 }, { op: "added", kind: "object", class: "Mesh", count: 680 }, { op: "added", kind: "object", class: "Actor", count: 404 },
  ]);
  // 43 kinds: the last ones are added up without their class.
  assert.equal(omitted.length, MAX_OMITTED_KINDS + 1);
  assert.deepEqual(omitted.at(-1), { op: "added", kind: "object", count: 3 });
  assert.ok(r.partialReasons!.includes(`${found} changes found, ${MAX_GENERIC_EVENTS} listed, edits to existing objects first; not listed: 1104 added objects, 700 removed objects`), r.partialReasons!.join("\n"));
});

test("generic: with more edits than the limit, every edited object keeps its first ones; under the limit nothing moves", () => {
  // One object with 1,500 edits before 200 objects with two each and undecoded data: a value, and the bytes after the properties.
  const level = (v: number, extra: number) => pkg([
    { path: "Map", className: "World", props: Object.fromEntries(Array.from({ length: extra }, (_, i) => [`P${String(i).padStart(4, "0")}`, v])) },
    ...Array.from({ length: 200 }, (_, i) => ({ path: `Map.O${i}`, className: "Actor", props: { A: v, B: v, Raw: { $unparsed: "StructProperty", bytes: 4, hash: `h${v}` } }, tail: [v] })),
  ], { trailer: [1] });
  const r = compare(level(1, 1500), level(2, 1500));
  const of = (name: string) => r.changes.filter(c => c.kind === "property" && c.owner!.name === name).length;
  assert.deepEqual([r.changes.length, of("Map"), of("Map.O0"), of("Map.O199")], [MAX_GENERIC_EVENTS, 600, 2, 2]);
  // An object's edits stay together, in the order found.
  assert.deepEqual(texts(r).slice(600, 603), ["Object Map.O0: A 1 → 2", "Object Map.O0: B 1 → 2", "Object Map.O1: A 1 → 2"]);
  assert.deepEqual(r.omittedByKind, [{ op: "changed", kind: "property", count: 1300 }]);

  // A class name is cut to the length the report store accepts.
  const many = (n: number) => pkg([{ path: "Map", className: "World" }, ...Array.from({ length: n }, (_, i) => ({ path: `Map.N${i}`, className: "L".repeat(300) }))]);
  assert.deepEqual(compare(many(0), many(1200)).omittedByKind, [{ op: "added", kind: "object", class: `${"L".repeat(199)}…`, count: 200 }]);

  const small = compare(pkg([{ path: MI }, { path: `${MI}.Old` }, { path: `${MI}.Kept`, props: { A: 1 } }]), pkg([{ path: MI }, { path: `${MI}.New` }, { path: `${MI}.Kept`, props: { A: 2 } }]));
  assert.deepEqual(texts(small).slice(0, 3), ["Object removed: MI_Rock.Old (MaterialInstanceConstant)", "Object added: MI_Rock.New (MaterialInstanceConstant)", "Object MI_Rock.Kept: A 1 → 2"]);
  assert.equal("omittedByKind" in small, false);
});

// ---------------------------------------------------------------- F090 on real bytes

/** A tagged-property list as UE 5.8 writes it: names are indices into NAMES. */
const NAMES = ["None", "Depth", "IntProperty", "Inner", "StructProperty", "Vector"];
const ctx: DecodeContext = { names: NAMES, fileVersionUE5: 1018, ref: () => "None", softPaths: [], textDevNotes: true };
function tagBytes(tags: { name: number; type: number[]; size: number; value: number[] }[], object = true): Uint8Array {
  const out: number[] = object ? [0] : []; // serialization-control preamble
  const i32 = (v: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, true); out.push(...b); };
  for (const t of tags) {
    i32(t.name); i32(0);
    // Type name tree: [name, paramCount] pairs, depth first.
    for (let i = 0; i < t.type.length; i += 2) { i32(t.type[i]!); i32(0); i32(t.type[i + 1]!); }
    i32(t.size); out.push(0); // flags
    out.push(...t.value);
  }
  i32(0); i32(0); // None
  return Uint8Array.from(out);
}
const int = (v: number) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];

test("generic (F090): the property decoder rejects negative sizes and values or lists that run past their range", () => {
  const good = tagBytes([{ name: 1, type: [2, 0], size: 4, value: int(5) }]);
  const c = new Cursor(good);
  assert.deepEqual(readTaggedProps(c, ctx, good.length, true), { Depth: 5 });
  assert.equal(c.pos, good.length, "consumed exactly the list");

  const negative = tagBytes([{ name: 1, type: [2, 0], size: -4, value: int(5) }]);
  assert.throws(() => readTaggedProps(new Cursor(negative), ctx, negative.length, true), /Depth: negative size -4/);
  const past = tagBytes([{ name: 1, type: [2, 0], size: 400, value: int(5) }]);
  assert.throws(() => readTaggedProps(new Cursor(past), ctx, past.length, true), /Depth: its value runs past the end/);
  // The None that ends the list lies past the bound the caller gave.
  assert.throws(() => readTaggedProps(new Cursor(good), ctx, good.length - 4, true), /runs past the end/);
});

const realSample = fileURLToPath(new URL("../../../samples/M_Exp-AddExpression-After.uasset", import.meta.url));
test("generic (F090): a real package whose property size lies is decoded no further than its range; coverage stays exact", { skip: !existsSync(realSample) && "local sample missing: M_Exp-AddExpression-After.uasset" }, () => {
  const bytes = new Uint8Array(readFileSync(realSample));
  const pkgOf = (b: Uint8Array) => loadPackage(b);
  const target = pkgOf(bytes).objects.find(o => o.range.scriptEnd > o.range.scriptStart && Object.keys(o.props).length > 0)!;
  // Find the first tag's size field with the real decoder's layout: preamble, FName, type name tree.
  const c = new Cursor(bytes, target.range.scriptStart);
  if (c.u8() & 0x02) c.u8();
  c.i32(); c.i32();
  const skipType = () => { c.i32(); c.i32(); const n = c.i32(); for (let i = 0; i < n; i++) skipType(); };
  skipType();
  const sizeAt = c.pos;
  for (const lie of [-8, target.range.end - target.range.start + 64]) {
    const bad = bytes.slice();
    new DataView(bad.buffer).setInt32(sizeAt, lie, true);
    const broken = pkgOf(bad).objects.find(o => o.path === target.path)!;
    assert.match(broken.error ?? "", lie < 0 ? /negative size/ : /runs past the end/);
    assert.equal(broken.propsEnd, undefined);
    const r = diffBytes(bytes, bad);
    assert.equal(r.status, "partial");
    assert.ok(r.changes.some(e => e.kind === "property" && e.name === "$object"), "the object is compared as its bytes");
    for (const cov of [r.coverage!.before, r.coverage!.after]) {
      for (const v of [cov.header, cov.properties, cov.undecodedProperties, cov.native, cov.afterExports, cov.trailer, cov.gaps]) assert.ok(v >= 0);
      assert.equal(cov.header + cov.properties + cov.undecodedProperties + cov.native + cov.afterExports + cov.trailer + cov.gaps, cov.bytes);
    }
    assert.equal(r.coverage!.after.failedObjects, r.coverage!.before.failedObjects + 1);
  }
});

// ---------------------------------------------------------------- processor version 7

test("v7 limitations: a typed code for each partial reason of the generic comparison, counted as the reason counts", () => {
  const codes = (r: ReturnType<typeof compare>) => [r.status, r.limitations];
  const a = pkg([{ path: MI, props: { A: 1 } }]), b = pkg([{ path: MI, props: { A: 2 } }]);
  assert.deepEqual(codes(compare(a, b, verified)), ["ok", undefined]);
  assert.deepEqual(codes(compare(a, b)), ["partial", [{ code: "unverified_class", count: 1 }]], "verification only");

  const undecoded = { $unparsed: "StructProperty", bytes: 4, hash: "h1" };
  assert.deepEqual(codes(compare(pkg([{ path: MI, props: { A: 1, Raw: undecoded } }]), pkg([{ path: MI, props: { A: 2, Raw: undecoded } }]), verified)),
    ["partial", [{ code: "undecoded_properties", count: 1 }]]);

  const failed = (script: number) => pkg([{ path: MI, props: { A: 1 } }, { path: `${MI}.Sub`, failed: true, script }]);
  assert.deepEqual(codes(compare(failed(8), failed(9), verified)),
    ["partial", [{ code: "failed_objects", count: 1 }, { code: "opaque_data_changed", count: 1 }]]);

  const dup = (v: number) => pkg([{ path: MI }, { path: `${MI}.Sub`, props: { X: v } }, { path: `${MI}.Sub`, props: { X: v + 1 } }]);
  assert.deepEqual(codes(compare(dup(1), dup(5), verified)), ["partial", [{ code: "duplicate_identity", count: 1 }]]);

  assert.deepEqual(codes(compare(pkg([{ path: MI }]), pkg([{ path: MI, className: "Texture2D" }]), verified)), ["partial", [{ code: "class_changed", count: 1 }]]);

  const gap = (v: number) => pkg([{ path: MI }, { path: `${MI}.Sub` }], { gapAfterFirst: [v, v] });
  assert.deepEqual(codes(compare(gap(1), gap(1), verified))[1], [{ code: "unclaimed_bytes", count: 2 }], "bytes outside every export, on both sides");

  const many = (v: number) => Object.fromEntries(Array.from({ length: MAX_GENERIC_EVENTS + 50 }, (_, i) => [`P${String(i).padStart(4, "0")}`, v]));
  const cut = compare(pkg([{ path: MI, props: many(1) }], { trailer: [1] }), pkg([{ path: MI, props: many(2) }], { trailer: [2] }), verified);
  assert.deepEqual(cut.limitations, [{ code: "changes_truncated", count: 51 }, { code: "opaque_data_changed", count: 1 }]);

  const large = (v: number) => pkg([{ path: MI, props: { Big: Array.from({ length: LARGE_ARRAY + 1 }, () => v) } }]);
  assert.deepEqual(compare(large(1), large(2), verified).limitations, [{ code: "compared_as_whole", count: 1 }]);
});

test("v7 records: an export's outer chain by object path, its property as the field, exact decoded values", () => {
  const a = pkg([{ path: MI }, { path: `${MI}.Sub`, props: { Depth: 3, Name: "x" } }]);
  const b = pkg([{ path: MI }, { path: `${MI}.Sub`, props: { Name: "y" } }]);
  const r = compare(a, b, verified);
  const records = r.changes.map(eventRecord);
  const section = [{ label: "MI_Rock", id: "object:MI_Rock" }, { label: "Sub", id: "object:MI_Rock.Sub" }];
  assert.deepEqual(records, [
    { op: "changed", kind: "property", section, field: ["Depth"], before: { type: "int", text: "3", exact: true } },
    { op: "changed", kind: "property", section, field: ["Name"], before: { type: "string", text: "x", exact: true }, after: { type: "string", text: "y", exact: true } },
  ], "a value no longer saved has no after value");
  const added = compare(pkg([{ path: MI }]), pkg([{ path: MI }, { path: `${MI}.New`, className: "Foo" }]), verified);
  assert.deepEqual(added.changes.map(eventRecord), [{ op: "added", kind: "object", section: [{ label: "MI_Rock", id: "object:MI_Rock" }, { label: "New", id: "object:MI_Rock.New" }] }]);
});
