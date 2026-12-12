// LoreHub Track Y1 FEASIBILITY PROTOTYPE, not production code: not registered as a handler,
// not imported by any package, not reviewed for production use. It exists to measure what
// a reader for Unity's YAML subset costs, against real editor output.
//
// Rules taken from the editor evidence (docs/design/unity-diff-research.md):
// - documents start at column 0 with `--- !u!<class> &<fileID>`, optionally ` stripped`;
// - fileIDs stay decimal text; a header fileID outside signed 64-bit range is an error;
// - plain scalars run to the end of the line: Unity writes no comments, so ` #` is text;
// - a plain or quoted scalar continues on more-indented lines (YAML folding);
// - anchors, aliases, tags inside documents and block scalars are rejected, never expanded;
// - every scalar keeps its source text next to its decoded text.

export interface Limits {
  maxDocuments: number;
  maxDepth: number;
  maxScalarLength: number;
}

export const DEFAULT_LIMITS: Limits = { maxDocuments: 1_000_000, maxDepth: 64, maxScalarLength: 1 << 20 };

export type Node = Scalar | Mapping | Sequence;
export interface Scalar { kind: "scalar"; style: "plain" | "single" | "double"; text: string; source: string; line: number }
export interface Mapping { kind: "map"; entries: Array<[string, Node]>; line: number }
export interface Sequence { kind: "seq"; items: Node[]; line: number }
export interface Doc { classId: string; fileId: string; stripped: boolean; type: string; body: Mapping; line: number }
export type Result = { ok: true; docs: Doc[] } | { ok: false; line: number; message: string };

class Fail extends Error {
  readonly line: number;
  constructor(line: number, message: string) { super(message); this.line = line; }
}

const HEADER = /^--- !u!(\d{1,10}) &(-?\d{1,19})( stripped)?$/;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

interface Line { n: number; indent: number; text: string } // text without indentation

export function parseUnityYaml(source: string, limits: Limits = DEFAULT_LIMITS): Result {
  try {
    return { ok: true, docs: parse(source, limits) };
  } catch (e) {
    if (e instanceof Fail) return { ok: false, line: e.line, message: e.message };
    throw e;
  }
}

function parse(source: string, limits: Limits): Doc[] {
  const raw = source.replace(/^﻿/, "").split("\n").map((l) => l.replace(/\r$/, ""));
  const docs: Doc[] = [];
  let i = 0;
  for (; i < raw.length && !raw[i]!.startsWith("---"); i++) {
    const l = raw[i]!;
    if (l !== "" && l !== "%YAML 1.1" && l !== "%TAG !u! tag:unity3d.com,2011:") throw new Fail(i + 1, "unexpected content before the first document");
  }
  while (i < raw.length) {
    const m = HEADER.exec(raw[i]!);
    if (!m) throw new Fail(i + 1, "invalid document header");
    const id = BigInt(m[2]!);
    if (id < INT64_MIN || id > INT64_MAX || /^-?0\d/.test(m[2]!) || m[2] === "-0") throw new Fail(i + 1, "fileID out of range or not canonical");
    if (docs.length === limits.maxDocuments) throw new Fail(i + 1, "document count limit");
    const start = i + 1;
    let end = start;
    while (end < raw.length && !raw[end]!.startsWith("---")) end++;
    const lines: Line[] = [];
    for (let k = start; k < end; k++) {
      const t = raw[k]!;
      if (t.includes("\t") && /^\s*\t/.test(t)) throw new Fail(k + 1, "tab indentation");
      const indent = t.length - t.trimStart().length;
      lines.push({ n: k + 1, indent, text: t.slice(indent) });
    }
    while (lines.length && lines[lines.length - 1]!.text === "") lines.pop();
    const head = lines[0];
    const typed = head && head.indent === 0 ? /^([A-Za-z_][A-Za-z0-9_]*):( \{\})?$/.exec(head.text) : null;
    if (!typed) throw new Fail(start + 1, "expected the object's type name");
    const p = new BlockParser(lines, limits);
    p.pos = 1;
    const body: Mapping = typed[2] ? { kind: "map", entries: [], line: head!.n } : p.mapping(2, 1, head!.n);
    if (p.pos < lines.length) throw new Fail(lines[p.pos]!.n, "unexpected indentation");
    docs.push({ classId: m[1]!, fileId: m[2]!, stripped: Boolean(m[3]), type: typed[1]!, body, line: start });
    i = end;
  }
  return docs;
}

class BlockParser {
  pos = 0;
  private readonly lines: Line[];
  private readonly limits: Limits;
  constructor(lines: Line[], limits: Limits) { this.lines = lines; this.limits = limits; }

  private depth(d: number, line: number): void {
    if (d > this.limits.maxDepth) throw new Fail(line, "nesting depth limit");
  }

  mapping(indent: number, depth: number, line: number): Mapping {
    this.depth(depth, line);
    const out: Mapping = { kind: "map", entries: [], line };
    while (this.pos < this.lines.length) {
      const l = this.lines[this.pos]!;
      if (l.text === "") { this.pos++; continue; }
      if (l.indent < indent) break;
      if (l.indent > indent) throw new Fail(l.n, "unexpected indentation");
      if (l.text.startsWith("- ") || l.text === "-") break; // a sequence owned by the parent key
      this.entry(out, l.text, indent, depth, l.n);
    }
    return out;
  }

  // One `key: value` (or `key:`) whose first line is `text` at `indent`.
  private entry(out: Mapping, text: string, indent: number, depth: number, n: number): void {
    const colon = keyEnd(text);
    if (colon < 0) throw new Fail(n, "expected a key");
    const key = text.slice(0, colon);
    const rest = text.slice(colon + 1).replace(/^ /, "");
    this.pos++;
    out.entries.push([key, this.value(rest, indent, depth, n)]);
  }

  // `inSequence`: the value of a `- ` item. A following `- ` at the same indentation is then a
  // sibling item, not a sequence nested in this one (Unity writes empty strings as `- `).
  private value(rest: string, indent: number, depth: number, n: number, inSequence = false): Node {
    if (rest === "" || rest.trim() === "") {
      const next = this.peekNonEmpty();
      if (next && next.indent > indent) return this.block(next.indent, depth + 1, next.n);
      if (!inSequence && next && next.indent === indent && (next.text.startsWith("- ") || next.text === "-")) return this.sequence(indent, depth + 1, next.n);
      return { kind: "scalar", style: "plain", text: "", source: rest, line: n };
    }
    return this.inline(rest, indent, depth, n);
  }

  private block(indent: number, depth: number, n: number): Node {
    const l = this.lines[this.pos]!;
    return l.text.startsWith("- ") || l.text === "-" ? this.sequence(indent, depth, n) : this.mapping(indent, depth, n);
  }

  private sequence(indent: number, depth: number, line: number): Sequence {
    this.depth(depth, line);
    const out: Sequence = { kind: "seq", items: [], line };
    while (this.pos < this.lines.length) {
      const l = this.lines[this.pos]!;
      if (l.text === "") { this.pos++; continue; }
      if (l.indent !== indent || !(l.text.startsWith("- ") || l.text === "-")) break;
      const item = l.text === "-" ? "" : l.text.slice(2);
      if (item !== "" && keyEnd(item) >= 0 && !/^['"{\[]/.test(item)) {
        // `- key: value` starts a mapping whose entries sit at indent + 2
        const map: Mapping = { kind: "map", entries: [], line: l.n };
        this.depth(depth + 1, l.n);
        this.entry(map, item, indent + 2, depth + 1, l.n);
        const more = this.mapping(indent + 2, depth + 1, l.n);
        map.entries.push(...more.entries);
        out.items.push(map);
      } else {
        this.pos++;
        out.items.push(this.value(item, indent, depth, l.n, true));
      }
    }
    return out;
  }

  private peekNonEmpty(): Line | undefined {
    for (let k = this.pos; k < this.lines.length; k++) if (this.lines[k]!.text !== "") return this.lines[k];
    return undefined;
  }

  // A value on the key's line, with continuation lines more indented than `indent`.
  private inline(first: string, indent: number, depth: number, n: number): Node {
    const c = first[0]!;
    if ("&*!|>%@`".includes(c)) throw new Fail(n, "anchors, aliases, tags and block scalars are not supported");
    const parts = [first];
    if (c === "'" || c === '"') {
      while (!quotedComplete(parts.join("\n")) && this.pos < this.lines.length && (this.lines[this.pos]!.indent > indent || this.lines[this.pos]!.text === "")) {
        parts.push(this.lines[this.pos]!.text);
        this.pos++;
      }
      const src = parts.join("\n");
      if (!quotedComplete(src)) throw new Fail(n, "unterminated quoted scalar");
      return this.scalar(c === "'" ? "single" : "double", src, n);
    }
    if (c === "{" || c === "[") {
      while (!flowComplete(parts.join(" ")) && this.pos < this.lines.length && this.lines[this.pos]!.indent > indent) {
        parts.push(this.lines[this.pos]!.text);
        this.pos++;
      }
      const flow = new FlowParser(parts.join(" "), n, this.limits);
      const node = flow.node(depth + 1);
      flow.end();
      return node;
    }
    while (this.pos < this.lines.length) {
      const l = this.lines[this.pos]!;
      if (l.text !== "" && l.indent <= indent) break;
      if (l.text === "" && !(this.peekAfterBlank(indent))) break;
      parts.push(l.text);
      this.pos++;
    }
    return this.scalar("plain", parts.join("\n"), n);
  }

  private peekAfterBlank(indent: number): boolean {
    for (let k = this.pos; k < this.lines.length; k++) if (this.lines[k]!.text !== "") return this.lines[k]!.indent > indent;
    return false;
  }

  private scalar(style: Scalar["style"], source: string, n: number): Scalar {
    if (source.length > this.limits.maxScalarLength) throw new Fail(n, "scalar length limit");
    return { kind: "scalar", style, text: decode(style, source, n), source, line: n };
  }
}

class FlowParser {
  private i = 0;
  private readonly s: string;
  private readonly n: number;
  private readonly limits: Limits;
  constructor(s: string, n: number, limits: Limits) { this.s = s; this.n = n; this.limits = limits; }

  node(depth: number): Node {
    if (depth > this.limits.maxDepth) throw new Fail(this.n, "nesting depth limit");
    this.ws();
    const c = this.s[this.i];
    if (c === "{") {
      this.i++;
      const out: Mapping = { kind: "map", entries: [], line: this.n };
      this.ws();
      if (this.s[this.i] === "}") { this.i++; return out; }
      for (;;) {
        this.ws();
        const k = this.s.indexOf(":", this.i);
        if (k < 0) throw new Fail(this.n, "expected a key in a flow mapping");
        const key = this.s.slice(this.i, k).trim();
        this.i = k + 1;
        out.entries.push([key, this.node(depth + 1)]);
        this.ws();
        const d = this.s[this.i++];
        if (d === "}") return out;
        if (d !== ",") throw new Fail(this.n, "expected , or } in a flow mapping");
      }
    }
    if (c === "[") {
      this.i++;
      const out: Sequence = { kind: "seq", items: [], line: this.n };
      this.ws();
      if (this.s[this.i] === "]") { this.i++; return out; }
      for (;;) {
        out.items.push(this.node(depth + 1));
        this.ws();
        const d = this.s[this.i++];
        if (d === "]") return out;
        if (d !== ",") throw new Fail(this.n, "expected , or ] in a flow sequence");
      }
    }
    if (c === "'" || c === '"') {
      let j = this.i + 1;
      while (j < this.s.length) {
        if (c === '"' && this.s[j] === "\\") { j += 2; continue; }
        if (this.s[j] === c) { if (c === "'" && this.s[j + 1] === "'") { j += 2; continue; } break; }
        j++;
      }
      if (j >= this.s.length) throw new Fail(this.n, "unterminated quoted scalar");
      const src = this.s.slice(this.i, j + 1);
      this.i = j + 1;
      return { kind: "scalar", style: c === "'" ? "single" : "double", text: decode(c === "'" ? "single" : "double", src, this.n), source: src, line: this.n };
    }
    if (c !== undefined && "&*!|>".includes(c)) throw new Fail(this.n, "anchors, aliases, tags and block scalars are not supported");
    let j = this.i;
    while (j < this.s.length && !",}]".includes(this.s[j]!)) j++;
    const src = this.s.slice(this.i, j).trim();
    this.i = j;
    return { kind: "scalar", style: "plain", text: src, source: src, line: this.n };
  }

  end(): void {
    this.ws();
    if (this.i !== this.s.length) throw new Fail(this.n, "content after a flow collection");
  }

  private ws(): void {
    while (this.s[this.i] === " ") this.i++;
  }
}

// Index of the colon ending a block key: the first ": " or a trailing ":".
function keyEnd(text: string): number {
  if (/^['"{\[]/.test(text)) return -1;
  const k = text.indexOf(": ");
  if (k >= 0) return k;
  return text.endsWith(":") ? text.length - 1 : -1;
}

function quotedComplete(s: string): boolean {
  const q = s[0];
  for (let j = 1; j < s.length; j++) {
    if (q === '"' && s[j] === "\\") { j++; continue; }
    if (s[j] === q) {
      if (q === "'" && s[j + 1] === "'") { j++; continue; }
      if (s.slice(j + 1).trim() !== "") throw new Fail(0, "content after a quoted scalar");
      return true;
    }
  }
  return false;
}

function flowComplete(s: string): boolean {
  let depth = 0;
  let quote = "";
  for (let j = 0; j < s.length; j++) {
    const c = s[j]!;
    if (quote) {
      if (quote === '"' && c === "\\") { j++; continue; }
      if (c === quote) quote = "";
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
  }
  return depth === 0;
}

// YAML line folding: one line break is a space, each further empty line a newline.
function fold(lines: string[]): string {
  let out = lines[0]!;
  let blanks = 0;
  for (let k = 1; k < lines.length; k++) {
    const l = lines[k]!.trim();
    if (l === "") { blanks++; continue; }
    out += blanks ? "\n".repeat(blanks) : " ";
    out += l;
    blanks = 0;
  }
  return out + "\n".repeat(blanks);
}

function decode(style: Scalar["style"], source: string, n: number): string {
  if (style === "plain") return fold(source.split("\n")).trimEnd();
  const body = source.slice(1, -1);
  if (style === "single") return fold(body.split("\n")).replace(/''/g, "'");
  // double-quoted: fold first (an escaped line end joins without a space), then unescape
  const folded = fold(body.split("\n").map((l, k, a) => (k < a.length - 1 && /(^|[^\\])(\\\\)*\\$/.test(l) ? l.slice(0, -1) + "\u0000JOIN" : l))).replace(/\u0000JOIN ?/g, "");
  let out = "";
  for (let j = 0; j < folded.length; j++) {
    const c = folded[j]!;
    if (c !== "\\") { out += c; continue; }
    const e = folded[++j];
    const simple: Record<string, string> = { "0": "\0", a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\u0085", _: " ", L: " ", P: " " };
    if (e !== undefined && e in simple) { out += simple[e]; continue; }
    const width = e === "x" ? 2 : e === "u" ? 4 : e === "U" ? 8 : 0;
    const hex = folded.slice(j + 1, j + 1 + width);
    if (!width || !new RegExp(`^[0-9A-Fa-f]{${width}}$`).test(hex)) throw new Fail(n, "invalid escape in a double-quoted scalar");
    const cp = parseInt(hex, 16);
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw new Fail(n, "invalid code point in a double-quoted scalar");
    out += String.fromCodePoint(cp);
    j += width;
  }
  return out;
}
