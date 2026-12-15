/**
 * A lossless reader for Godot's text resource syntax (`.tscn`, `.tres`, format 3 and 4):
 * `[tag key=value ...]` section headers and `key = value` property lines, with values in
 * Godot's Variant text syntax.
 *
 * Nothing is interpreted here: numbers keep their source text (no float conversion), strings
 * are decoded but keep their kind (String, StringName `&"…"`, NodePath `^"…"`), and
 * constructors such as `Vector2(1, 2)`, `ExtResource("1_abc")` or `Array[int]([1])` stay calls
 * by name. Input is untrusted: nesting is bounded and every failure is a ParseError with a line
 * number, never a crash.
 */

export type Value =
  | { t: "num"; text: string }
  | { t: "str"; v: string; p: "" | "&" | "^" }
  | { t: "id"; name: string }
  | { t: "call"; name: string; typeArgs?: Value[]; args: Value[] }
  | { t: "pair"; k: Value; v: Value }
  | { t: "arr"; items: Value[] }
  | { t: "dict"; entries: [Value, Value][] };

export interface Prop {
  key: string;
  value: Value;
}

export interface Section {
  tag: string;
  attrs: Map<string, Value>;
  props: Prop[];
  /** 1-based line of the section header. */
  line: number;
}

export class ParseError extends Error {
  readonly line: number;
  constructor(message: string, line: number) {
    super(`${message} (line ${line})`);
    this.name = "ParseError";
    this.line = line;
  }
}

/** The deepest nesting of arrays, dictionaries and constructors accepted. */
export const MAX_DEPTH = 64;

const NUMBER = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|inf|nan|0[xX][0-9a-fA-F]+)$/;
const isIdStart = (c: string) => (c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || c === "_";
const isIdChar = (c: string) => isIdStart(c) || (c >= "0" && c <= "9");
const isDigit = (c: string) => c >= "0" && c <= "9";

/** Parse a whole document into its sections, in file order. Throws ParseError. */
export function parseDocument(text: string): Section[] {
  return new Reader(text).document();
}

/** One `key=value` line of a ConfigFile text (project.godot): `section` is "" before the first `[section]`. */
export interface ConfigEntry {
  section: string;
  key: string;
  value: Value;
  /** 1-based line of the key. */
  line: number;
}

/**
 * Parse a Godot ConfigFile text as `ProjectSettings::_load_settings_text` reads project.godot
 * (core/config/project_settings.cpp, through `VariantParser::parse_tag_assign_eof` with a simple
 * tag; identical at 4.4-stable and 4.6.3-stable). Every assignment is returned in file order,
 * repeats included; the caller decides what they mean. Differences from the engine, all of
 * them refusals (ParseError), never a different reading: a key with no `=` or an empty key, which
 * Godot skips without a word.
 * - `[name]`: everything up to the first `]` not preceded by `\`, edges stripped (strip_edges); the
 *   backslash stays in the name, as ProjectSettings keeps it. An empty name (`[]`, `[  ]`) leaves
 *   the section as it was, as the engine does (`else if (!next_tag.name.is_empty())`).
 * - a key: every character above U+0020 up to `=`; whitespace and line breaks inside it are
 *   dropped, `;` starts a comment to the end of the line, and a quoted part is decoded as a string.
 * - the value: Godot's Variant text, read by the same reader as `.tscn` / `.tres` values.
 * `each` sees every assignment as soon as it is read, before the rest of the text: what it throws
 * stops the reading there, as the engine stops at the first assignment it refuses.
 */
export function parseConfig(text: string, each?: (entry: ConfigEntry) => void): ConfigEntry[] {
  return new Reader(text).config(each);
}

class Reader {
  private i = 0;
  private readonly s: string;
  constructor(s: string) {
    this.s = s;
  }

  private lineAt = 0;
  private lineNo = 1;

  /** The 1-based line of a position; counted on from the last position asked about, which only grows in normal reading. */
  private line(at = this.i): number {
    if (at < this.lineAt) {
      this.lineAt = 0;
      this.lineNo = 1;
    }
    const end = Math.min(at, this.s.length);
    for (let k = this.lineAt; k < end; k++) if (this.s.charCodeAt(k) === 10) this.lineNo++;
    this.lineAt = end;
    return this.lineNo;
  }

  private fail(message: string, at = this.i): never {
    throw new ParseError(message, this.line(at));
  }

  /** Spaces, tabs, carriage returns and (when `newlines`) line breaks and `;` comments. */
  private skip(newlines: boolean): void {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === " " || c === "\t" || c === "\r") this.i++;
      else if (newlines && c === "\n") this.i++;
      else if (newlines && c === ";") {
        while (this.i < s.length && s[this.i] !== "\n") this.i++;
      } else break;
    }
  }

  private expect(c: string): void {
    this.skip(true);
    if (this.i >= this.s.length) this.fail("unexpected end of file");
    if (this.s[this.i] !== c) this.fail(`expected '${c}'`);
    this.i++;
  }

  private identifier(): string {
    const start = this.i;
    if (!isIdStart(this.s[this.i] ?? "")) this.fail("expected a name");
    while (this.i < this.s.length && isIdChar(this.s[this.i])) this.i++;
    return this.s.slice(start, this.i);
  }

  document(): Section[] {
    const sections: Section[] = [];
    let current: Section | null = null;
    for (;;) {
      this.skip(true);
      if (this.i >= this.s.length) return sections;
      if (this.s[this.i] === "[") {
        current = this.tag();
        sections.push(current);
        continue;
      }
      const at = this.i;
      const key = this.key();
      this.expect("=");
      const value = this.value(0);
      if (!current) this.fail("a property before the first section", at);
      current.props.push({ key, value });
    }
  }

  /** A ConfigFile text (parseConfig). */
  config(each?: (entry: ConfigEntry) => void): ConfigEntry[] {
    const s = this.s;
    const out: ConfigEntry[] = [];
    let section = "";
    for (;;) {
      this.skip(true);
      if (this.i >= s.length) return out;
      if (s[this.i] === "[") {
        const name = this.simpleTag();
        if (name) section = name; // an empty tag keeps the section (_load_settings_text)
        continue;
      }
      const start = this.i;
      let key = "";
      for (;;) {
        if (this.i >= s.length) this.fail("a key without '=' at the end of the file", start);
        const c = s[this.i];
        if (c === ";") {
          while (this.i < s.length && s[this.i] !== "\n") this.i++;
        } else if (c === "=") {
          this.i++;
          break;
        } else if (c === "\"") {
          key = this.string(); // as Godot: the quoted part replaces what came before it
        } else {
          if (c.charCodeAt(0) > 32) key += c;
          this.i++;
        }
      }
      if (!key) this.fail("expected a key before '='", start);
      const entry: ConfigEntry = { section, key, line: this.line(start), value: this.value(0) };
      each?.(entry);
      out.push(entry);
    }
  }

  /** `[name]` as Godot reads a simple tag: up to the first `]` not escaped by `\`, edges stripped. */
  private simpleTag(): string {
    const s = this.s;
    const start = this.i;
    this.i++; // [
    let name = "";
    let escaping = false;
    for (;;) {
      if (this.i >= s.length) this.fail("unterminated section header", start);
      const c = s[this.i++];
      if (c === "]" && !escaping) break;
      escaping = c === "\\" ? true : false;
      name += c;
    }
    let a = 0, b = name.length;
    while (a < b && name.charCodeAt(a) <= 32) a++;
    while (b > a && name.charCodeAt(b - 1) <= 32) b--;
    return name.slice(a, b);
  }

  private tag(): Section {
    const line = this.line();
    this.i++; // [
    this.skip(false);
    const tag = this.identifier();
    const attrs = new Map<string, Value>();
    for (;;) {
      this.skip(true);
      const c = this.s[this.i];
      if (c === undefined) this.fail("unterminated section header");
      if (c === "]") {
        this.i++;
        return { tag, attrs, props: [], line };
      }
      const start = this.i;
      while (this.i < this.s.length && (isIdChar(this.s[this.i]) || this.s[this.i] === "/")) this.i++;
      const key = this.s.slice(start, this.i);
      if (!key) this.fail("expected an attribute name");
      this.expect("=");
      if (attrs.has(key)) this.fail(`duplicate attribute '${key}'`, start);
      attrs.set(key, this.value(0));
    }
  }

  /** A property name: a quoted string, or the text up to '=' on the same line. */
  private key(): string {
    if (this.s[this.i] === "\"") return this.string();
    const start = this.i;
    while (this.i < this.s.length && this.s[this.i] !== "=" && this.s[this.i] !== "\n") this.i++;
    const key = this.s.slice(start, this.i).trim();
    if (!key || this.s[this.i] !== "=") this.fail("expected 'name = value'", start);
    return key;
  }

  private value(depth: number): Value {
    if (depth > MAX_DEPTH) this.fail(`values nested deeper than ${MAX_DEPTH} levels`);
    this.skip(true);
    const c = this.s[this.i];
    if (c === undefined) this.fail("unexpected end of file");
    if (c === "\"") return { t: "str", v: this.string(), p: "" };
    if ((c === "&" || c === "^") && this.s[this.i + 1] === "\"") {
      this.i++;
      return { t: "str", v: this.string(), p: c };
    }
    if (c === "[") {
      this.i++;
      return { t: "arr", items: this.list("]", depth) };
    }
    if (c === "{") {
      this.i++;
      return this.dict(depth);
    }
    if (isDigit(c) || c === "-" || c === "+" || c === ".") return this.number();
    if (isIdStart(c)) {
      const name = this.identifier();
      this.skip(false);
      let typeArgs: Value[] | undefined;
      if (this.s[this.i] === "[") {
        this.i++;
        typeArgs = this.list("]", depth);
        this.skip(false);
        if (this.s[this.i] !== "(") this.fail(`expected '(' after ${name}[...]`);
      }
      if (this.s[this.i] === "(") {
        this.i++;
        return { t: "call", name, ...(typeArgs && { typeArgs }), args: this.list(")", depth, true) };
      }
      return { t: "id", name };
    }
    this.fail(`unexpected character '${c}'`);
  }

  /** Comma-separated values up to `close`. In a constructor, an element may be `key: value` (Object syntax). */
  private list(close: string, depth: number, pairs = false): Value[] {
    const items: Value[] = [];
    for (;;) {
      this.skip(true);
      if (this.s[this.i] === close) {
        this.i++;
        return items;
      }
      if (items.length > 0) {
        this.expect(",");
        this.skip(true);
        if (this.s[this.i] === close) {
          this.i++;
          return items;
        }
      }
      const v = this.value(depth + 1);
      this.skip(true);
      if (pairs && this.s[this.i] === ":") {
        this.i++;
        items.push({ t: "pair", k: v, v: this.value(depth + 1) });
      } else {
        items.push(v);
      }
    }
  }

  private dict(depth: number): Value {
    const entries: [Value, Value][] = [];
    for (;;) {
      this.skip(true);
      if (this.s[this.i] === "}") {
        this.i++;
        return { t: "dict", entries };
      }
      if (entries.length > 0) {
        this.expect(",");
        this.skip(true);
        if (this.s[this.i] === "}") {
          this.i++;
          return { t: "dict", entries };
        }
      }
      const k = this.value(depth + 1);
      this.expect(":");
      entries.push([k, this.value(depth + 1)]);
    }
  }

  private number(): Value {
    const start = this.i;
    const s = this.s;
    if (s[this.i] === "-" || s[this.i] === "+") this.i++;
    while (this.i < s.length) {
      const c = s[this.i];
      if (isIdChar(c) || c === ".") this.i++;
      else if ((c === "-" || c === "+") && (s[this.i - 1] === "e" || s[this.i - 1] === "E")) this.i++;
      else break;
    }
    const text = s.slice(start, this.i);
    if (!NUMBER.test(text)) this.fail(`malformed number '${text.slice(0, 40)}'`, start);
    return { t: "num", text };
  }

  /**
   * A double-quoted string, decoded. Godot strings may span lines.
   *
   * Escaped UTF-16 surrogates are checked as Godot's VariantParser does (4.6): an escaped lead
   * surrogate (D800–DBFF) must be followed directly by an escaped trail surrogate (DC00–DFFF),
   * and the two decode to one character; anything else is an error (F126).
   */
  private string(): string {
    const s = this.s;
    const start = this.i;
    this.i++; // "
    let out = "";
    let run = this.i;
    let lead = 0; // a pending escaped lead surrogate
    const unpairedLead = () => this.fail("invalid UTF-16 sequence in string, unpaired lead surrogate");
    while (this.i < s.length) {
      const c = s[this.i];
      if (c === "\"") {
        if (lead) unpairedLead();
        out += s.slice(run, this.i);
        this.i++;
        return out;
      }
      if (c === "\\") {
        out += s.slice(run, this.i);
        const escapeAt = this.i;
        if (this.i + 1 >= s.length) this.fail("unterminated string", start);
        const e = String.fromCodePoint(s.codePointAt(this.i + 1)!);
        this.i += 1 + e.length;
        let code: number;
        switch (e) {
          case "n": code = 10; break;
          case "t": code = 9; break;
          case "r": code = 13; break;
          case "b": code = 8; break;
          case "f": code = 12; break;
          case "u":
          case "U": {
            const n = e === "u" ? 4 : 6;
            const hex = s.slice(this.i, this.i + n);
            if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== n) this.fail("malformed \\u escape");
            code = parseInt(hex, 16);
            if (code > 0x10ffff) this.fail("malformed \\U escape");
            this.i += n;
            break;
          }
          default: code = e.codePointAt(0)!; // \" \\ and anything else: the character itself
        }
        if (code >= 0xd800 && code <= 0xdbff) {
          if (lead) this.fail("invalid UTF-16 sequence in string, unpaired lead surrogate", escapeAt);
          lead = code;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          if (!lead) this.fail("invalid UTF-16 sequence in string, unpaired trail surrogate", escapeAt);
          out += String.fromCodePoint(0x10000 + ((lead - 0xd800) << 10) + (code - 0xdc00));
          lead = 0;
        } else {
          if (lead) this.fail("invalid UTF-16 sequence in string, unpaired lead surrogate", escapeAt);
          out += String.fromCodePoint(code);
        }
        run = this.i;
        continue;
      }
      if (lead) unpairedLead();
      this.i++;
    }
    this.fail("unterminated string", start);
  }
}
