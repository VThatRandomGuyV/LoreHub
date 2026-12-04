// The bounded text diff (src/lib/textdiff.ts; criterion 25 of docs/design/semantic-diff-integration.md).
// Pure functions: no DOM, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hasBidiControls } from "../src/lib/text.ts";
import { CHECK_EVERY, diffText, hunkEnd, splitTerminated, TEXT_DIFF_LIMITS, type DiffStage, type TextDiff, type TextDiffOptions } from "../src/lib/textdiff.ts";

const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s);
const BOM = new Uint8Array([0xef, 0xbb, 0xbf]);
const withBom = (s: string) => new Uint8Array([...BOM, ...bytes(s)]);
/** A clock that stands still, so that a slow machine can't abort a test that isn't about time. */
const still = { now: () => 0 };

type Shown = Extract<TextDiff, { kind: "diff" }>;
function shown(before: string | Uint8Array, after: string | Uint8Array, options: TextDiffOptions = {}): Shown {
  const d = diffText(typeof before === "string" ? bytes(before) : before, typeof after === "string" ? bytes(after) : after, { ...still, ...options });
  assert.equal(d.kind, "diff");
  return d as Shown;
}
const MARK = { context: " ", removed: "-", added: "+" } as const;
/** The rows as a unified diff would print them. */
const rows = (d: Shown) => d.hunks.flatMap(h => h.rows.flatMap(r => [`${MARK[r.type]}${r.text}`, ...(r.noNewline ? ["\\"] : [])]));
const summary = (d: Shown) => ({ bom: d.bom, eol: d.eol, finalNewline: d.finalNewline, textChanged: d.textChanged, added: d.addedLines, removed: d.removedLines });
const numbered = (n: number, prefix = "line") => Array.from({ length: n }, (_, i) => `${prefix} ${i}`).join("\n") + "\n";

test("identical bytes", () => {
  assert.deepEqual(diffText(bytes("a\n"), bytes("a\n"), still), { kind: "identical" });
  assert.deepEqual(diffText(bytes(""), bytes(""), still), { kind: "identical" });
  const nul = new Uint8Array([0, 1, 2]);
  assert.deepEqual(diffText(nul, nul.slice(), still), { kind: "identical" }, "also for binary content");
});

test("binary: a NUL byte, invalid UTF-8 and UTF-16, on either side", () => {
  const text = bytes("a\n");
  for (const binary of [new Uint8Array([0x61, 0]), new Uint8Array([0xc3, 0x28]), new Uint8Array([0xff, 0xfe, 0x41, 0x00]), new Uint8Array([0xfe, 0xff, 0x41]), new Uint8Array([0x61, 0xe2, 0x82])]) {
    assert.deepEqual(diffText(text, binary, still), { kind: "binary" });
    assert.deepEqual(diffText(binary, text, still), { kind: "binary" });
  }
  // A character cut by the 64 KiB decoding step is still one character.
  const long = "x".repeat(64 * 1024 - 1) + "€\n";
  assert.deepEqual(rows(shown(long, long + "end\n")), [" " + "x".repeat(2000), "+end"]);
});

test("lines keep their terminators; only the last line can have none", () => {
  assert.deepEqual(splitTerminated("a\nb\r\nc\rd"), [{ text: "a", eol: "\n" }, { text: "b", eol: "\r\n" }, { text: "c", eol: "\r" }, { text: "d", eol: "" }]);
  assert.deepEqual(splitTerminated("\n\n"), [{ text: "", eol: "\n" }, { text: "", eol: "\n" }]);
  assert.deepEqual(splitTerminated("\r\r\n"), [{ text: "", eol: "\r" }, { text: "", eol: "\r\n" }]);
  assert.deepEqual(splitTerminated(""), []);
});

test("an edit: line numbers and three lines of context", () => {
  const before = numbered(20);
  const d = shown(before, before.replace("line 10\n", "line ten\n"));
  assert.deepEqual(d.hunks.map(h => [h.oldStart, h.oldCount, h.newStart, h.newCount]), [[8, 7, 8, 7]]);
  assert.deepEqual(d.hunks[0]!.rows.map(r => [r.type, r.oldLine, r.newLine, r.text]), [
    ["context", 8, 8, "line 7"], ["context", 9, 9, "line 8"], ["context", 10, 10, "line 9"],
    ["removed", 11, null, "line 10"], ["added", null, 11, "line ten"],
    ["context", 12, 12, "line 11"], ["context", 13, 13, "line 12"], ["context", 14, 14, "line 13"],
  ]);
  assert.deepEqual(summary(d), { bom: null, eol: null, finalNewline: null, textChanged: true, added: 1, removed: 1 });
});

test("hunks are joined when their context touches, and kept apart otherwise", () => {
  const before = numbered(30);
  const edit = (...at: number[]) => at.reduce((s, n) => s.replace(`line ${n}\n`, `LINE ${n}\n`), before);
  assert.equal(shown(before, edit(5, 12)).hunks.length, 1, "six lines between: the contexts touch");
  assert.deepEqual(shown(before, edit(5, 13)).hunks.map(h => [h.oldStart, h.oldCount]), [[3, 7], [11, 7]], "seven lines between");
});

test("insertions and deletions at the start and the end, and whole files", () => {
  assert.deepEqual(rows(shown("b\nc\n", "a\nb\nc\n")), ["+a", " b", " c"]);
  assert.deepEqual(rows(shown("a\nb\n", "a\nb\nc\n")), [" a", " b", "+c"]);
  assert.deepEqual(rows(shown("a\nb\nc\n", "b\nc\n")), ["-a", " b", " c"]);
  assert.deepEqual(rows(shown("a\nb\nc\n", "a\nb\n")), [" a", " b", "-c"]);
  const fromEmpty = shown("", "a\nb\n");
  assert.deepEqual([rows(fromEmpty), fromEmpty.finalNewline], [["+a", "+b"], null]);
  assert.deepEqual([fromEmpty.hunks[0]!.oldStart, fromEmpty.hunks[0]!.oldCount, fromEmpty.hunks[0]!.newStart], [0, 0, 1]);
  const toEmpty = shown("a", "");
  assert.deepEqual([rows(toEmpty), toEmpty.finalNewline], [["-a", "\\"], null]);
  assert.deepEqual(rows(shown("", "\n")), ["+"]);
});

test("only line endings changed", () => {
  const d = shown("a\r\nb\r\nc\r\n", "a\nb\nc\n");
  assert.deepEqual(summary(d), { bom: null, eol: { count: 3, change: "CRLF → LF", examples: [1, 2, 3] }, finalNewline: null, textChanged: false, added: 0, removed: 0 });
  assert.deepEqual(d.hunks, []);
  assert.equal(shown("a\rb\r", "a\nb\n").eol!.change, "CR → LF");
  const mixed = shown("a\r\nb\nc\rd\n", "a\nb\r\nc\nd\n");
  assert.deepEqual([mixed.eol, mixed.textChanged], [{ count: 3, change: "mixed", examples: [1, 2, 3] }, false]);
  const many = shown(numbered(9).replaceAll("\n", "\r\n"), numbered(9));
  assert.deepEqual(many.eol, { count: 9, change: "CRLF → LF", examples: [1, 2, 3, 4, 5] }, "at most five examples");
});

test("a final newline added and removed, matched with the same last line", () => {
  const added = shown("a\nb", "a\nb\n");
  assert.deepEqual(rows(added), [" a", "-b", "\\", "+b"]);
  assert.deepEqual(summary(added), { bom: null, eol: null, finalNewline: "added", textChanged: false, added: 1, removed: 1 });
  const removed = shown("a\nb\n", "a\nb");
  assert.deepEqual(rows(removed), [" a", "-b", "+b", "\\"]);
  assert.deepEqual([removed.finalNewline, removed.textChanged], ["removed", false]);
  // Missing on both sides: not a change, and still shown.
  const both = shown("a\nb\nc", "A\nb\nc");
  assert.deepEqual([rows(both), both.finalNewline, both.textChanged], [["-a", "+A", " b", " c", "\\"], null, true]);
});

test("a final newline that changes together with other lines", () => {
  // The last line without a line break is in the middle of the new version.
  const appended = shown("a\nb", "a\nb\nc\n");
  assert.deepEqual(rows(appended), [" a", "-b", "\\", "+b", "+c"]);
  assert.deepEqual([appended.finalNewline, appended.textChanged], ["added", true]);
  // The reverse: the new last line was in the middle of the old version.
  const shortened = shown("a\nb\nc\n", "a\nb");
  assert.deepEqual(rows(shortened), [" a", "-b", "-c", "+b", "\\"]);
  assert.deepEqual([shortened.finalNewline, shortened.textChanged], ["removed", true]);
  // Both last lines changed, and only one has a line break.
  const edited = shown("a\nb", "a\nB\n");
  assert.deepEqual([rows(edited), edited.finalNewline, edited.textChanged], [[" a", "-b", "\\", "+B"], "added", true]);
  // Both last lines changed, and neither has one.
  const neither = shown("a\nb", "a\nB");
  assert.deepEqual([rows(neither), neither.finalNewline], [[" a", "-b", "\\", "+B", "\\"], null]);
  // The unterminated line is kept, and the same text is inserted before it: only that is a change.
  const repeated = shown("b", "b\nb");
  assert.deepEqual([rows(repeated), repeated.finalNewline, repeated.textChanged], [["+b", " b", "\\"], null, true]);
  // One removed and one added line with equal text, but not a final newline change of one line.
  const moved = shown("x\ny", "y\nx");
  assert.equal(moved.textChanged, true);
});

test("a byte order mark added and removed", () => {
  const added = shown("a\n", withBom("a\n"));
  assert.deepEqual([summary(added), added.hunks], [{ bom: "added", eol: null, finalNewline: null, textChanged: false, added: 0, removed: 0 }, []]);
  assert.equal(shown(withBom("a\n"), "a\n").bom, "removed");
  const both = shown(withBom("a\n"), withBom("b\n"));
  assert.deepEqual([both.bom, rows(both)], [null, ["-a", "+b"]], "on both sides: not a change, not in the text");
  assert.deepEqual([shown(BOM, "").bom, shown(BOM, "").textChanged], ["removed", false], "a file with nothing else");
  // Only the first one is a byte order mark; a second one is content.
  const second = shown(withBom("a\n"), new Uint8Array([...BOM, ...BOM, ...bytes("a\n")]));
  assert.deepEqual([second.bom, second.textChanged], [null, true]);
  assert.equal(second.hunks[0]!.rows[1]!.text, `${String.fromCharCode(0xfeff)}a`);
});

test("byte order mark, line endings, final newline and text together, each reported on its own", () => {
  const d = shown(withBom("a\r\nb\r\nc\r\nd"), "a\nB\nc\r\nd\n");
  assert.deepEqual(summary(d), { bom: "removed", eol: { count: 1, change: "CRLF → LF", examples: [1] }, finalNewline: "added", textChanged: true, added: 2, removed: 2 });
  assert.deepEqual(rows(d), [" a", "-b", "+B", " c", "-d", "\\", "+d"]);

  const nothingInText = shown("a\r\nb", withBom("a\nb\n"));
  assert.deepEqual(summary(nothingInText), { bom: "added", eol: { count: 1, change: "CRLF → LF", examples: [1] }, finalNewline: "added", textChanged: false, added: 1, removed: 1 });
  // A changed line with another line ending is a change of text, not counted as a line ending.
  assert.equal(shown("a\r\n", "b\n").eol, null);
});

test("an edit with a line-ending change on other lines: the endings stay out of the hunks", () => {
  const d = shown("a\r\nb\r\nc\r\nd\r\n", "a\r\nb\nX\nd\n");
  assert.deepEqual(rows(d), [" a", " b", "-c", "+X", " d"]);
  assert.deepEqual(d.eol, { count: 2, change: "CRLF → LF", examples: [2, 4] });
  const inserted = shown("a\r\nb\r\n", "new\na\nb\n");
  assert.deepEqual(inserted.eol!.examples, [2, 3], "line numbers of the new version");
});

/** Reads the hunks back as a patch: the old and the new lines they cover must be the files' own. */
function checkPatch(before: string, after: string, d: Shown): void {
  const a = splitTerminated(before);
  const b = splitTerminated(after);
  let oldAt = 0;
  let newAt = 0;
  for (const h of d.hunks) {
    for (const r of h.rows) {
      if (r.oldLine !== null) {
        while (oldAt < r.oldLine - 1) { assert.equal(a[oldAt]!.text, b[newAt]!.text); oldAt++; newAt++; }
        assert.equal(a[r.oldLine - 1]!.text, r.text);
        oldAt = r.oldLine;
      }
      if (r.newLine !== null) {
        while (newAt < r.newLine - 1) { assert.equal(a[oldAt]!.text, b[newAt]!.text); oldAt++; newAt++; }
        assert.equal(b[r.newLine - 1]!.text, r.text);
        newAt = r.newLine;
      }
      assert.equal(r.noNewline, (r.oldLine !== null ? a[r.oldLine - 1]! : b[r.newLine! - 1]!).eol === "");
    }
  }
  assert.equal(a.length - oldAt, b.length - newAt, "what is left is common");
  while (oldAt < a.length) assert.equal(a[oldAt++]!.text, b[newAt++]!.text);
}

/** The fewest removed and added lines, by dynamic programming. */
function fewestEdits(before: string, after: string): number {
  const key = (l: { text: string; eol: string }) => `${l.text}${l.eol === "" ? "!" : ""}`;
  const a = splitTerminated(before).map(key);
  const b = splitTerminated(after).map(key);
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = a[i - 1] === b[j - 1] ? row[j - 1]! : Math.min(row[j]!, next[j - 1]!) + 1;
    row = next;
  }
  return row[b.length]!;
}

test("made-up files: the diff is a correct patch with the fewest changes, and always the same", () => {
  let seed = 7;
  const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  const file = () => Array.from({ length: random(14) }, () => "abcd"[random(4)]! + ["\n", "\r\n", "\r"][random(8) < 6 ? 0 : 1 + random(2)]!).join("") + (random(3) ? "" : "abcd"[random(4)]!);
  let compared = 0;
  for (let i = 0; i < 3000; i++) {
    const [before, after] = [file(), file()];
    const d = diffText(bytes(before), bytes(after), still);
    if (d.kind === "identical") { assert.equal(before, after); continue; }
    assert.equal(d.kind, "diff");
    const s = d as Shown;
    checkPatch(before, after, s);
    assert.equal(s.addedLines + s.removedLines, fewestEdits(before, after), JSON.stringify([before, after]));
    assert.deepEqual(diffText(bytes(before), bytes(after), still), d);
    for (const h of s.hunks) {
      assert.equal(h.rows.filter(r => r.type !== "added").length, h.oldCount);
      assert.equal(h.rows.filter(r => r.type !== "removed").length, h.newCount);
      // Within one run of changes, removals come first.
      h.rows.forEach((r, j) => assert.ok(!(r.type === "removed" && h.rows[j - 1]?.type === "added")));
    }
    compared++;
  }
  assert.ok(compared > 2500);
});

test("bytes over the limit are refused before anything looks at them", () => {
  const untouchable = (length: number) => new Proxy(new Uint8Array(0), { get: (_, key) => { if (key === "length") return length; throw new Error(`read ${String(key)}`); } });
  const over = untouchable(TEXT_DIFF_LIMITS.maxBytes + 1);
  const now = () => { throw new Error("the clock was read"); };
  assert.deepEqual(diffText(over, bytes("a"), { now }), { kind: "too-large", reason: "bytes" });
  assert.deepEqual(diffText(bytes("a"), over, { now }), { kind: "too-large", reason: "bytes" });
});

test("lines over the limit are refused before decoding, also for CR and CRLF", t => {
  const decode = t.mock.method(TextDecoder.prototype, "decode");
  for (const eol of ["\n", "\r", "\r\n"]) {
    const at = `x${eol}`.repeat(TEXT_DIFF_LIMITS.maxInputLines);
    assert.deepEqual(diffText(bytes(at + "x"), bytes("a"), still), { kind: "too-large", reason: "lines" }, "an unterminated last line counts");
    assert.deepEqual(diffText(bytes("a"), bytes(at + eol), still), { kind: "too-large", reason: "lines" });
  }
  assert.equal(decode.mock.callCount(), 0);
  // At the limit exactly, the next step runs.
  assert.equal(diffText(bytes("x\r\n".repeat(TEXT_DIFF_LIMITS.maxInputLines)), bytes("x\n".repeat(TEXT_DIFF_LIMITS.maxInputLines)), still).kind, "diff");
});

test("10,000 lines per side after the common start and end", () => {
  const n = TEXT_DIFF_LIMITS.maxLines;
  const common = numbered(5_000, "common");
  // The first and the last line differ, so nothing of the middle is taken off.
  const between = (lines: number) => [`${common}first\n${numbered(lines - 2)}last\n${common}`, `${common}FIRST\n${numbered(lines - 2)}LAST\n${common}`] as const;
  assert.equal(shown(...between(n)).addedLines, 2);
  const over = between(n + 1);
  assert.deepEqual(diffText(bytes(over[0]), bytes(over[1]), still), { kind: "too-complex", reason: "lines", stage: "prepare" });
});

test("edit distance and trace memory", () => {
  const d = TEXT_DIFF_LIMITS.maxEdits;
  // All lines differ: the distance is the number of lines of both sides.
  const half = d / 2;
  const at = shown(numbered(half, "old"), numbered(half, "new"), { limits: { maxRows: 10 } });
  assert.deepEqual([at.addedLines + at.removedLines, at.totalRows, at.shownRows], [d, d, 10]);
  assert.deepEqual(diffText(bytes(numbered(half, "old")), bytes(numbered(half + 1, "new")), still), { kind: "too-complex", reason: "edits", stage: "search" });
  assert.deepEqual(diffText(bytes(""), bytes(numbered(d + 1)), still), { kind: "too-complex", reason: "edits", stage: "prepare" }, "one side without lines");
  assert.equal(shown("", numbered(d)).addedLines, d);

  // The trace of a search that needs all D steps is exactly the limit; one entry less stops it.
  assert.equal(TEXT_DIFF_LIMITS.maxTraceEntries, (d + 1) * (d + 2) / 2);
  const limits = { maxTraceEntries: TEXT_DIFF_LIMITS.maxTraceEntries - 1 };
  assert.deepEqual(diffText(bytes(numbered(half, "old")), bytes(numbered(half, "new")), { ...still, limits }), { kind: "too-complex", reason: "trace", stage: "search" });
});

test("the search allocates what the trace limit counts", t => {
  let allocated = 0;
  const Real = Int32Array;
  const counting = new Proxy(Real, { construct: (target, args) => { if (typeof args[0] === "number") allocated += args[0]; return new target(...(args as [number])); } });
  t.after(() => { globalThis.Int32Array = Real; });
  globalThis.Int32Array = counting;
  const half = TEXT_DIFF_LIMITS.maxEdits / 2;
  diffText(bytes(numbered(half, "old")), bytes(numbered(half, "new")), still);
  // The trace, the furthest points (2D + 3), both sides' numbers and the matches.
  assert.ok(allocated <= TEXT_DIFF_LIMITS.maxTraceEntries + 2 * TEXT_DIFF_LIMITS.maxEdits + 3 + 3 * half, `${allocated} numbers`);
  assert.ok(allocated * 4 < 9 * 1024 * 1024, "under 9 MiB");
});

test("the time budget is read in every step, and stops every step", () => {
  // Every third line differs: some common start and end, long and short runs of equal lines,
  // enough lines to pass several time checks in each step.
  const lines = (tag: string) => Array.from({ length: 9_000 }, (_, i) => (i > 100 && i < 8_900 && i % 30 === 0 ? `${tag} ${i} ${"x".repeat(60)}` : `line ${i} ${"y".repeat(60)}`)).join("\r\n");
  const before = bytes(lines("old"));
  const after = bytes(lines("new"));
  let reads = 0;
  assert.equal(diffText(before, after, { now: () => { reads++; return 0; } }).kind, "diff");
  // Time runs out at each reading in turn: each must end in the same result, in the step it was read in.
  const stages = new Map<DiffStage, number>();
  for (let expire = 2; expire <= reads; expire++) {
    let n = 0;
    const d = diffText(before, after, { now: () => (++n >= expire ? 1_000 : 0) });
    assert.ok(d.kind === "too-complex" && d.reason === "time", `reading ${expire}: ${JSON.stringify(d).slice(0, 100)}`);
    assert.equal(n, expire, "nothing runs on after the reading that stops it");
    stages.set(d.stage, (stages.get(d.stage) ?? 0) + 1);
  }
  for (const stage of ["compare bytes", "count lines", "decode", "split lines", "prepare", "search", "backtrack", "output"] as const) {
    assert.ok((stages.get(stage) ?? 0) >= 2, `${stage}: ${stages.get(stage)} readings, so not only on entering it`);
  }
});

test("merging nearby changes into one hunk counts as work", () => {
  // Four changes three lines apart share a hunk; the fifth is far away.
  const blocks = [0, 4, 8, 12, 100].map(s => ({ oldStart: s, oldEnd: s + 1, newStart: s, newEnd: s + 1 }));
  let units = 0;
  const budget = { work: (n: number) => { units += n; } };
  assert.equal(hunkEnd(blocks, 0, 3, budget), 3);
  assert.equal(units, 3, "one unit for each block added to the hunk");
  assert.equal(hunkEnd(blocks, 4, 3, budget), 4);
  assert.equal(units, 3, "a block on its own adds nothing");
});

test("the clock is read once more after the rows are made", () => {
  // Too small for any loop to reach a check: the output step reads the clock only on entering it and at the end.
  const before = bytes("a\nb\nc\n");
  const after = bytes("a\nB\nc\n");
  let reads = 0;
  assert.equal(diffText(before, after, { now: () => { reads++; return 0; } }).kind, "diff");
  let inOutput = 0;
  for (let expire = 2; expire <= reads; expire++) {
    let n = 0;
    const d = diffText(before, after, { now: () => (++n >= expire ? 1_000 : 0) });
    if (d.kind === "too-complex" && d.stage === "output") inOutput++;
  }
  assert.equal(inOutput, 2, "on entering the output step, and at the end");
  // Late only at the very last reading, which comes after all the work: the finished diff is not shown.
  let n = 0;
  assert.deepEqual(diffText(before, after, { now: () => (++n === reads ? 1_000 : 0) }), { kind: "too-complex", reason: "time", stage: "output" });
});


test("one long run of equal lines inside a single search step is interrupted too", () => {
  // Distance 2, so at most three steps; the whole search is following equal lines.
  const n = 9_000;
  const before = bytes(`first\n${numbered(n)}last\n`);
  const after = bytes(`FIRST\n${numbered(n)}LAST\n`);
  let inSearch = 0;
  let n_ = 0;
  let total = 0;
  diffText(before, after, { now: () => { total++; return 0; } });
  for (let expire = 2; expire <= total; expire++) {
    n_ = 0;
    const d = diffText(before, after, { now: () => (++n_ >= expire ? 1_000 : 0) });
    if (d.kind === "too-complex" && d.stage === "search") inSearch++;
  }
  // Entering, one per step d (0 to 4), and at least one per CHECK_EVERY equal lines followed.
  assert.ok(inSearch > 1 + 5 + Math.floor(n / CHECK_EVERY) - 1, `${inSearch} readings`);
});

test("CRLF files are checked while being split, wherever the pairs fall", () => {
  // Every line is as long as a check interval or a divisor of it: an index that is only looked
  // at on exact multiples would be skipped by the CRLF pairs.
  for (const shift of [0, 1, 2]) {
    const text = "x".repeat(shift) + ("y".repeat(CHECK_EVERY - 2) + "\r\n").repeat(40);
    let units = 0;
    let calls = 0;
    splitTerminated(text, { work: n => { units += n; calls++; } });
    assert.ok(calls >= 38 && units >= 39 * CHECK_EVERY, `${calls} calls, ${units} units`);
  }
});

test("output is cut to its limits, and says so", () => {
  const before = numbered(50, "old");
  const after = numbered(50, "new");
  const few = shown(before, after, { limits: { maxRows: 7 } });
  assert.deepEqual([few.shownRows, few.totalRows, few.hunks.flatMap(h => h.rows).length, few.addedLines], [7, 100, 7, 50]);
  const chars = shown(before, after, { limits: { maxOutputChars: 20 } });
  assert.ok(chars.hunks.flatMap(h => h.rows).reduce((n, r) => n + r.text.length, 0) <= 20);
  assert.ok(chars.shownRows < chars.totalRows);

  const long = shown("a\n", `${"x".repeat(1999)}${String.fromCodePoint(0x1f600)}y\n`);
  const row = long.hunks[0]!.rows[1]!;
  assert.deepEqual([row.text.length, row.cutChars], [1999, 3], "a character pair is not split");
  assert.deepEqual([long.shownRows, long.totalRows], [2, 2], "a cut line is not a cut diff");
});

test("bidirectional controls on either side are reported", () => {
  const rlo = String.fromCharCode(0x202e);
  assert.equal(shown("a\n", `b${rlo}\n`, { hasBidi: hasBidiControls }).bidi, true);
  assert.equal(shown(`b${rlo}\n`, "a\n", { hasBidi: hasBidiControls }).bidi, true);
  assert.equal(shown("a\n", "b\n", { hasBidi: hasBidiControls }).bidi, false);
});
