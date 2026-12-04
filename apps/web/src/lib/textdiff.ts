/**
 * A bounded, deterministic line diff of two versions of a text file (design
 * docs/design/semantic-diff-integration.md, section 9.5; docs/web-app.md, Text diffs).
 * Pure: no DOM, no React. Nothing is thrown to the caller; every limit ends in a result.
 *
 * Steps, in this order:
 *  1. Size in bytes, before anything else looks at the content.
 *  2. Identical bytes.
 *  3. Binary (NUL byte), then the number of lines, both counted on the raw bytes.
 *  4. Byte order mark, UTF-8 decoding (in chunks), splitting into lines.
 *  5. Common start and end, then Myers' greedy diff of what is left.
 *  6. Hunks with three lines of context, cut to an output limit.
 *
 * Two lines are the same line when their text is the same and both, or neither, end the file
 * without a line break. So line endings never make a change, and a missing final line break
 * does, as in git. Line endings and byte order marks are reported beside the diff.
 *
 * Time. The time limit is a cooperative budget, not a hard guarantee. The diff stops itself:
 * every loop counts its work and reads the clock after at most CHECK_EVERY units, and the
 * clock is read once more just before the result is returned. Nothing can stop it from outside.
 * A single built-in call can't be interrupted: looking for a NUL byte or a bidirectional
 * character in one side, decoding one 64 KiB chunk, comparing or hashing one line. Neither can
 * the garbage collector. The byte limit is what bounds those single calls.
 */

export interface TextDiffLimits {
  /** Per side, checked before the content is looked at. */
  maxBytes: number;
  /** Per side, counted on the raw bytes before decoding. */
  maxInputLines: number;
  /** Per side, after the common start and end were taken off. */
  maxLines: number;
  /** Lines removed plus lines added. */
  maxEdits: number;
  /** Numbers kept for finding the way back: (d + 1) per step d. Four bytes each. */
  maxTraceEntries: number;
  maxMs: number;
  contextLines: number;
  /** Rows of all hunks together. */
  maxRows: number;
  /** Characters (UTF-16 code units) of one row. */
  maxRowChars: number;
  /** Characters of all rows together. */
  maxOutputChars: number;
}

export const TEXT_DIFF_LIMITS: Readonly<TextDiffLimits> = {
  maxBytes: 2 * 1024 * 1024,
  maxInputLines: 50_000,
  maxLines: 10_000,
  maxEdits: 2_000,
  maxTraceEntries: 2_003_001, // (D + 1)(D + 2) / 2 at D = 2,000: 8 MB
  maxMs: 150,
  contextLines: 3,
  maxRows: 4_000,
  maxRowChars: 2_000,
  maxOutputChars: 1_000_000,
};

/** Units of work between two readings of the clock. */
export const CHECK_EVERY = 4096;
const DECODE_CHUNK = 64 * 1024;

export type Eol = "\n" | "\r\n" | "\r" | "";
export interface Line { text: string; eol: Eol }

export interface DiffRow {
  type: "context" | "removed" | "added";
  /** 1-based; null on the side that doesn't have the line. */
  oldLine: number | null;
  newLine: number | null;
  /** At most `maxRowChars`. */
  text: string;
  /** Characters of the line that are not in `text`. */
  cutChars: number;
  /** The line ends its file without a line break. */
  noNewline: boolean;
}

export interface Hunk {
  /** As in a unified diff: the first line and the number of lines, on each side. */
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Fewer than the hunk has when the output limit was reached. */
  rows: DiffRow[];
}

export interface EolNote {
  /** Lines that are the same except for their line ending. */
  count: number;
  /** e.g. "CRLF → LF", or "mixed". */
  change: string;
  /** Line numbers in the new version, at most five. */
  examples: number[];
}

/** The part that was running when a limit stopped the diff. */
export type DiffStage = "compare bytes" | "count lines" | "decode" | "split lines" | "prepare" | "search" | "backtrack" | "output";

export type TextDiff =
  | { kind: "identical" }
  | { kind: "binary" }
  | { kind: "too-large"; reason: "bytes" | "lines" }
  | { kind: "too-complex"; reason: "lines" | "edits" | "trace" | "time"; stage: DiffStage }
  | {
    kind: "diff";
    bom: "added" | "removed" | null;
    eol: EolNote | null;
    finalNewline: "added" | "removed" | null;
    /** False when only the byte order mark, line endings or the final line break changed. */
    textChanged: boolean;
    addedLines: number;
    removedLines: number;
    hunks: Hunk[];
    /** Rows of all hunks, and how many of them are in `hunks`. */
    totalRows: number;
    shownRows: number;
    /** Either side contains bidirectional control characters. */
    bidi: boolean;
  };

export interface TextDiffOptions {
  limits?: Partial<TextDiffLimits>;
  /** Milliseconds from any starting point. */
  now?: () => number;
  /** Whether text contains bidirectional control characters (lib/text.ts). */
  hasBidi?: (text: string) => boolean;
}

/** Ends the diff with a result. Never leaves diffText. */
class Stop extends Error {
  readonly result: TextDiff;
  constructor(result: TextDiff) {
    super("stopped");
    this.result = result;
  }
}

/** The cooperative time budget. `work` is called inside every loop; `check` reads the clock. */
class Budget {
  stage: DiffStage = "compare bytes";
  #left = CHECK_EVERY;
  readonly #now: () => number;
  readonly #deadline: number;

  constructor(now: () => number, maxMs: number) {
    this.#now = now;
    this.#deadline = now() + maxMs;
  }

  enter(stage: DiffStage): void {
    this.stage = stage;
    this.check();
  }

  check(): void {
    this.#left = CHECK_EVERY;
    if (this.#now() > this.#deadline) this.stop("time");
  }

  work(units: number): void {
    this.#left -= units;
    if (this.#left <= 0) this.check();
  }

  stop(reason: "lines" | "edits" | "trace" | "time"): never {
    throw new Stop({ kind: "too-complex", reason, stage: this.stage });
  }
}

export function diffText(before: Uint8Array, after: Uint8Array, options: TextDiffOptions = {}): TextDiff {
  const limits: TextDiffLimits = { ...TEXT_DIFF_LIMITS, ...options.limits };
  if (before.length > limits.maxBytes || after.length > limits.maxBytes) return { kind: "too-large", reason: "bytes" };
  const budget = new Budget(options.now ?? (() => performance.now()), limits.maxMs);
  try {
    return run(before, after, limits, budget, options.hasBidi ?? (() => false));
  } catch (e) {
    if (e instanceof Stop) return e.result;
    throw e;
  }
}

function run(before: Uint8Array, after: Uint8Array, limits: TextDiffLimits, budget: Budget, hasBidi: (text: string) => boolean): TextDiff {
  budget.enter("compare bytes");
  if (sameBytes(before, after, budget)) return { kind: "identical" };

  budget.enter("count lines");
  if (before.includes(0) || after.includes(0)) return { kind: "binary" };
  if (countLines(before, limits.maxInputLines, budget) > limits.maxInputLines || countLines(after, limits.maxInputLines, budget) > limits.maxInputLines) {
    return { kind: "too-large", reason: "lines" };
  }

  budget.enter("decode");
  const oldBom = hasBom(before);
  const newBom = hasBom(after);
  const oldText = decode(oldBom ? before.subarray(3) : before, budget);
  const newText = decode(newBom ? after.subarray(3) : after, budget);
  if (oldText === null || newText === null) return { kind: "binary" };
  const bidi = hasBidi(oldText) || hasBidi(newText);

  budget.enter("split lines");
  const a = splitTerminated(oldText, budget);
  const b = splitTerminated(newText, budget);

  budget.enter("prepare");
  const sides = prepare(a, b, limits, budget);
  const { prefix, suffix, matches } = match(sides, limits, budget);

  budget.enter("output");
  const blocks = changeBlocks(a.length, b.length, prefix, suffix, matches, budget);
  let removedLines = 0;
  let addedLines = 0;
  for (const c of blocks) {
    budget.work(1);
    removedLines += c.oldEnd - c.oldStart;
    addedLines += c.newEnd - c.newStart;
  }
  const oldLast = a[a.length - 1];
  const newLast = b[b.length - 1];
  // Both sides have lines, and exactly one of them ends without a line break.
  const finalNewline = oldLast && newLast && (oldLast.eol === "") !== (newLast.eol === "") ? (oldLast.eol === "" ? "added" : "removed") : null;
  const onlyFinalNewline = finalNewline !== null && removedLines === 1 && addedLines === 1
    && blocks[0]!.oldEnd === a.length && blocks[0]!.newEnd === b.length && oldLast!.text === newLast!.text;

  const eol = eolNote(a, b, prefix, suffix, matches, budget);
  const output = makeHunks(a, b, blocks, limits, budget);
  // The last reading: past the deadline, even a finished diff is not shown.
  budget.check();
  return {
    kind: "diff",
    bom: oldBom === newBom ? null : newBom ? "added" : "removed",
    eol,
    finalNewline,
    textChanged: blocks.length > 0 && !onlyFinalNewline,
    addedLines,
    removedLines,
    ...output,
    bidi,
  };
}

// ---------------------------------------------------------------- bytes

function sameBytes(a: Uint8Array, b: Uint8Array, budget: Budget): boolean {
  if (a.length !== b.length) return false;
  for (let start = 0; start < a.length; start += CHECK_EVERY) {
    budget.check();
    const end = Math.min(a.length, start + CHECK_EVERY);
    for (let i = start; i < end; i++) if (a[i] !== b[i]) return false;
  }
  return true;
}

/** The number of lines, or a number over `max` as soon as there are that many. */
function countLines(bytes: Uint8Array, max: number, budget: Budget): number {
  let lines = 0;
  for (let start = 0; start < bytes.length; start += CHECK_EVERY) {
    budget.check();
    const end = Math.min(bytes.length, start + CHECK_EVERY);
    for (let i = start; i < end; i++) {
      const byte = bytes[i];
      // A CR counts unless it is followed by the LF that ends the same line.
      if (byte === 10 || (byte === 13 && bytes[i + 1] !== 10)) lines++;
    }
    if (lines > max) return lines;
  }
  const last = bytes[bytes.length - 1];
  return bytes.length > 0 && last !== 10 && last !== 13 ? lines + 1 : lines;
}

const hasBom = (bytes: Uint8Array) => bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

/** Strict UTF-8, or null. A byte order mark is not special here: the leading one was taken off. */
function decode(bytes: Uint8Array, budget: Budget): string | null {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "";
  try {
    for (let start = 0; start < bytes.length; start += DECODE_CHUNK) {
      budget.check();
      text += decoder.decode(bytes.subarray(start, start + DECODE_CHUNK), { stream: true });
    }
    text += decoder.decode();
  } catch (e) {
    if (e instanceof Stop) throw e;
    return null;
  }
  return text;
}

// ---------------------------------------------------------------- lines

/** Lines with their terminators. Only the last line can have none. No text gives no lines. */
export function splitTerminated(text: string, budget?: { work(units: number): void }): Line[] {
  const lines: Line[] = [];
  let start = 0;
  let counted = 0;
  for (let i = 0; i < text.length; i++) {
    if (i - counted >= CHECK_EVERY) {
      budget?.work(i - counted);
      counted = i;
    }
    const c = text.charCodeAt(i);
    if (c !== 10 && c !== 13) continue;
    const eol: Eol = c === 10 ? "\n" : text.charCodeAt(i + 1) === 10 ? "\r\n" : "\r";
    lines.push({ text: text.slice(start, i), eol });
    i += eol.length - 1;
    start = i + 1;
  }
  if (start < text.length) lines.push({ text: text.slice(start), eol: "" });
  return lines;
}

const sameLine = (x: Line, y: Line) => x.text === y.text && (x.eol === "") === (y.eol === "");
/** What comparing or hashing one line costs, in units of work. */
const lineWork = (line: Line) => 1 + (line.text.length >> 5);

interface Sides { prefix: number; suffix: number; a: Int32Array; b: Int32Array }

/** Takes off the common start and end, and gives every distinct line left a number. */
function prepare(a: Line[], b: Line[], limits: TextDiffLimits, budget: Budget): Sides {
  const shorter = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < shorter && sameLine(a[prefix]!, b[prefix]!)) {
    budget.work(lineWork(a[prefix]!));
    prefix++;
  }
  let suffix = 0;
  while (suffix < shorter - prefix && sameLine(a[a.length - 1 - suffix]!, b[b.length - 1 - suffix]!)) {
    budget.work(lineWork(a[a.length - 1 - suffix]!));
    suffix++;
  }
  if (Math.max(a.length, b.length) - prefix - suffix > limits.maxLines) budget.stop("lines");

  const ids = new Map<string, number>();
  const unterminated = new Map<string, number>(); // at most one line per side
  let next = 0;
  const intern = (lines: Line[]) => {
    const out = new Int32Array(lines.length - prefix - suffix);
    for (let i = 0; i < out.length; i++) {
      const line = lines[prefix + i]!;
      budget.work(lineWork(line));
      const table = line.eol === "" ? unterminated : ids;
      let id = table.get(line.text);
      if (id === undefined) table.set(line.text, id = next++);
      out[i] = id;
    }
    return out;
  };
  return { prefix, suffix, a: intern(a), b: intern(b) };
}

/**
 * Myers' greedy diff. `matches[i]` is the line of `b` that line i of `a` is the same as, or
 * -1, both counted after the common start. On a tie the search goes by deletion first, and
 * the output lists deletions before insertions, so equal inputs always give the same diff.
 */
function match({ prefix, suffix, a, b }: Sides, limits: TextDiffLimits, budget: Budget) {
  const n = a.length;
  const m = b.length;
  const matches = new Int32Array(n).fill(-1);
  if (n === 0 || m === 0) {
    if (n + m > limits.maxEdits) budget.stop("edits");
    return { prefix, suffix, matches };
  }

  budget.enter("search");
  const max = Math.min(n + m, limits.maxEdits);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3); // v[offset + k]: how far into `a` diagonal k has got
  const trace: Int32Array[] = []; // trace[d][(k + d) / 2]: the same after step d
  let entries = 0;
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    budget.check();
    entries += d + 1;
    if (entries > limits.maxTraceEntries) budget.stop("trace");
    const row = new Int32Array(d + 1);
    for (let k = -d; k <= d; k += 2) {
      budget.work(1);
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        budget.work(1);
        x++;
        y++;
      }
      v[offset + k] = x;
      row[(k + d) >> 1] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
    trace.push(row);
  }
  if (!found) budget.stop("edits");

  budget.enter("backtrack");
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    budget.work(1);
    const k = x - y;
    const row = trace[d - 1]!;
    const at = (diagonal: number) => row[(diagonal + d - 1) >> 1]!;
    const inserted = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const from = inserted ? k + 1 : k - 1;
    const fromX = at(from);
    const fromY = fromX - from;
    while (x > fromX && y > fromY) {
      budget.work(1);
      matches[--x] = --y;
    }
    x = fromX;
    y = fromY;
  }
  while (x > 0 && y > 0) {
    budget.work(1);
    matches[--x] = --y;
  }
  return { prefix, suffix, matches };
}

// ---------------------------------------------------------------- output

/** A run of removed and added lines between two lines that are the same: [start, end) on each side. */
export interface Block { oldStart: number; oldEnd: number; newStart: number; newEnd: number }

function changeBlocks(oldLength: number, newLength: number, prefix: number, suffix: number, matches: Int32Array, budget: Budget): Block[] {
  const blocks: Block[] = [];
  let oldStart = prefix;
  let newStart = prefix;
  const flush = (oldEnd: number, newEnd: number) => {
    if (oldEnd > oldStart || newEnd > newStart) blocks.push({ oldStart, oldEnd, newStart, newEnd });
  };
  for (let i = 0; i < matches.length; i++) {
    budget.work(1);
    if (matches[i] === -1) continue;
    const o = prefix + i;
    const n = prefix + matches[i]!;
    flush(o, n);
    oldStart = o + 1;
    newStart = n + 1;
  }
  flush(oldLength - suffix, newLength - suffix);
  return blocks;
}

const EOL_NAMES: Record<Eol, string> = { "\n": "LF", "\r\n": "CRLF", "\r": "CR", "": "none" };
const MAX_EXAMPLES = 5;

/** Lines that are the same but end differently. A missing line break is not one of them: that is a change. */
function eolNote(a: Line[], b: Line[], prefix: number, suffix: number, matches: Int32Array, budget: Budget): EolNote | null {
  let count = 0;
  let change = "";
  const examples: number[] = [];
  const look = (o: number, n: number) => {
    budget.work(1);
    const from = a[o]!.eol;
    const to = b[n]!.eol;
    if (from === to) return;
    const name = `${EOL_NAMES[from]} → ${EOL_NAMES[to]}`;
    change = count === 0 || change === name ? name : "mixed";
    count++;
    if (examples.length < MAX_EXAMPLES) examples.push(n + 1);
  };
  for (let i = 0; i < prefix; i++) look(i, i);
  for (let i = 0; i < matches.length; i++) if (matches[i] !== -1) look(prefix + i, prefix + matches[i]!);
  for (let i = suffix; i > 0; i--) look(a.length - i, b.length - i);
  return count === 0 ? null : { count, change, examples };
}

function makeHunks(a: Line[], b: Line[], blocks: Block[], limits: TextDiffLimits, budget: Budget): { hunks: Hunk[]; totalRows: number; shownRows: number } {
  const context = limits.contextLines;
  const hunks: Hunk[] = [];
  let totalRows = 0;
  let shownRows = 0;
  let chars = 0;
  let full = false;

  /** Adds a row unless the output limit is reached. From then on nothing is added. */
  const add = (rows: DiffRow[], type: DiffRow["type"], o: number | null, n: number | null) => {
    totalRows++;
    budget.work(1);
    if (full) return;
    const line = n === null ? a[o!]! : b[n]!;
    const text = cut(line.text, limits.maxRowChars);
    if (shownRows >= limits.maxRows || chars + text.length > limits.maxOutputChars) {
      full = true;
      return;
    }
    chars += text.length;
    shownRows++;
    rows.push({
      type, text, cutChars: line.text.length - text.length, noNewline: line.eol === "",
      oldLine: o === null ? null : o + 1, newLine: n === null ? null : n + 1,
    });
  };

  for (let first = 0; first < blocks.length;) {
    const last = hunkEnd(blocks, first, context, budget);
    const before = Math.min(context, blocks[first]!.oldStart, blocks[first]!.newStart);
    const oldFrom = blocks[first]!.oldStart - before;
    const newFrom = blocks[first]!.newStart - before;
    const after = Math.min(context, a.length - blocks[last]!.oldEnd, b.length - blocks[last]!.newEnd);
    const oldTo = blocks[last]!.oldEnd + after;
    const newTo = blocks[last]!.newEnd + after;

    const rows: DiffRow[] = [];
    let o = oldFrom;
    let n = newFrom;
    for (let i = first; i <= last; i++) {
      const c = blocks[i]!;
      while (o < c.oldStart) add(rows, "context", o++, n++);
      while (o < c.oldEnd) add(rows, "removed", o++, null);
      while (n < c.newEnd) add(rows, "added", null, n++);
    }
    while (o < oldTo) add(rows, "context", o++, n++);
    if (rows.length > 0) {
      const oldCount = oldTo - oldFrom;
      const newCount = newTo - newFrom;
      // A side without lines names the line before it, as in a unified diff.
      hunks.push({ oldStart: oldCount ? oldFrom + 1 : oldFrom, oldCount, newStart: newCount ? newFrom + 1 : newFrom, newCount, rows });
    }
    first = last + 1;
  }
  return { hunks, totalRows, shownRows };
}

/**
 * The last block of the hunk that starts at block `first`. Blocks whose context would touch or
 * overlap share a hunk. One unit of work for each block added to the hunk.
 */
export function hunkEnd(blocks: readonly Block[], first: number, context: number, budget: { work(units: number): void }): number {
  let last = first;
  while (last + 1 < blocks.length && blocks[last + 1]!.oldStart - blocks[last]!.oldEnd <= 2 * context) {
    budget.work(1);
    last++;
  }
  return last;
}

/** At most `max` characters of `text`. Never splits a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
