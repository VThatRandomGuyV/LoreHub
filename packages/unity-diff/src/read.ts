/**
 * The reader for Unity's YAML subset: bytes in, documents out (docs/unity-diff.md, "Reader").
 *
 * Written against the Y1 production contract (docs/design/unity-diff-research.md, 9.2), not
 * ported from the feasibility prototype:
 *
 * - **Input gate before decoding** (`decodeUnityText`): size, one leading BOM, binary sniff,
 *   the two directives, then strict UTF-8, NUL and lone CR. The first gate that fails decides
 *   the side's outcome.
 * - **One pass, linear work.** Lines are read in place from the decoded text; quoted and flow
 *   scalars are scanned by state machines that carry their state across lines. Nothing is
 *   re-joined or rescanned, and every length is checked before a piece is appended.
 * - **Strict subset.** Anchors, aliases, tags, block scalars, comments, complex and quoted
 *   keys are errors, never skipped or expanded. Unity writes ` #` inside plain scalars (it has
 *   no comments), so plain scalars run to the end of the line.
 * - **Fixed messages.** An error names the line and a fixed reason, never the input text.
 */
import type { UnreadableCode } from "@lorehub/core";
import { DEFAULT_LIMITS, SNIFF_BYTES, type Limits } from "./limits.ts";

export type Node = Scalar | Mapping | Sequence | Ref;

/** A scalar's decoded text. Numbers are never converted; `plain` is false for quoted scalars. */
export interface Scalar {
  readonly k: "s";
  readonly text: string;
  readonly plain: boolean;
}

/**
 * A mapping in source order. A repeated key keeps its first value and is listed in `dups`
 * (not compared on either side). `malformedRef`: it has a `fileID` key but is not an exact
 * reference (9.4.3), so it is compared as ordinary data.
 */
export interface Mapping {
  readonly k: "m";
  readonly keys: string[];
  readonly values: Node[];
  readonly flow: boolean;
  dups?: Set<string>;
  malformedRef?: true;
}

export interface Sequence {
  readonly k: "q";
  readonly items: Node[];
  readonly flow: boolean;
  /**
   * Written in the compact nested form, as the item of a block sequence whose first item starts
   * on the owning item's line (`- - …`, G1.5 D2). Processor version 5 refused that form, and only
   * values containing it are compared by position (F167).
   */
  compact?: true;
}

/**
 * A reference: a mapping whose key set is exactly `{fileID}` or `{fileID, guid, type}`, with
 * plain canonical values. Exact texts, never converted.
 */
export interface Ref {
  readonly k: "r";
  readonly fileID: string;
  readonly guid?: string;
  readonly type?: string;
}

export interface Doc {
  /** Class ID from `!u!<classId>`, canonical decimal text. */
  readonly classId: string;
  /** fileID from `&<fileId>`, canonical signed 64-bit decimal text. */
  readonly fileId: string;
  readonly stripped: boolean;
  /** The type line (`GameObject:`), without the colon. */
  readonly type: string;
  readonly body: Mapping;
}

export interface ReadResult {
  docs: Doc[];
  /** Mappings with a `fileID` key that are not exact references. */
  malformedRefs: number;
  /** Mappings with a repeated key. */
  repeatedKeys: number;
}

/** A side that could not be read: `unsupported` (not a Unity text file) or `error`. */
export class ReadError extends Error {
  readonly kind: "unsupported" | "error";
  readonly code: UnreadableCode;
  constructor(kind: "unsupported" | "error", message: string, code: UnreadableCode = "other") {
    super(message);
    this.kind = kind;
    this.code = code;
  }
}

/**
 * Shared, immutable pieces of both sides of one comparison: mapping keys, key lists, short plain
 * scalars and references, each kept once. Editor files repeat these heavily (every Transform has
 * the same keys, most values are `0`, `1` or `{fileID: 0}`), so sharing them keeps the retained
 * model small. Nothing compares nodes by identity, so sharing changes no result. Every table is
 * bounded: past POOL_ENTRIES, new pieces are simply not shared.
 */
class Pool {
  private readonly keys = new Map<string, string>();
  private readonly shapes = new Map<string, string[]>();
  private readonly scalars = new Map<string, Scalar>();
  private readonly refs = new Map<string, Ref>();

  key(k: string): string {
    if (k.length > POOL_TEXT) return k;
    const hit = this.keys.get(k);
    if (hit !== undefined) return hit;
    if (this.keys.size < POOL_ENTRIES) this.keys.set(k, k);
    return k;
  }

  /** A finished mapping's key list (never changed after reading). Keys hold no line break, so the join is exact. */
  shape(keys: string[]): string[] {
    if (keys.length > POOL_SHAPE_KEYS) return keys.slice();
    const id = keys.join("\n");
    if (id.length > POOL_SHAPE_TEXT) return keys.slice();
    const hit = this.shapes.get(id);
    if (hit) return hit;
    const own = keys.slice();
    if (this.shapes.size < POOL_ENTRIES) this.shapes.set(id, own);
    return own;
  }

  plain(text: string): Scalar {
    if (text.length > POOL_TEXT) return { k: "s", text, plain: true };
    const hit = this.scalars.get(text);
    if (hit) return hit;
    const s: Scalar = { k: "s", text, plain: true };
    if (this.scalars.size < POOL_ENTRIES) this.scalars.set(text, s);
    return s;
  }

  ref(r: Ref): Ref {
    const id = r.guid === undefined ? r.fileID : `${r.fileID} ${r.guid} ${r.type}`;
    const hit = this.refs.get(id);
    if (hit) return hit;
    if (this.refs.size < POOL_ENTRIES) this.refs.set(id, r);
    return r;
  }
}

const POOL_ENTRIES = 65_536;
const POOL_TEXT = 64;
const POOL_SHAPE_KEYS = 32;
const POOL_SHAPE_TEXT = 512;

/** Values counted across both sides of one comparison (bounds two-sided memory), and the pieces they share. */
export class Budget {
  readonly limits: Limits;
  total = 0;
  readonly pool = new Pool();
  constructor(limits: Limits = DEFAULT_LIMITS) {
    this.limits = limits;
  }
}

const DIRECTIVE_YAML = "%YAML 1.1";
const DIRECTIVE_TAG = "%TAG !u! tag:unity3d.com,2011:";
const HEADER = /^--- !u!(0|[1-9][0-9]{0,9}) &(-?[0-9]{1,19})( stripped)?$/;
const TYPE_LINE = /^([A-Za-z][A-Za-z0-9_]*):( \{\})?$/;
const MAX_CLASS_ID = "4294967295";
const GUID = /^[0-9a-f]{32}$/;
const REF_TYPE = /^(0|[1-9][0-9]{0,9})$/;
/** Characters a block or flow key may not start with (9.2.3). */
const KEY_FIRST = "-?:,[]{}#&*!|>'\"%@`";
/** Characters a value may not start with: anchors, aliases, tags, block scalars, directives, comments, flow ends. */
const VALUE_FIRST = "&*!|>%@`#,]}";

const SP = 32, TAB = 9, LF = 10, CR = 13, SQ = 39, DQ = 34, BS = 92;

function startsWithBytes(bytes: Uint8Array, at: number, text: string): boolean {
  if (bytes.length < at + text.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

/** Position after a line end (LF or CRLF) at `at`, or -1. */
function lineEndAt(bytes: Uint8Array, at: number): number {
  if (bytes[at] === LF) return at + 1;
  if (bytes[at] === CR && bytes[at + 1] === LF) return at + 2;
  return -1;
}

/**
 * The input gate (9.2.1), in this order; the first failure decides:
 * 1. more than `maxFileBytes`: error, before anything is decoded;
 * 2. one leading UTF-8 BOM is removed;
 * 3. a NUL byte in the first 8 KiB: unsupported (binary);
 * 4. no `%YAML 1.1` and `%TAG !u! tag:unity3d.com,2011:` lines at the start (compared as
 *    bytes, so before decoding): unsupported (binary, another YAML, or not Unity);
 * 5. invalid UTF-8 (overlong, surrogate-encoded, truncated): error;
 * 6. a NUL anywhere, or a CR not followed by LF: error.
 * A file that has Unity's directives is a Unity text file: anything wrong after them is an error.
 */
export function decodeUnityText(bytes: Uint8Array, limits: Limits = DEFAULT_LIMITS): string {
  if (bytes.length > limits.maxFileBytes) throw new ReadError("error", `larger than the ${Math.floor(limits.maxFileBytes / 1048576)} MiB limit`);
  const body = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
  if (body.subarray(0, SNIFF_BYTES).indexOf(0) >= 0) throw new ReadError("unsupported", "binary file (a NUL byte in the first 8 KiB)", "unity_binary");
  let at = startsWithBytes(body, 0, DIRECTIVE_YAML) ? lineEndAt(body, DIRECTIVE_YAML.length) : -1;
  if (at > 0 && startsWithBytes(body, at, DIRECTIVE_TAG)) {
    const end = at + DIRECTIVE_TAG.length;
    at = end === body.length ? end : lineEndAt(body, end);
  } else at = -1;
  if (at < 0) throw new ReadError("unsupported", "not a Unity text-serialized file (no %YAML 1.1 and %TAG !u! lines)");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  } catch {
    throw new ReadError("error", "invalid UTF-8");
  }
  if (text.indexOf("\0") >= 0) throw new ReadError("error", "NUL character in the text");
  if (/\r(?!\n)/.test(text)) throw new ReadError("error", "carriage return without a line feed");
  return text;
}

/** Whether `s` is a canonical signed 64-bit decimal: no `+`, no leading zeros, no `-0`. */
export function isCanonicalInt64(s: string): boolean {
  if (!/^-?(0|[1-9][0-9]{0,18})$/.test(s) || s === "-0") return false;
  const neg = s.charCodeAt(0) === 45;
  const digits = neg ? s.slice(1) : s;
  return digits.length < 19 || digits <= (neg ? "9223372036854775808" : "9223372036854775807");
}

/** Read a whole file: the gate, then the documents. Throws ReadError. */
export function readUnityBytes(bytes: Uint8Array, budget: Budget = new Budget()): ReadResult {
  return new Parser(decodeUnityText(bytes, budget.limits), budget).read();
}

/** Read decoded text (after `decodeUnityText`). Throws ReadError. */
export function readUnityText(text: string, budget: Budget = new Budget()): ReadResult {
  return new Parser(text, budget).read();
}

class Parser {
  private readonly src: string;
  private readonly budget: Budget;
  private readonly pool: Pool;
  private readonly L: Limits;
  private nodes = 0;
  private malformedRefs = 0;
  private repeatedKeys = 0;

  // The current line: [ls, le) without its line end; `nx` starts the next line.
  private n = 1;
  private ls = 0;
  private le = 0;
  private nx = 0;
  /** Indentation of the current line; -1 for a blank line. */
  private ind = -1;
  private eof = false;

  // Flow state: the start of the outermost flow collection and the scan position.
  private flowStart = 0;
  private fp = 0;

  constructor(src: string, budget: Budget) {
    this.src = src;
    this.budget = budget;
    this.L = budget.limits;
    this.pool = budget.pool;
  }

  private fail(reason: string): never {
    throw new ReadError("error", `line ${this.n}: ${reason}`);
  }

  private count(): void {
    if (++this.nodes > this.L.maxNodes) this.fail("too many values in the file");
    if (++this.budget.total > this.L.maxNodesTotal) this.fail("too many values in the two versions together");
  }

  private depth(d: number): void {
    if (d > this.L.maxDepth) this.fail("nested too deeply");
  }

  // ---- Lines ----------------------------------------------------------------------------------

  private load(pos: number): void {
    const src = this.src;
    if (pos >= src.length) {
      this.eof = true;
      this.ls = this.le = this.nx = src.length;
      this.ind = -1;
      return;
    }
    this.eof = false;
    let e = src.indexOf("\n", pos);
    const next = e < 0 ? src.length : e + 1;
    if (e < 0) e = src.length;
    if (e - pos > this.L.maxLineLength) this.fail("line too long");
    if (e > pos && src.charCodeAt(e - 1) === CR) e--;
    this.ls = pos;
    this.le = e;
    this.nx = next;
    let i = pos;
    while (i < e && src.charCodeAt(i) === SP) i++;
    if (i === e) this.ind = -1;
    else {
      if (src.charCodeAt(i) === TAB) this.fail("tab in indentation");
      this.ind = i - pos;
    }
  }

  private advance(): void {
    this.n++;
    this.load(this.nx);
  }

  private skipBlank(): void {
    while (!this.eof && this.ind < 0) this.advance();
  }

  /** Continue after a value that ended at `end` on the current physical line: only spaces may follow. */
  private finishLine(end: number): void {
    const src = this.src;
    // The line a quoted or flow value ends on may be a later physical line than the one it
    // started on; it is bounded like every line (F137).
    const lineStart = src.lastIndexOf("\n", end - 1) + 1;
    let i = end;
    const stop = Math.min(src.length, lineStart + this.L.maxLineLength + 1);
    while (i < stop && src.charCodeAt(i) === SP) i++;
    if (i - lineStart > this.L.maxLineLength) this.fail("line too long");
    if (i < src.length && src.charCodeAt(i) !== LF && !(src.charCodeAt(i) === CR && src.charCodeAt(i + 1) === LF)) this.fail("unexpected text after a value");
    const nl = src.indexOf("\n", i);
    this.n++;
    this.load(nl < 0 ? src.length : nl + 1);
  }

  private isItem(t: number): boolean {
    return t < this.le && this.src.charCodeAt(t) === 45 && (t + 1 === this.le || this.src.charCodeAt(t + 1) === SP);
  }

  // ---- Documents ------------------------------------------------------------------------------

  read(): ReadResult {
    this.load(0);
    if (this.eof || this.src.slice(this.ls, this.le) !== DIRECTIVE_YAML) this.fail("expected %YAML 1.1");
    this.advance();
    if (this.eof || this.src.slice(this.ls, this.le) !== DIRECTIVE_TAG) this.fail("expected %TAG !u!");
    this.advance();
    const docs: Doc[] = [];
    for (;;) {
      this.skipBlank();
      if (this.eof) break;
      if (this.ind !== 0 || !this.src.startsWith("---", this.ls)) this.fail("expected a document header");
      const m = HEADER.exec(this.src.slice(this.ls, this.le));
      if (!m) this.fail("invalid document header");
      const [, classId, fileId, stripped] = m;
      if (classId.length === 10 && classId > MAX_CLASS_ID) this.fail("invalid class ID in a document header");
      if (!isCanonicalInt64(fileId)) this.fail("invalid fileID in a document header");
      if (docs.length >= this.L.maxDocuments) this.fail("too many documents");
      this.advance();
      if (this.eof || this.ind !== 0) this.fail("expected the object's type line");
      if (this.le - this.ls > this.L.maxKeyLength + 4) this.fail("invalid type line");
      const t = TYPE_LINE.exec(this.src.slice(this.ls, this.le));
      if (!t) this.fail("invalid type line");
      this.advance();
      let body: Mapping;
      if (t[2] !== undefined) body = this.newMapping(true, 1);
      else {
        this.skipBlank();
        body = this.eof || this.ind === 0 ? this.newMapping(false, 1) : (this.blockMapping(this.ind, 1, -1, true) as Mapping);
      }
      this.skipBlank();
      if (!this.eof && this.ind !== 0) this.fail("unexpected indentation");
      docs.push({ classId, fileId, stripped: stripped !== undefined, type: t[1], body });
    }
    return { docs, malformedRefs: this.malformedRefs, repeatedKeys: this.repeatedKeys };
  }

  // ---- Block collections ----------------------------------------------------------------------

  private newMapping(flow: boolean, depth: number): Mapping {
    this.depth(depth);
    this.count();
    return { k: "m", keys: [], values: [], flow };
  }

  /**
   * `chain`: a block sequence's place in a run of compact nested sequences (`- - …`, 1 = the
   * outermost); 0 for a flow sequence. Flow sequences and the indented nested form, which
   * processor version 5 already read, are bounded by `maxDepth` alone, as they were (F167).
   */
  private newSequence(flow: boolean, depth: number, chain: number): Sequence {
    this.depth(depth);
    if (chain > this.L.maxSequenceDepth) this.fail("sequences nested too deeply");
    this.count();
    return { k: "q", items: [], flow };
  }

  private scalar(text: string, plain: boolean): Scalar {
    this.count();
    return plain ? this.pool.plain(text) : { k: "s", text, plain };
  }

  /**
   * A block mapping at indentation `n`. With `first` >= 0, its first key starts on the current
   * line at column `n` (a `- key: value` sequence item) and ends at `first`.
   */
  private blockMapping(n: number, depth: number, first: number, body = false): Node {
    const map = this.newMapping(false, depth);
    const seen = new KeySet();
    if (first >= 0) this.entry(map, seen, this.ls + n, first, n, depth);
    for (;;) {
      this.skipBlank();
      if (this.eof || this.ind < n) break;
      if (this.ind > n) this.fail("unexpected indentation");
      const t = this.ls + n;
      if (this.isItem(t)) this.fail("unexpected sequence item");
      const c = this.keyEnd(t);
      if (c < 0) this.fail("expected a key");
      this.entry(map, seen, t, c, n, depth);
    }
    return body ? this.exact(map) : this.finish(map);
  }

  /** End of a block key starting at `t` on the current line: the first `: `, or a line-final `:`; -1 if none. */
  private keyEnd(t: number): number {
    const line = this.src.slice(t, this.le);
    const i = line.indexOf(": ");
    if (i >= 0) return t + i;
    return line.endsWith(":") ? this.le - 1 : -1;
  }

  private entry(map: Mapping, seen: KeySet, t: number, c: number, n: number, depth: number): void {
    if (c - t > this.L.maxKeyLength) this.fail("mapping key too long");
    const key = this.pool.key(this.src.slice(t, c));
    this.checkKey(key);
    const value = this.value(c + 1, n, depth, false);
    this.put(map, seen, key, value);
  }

  private put(map: Mapping, seen: KeySet, key: string, value: Node): void {
    if (seen.has(key, map.keys)) {
      if (!map.dups) {
        map.dups = new Set();
        this.repeatedKeys++;
      }
      map.dups.add(key);
      return;
    }
    seen.add(key, map.keys);
    map.keys.push(key);
    map.values.push(value);
  }

  private checkKey(key: string): void {
    if (key.length === 0) this.fail("empty mapping key");
    if (key.length > this.L.maxKeyLength) this.fail("mapping key too long");
    const first = key.charCodeAt(0), last = key.charCodeAt(key.length - 1);
    if (KEY_FIRST.includes(key[0]) || first === SP || first === TAB || last === SP || last === TAB) this.fail("unsupported mapping key");
  }

  /**
   * A value starting at `p` on the current line (after `key:` or `-`); `n` is the owner's
   * indentation.
   */
  private value(p: number, n: number, depth: number, inSequence: boolean): Node {
    const src = this.src;
    while (p < this.le && src.charCodeAt(p) === SP) p++;
    if (p >= this.le) {
      this.advance();
      this.skipBlank();
      if (!this.eof && this.ind > n) return this.isItem(this.ls + this.ind) ? this.blockSequence(this.ind, depth + 1, 1) : this.blockMapping(this.ind, depth + 1, -1);
      // Unity writes a mapping's sequence at the key's own indentation. In a sequence item, a
      // `- ` at the same indentation is the next item (an empty string is written `- `).
      if (!inSequence && !this.eof && this.ind === n && this.isItem(this.ls + n)) return this.blockSequence(n, depth + 1, 1);
      return this.scalar("", true);
    }
    const c = src.charCodeAt(p);
    if (c === SQ || c === DQ) {
      const q = this.scanQuoted(p, n, -1);
      const s = this.scalar(q.text, false);
      this.finishLine(q.end);
      return s;
    }
    if (c === 123 || c === 91) {
      this.flowStart = p;
      this.fp = p;
      const node = this.flowNode(n, depth + 1);
      this.finishLine(this.fp);
      return node;
    }
    if (VALUE_FIRST.includes(src[p])) this.fail("unsupported syntax (anchor, alias, tag, block scalar or comment)");
    if ((c === 45 || c === 63 || c === 58) && (p + 1 === this.le || src.charCodeAt(p + 1) === SP)) this.fail("unsupported syntax");
    return this.plain(p, n);
  }

  /**
   * A block sequence at indentation `n`. With `inline`, its first item starts on the current
   * line at column `n`, after the owning item's `- ` (the compact nested form `- - …`, D2).
   */
  private blockSequence(n: number, depth: number, chain: number, inline = false): Sequence {
    const seq = this.newSequence(false, depth, chain);
    if (inline) seq.compact = true;
    const src = this.src;
    for (let first = inline; ; first = false) {
      if (!first) {
        this.skipBlank();
        if (this.eof || this.ind < n) break;
        if (this.ind > n) this.fail("unexpected indentation");
      }
      const t = this.ls + n;
      if (!this.isItem(t)) break;
      const it = t + 2;
      if (it < this.le && src.charCodeAt(it) === SP) {
        let k = it;
        while (k < this.le && src.charCodeAt(k) === SP) k++;
        if (k < this.le) this.fail("unexpected indentation");
      }
      const c = it < this.le ? src.charCodeAt(it) : SP;
      if (c === SP) {
        seq.items.push(this.value(t + 1, n, depth, true));
        continue;
      }
      // `- - …`: the item is a sequence whose first item is on this line, at column n + 2.
      if (this.isItem(it)) {
        seq.items.push(this.blockSequence(n + 2, depth + 1, chain + 1, true));
        continue;
      }
      if (c === SQ || c === DQ || c === 123 || c === 91) {
        seq.items.push(this.value(it, n, depth, true));
        continue;
      }
      const k = this.keyEnd(it);
      seq.items.push(k >= 0 ? this.blockMapping(n + 2, depth + 1, k) : this.value(it, n, depth, true));
    }
    return exactSeq(seq);
  }

  /**
   * A plain scalar: the rest of the line, trailing spaces removed, folded with continuation
   * lines indented more than `n` (a line break is a space, each blank line a newline).
   */
  private plain(p: number, n: number): Scalar {
    const src = this.src, max = this.L.maxScalarLength;
    let e = this.le;
    while (e > p && src.charCodeAt(e - 1) === SP) e--;
    const first = src.slice(p, e);
    if (first.includes(": ") || first.endsWith(":")) this.fail("unsupported syntax (a plain value with a colon)");
    if (first.length > max) this.fail("value too long");
    // Built only for a multi-line value: most are one line and need no builder (no garbage).
    let text: TextBuilder | undefined;
    this.advance();
    for (;;) {
      let blanks = 0;
      while (!this.eof && this.ind < 0) {
        blanks++;
        this.advance();
      }
      if (this.eof || this.ind <= n) break;
      const s = this.ls + this.ind;
      let f = this.le;
      while (f > s && src.charCodeAt(f - 1) === SP) f--;
      const piece = src.slice(s, f);
      if (piece.includes(": ") || piece.endsWith(":")) this.fail("unsupported syntax (a plain value with a colon)");
      if (!text) {
        text = new TextBuilder(max, () => this.fail("value too long"));
        text.add(first);
      }
      text.breaks(blanks);
      text.add(piece);
      this.advance();
    }
    return this.scalar(text ? text.done() : first, true);
  }

  // ---- Quoted scalars -------------------------------------------------------------------------

  /**
   * A single- or double-quoted scalar from the quote at `p`, decoded with YAML folding. Lines
   * after the first must be indented more than `n` (or blank). `stopAt` >= 0: the scan may not
   * pass this position (a flow collection's source bound). Returns the text and the position
   * after the closing quote. Linear: each character is visited once.
   */
  private scanQuoted(p: number, n: number, stopAt: number): { text: string; end: number } {
    const src = this.src, len = src.length, max = this.L.maxScalarLength, maxLine = this.L.maxLineLength;
    const dq = src.charCodeAt(p) === DQ;
    const out = new TextBuilder(max, () => this.fail("value too long"));
    let i = p + 1;
    let lineStart = this.ls;
    const append = (s: string): void => out.add(s);
    // After a line break at `q`: blank lines, then the continuation line's first character.
    const next = (q: number): { at: number; blanks: number } => {
      let blanks = 0;
      for (;;) {
        this.n++;
        lineStart = q;
        let k = q;
        // A physical line inside a quoted value, blank or not, is bounded like any other (F137).
        const stop = Math.min(len, q + maxLine + 1);
        while (k < stop && src.charCodeAt(k) === SP) k++;
        if (k - q > maxLine) this.fail("line too long");
        if (k >= len) this.fail("unterminated quoted value");
        const c = src.charCodeAt(k);
        if (c === TAB) this.fail("tab in indentation");
        if (c === LF || c === CR) {
          blanks++;
          if (out.length + blanks > max) this.fail("value too long");
          q = c === CR ? k + 2 : k + 1;
          continue;
        }
        // A line at or below the owner's indentation may only close this value (D1): Unity
        // writes a string that ends in a line break with its closing quote at column 0.
        if (k - q <= n && !this.closesAt(k, dq, stopAt >= 0)) this.fail("unterminated quoted value");
        return { at: k, blanks };
      }
    };
    for (;;) {
      let j = i;
      while (j < len) {
        const c = src.charCodeAt(j);
        if (c === LF || c === CR || (dq ? c === DQ || c === BS : c === SQ)) break;
        j++;
      }
      if (j - lineStart > maxLine) this.fail("line too long");
      if (stopAt >= 0 && j > stopAt) this.fail("flow value too long");
      if (j >= len) this.fail("unterminated quoted value");
      const c = src.charCodeAt(j);
      if (c === LF || c === CR) {
        let k = j;
        while (k > i && (src.charCodeAt(k - 1) === SP || src.charCodeAt(k - 1) === TAB)) k--;
        append(src.slice(i, k));
        const r = next(c === CR ? j + 2 : j + 1);
        out.breaks(r.blanks);
        i = r.at;
        continue;
      }
      append(src.slice(i, j));
      if (!dq) {
        if (src.charCodeAt(j + 1) === SQ) {
          append("'");
          i = j + 2;
          continue;
        }
        return { text: out.done(), end: j + 1 };
      }
      if (c === DQ) return { text: out.done(), end: j + 1 };
      const e = src.charCodeAt(j + 1);
      if (e === LF || e === CR) {
        // An escaped line break joins the lines without a space; blank lines still count.
        const r = next(e === CR ? j + 3 : j + 2);
        out.newlines(r.blanks);
        i = r.at;
        continue;
      }
      const [decoded, width] = this.escape(j);
      append(decoded);
      i = j + 1 + width;
    }
  }

  /**
   * Whether an under-indented continuation line starting at `k` is only this scalar's closing
   * quote (G1.5 D1): `'` not followed by `'` (an escaped quote), or `"` (the line's first
   * character, so never escaped), then nothing but spaces before the end of the line. In a flow
   * collection the quote may instead be followed by the collection's own `,`, `]` or `}`, which
   * the flow parser then checks as usual. Any other under-indented line is still an error.
   */
  private closesAt(k: number, dq: boolean, inFlow: boolean): boolean {
    const src = this.src, len = src.length;
    const c = src.charCodeAt(k);
    if (dq ? c !== DQ : c !== SQ || src.charCodeAt(k + 1) === SQ) return false;
    let i = k + 1;
    while (i < len && src.charCodeAt(i) === SP) i++;
    if (i >= len) return true;
    const d = src.charCodeAt(i);
    if (d === LF || (d === CR && src.charCodeAt(i + 1) === LF)) return true;
    return inFlow && (d === 44 || d === 93 || d === 125);
  }

  /** The escape at the backslash `j`: its text and the characters it takes after the backslash. */
  private escape(j: number): [string, number] {
    const src = this.src;
    const e = src[j + 1];
    const simple = SIMPLE_ESCAPES.get(e);
    if (simple !== undefined) return [simple, 1];
    const width = e === "x" ? 2 : e === "u" ? 4 : e === "U" ? 8 : 0;
    if (!width) this.fail("invalid escape in a double-quoted value");
    let cp = 0;
    for (let k = 0; k < width; k++) {
      const h = HEX.indexOf(src[j + 2 + k] ?? "");
      if (h < 0) this.fail("invalid escape in a double-quoted value");
      cp = cp * 16 + (h > 15 ? h - 6 : h);
    }
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) this.fail("invalid code point in a double-quoted value");
    return [String.fromCodePoint(cp), 1 + width];
  }

  // ---- Flow collections -----------------------------------------------------------------------

  private flowLimit(): void {
    if (this.fp - this.flowStart > this.L.maxFlowSource) this.fail("flow value too long");
  }

  /** Spaces and line breaks inside a flow collection; lines must be indented more than `n`. */
  private flowSpace(n: number): void {
    const src = this.src, len = src.length;
    for (;;) {
      let c = src.charCodeAt(this.fp);
      while (c === SP) c = src.charCodeAt(++this.fp);
      if (c === TAB) this.fail("tab in a flow value");
      if (c !== LF && c !== CR) break;
      this.fp += c === CR ? 2 : 1;
      this.n++;
      const q = this.fp;
      while (this.fp < len && src.charCodeAt(this.fp) === SP) this.fp++;
      const d = src.charCodeAt(this.fp);
      if (this.fp >= len) this.fail("unterminated flow value");
      if (d !== LF && d !== CR && this.fp - q <= n) this.fail("unterminated flow value");
      this.flowLimit();
    }
    this.flowLimit();
  }

  private flowNode(n: number, depth: number): Node {
    const src = this.src;
    this.flowSpace(n);
    const c = src.charCodeAt(this.fp);
    if (c === 123) return this.flowMapping(n, depth);
    if (c === 91) return this.flowSequence(n, depth);
    if (c === SQ || c === DQ) {
      const q = this.scanQuoted(this.fp, n, this.flowStart + this.L.maxFlowSource);
      this.fp = q.end;
      this.flowLimit();
      return this.scalar(q.text, false);
    }
    if (Number.isNaN(c) || VALUE_FIRST.includes(src[this.fp]) || c === 123 || c === 91 || c === LF || c === CR) this.fail("expected a value in a flow collection");
    if ((c === 45 || c === 63 || c === 58) && src.charCodeAt(this.fp + 1) === SP) this.fail("unsupported syntax in a flow collection");
    const start = this.fp;
    let j = start;
    const stop = Math.min(src.length, this.flowStart + this.L.maxFlowSource + 1);
    for (; j < stop; j++) {
      const d = src.charCodeAt(j);
      if (d === 44 || d === 93 || d === 125 || d === LF || d === CR) break;
      if (d === 91 || d === 123) this.fail("unsupported syntax in a flow collection");
      if (d === 58 && src.charCodeAt(j + 1) === SP) this.fail("unsupported syntax in a flow collection");
    }
    this.fp = j;
    this.flowLimit();
    let e = j;
    while (e > start && src.charCodeAt(e - 1) === SP) e--;
    return this.scalar(src.slice(start, e), true);
  }

  private flowMapping(n: number, depth: number): Node {
    const src = this.src;
    const map = this.newMapping(true, depth);
    const seen = new KeySet();
    this.fp++;
    this.flowSpace(n);
    if (src.charCodeAt(this.fp) === 125) {
      this.fp++;
      return this.finish(map);
    }
    // Every parsed entry counts, a repeated key included (it is read, though not kept; F137).
    for (let entries = 0; ; entries++) {
      if (entries >= this.L.maxFlowEntries) this.fail("too many entries in a flow collection");
      this.flowSpace(n);
      const start = this.fp;
      let j = start;
      const stop = Math.min(src.length, start + this.L.maxKeyLength + 1);
      for (; j < stop; j++) {
        const d = src.charCodeAt(j);
        if (d === 58) break;
        if (d === 44 || d === 91 || d === 93 || d === 123 || d === 125 || d === LF || d === CR || d === SQ || d === DQ) this.fail("expected a key in a flow mapping");
      }
      if (j >= stop || src.charCodeAt(j) !== 58) this.fail(j - start > this.L.maxKeyLength ? "mapping key too long" : "expected a key in a flow mapping");
      const key = this.pool.key(src.slice(start, j));
      this.checkKey(key);
      this.fp = j + 1;
      const after = src.charCodeAt(this.fp);
      let value: Node;
      if (after === 44 || after === 125) value = this.scalar("", true);
      else if (after === SP || after === LF || after === CR) {
        this.flowSpace(n);
        const d = src.charCodeAt(this.fp);
        value = d === 44 || d === 125 ? this.scalar("", true) : this.flowNode(n, depth + 1);
      } else this.fail("expected a space after a key in a flow mapping");
      this.put(map, seen, key, value);
      this.flowSpace(n);
      const d = src.charCodeAt(this.fp++);
      if (d === 125) break;
      if (d !== 44) this.fail("expected , or } in a flow mapping");
    }
    this.flowLimit();
    return this.finish(map);
  }

  /** Flow sequences nest within `maxDepth` only, as before D2: `maxSequenceDepth` is for block sequences. */
  private flowSequence(n: number, depth: number): Sequence {
    const src = this.src;
    const seq = this.newSequence(true, depth, 0);
    this.fp++;
    this.flowSpace(n);
    if (src.charCodeAt(this.fp) === 93) {
      this.fp++;
      return seq;
    }
    for (;;) {
      if (seq.items.length >= this.L.maxFlowEntries) this.fail("too many entries in a flow collection");
      seq.items.push(this.flowNode(n, depth + 1));
      this.flowSpace(n);
      const d = src.charCodeAt(this.fp++);
      if (d === 93) break;
      if (d !== 44) this.fail("expected , or ] in a flow sequence");
    }
    this.flowLimit();
    return exactSeq(seq);
  }

  // ---- References -----------------------------------------------------------------------------

  /**
   * A finished mapping with exactly sized arrays. Arrays grown by push keep spare capacity (a
   * one-key mapping's two arrays hold about 300 bytes); its key list is shared (Pool).
   */
  private exact(map: Mapping): Mapping {
    const m = map as { keys: string[]; values: Node[] };
    m.keys = this.pool.shape(map.keys);
    m.values = map.values.slice();
    return map;
  }

  /** A finished mapping: an exact reference becomes a Ref; another mapping with a `fileID` key is a malformed reference. */
  private finish(map: Mapping): Node {
    const i = map.keys.indexOf("fileID");
    if (i < 0) return this.exact(map);
    const ref = asRef(map);
    if (ref) return this.pool.ref(ref);
    map.malformedRef = true;
    this.malformedRefs++;
    return this.exact(map);
  }
}


/**
 * A scalar's decoded text, accumulated in bounded chunks (F133). Appending to one string makes
 * V8 build a rope: one 32-byte node per piece, so a value written as millions of escapes or
 * one-character lines held hundreds of MiB for 16 MiB of text. Here at most CHUNK_PIECES pieces
 * are pending before they are joined into one flat string, and at most CHUNK_PIECES chunks are
 * kept before they are joined in turn, so the memory is about the text's own size, with a fixed
 * overhead. `length` is checked against `max` before each piece is kept.
 */
class TextBuilder {
  length = 0;
  private pieces: string[] = [];
  private chunks: string[] = [];
  private readonly max: number;
  private readonly tooLong: () => never;

  constructor(max: number, tooLong: () => never) {
    this.max = max;
    this.tooLong = tooLong;
  }

  add(s: string): void {
    if (s.length === 0) return;
    if (this.length + s.length > this.max) this.tooLong();
    this.length += s.length;
    this.pieces.push(s);
    if (this.pieces.length >= CHUNK_PIECES) this.flush();
  }

  /** A folded line break: one space, or a newline per blank line. */
  breaks(blanks: number): void {
    if (blanks) this.newlines(blanks);
    else this.add(" ");
  }

  newlines(n: number): void {
    if (this.length + n > this.max) this.tooLong(); // before the newlines are made
    if (n) this.add("\n".repeat(n));
  }

  private flush(): void {
    if (!this.pieces.length) return;
    this.chunks.push(this.pieces.join(""));
    this.pieces = [];
    if (this.chunks.length >= CHUNK_PIECES) this.chunks = [this.chunks.join("")];
  }

  done(): string {
    this.flush();
    return this.chunks.length === 1 ? this.chunks[0] : this.chunks.join("");
  }
}

const CHUNK_PIECES = 4096;

function exactSeq(seq: Sequence): Sequence {
  (seq as { items: Node[] }).items = seq.items.slice();
  return seq;
}

function plainText(v: Node | undefined): string | undefined {
  return v !== undefined && v.k === "s" && v.plain ? v.text : undefined;
}

/** The reference a mapping is, under 9.4.3, or undefined. */
function asRef(map: Mapping): Ref | undefined {
  if (map.dups) return undefined;
  const { keys, values } = map;
  const fileID = plainText(values[keys.indexOf("fileID")]);
  if (fileID === undefined || !isCanonicalInt64(fileID)) return undefined;
  if (keys.length === 1) return { k: "r", fileID };
  if (keys.length !== 3) return undefined;
  const gi = keys.indexOf("guid"), ti = keys.indexOf("type");
  if (gi < 0 || ti < 0) return undefined;
  const guid = plainText(values[gi]), type = plainText(values[ti]);
  if (guid === undefined || !GUID.test(guid) || type === undefined || !REF_TYPE.test(type)) return undefined;
  return { k: "r", fileID, guid, type };
}

/** The keys of a mapping being built: a linear scan while small, a set after. */
class KeySet {
  private set: Set<string> | undefined;
  has(key: string, keys: string[]): boolean {
    return this.set ? this.set.has(key) : keys.includes(key);
  }
  add(key: string, keys: string[]): void {
    if (this.set) this.set.add(key);
    else if (keys.length >= 8) this.set = new Set([...keys, key]);
  }
}

const HEX = "0123456789abcdefABCDEF";

/** YAML 1.1 double-quoted escapes (`\/` is YAML 1.2 only and refused). */
const SIMPLE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["0", "\0"], ["a", "\x07"], ["b", "\b"], ["t", "\t"], ["n", "\n"], ["v", "\v"], ["f", "\f"], ["r", "\r"],
  ["e", "\x1b"], [" ", " "], ['"', '"'], ["\\", "\\"],
  ["N", String.fromCharCode(0x85)], ["_", String.fromCharCode(0xa0)], ["L", String.fromCharCode(0x2028)], ["P", String.fromCharCode(0x2029)],
]);
