// The reader's safety contract (docs/design/unity-diff-research.md, 9.2; criterion 12): the input
// gate, aggregate limits, linear scanning, strict keys, headers and escapes, fixed messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Budget, DEFAULT_LIMITS, diffBytes, readUnityBytes, ReadError, type Scalar, type UnityDiffResult } from "../src/index.ts";

const HEAD = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";
const text = (s: string) => new TextEncoder().encode(s);
// The carrier object is a MonoBehaviour: a GameObject without its m_Component list is partial (F135).
const OK = text(HEAD + "--- !u!114 &1\nMonoBehaviour:\n  m_Name: A\n");
/** The current version's outcome against a valid previous version. */
const outcome = (after: Uint8Array): UnityDiffResult => diffBytes(OK, after);
const doc = (body: string) => text(`${HEAD}--- !u!114 &1\nMonoBehaviour:\n${body}`);
const bytes = (...parts: (string | number[])[]) => Buffer.concat(parts.map(p => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))));

function assertError(after: Uint8Array, reason: RegExp, label = String(reason)): UnityDiffResult {
  const r = outcome(after);
  assert.equal(r.status, "error", `${label}: ${r.reason}`);
  assert.match(r.reason!, reason, label);
  assert.deepEqual(r.changes, []);
  return r;
}

// ---- Input gate (9.2.1) -----------------------------------------------------------------------

test("size: over 64 MiB is an error before any decoding (the binary sniff and UTF-8 never run)", () => {
  const big = new Uint8Array(DEFAULT_LIMITS.maxFileBytes + 1); // all NUL: binary and not UTF-8 text
  const r = outcome(big);
  assert.deepEqual([r.status, r.reason], ["error", "current version: larger than the 64 MiB limit"]);
});

test("binary and non-Unity files are unsupported; a NUL after the first 8 KiB is an error", () => {
  assert.equal(outcome(bytes(HEAD, [0], "rest")).status, "unsupported");
  assert.equal(outcome(text("plain text\n")).status, "unsupported");
  assert.equal(outcome(text("%YAML 1.2\n%TAG !u! tag:unity3d.com,2011:\n")).status, "unsupported");
  assert.equal(outcome(text("%YAML 1.1\n%TAG !x! tag:example,2011:\n")).status, "unsupported");
  const late = bytes(HEAD, "--- !u!1 &1\nGameObject:\n  m_Name: ", "x".repeat(9000), [0], "\n");
  assertError(late, /NUL character/);
  // Unsupported in both versions, identical bytes.
  const same = diffBytes(bytes([0, 1, 2]), bytes([0, 1, 2]));
  assert.deepEqual([same.status, same.identical, same.reason], ["unsupported", true, "binary file (a NUL byte in the first 8 KiB)"]);
});

test("BOM, directives and line ends: one leading BOM and CRLF are read; a second BOM is not Unity text", () => {
  const bom = bytes([0xef, 0xbb, 0xbf], HEAD, "--- !u!114 &1\nMonoBehaviour:\n  m_Name: B\n");
  assert.deepEqual(outcome(bom).changes.map(c => c.text), ["MonoBehaviour B: m_Name A → B"]);
  const crlf = text(HEAD.replace(/\n/g, "\r\n") + "--- !u!114 &1\r\nMonoBehaviour:\r\n  m_Name: A\r\n");
  assert.deepEqual([outcome(crlf).status, outcome(crlf).changes], ["ok", []]);
  assert.equal(outcome(bytes([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf], HEAD)).status, "unsupported");
  assertError(text(HEAD + "--- !u!1 &1\rGameObject:\n"), /carriage return without a line feed/);
});

test("strict UTF-8 after the directives: overlong, surrogate-encoded and truncated sequences are errors", () => {
  for (const [name, seq] of [["overlong", [0xc0, 0xaf]], ["surrogate", [0xed, 0xa0, 0x80]], ["truncated", [0xe6, 0x97]]] as const) {
    assertError(bytes(HEAD, "--- !u!1 &1\nGameObject:\n  m_Name: ", [...seq], "\n"), /invalid UTF-8/, name);
  }
  // Valid UTF-8 text is read as is.
  const ok = outcome(text(HEAD + "--- !u!114 &1\nMonoBehaviour:\n  m_Name: " + String.fromCodePoint(0x65e5, 0x672c) + "\n"));
  assert.equal(ok.status, "ok");
});

test("status precedence: error > unsupported > partial > ok", () => {
  const binary = bytes([0, 1, 2]);
  const broken = text(HEAD + "--- !u!1 &01\nGameObject:\n");
  assert.equal(diffBytes(binary, broken).status, "error");
  assert.equal(diffBytes(broken, binary).status, "error");
  const legacy = text(HEAD + "--- !u!1001 &1\nPrefab:\n  m_ObjectHideFlags: 1\n");
  assert.equal(diffBytes(legacy, broken).status, "error");
  assert.equal(diffBytes(legacy, OK).status, "unsupported");
});

// ---- Aggregate bounds (9.2.2) -----------------------------------------------------------------

test("depth 65, 262,145 documents and 2,097,153 values are errors", () => {
  let nested = "  a:\n";
  for (let d = 2; d <= 64; d++) nested += `${"  ".repeat(d)}a:\n`;
  assert.equal(outcome(doc(nested + `${"  ".repeat(65)}a: 1\n`)).status, "error");
  assertError(doc(`  f: ${"[".repeat(65)}${"]".repeat(65)}\n`), /nested too deeply/, "flow depth");
  assert.equal(outcome(doc(`  f: ${"[".repeat(63)}${"]".repeat(63)}\n`)).status, "ok", "depth 64 is read");
  const docs = Array.from({ length: DEFAULT_LIMITS.maxDocuments + 1 }, (_, i) => `--- !u!1 &${i + 1}\nGameObject: {}\n`).join("");
  assertError(text(HEAD + docs), /too many documents/);
  const values = `  list:\n${"  - 0\n".repeat(DEFAULT_LIMITS.maxNodes)}`;
  assertError(doc(values), /too many values in the file/);
});

test("the two versions share one value budget", () => {
  const limits = { maxNodes: 1000, maxNodesTotal: 1500 };
  const half = doc(`  list:\n${"  - 0\n".repeat(800)}`);
  const other = doc(`  list:\n${"  - 1\n".repeat(800)}`);
  const r = diffBytes(half, other, { limits });
  assert.deepEqual([r.status, r.reason], ["error", "current version: line 703: too many values in the two versions together"]);
  const budget = new Budget({ ...DEFAULT_LIMITS, ...limits });
  readUnityBytes(half, budget);
  assert.throws(() => readUnityBytes(other, budget), ReadError);
});

test("scalars over 16 MiB are errors at the limit, as multi-line plain, single-quoted, double-quoted and flow", () => {
  const MiB = 1024 * 1024;
  const line = "x".repeat(MiB);
  const lines = (n: number) => Array.from({ length: n }, () => `    ${line}`).join("\n");
  assertError(doc(`  v: ${line}\n${lines(16)}\n`), /value too long/, "plain");
  assertError(doc(`  v: '${line}\n${lines(16)}'\n`), /value too long/, "single");
  assertError(doc(`  v: "${line}\n${lines(16)}"\n`), /value too long/, "double");
  assertError(doc(`  v: [${line}]\n`), /flow value too long/, "flow (its 64 KiB source bound comes first)");
  assertError(doc(`  v: ${"y".repeat(16 * MiB + 1)}\n`), /line too long/, "one line over 16 MiB");
});

test("linear time: a 100,000-line quoted scalar, an unterminated quote over 64 MiB of text, deep flow nesting", () => {
  const budgetMs = 5000;
  let started = performance.now();
  const many = Array.from({ length: 100_000 }, (_, i) => `    word${i}`).join("\n");
  assert.equal(outcome(doc(`  v: '${many}'\n`)).status, "ok");
  assert.equal(outcome(doc(`  v: "${many}"\n`)).status, "ok");
  assert.ok(performance.now() - started < budgetMs, `quoted: ${performance.now() - started} ms`);
  started = performance.now();
  const filler = `    ${"z".repeat(1000)}\n`;
  const unterminated = doc(`  v: '${filler.repeat(Math.floor((DEFAULT_LIMITS.maxFileBytes - 200) / filler.length))}`);
  assertError(unterminated, /unterminated quoted value|value too long/);
  assert.ok(performance.now() - started < budgetMs, `unterminated: ${performance.now() - started} ms`);
  started = performance.now();
  assertError(doc(`  f: ${"[".repeat(100_000)}\n`), /nested too deeply/);
  assert.ok(performance.now() - started < budgetMs);
});

test("flow collections: source and entry bounds, and strict flow keys", () => {
  assertError(doc(`  v: [${Array.from({ length: 1025 }, () => "0").join(", ")}]\n`), /too many entries in a flow collection/);
  assert.equal(outcome(doc(`  v: [${Array.from({ length: 1024 }, () => "0").join(", ")}]\n`)).status, "ok");
  for (const bad of ["{&a: 1}", "{*a: 1}", "{\"k\": 1}", "{'k': 1}", "{: 1}", "{a}", "{a:1}", "{a: 1,}", "{? a: 1}", "{a: 1 b: 2}", "{a: [1}", `{${"k".repeat(1025)}: 1}`, "{a: &x 1}", "{a: !t 1}"]) {
    assertError(doc(`  v: ${bad}\n`), /flow|key|value|syntax/, bad);
  }
});

// ---- Strict keys, headers, escapes and syntax (9.2.3) -----------------------------------------

test("keys: anchors, aliases, complex, quoted, empty and over-long keys are errors", () => {
  for (const bad of ["&a: 1", "*a: 1", "? x", "\"k\": v", "'k': v", ": v", `${"k".repeat(1025)}: v`, "- x: 1", "a : 1"]) {
    assertError(doc(`  ${bad}\n`), /key|sequence|syntax/, bad);
  }
  assert.equal(outcome(doc(`  ${"k".repeat(1024)}: v\n`)).status, "ok", "a 1,024-character key is read");
});

test("headers and type lines: non-canonical ids, stray text, missing type lines are errors", () => {
  for (const bad of ["--- !u!1 &01", "--- !u!1 &-0", "--- !u!1 &1 ", "--- !u!1 & 5", "--- !u!1 &1 hidden", "--- !u!01 &1", "--- !u!4294967296 &1", "--- !u!1 &9223372036854775808", "--- !u!1 &-9223372036854775809", "---", "--- !u!1"]) {
    assertError(text(`${HEAD}${bad}\nGameObject:\n  m_Name: A\n`), /header/, bad);
  }
  assert.equal(outcome(text(`${HEAD}--- !u!114 &-9223372036854775808\nMonoBehaviour:\n  m_Name: A\n`)).status, "ok", "int64 minimum");
  assertError(text(`${HEAD}--- !u!1 &1\n  m_Name: A\n`), /type line/);
  assertError(text(`${HEAD}--- !u!1 &1\nGame Object:\n`), /type line/);
  assertError(text(`${HEAD}junk\n--- !u!1 &1\nGameObject:\n`), /header/);
});

test("escapes: surrogates, code points above U+10FFFF, unknown and YAML 1.2-only escapes are errors", () => {
  for (const bad of ["\\uD800", "\\U00110000", "\\q", "\\/", "\\x4g", "\\uZZZZ"]) assertError(doc(`  v: "a${bad}b"\n`), /escape|code point/, bad);
  const ok = readUnityBytes(doc(`  v: "\\x41\\u00e9\\U0001F600\\t\\\\\\"\\0"\n`)).docs[0].body.values[0];
  assert.deepEqual(ok, { k: "s", text: "A" + String.fromCodePoint(0xe9, 0x1f600) + "\t\\\"\0", plain: false });
});

test("syntax Unity never writes is refused, not skipped: anchors, aliases, tags, block scalars, comments, tabs", () => {
  for (const bad of ["v: &a 1", "v: *a", "v: !tag x", "v: |", "v: >", "v: # comment", "v: %x", "v: @x", "v: a: b", "v: - x"]) {
    assertError(doc(`  ${bad}\n`), /syntax|value/, bad);
  }
  assertError(doc("\tv: 1\n"), /tab in indentation/);
  assertError(doc("  v: 1\n    w: 2\n"), /colon|indentation|syntax/);
});

test("plain scalars keep ` #` and fold continuation lines; quoted scalars fold and unescape", () => {
  const body = readUnityBytes(doc("  a: World Pass Contract #1\n  b: one\n    two\n\n    three\n  c: 'it''s\n    folded'\n  d: \"x\\\n    y\"\n  e: \n  f:\n  - \n  - z\n")).docs[0].body;
  const v = (k: string) => body.values[body.keys.indexOf(k)];
  assert.deepEqual([v("a"), v("b"), v("c"), v("d"), v("e")].map(n => n.k === "s" && n.text), ["World Pass Contract #1", "one two\nthree", "it's folded", "xy", ""]);
  const f = v("f");
  assert.deepEqual(f.k === "q" && f.items.map(i => i.k === "s" && i.text), ["", "z"]);
});

test("a repeated key keeps the first value, is counted, and is not compared", () => {
  const r = diffBytes(doc("  a: 1\n  a: 2\n  b: 1\n"), doc("  a: 3\n  a: 4\n  b: 2\n"));
  assert.equal(r.status, "partial");
  assert.deepEqual(r.changes.map(c => c.field), ["b"]);
  assert.match(r.partialReasons!.join(), /1 mapping has a repeated key/);
});

test("linear time: 200,000 distinct keys each repeated, in a mapping compared on both sides", () => {
  const keys = Array.from({ length: 200_000 }, (_, i) => `  k${i}: ${i}\n`).join("");
  const started = performance.now();
  const r = diffBytes(doc(keys + keys), doc(keys + keys + "  extra: 1\n"));
  assert.ok(performance.now() - started < 5000, `${performance.now() - started} ms`);
  assert.deepEqual([r.status, r.changes.map(c => c.field)], ["partial", ["extra"]]);
});

test("messages are fixed: no error echoes the input", () => {
  const M = "SECRETMARKER";
  const cases = [
    text(`${HEAD}--- !u!1 &${M}\nGameObject:\n`), text(`${HEAD}${M}\n`), text(`${HEAD}--- !u!1 &1\n${M} x:\n`),
    doc(`  &${M}: 1\n`), doc(`  v: !${M}\n`), doc(`  v: "\\q${M}"\n`), doc(`  v: '${M}\n`), doc(`  v: {${M}}\n`), doc(`  v: [${M}\n`),
    doc(`  ${M}: ${M}: x\n`), doc(`\t${M}: 1\n`), bytes(HEAD, `--- !u!1 &1\nGameObject:\n  m_Name: ${M}`, [0xff], "\n"),
    doc(`  ${M.repeat(100)}: 1\n`), text(`${HEAD}--- !u!1 &1\nGameObject:\n  m_Name: ${M}\r`),
  ];
  for (const c of cases) {
    const r = outcome(c);
    assert.equal(r.status, "error", r.reason);
    assert.ok(!r.reason!.includes(M), r.reason);
    assert.ok(r.reason!.length < 200, r.reason);
  }
});

test("hostile input never throws from diffBytes", () => {
  for (const c of [new Uint8Array(0), text(HEAD), text(HEAD + "--- !u!1 &1\n"), bytes(HEAD, [0xff]), text(HEAD + "--- !u!1 &1\nGameObject: {}\n")]) {
    assert.doesNotThrow(() => outcome(c));
  }
  assert.equal(outcome(text(HEAD)).status, "ok", "directives only: no documents");
});

// ---- PR #47 review: F133 bounded scalar accumulation, F137 limit enforcement -------------------

const valueOf = (b: Uint8Array, limits: Partial<typeof DEFAULT_LIMITS> = {}) => {
  const body = readUnityBytes(b, new Budget({ ...DEFAULT_LIMITS, ...limits })).docs[0].body;
  const v = body.values[body.keys.indexOf("v")];
  assert.equal(v.k, "s");
  return (v as Scalar).text;
};

test("F133: fragmented and escape-heavy multi-line scalars read exactly, up to the length limit and not past it", () => {
  const max = 20_000;
  const rows = (n: number, row: string) => Array.from({ length: n }, () => `    ${row}`).join("\n");
  // Plain and single-quoted: one-character lines fold into "x x x …" (2n − 1 characters).
  const n = max / 2;
  assert.equal(valueOf(doc(`  v: x\n${rows(n - 1, "x")}\n`), { maxScalarLength: max - 1 }), Array(n).fill("x").join(" "));
  assert.equal(valueOf(doc(`  v: 'x\n${rows(n - 1, "x")}'\n`), { maxScalarLength: max - 1 }), Array(n).fill("x").join(" "));
  assertErrorWith(doc(`  v: x\n${rows(n, "x")}\n`), { maxScalarLength: max - 1 }, /value too long/);
  assertErrorWith(doc(`  v: 'x\n${rows(n, "x")}'\n`), { maxScalarLength: max - 1 }, /value too long/);
  // Double-quoted escapes joined by escaped line breaks; blank lines fold to line feeds.
  const esc = Array.from({ length: 50 }, () => `    ${"\\t".repeat(100)}\\`).join("\n").trimStart();
  assert.equal(valueOf(doc(`  v: "${esc}\n    \\u4e00"\n`)), "\t".repeat(5000) + "\u4e00");
  assert.equal(valueOf(doc(`  v: "a\n\n\n    b\\\n\n    c"\n`)), "a\n\nb\nc");
  assertErrorWith(doc(`  v: "${esc}\n    x"\n`), { maxScalarLength: 5000 }, /value too long/);
  assert.equal(valueOf(doc(`  v: "${esc}\n    "\n`), { maxScalarLength: 5000 }), "\t".repeat(5000));
  // Many blank lines in a row: counted before they are added.
  assertErrorWith(doc(`  v: "a${"\n".repeat(200)}    b"\n`), { maxScalarLength: 100 }, /value too long/);
});

function assertErrorWith(after: Uint8Array, limits: Partial<typeof DEFAULT_LIMITS>, reason: RegExp): void {
  const r = diffBytes(OK, after, { limits });
  assert.equal(r.status, "error", `${reason}: ${r.status} ${r.reason}`);
  assert.match(r.reason!, reason);
}

test("F137: repeated keys count toward the flow entry limit", () => {
  const pairs = (n: number) => `{${Array.from({ length: n }, () => "a: 1").join(", ")}}`;
  assertError(doc(`  v: ${pairs(1025)}\n`), /too many entries in a flow collection/);
  assert.equal(outcome(doc(`  v: ${pairs(1024)}\n`)).status, "partial", "1,024 entries are read (a repeated key is partial)");
});

test("F137: physical lines inside multi-line quoted values are bounded, blank and closing lines included", () => {
  const limits = { maxLineLength: 100 };
  for (const q of ["'", '"']) {
    assertErrorWith(doc(`  v: ${q}a\n${" ".repeat(101)}\n    b${q}\n`), limits, /line too long/);
    assertErrorWith(doc(`  v: ${q}a\n${" ".repeat(150)}b${q}\n`), limits, /line too long/);
    assertErrorWith(doc(`  v: ${q}a\n    ${"b".repeat(97)}${q}\n`), limits, /line too long/);
    assertErrorWith(doc(`  v: ${q}a\n    b${q}${" ".repeat(100)}\n`), limits, /line too long/);
    assert.equal(diffBytes(OK, doc(`  v: ${q}a\n${" ".repeat(100)}\n    ${"b".repeat(95)}${q}\n`), { limits }).status, "ok", `${q}: lines of exactly 100 are read`);
  }
});
