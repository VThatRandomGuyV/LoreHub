// G1.5 PR 1 (docs/design/replay-findings-bulk-plan.md, section 8): D1, a quoted value whose
// closing quote is at column 0, and D2, nested sequences. Expected values are independent of
// the reader: D1 strings are libyaml's (PyYAML CSafeLoader 6.0.3, scripts/g15/d1-libyaml-oracle.py,
// same inputs), D2 values are written by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { diffBytes, formatText, readUnityText, type Mapping, type Node, type UnityDiffResult } from "../src/index.ts";

const HEAD = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";
const enc = (s: string) => new TextEncoder().encode(s);
const doc = (body: string, id = 1) => `--- !u!114 &${id}\nMonoBehaviour:\n${body}`;

/** A node as plain data (scalars as their decoded text), for comparing with libyaml's output. */
function plain(n: Node): unknown {
  switch (n.k) {
    case "s": return n.text;
    case "r": return { fileID: n.fileID, ...(n.guid !== undefined && { guid: n.guid, type: n.type }) };
    case "q": return n.items.map(plain);
    case "m": return Object.fromEntries(n.keys.map((k, i) => [k, plain(n.values[i])]));
  }
}
const bodies = (text: string) => readUnityText(text).docs.map(d => plain(d.body as Mapping));

// ---- D1 -----------------------------------------------------------------------------------------

/** Input body and libyaml's value for it (numbers as text: the reader never converts). */
const D1_CASES: [string, string, unknown[]][] = [
  ["single quote, one blank line", doc("  m_text: 'Line one\n\n'\n  next: 1\n"), [{ m_text: "Line one\n", next: "1" }]],
  ["double quote, one blank line", doc("  m_text: \"Line one\n\n\"\n  next: 1\n"), [{ m_text: "Line one\n", next: "1" }]],
  ["several blank lines", doc("  m_text: 'Line one\n\n\n\n'\n  next: 1\n"), [{ m_text: "Line one\n\n\n", next: "1" }]],
  ["no blank line (folded to a space)", doc("  m_text: 'Line one\n'\n  next: 1\n"), [{ m_text: "Line one ", next: "1" }]],
  ["two lines, then a line break", doc("  m_text: 'Line one\n\n    Line two\n\n'\n  next: 1\n"), [{ m_text: "Line one\nLine two\n", next: "1" }]],
  ["an escaped quote inside", doc("  m_text: 'It''s\n\n'\n  next: 1\n"), [{ m_text: "It's\n", next: "1" }]],
  ["a double-quoted escape", doc("  m_text: \"Tab\\there\n\n\"\n  next: 1\n"), [{ m_text: "Tab\there\n", next: "1" }]],
  ["the next document straight after", doc("  m_text: 'Line one\n\n'\n") + doc("  m_Name: B\n", 2), [{ m_text: "Line one\n" }, { m_Name: "B" }]],
  ["a sequence item", doc("  list:\n  - 'Line one\n\n'\n  - y\n"), [{ list: ["Line one\n", "y"] }]],
  ["in a flow mapping, before its terminator", doc("  m: {a: 'Line one\n\n', b: 1}\n"), [{ m: { a: "Line one\n", b: "1" } }]],
  ["spaces after the closing quote", doc("  m_text: 'Line one\n\n'   \n  next: 1\n"), [{ m_text: "Line one\n", next: "1" }]],
];

test("D1: a closing quote at column 0 ends the value; the decoded strings equal libyaml's (LF and CRLF)", () => {
  for (const [name, body, expected] of D1_CASES) {
    assert.deepEqual(bodies(HEAD + body), expected, name);
    assert.deepEqual(bodies((HEAD + body).replace(/\n/g, "\r\n")), expected, `${name} (CRLF)`);
  }
});

test("D1: anything else under the key's indentation still fails", () => {
  const fails = (body: string, label: string) => {
    const r = diffBytes(enc(HEAD + doc("  m_Name: A\n")), enc(HEAD + doc(body)));
    assert.equal(r.status, "error", label);
    assert.match(r.reason!, /unterminated quoted value/, label);
  };
  fails("  m_text: 'Line one\n\n''tail'\n", "an escaped '' at column 0");
  fails("  m_text: 'Line one\nnot indented'\n", "under-indented text");
  fails("  m_text: 'Line one\n\n' tail\n", "text after the closing quote");
  fails("  m_text: 'Line one\n\n\"\n", "the other kind of quote");
  fails("  m_text: \"Line one\n\n'\n", "the other kind of quote (double)");
  fails("  m_text: 'Line one\n\n',\n", "a flow terminator outside a flow collection");
  fails("  m_text: 'Line one\n\n--- !u!114 &2\n", "a document header");
});

test("D1: a TextMeshPro-shaped value compares by its decoded text", () => {
  const scene = (text: string) => enc(HEAD + doc(`  m_Name: Label\n  m_text: '${text}'\n  m_fontSize: 36\n`));
  const r = diffBytes(scene("Press start\n\n"), scene("Press any key\n\n"));
  assert.equal(r.status, "ok");
  assert.deepEqual(formatText(r), ['MonoBehaviour Label: m_text "Press start\\n" → "Press any key\\n"']);
});

// ---- D2 -----------------------------------------------------------------------------------------

/** A PolygonCollider2D with the given paths (each a list of [x, y]), written as Unity writes them. */
function collider(paths: [number, number][][], extra = ""): Uint8Array {
  const lines = paths.map(p => p.map(([x, y], i) => `    ${i === 0 ? "- - " : "  - "}{x: ${x}, y: ${y}}\n`).join(""));
  const value = paths.length ? `\n${lines.join("")}` : " []\n";
  return enc(`${HEAD}--- !u!60 &1\nPolygonCollider2D:\n  m_Enabled: 1\n${extra}  m_Points:\n    m_Paths:${value}`);
}
const lines = (r: UnityDiffResult) => formatText(r);
const SQUARE: [number, number][] = [[0, 0], [1, 0], [1, 1], [0, 1]];
const TRI: [number, number][] = [[5, 5], [6, 5], [5, 6]];

test("D2: the compact and the indented forms read as the same nested sequence, order and values kept", () => {
  const compact = readUnityText(`${HEAD}--- !u!60 &1\nPolygonCollider2D:\n  m_Paths:\n  - - {x: 0, y: 0}\n    - {x: 1, y: 0}\n  - - {x: 2, y: 2}\n`);
  const indented = readUnityText(`${HEAD}--- !u!60 &1\nPolygonCollider2D:\n  m_Paths:\n  -\n    - {x: 0, y: 0}\n    - {x: 1, y: 0}\n  -\n    - {x: 2, y: 2}\n`);
  const expected = { m_Paths: [[{ x: "0", y: "0" }, { x: "1", y: "0" }], [{ x: "2", y: "2" }]] };
  assert.deepEqual(plain(compact.docs[0].body), expected);
  assert.deepEqual(plain(indented.docs[0].body), expected);
  // Three levels, scalars and mappings as elements, and the next key after the sequence.
  const deep = readUnityText(`${HEAD}--- !u!114 &1\nMonoBehaviour:\n  v:\n  - - - 1\n      - 2\n    - - a: 1\n        b: 2\n  w: 3\n`);
  assert.deepEqual(plain(deep.docs[0].body), { v: [[["1", "2"], [{ a: "1", b: "2" }]]], w: "3" });
});

test("D2: a moved point, an added and a removed point give exact values", () => {
  const moved = diffBytes(collider([SQUARE, TRI]), collider([[[0, 0], [2, 0], [1, 1], [0, 1]], TRI]));
  assert.equal(moved.status, "ok");
  assert.deepEqual(lines(moved), ["PolygonCollider2D: m_Points.m_Paths[0][1] {x: 1, y: 0} → {x: 2, y: 0}"]);
  assert.deepEqual(moved.changes.map(c => [c.op, c.field, c.before, c.after]), [["changed", "m_Points.m_Paths[0][1]", "{x: 1, y: 0}", "{x: 2, y: 0}"]]);

  const added = diffBytes(collider([SQUARE]), collider([[...SQUARE, [0, 2]]]));
  assert.deepEqual(lines(added), [
    "PolygonCollider2D: m_Points.m_Paths[0] 4 entries → 5 entries",
    "PolygonCollider2D: m_Points.m_Paths[0][4] added {x: 0, y: 2}",
  ]);
  const removed = diffBytes(collider([SQUARE]), collider([SQUARE.slice(0, 3)]));
  assert.deepEqual(lines(removed), [
    "PolygonCollider2D: m_Points.m_Paths[0] 4 entries → 3 entries",
    "PolygonCollider2D: m_Points.m_Paths[0][3] removed (was {x: 0, y: 1})",
  ]);
});

test("D2: a path added or removed, and paths reordered, compared by position", () => {
  assert.deepEqual(lines(diffBytes(collider([SQUARE]), collider([SQUARE, TRI]))), [
    "PolygonCollider2D: m_Points.m_Paths 1 entry → 2 entries",
    "PolygonCollider2D: m_Points.m_Paths[1] added 3 entries [{x: 5, y: 5}, {x: 6, y: 5}, {x: 5, y: 6}]",
  ]);
  assert.deepEqual(lines(diffBytes(collider([SQUARE, TRI]), collider([TRI]))), [
    "PolygonCollider2D: m_Points.m_Paths 2 entries → 1 entry",
    "PolygonCollider2D: m_Points.m_Paths[0] 4 entries → 3 entries",
    "PolygonCollider2D: m_Points.m_Paths[0][0] {x: 0, y: 0} → {x: 5, y: 5}",
    "PolygonCollider2D: m_Points.m_Paths[0][1] {x: 1, y: 0} → {x: 6, y: 5}",
    "PolygonCollider2D: m_Points.m_Paths[0][2] {x: 1, y: 1} → {x: 5, y: 6}",
    "PolygonCollider2D: m_Points.m_Paths[0][3] removed (was {x: 0, y: 1})",
    "PolygonCollider2D: m_Points.m_Paths[1] removed (was 3 entries [{x: 5, y: 5}, {x: 6, y: 5}, {x: 5, y: 6}])",
  ]);
  // Reordered paths: position 0 now holds the triangle, position 1 the square. Positional, so
  // stated as changed elements of both paths; no move is inferred.
  assert.deepEqual(lines(diffBytes(collider([SQUARE, TRI]), collider([TRI, SQUARE]))), [
    "PolygonCollider2D: m_Points.m_Paths[0] 4 entries → 3 entries",
    "PolygonCollider2D: m_Points.m_Paths[0][0] {x: 0, y: 0} → {x: 5, y: 5}",
    "PolygonCollider2D: m_Points.m_Paths[0][1] {x: 1, y: 0} → {x: 6, y: 5}",
    "PolygonCollider2D: m_Points.m_Paths[0][2] {x: 1, y: 1} → {x: 5, y: 6}",
    "PolygonCollider2D: m_Points.m_Paths[0][3] removed (was {x: 0, y: 1})",
    "PolygonCollider2D: m_Points.m_Paths[1] 3 entries → 4 entries",
    "PolygonCollider2D: m_Points.m_Paths[1][0] {x: 5, y: 5} → {x: 0, y: 0}",
    "PolygonCollider2D: m_Points.m_Paths[1][1] {x: 6, y: 5} → {x: 1, y: 0}",
    "PolygonCollider2D: m_Points.m_Paths[1][2] {x: 5, y: 6} → {x: 1, y: 1}",
    "PolygonCollider2D: m_Points.m_Paths[1][3] added {x: 0, y: 1}",
  ]);
  // From no paths (Unity writes `[]`) to one.
  assert.deepEqual(lines(diffBytes(collider([]), collider([TRI]))), [
    "PolygonCollider2D: m_Points.m_Paths 0 entries → 1 entry",
    "PolygonCollider2D: m_Points.m_Paths[0] added 3 entries [{x: 5, y: 5}, {x: 6, y: 5}, {x: 5, y: 6}]",
  ]);
});

test("D2: identical paths give no change when something else changed", () => {
  const r = diffBytes(collider([SQUARE, TRI]), collider([SQUARE, TRI], "  m_IsTrigger: 1\n"));
  assert.equal(r.status, "ok");
  assert.deepEqual(lines(r), ["PolygonCollider2D: m_IsTrigger (not stored) → 1"]);
});

test("D2: rows past 50 are counted in one line", () => {
  const many = (dx: number) => [Array.from({ length: 60 }, (_, i) => [i + dx, 0] as [number, number])];
  const r = diffBytes(collider(many(0)), collider(many(1)));
  assert.equal(r.status, "ok");
  assert.equal(r.changes.length, 51);
  assert.equal(lines(r)[49], "PolygonCollider2D: m_Points.m_Paths[0][49] {x: 49, y: 0} → {x: 50, y: 0}");
  assert.equal(lines(r)[50], "PolygonCollider2D: m_Points.m_Paths: 10 more element changes not listed (50 of 60 listed)");
});

test("F166: under the per-file change limit, the rows listed, the count line and omittedChanges agree", () => {
  const many = (n: number, dx: number) => [Array.from({ length: n }, (_, i) => [i + dx, 0] as [number, number])];
  const at = (i: number) => `PolygonCollider2D: m_Points.m_Paths[0][${i}] {x: ${i}, y: 0} → {x: ${i + 1}, y: 0}`;
  // 60 changed points, room for 10 changes: 9 rows and the count line; the other 41 of the 50
  // rows the field would list are counted as omitted (the 10 past the field's own cap are not).
  const r = diffBytes(collider(many(60, 0)), collider(many(60, 1)), { maxChanges: 10 });
  assert.equal(r.status, "partial");
  assert.deepEqual(lines(r).slice(0, 10), [...Array.from({ length: 9 }, (_, i) => at(i)), "PolygonCollider2D: m_Points.m_Paths: 51 more element changes not listed (9 of 60 listed)"]);
  assert.equal(r.changes.length, 10);
  assert.equal(r.omittedChanges, 41);
  assert.deepEqual(r.partialReasons, ["41 more changes were found than are kept (limit 10)"]);
  // Under the field's cap but over the room left: 5 changed points, room for 3.
  const few = diffBytes(collider(many(5, 0)), collider(many(5, 1)), { maxChanges: 3 });
  assert.deepEqual(lines(few).slice(0, 3), [at(0), at(1), "PolygonCollider2D: m_Points.m_Paths: 3 more element changes not listed (2 of 5 listed)"]);
  assert.equal(few.omittedChanges, 3);
  // Exactly enough room: every row, no count line, nothing omitted.
  const exact = diffBytes(collider(many(5, 0)), collider(many(5, 1)), { maxChanges: 5 });
  assert.deepEqual([exact.status, exact.changes.length, exact.omittedChanges ?? 0], ["ok", 5, 0]);
  // No room left: an earlier change takes the only place, so the field's 50 rows and its count
  // line (51 lines, as with no limit) are all omitted.
  const full = diffBytes(collider(many(60, 0)), collider(many(60, 1), "  m_IsTrigger: 1\n"), { maxChanges: 1 });
  assert.equal(full.changes.length, 1);
  assert.equal(full.changes[0].field, "m_IsTrigger");
  assert.equal(full.omittedChanges, 51);
  assert.deepEqual(full.partialReasons, ["51 more changes were found than are kept (limit 1)"]);
  // With no room left, a field is omitted with as many lines as it has without the limit: one
  // per changed point, plus the count line only past the field's own cap of 50.
  for (const [n, omitted] of [[1, 1], [5, 5], [50, 50], [51, 51], [60, 51]]) {
    const r = diffBytes(collider(many(n, 0)), collider(many(n, 1), "  m_IsTrigger: 1\n"), { maxChanges: 1 });
    assert.deepEqual([r.changes.length, r.changes[0].field, r.omittedChanges], [1, "m_IsTrigger", omitted], `${n} changed points`);
    const unlimited = diffBytes(collider(many(n, 0)), collider(many(n, 1)));
    assert.equal(unlimited.changes.length, omitted, `${n} changed points, no limit`);
  }
});

test("F167: nested sequences version 5 could read (flow, indented) are compared whole, exactly as version 5 did", () => {
  // Expected lines: the output of processor version 5 (main 567f36e) for the same inputs.
  const probe = (body: string) => enc(`${HEAD}--- !u!114 &1\nMonoBehaviour:\n  m_Name: Probe\n${body}`);
  const deep = (v: number) => `  v:\n${Array.from({ length: 10 }, (_, i) => `${"  ".repeat(i + 1)}-\n`).join("")}${"  ".repeat(11)}- ${v}\n`;
  const cases: [string, string, string][] = [
    ["  v: [[1, 2], [3]]\n", "  v: [[1, 2], [4], [5]]\n", "MonoBehaviour Probe: v [[1, 2], [3]] → [[1, 2], [4], [5]]"],
    ["  v: [[1, 2], [3]]\n", "  v: [1, [3]]\n", "MonoBehaviour Probe: v [[1, 2], [3]] → [1, [3]]"],
    ["  v:\n  -\n    - 1\n    - 2\n  -\n    - 3\n", "  v:\n  -\n    - 1\n    - 9\n", "MonoBehaviour Probe: v [[1, 2], [3]] → [[1, 9]]"],
    ["  v:\n  - [1, 2]\n  - [3]\n", "  v:\n  - [1, 2]\n  - [4]\n", "MonoBehaviour Probe: v [[1, 2], [3]] → [[1, 2], [4]]"],
    [deep(1), deep(2), "MonoBehaviour Probe: v [[[[[[[[[[[1]]]]]]]]]]] → [[[[[[[[[[[2]]]]]]]]]]]"],
  ];
  for (const [a, b, expected] of cases) {
    const r = diffBytes(probe(a), probe(b));
    assert.deepEqual([r.status, lines(r)], ["ok", [expected]], expected);
  }
  // The compact form, which version 5 refused (the whole file failed), is compared by position,
  // also when the other side is written another way.
  const mixed = diffBytes(probe("  v:\n  -\n    - 1\n    - 2\n"), probe("  v:\n  - - 1\n    - 3\n"));
  assert.deepEqual(lines(mixed), ["MonoBehaviour Probe: v[0][1] 2 → 3"]);
});

test("D2 fallback: nesting that differs, or over 10,000 elements, is withheld on both sides with its fixed reason", () => {
  const nesting = diffBytes(collider([SQUARE]), enc(`${HEAD}--- !u!60 &1\nPolygonCollider2D:\n  m_Enabled: 0\n  m_Points:\n    m_Paths:\n    - {x: 0, y: 0}\n`));
  assert.equal(nesting.status, "partial");
  assert.deepEqual(nesting.partialReasons, ["field not compared: PolygonCollider2D.m_Points.m_Paths (nesting differs)"]);
  assert.ok(nesting.warnings.includes("field not compared: PolygonCollider2D.m_Points.m_Paths (nesting differs)"));
  // The rest of the object is still compared; the field is not reported added, removed or empty.
  assert.deepEqual(lines(nesting), ["PolygonCollider2D: m_Enabled 1 → 0", "Partial comparison: field not compared: PolygonCollider2D.m_Points.m_Paths (nesting differs) (see warnings)"]);

  const big = (y: number) => collider([Array.from({ length: 10_001 }, (_, i) => [i, y] as [number, number])]);
  const over = diffBytes(big(0), big(1));
  assert.equal(over.status, "partial");
  assert.deepEqual(over.partialReasons, ["field not compared: PolygonCollider2D.m_Points.m_Paths (over 10000 elements)"]);
  assert.deepEqual(lines(over)[0], "No semantic changes in what was compared (the comparison is partial)");
  // Exactly 10,000 is compared.
  const limit = (y: number) => collider([Array.from({ length: 10_000 }, (_, i) => [i, i === 0 ? y : 0] as [number, number])]);
  assert.deepEqual(lines(diffBytes(limit(0), limit(1))), ["PolygonCollider2D: m_Points.m_Paths[0][0] {x: 0, y: 0} → {x: 0, y: 1}"]);
});

test("D2: deeper than 8 compact nested sequences, or malformed nesting, fails the file as before", () => {
  const deep = (levels: number) => enc(`${HEAD}--- !u!114 &1\nMonoBehaviour:\n  v:\n  ${"- ".repeat(levels)}1\n`);
  assert.deepEqual(plain(readUnityText(new TextDecoder().decode(deep(8))).docs[0].body), { v: [[[[[[[["1"]]]]]]]] });
  const r = diffBytes(enc(HEAD + doc("  v: 0\n")), deep(9));
  assert.deepEqual([r.status, r.reason], ["error", "current version: line 6: sequences nested too deeply"]);
  // An item between the two levels' indentations.
  const bad = diffBytes(enc(HEAD + doc("  v: 0\n")), enc(HEAD + doc("  v:\n  - - 1\n   - 2\n")));
  assert.deepEqual([bad.status, bad.reason], ["error", "current version: line 7: unexpected indentation"]);
  const tabbed = diffBytes(enc(HEAD + doc("  v: 0\n")), enc(HEAD + doc("  v:\n  - -  1\n")));
  assert.equal(tabbed.status, "error");
});
