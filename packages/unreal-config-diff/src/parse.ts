/**
 * Reads an Unreal Engine config file (`Config/*.ini`) the way the engine reads one layer of a
 * config hierarchy: as an ordered list of commands per section and key (docs/unreal-config-diff.md).
 *
 * Pinned to Unreal Engine 5.8.4 (Build.version changelist 58902052, the local Launcher install's
 * Engine/Source), Runtime/Core:
 * - Private/Misc/ConfigCacheIni.cpp `FillFileFromBuffer` (with symbol commands, as hierarchy
 *   layers such as Default*.ini are read): sections, keys, the `~` prefix, the commands
 *   `+ - . ! @ * ^` (`CommandLookup`), value trimming and quoted values.
 * - `FConfigCommandStream::ProcessCommand`: a layer keeps every line as one command, in file
 *   order; the commands are applied to the layers below it only when the hierarchy is combined
 *   (`FConfigFile::ApplyFile`). So one file says which commands it adds, not which values result.
 * - Private/Misc/Parse.cpp `ParseLineExtended` with SwallowDoubleSlashComments,
 *   AllowBracketedMultiline, AllowEscapedEOLMultiline and SwallowExtraEOLs: unquoted `//` starts
 *   a comment anywhere on a line; unquoted `{` and `}` are dropped, and line breaks between them
 *   join the lines with a space; a `\` before a line break joins the lines with a space.
 * - `ParseQuotedString`: escapes in a value that starts with `"`; text after the closing quote
 *   is dropped, and a value with no closing quote keeps what was read.
 * - Private/Misc/FileHelper.cpp `BufferToString`: UTF-16 with a byte-order mark, else UTF-8 (a
 *   UTF-8 byte-order mark is skipped).
 *
 * Section names are FString map keys and key names are FNames: both match case-insensitively.
 * LoreHub folds ASCII letters only, so a name that differs only in the case of other letters is
 * two names here (shown, never merged). Whitespace is the ASCII set; the engine's `iswspace` can
 * also strip other spaces, which then show as a change here, never as none.
 *
 * Not applied (they need files outside the one compared): ConfigRedirects.ini section and key
 * remaps, and the hierarchy itself (Base*.ini, platform files, saved files, code defaults).
 */

/** The engine's command characters (`CommandLookup`), and `set` for a line with none. */
export type ConfigOp = "set" | "add" | "append" | "remove" | "clear" | "empty" | "structKey" | "pocStructKey";

export const OP_SYMBOL: Readonly<Record<ConfigOp, string>> = {
  set: "", add: "+", append: ".", remove: "-", clear: "!", empty: "^", structKey: "@", pocStructKey: "*",
};
const COMMANDS: Readonly<Record<string, ConfigOp>> = { "+": "add", ".": "append", "-": "remove", "!": "clear", "@": "structKey", "*": "pocStructKey", "^": "empty" };

export interface ConfigCommand {
  op: ConfigOp;
  /** The value as the engine keeps it: trimmed, and unescaped when it was quoted. */
  value: string;
  /** A quoted value with a numeric escape LoreHub does not decode: `value` is the text as written. */
  raw?: true;
  /** 1-based line where the command starts. */
  line: number;
}

export interface ConfigKey {
  /** The name as first written in the file. */
  name: string;
  /** In file order, across every block of the section. */
  commands: ConfigCommand[];
}

export interface ConfigSection {
  /** The name as first written in the file. */
  name: string;
  /** By folded name, in order of first appearance. */
  keys: Map<string, ConfigKey>;
}

export interface ConfigDocument {
  /** By folded name, in order of first appearance. */
  sections: Map<string, ConfigSection>;
  /** Commands read (lines the engine turns into a command). */
  commands: number;
  /** Non-empty lines the engine skips: before the first section, comments, no `=`. */
  skipped: number;
  /** Quoted values kept as written (a numeric escape). */
  rawValues: number;
  /**
   * The first line of each comment that continues onto later lines (a trailing `\` or an
   * unclosed `{`): the engine reads the lines it joins as part of the comment, so settings
   * written there are not read.
   */
  continuedComments: number[];
}

export class ConfigError extends Error {
  /** unsupported: not a text file (binary, NUL); malformed: not readable text. */
  readonly kind: "unsupported" | "malformed";
  constructor(kind: "unsupported" | "malformed", message: string) {
    super(message);
    this.name = "ConfigError";
    this.kind = kind;
  }
}

/** ASCII case folding: the identity of a section or key name. */
export const fold = (name: string): string => name.replace(/[A-Z]+/g, s => s.toLowerCase());

const isSpace = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\v" || c === "\f";
const isBreak = (c: string | undefined): boolean => c === "\n" || c === "\r";

function trimEnd(s: string): string {
  let end = s.length;
  while (end > 0 && isSpace(s[end - 1])) end--;
  return s.slice(0, end);
}
function trimStart(s: string): string {
  let start = 0;
  while (start < s.length && isSpace(s[start])) start++;
  return s.slice(start);
}

/** A config file's bytes as text (`BufferToString`). Throws ConfigError. */
export function decodeConfig(bytes: Uint8Array): string {
  let text: string;
  const even = bytes.length % 2 === 0;
  try {
    if (bytes.length >= 2 && even && bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder("utf-16le", { fatal: true }).decode(bytes.subarray(2));
    else if (bytes.length >= 2 && even && bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder("utf-16be", { fatal: true }).decode(bytes.subarray(2));
    else text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    // The engine converts invalid sequences lossily; LoreHub does not guess what they meant.
    throw new ConfigError("malformed", "not valid UTF-8 or UTF-16 text");
  }
  // The engine reads a NUL as the end of the text; such a file is not a config file LoreHub reads.
  if (text.includes("\u0000")) throw new ConfigError("unsupported", "binary content");
  return text;
}

/** The length of the line break at `i` (`\n`, `\r`, `\r\n` or `\n\r`), or 0. */
function breakLength(t: string, i: number): number {
  if (!isBreak(t[i])) return 0;
  return isBreak(t[i + 1]) && t[i + 1] !== t[i] ? 2 : 1;
}

/** One logical line from `pos` (`ParseLineExtended` with the flags FillFileFromBuffer passes). */
function readLine(t: string, pos: number): { line: string; next: number; breaks: number; joins: number; commentJoins: number } {
  let i = pos, quoted = false, ignore = false, depth = 0, breaks = 0, joins = 0, commentJoins = 0;
  let out = "";
  while (i < t.length && (!isBreak(t[i]) || depth > 0)) {
    if (!quoted && t[i] === "/" && t[i + 1] === "/") ignore = true;
    const n = depth > 0 ? breakLength(t, i) : 0;
    const escaped = n === 0 && t[i] === "\\" ? breakLength(t, i + 1) : 0;
    if (n > 0 || escaped > 0) {
      // An allowed line break (inside braces, or after a backslash) becomes one space.
      out += " ";
      breaks++;
      joins++;
      if (ignore) commentJoins++;
      i += n > 0 ? n : 1 + escaped;
    } else if (!quoted && t[i] === "{") {
      depth++;
      i++;
    } else if (!quoted && t[i] === "}" && depth > 0) {
      depth--;
      i++;
    } else if (quoted && !ignore && t[i] === "\\" && (t[i + 1] === "\"" || t[i + 1] === "\\")) {
      out += t[i]! + t[i + 1]!;
      i += 2;
    } else {
      if (t[i] === "\"") quoted = !quoted;
      if (!ignore) out += t[i];
      i++;
    }
  }
  // Swallow every line break that follows.
  for (let n = breakLength(t, i); n > 0; n = breakLength(t, i)) {
    i += n;
    breaks++;
  }
  return { line: out, next: i, breaks, joins, commentJoins };
}

const OCT = /^[0-7]$/;
const HEX = /^[0-9A-Fa-f]$/;

/**
 * A value that starts with `"` (`ParseQuotedString`). Numeric escapes whose result depends on the
 * platform's character width, or that make an unpaired surrogate, are not decoded: the value is
 * then kept as written (`raw`), which can show a change where the engine sees none, never hide one.
 */
function unquote(v: string): { value: string; raw?: true } {
  let out = "";
  let i = 1;
  while (i < v.length) {
    const c = v[i]!;
    if (c === "\"" || c === "\n" || c === "\r") break;
    if (c !== "\\") {
      out += c;
      i++;
      continue;
    }
    const e = v[i + 1];
    if (e === undefined) break;
    const simple: Record<string, string> = { "\\": "\\", "\"": "\"", "'": "'", n: "\n", r: "\r", t: "\t" };
    if (simple[e] !== undefined) {
      out += simple[e];
      i += 2;
    } else if (OCT.test(e)) {
      let j = i + 1, digits = "";
      while (j < v.length && OCT.test(v[j]!) && digits.length < 3) digits += v[j++];
      out += String.fromCharCode(parseInt(digits, 8));
      i = j;
    } else if ((e === "x" || e === "u" || e === "U") && HEX.test(v[i + 2] ?? "")) {
      const max = e === "u" ? 4 : e === "U" ? 8 : Infinity;
      let j = i + 2, digits = "";
      while (j < v.length && HEX.test(v[j]!) && digits.length < max) digits += v[j++];
      const code = parseInt(digits, 16);
      const surrogate = code >= 0xd800 && code <= 0xdfff;
      // \x and \U go through the platform's TCHAR: the same result everywhere only up to U+FFFF.
      if (surrogate || code > (e === "U" ? 0x10ffff : 0xffff) || digits.length > 8) return { value: v, raw: true };
      out += String.fromCodePoint(code);
      i = j;
    } else {
      // An escape the engine does not know keeps its backslash.
      out += "\\" + e;
      i += 2;
    }
  }
  return { value: out };
}

/** Read a config file's text into its sections, keys and commands (`FillFileFromBuffer`). */
export function parseConfig(text: string): ConfigDocument {
  const sections = new Map<string, ConfigSection>();
  let current: ConfigSection | undefined;
  let commands = 0, skipped = 0, rawValues = 0;
  const continuedComments: number[] = [];
  let pos = 0, lineNo = 1;
  while (pos < text.length) {
    for (let n = breakLength(text, pos); n > 0; n = breakLength(text, pos)) {
      pos += n;
      lineNo++;
    }
    if (pos >= text.length) break;
    const start = lineNo;
    const r = readLine(text, pos);
    pos = r.next;
    lineNo += r.breaks;
    const line = trimEnd(r.line);
    // A `;` line is a comment as a whole (checked after reading); `//` from where it starts.
    if (line[0] === ";" ? r.joins > 0 : r.commentJoins > 0) continuedComments.push(start);
    if (line.length >= 2 && line[0] === "[" && line[line.length - 1] === "]") {
      const name = line.slice(1, -1);
      const id = fold(name);
      current = sections.get(id);
      if (!current) sections.set(id, current = { name, keys: new Map() });
      continue;
    }
    if (line.length === 0) continue;
    const eq = line[0] === ";" ? -1 : line.indexOf("=");
    if (!current || eq < 0) {
      skipped++;
      continue;
    }
    let key = trimStart(line.slice(0, eq));
    if (key[0] === "~") key = key.slice(1);
    const op = COMMANDS[key[0] ?? ""] ?? "set";
    if (op !== "set") key = key.slice(1);
    key = trimEnd(key);
    let value = trimEnd(trimStart(line.slice(eq + 1)));
    let raw: true | undefined;
    if (value[0] === "\"") ({ value, raw } = unquote(value));
    if (raw) rawValues++;
    const id = fold(key);
    let entry = current.keys.get(id);
    if (!entry) current.keys.set(id, entry = { name: key, commands: [] });
    entry.commands.push({ op, value, ...(raw && { raw }), line: start });
    commands++;
  }
  return { sections, commands, skipped, rawValues, continuedComments };
}

/** Decode and read a config file. Throws ConfigError. */
export const readConfig = (bytes: Uint8Array): ConfigDocument => parseConfig(decodeConfig(bytes));
