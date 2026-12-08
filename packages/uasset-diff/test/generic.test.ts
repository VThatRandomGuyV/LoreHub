/**
 * Generic comparison (Track U): synthetic packages, so these run without local samples.
 * A package here is built from its objects' decoded properties plus real bytes for every
 * region, so the layout check and the hashes run on actual byte ranges.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { compareSnapshots, formatText, type DiffOptions } from "../src/files.ts";
import { buildSnapshot } from "../src/snapshot.ts";
import { LARGE_ARRAY, MAX_GENERIC_EVENTS } from "../src/generic.ts";
import { packageLayout } from "../src/uasset/layout.ts";
import type { Package, UObject } from "../src/uasset/package.ts";
import type { Props } from "../src/uasset/props.ts";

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
    offsets: { exportOffset: 16, bulkDataStartOffset: toc - 4, payloadTocOffset: toc },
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
  assert.ok(r.partialReasons!.includes(`${MAX_GENERIC_EVENTS + 51} changes found, only the first ${MAX_GENERIC_EVENTS} listed`));
});
