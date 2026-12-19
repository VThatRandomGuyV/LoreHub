/**
 * Showing untrusted repository text. File content, names, paths and commit messages
 * come from the repository and are rendered as text nodes only (never as HTML). These
 * helpers decide whether bytes are shown as text, and make invisible characters that
 * can disguise a name or message visible.
 */

export type Decoded =
  | { kind: "text"; text: string }
  | { kind: "binary"; reason: "nul" | "not-utf8" };

/** Text when the bytes contain no NUL and decode as UTF-8 (design, section 6); otherwise binary. */
export function decodeText(bytes: Uint8Array): Decoded {
  if (bytes.includes(0)) return { kind: "binary", reason: "nul" };
  try {
    return { kind: "text", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { kind: "binary", reason: "not-utf8" };
  }
}

/** Lines of `text` (LF, CRLF or CR); a final line break does not start another line. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * A RegExp character class from code point ranges. The ranges stay numeric so this source
 * file holds no invisible or bidirectional characters itself.
 */
function charClass(ranges: ReadonlyArray<readonly [number, number]>, flags: string): RegExp {
  // None of these code points is special inside a character class (no "]", "\", "^" or "-").
  const ch = (n: number) => String.fromCharCode(n);
  return new RegExp("[" + ranges.map(([a, b]) => (a === b ? ch(a) : `${ch(a)}-${ch(b)}`)).join("") + "]", flags);
}

/** Bidirectional embedding, override and isolate controls: they can make text display in a different order than it reads. */
const BIDI_CONTROLS = charClass([[0x202a, 0x202e], [0x2066, 0x2069]], "");

/** True when the text contains bidirectional control characters (shown as a warning above file content). */
export function hasBidiControls(text: string): boolean {
  return BIDI_CONTROLS.test(text);
}

// C0 and C1 controls with DEL, the Arabic letter mark, zero-width characters and bidi marks, line and
// paragraph separators with bidi embeddings and overrides, word joiner and bidi isolates, and the BOM.
const NON_C0: ReadonlyArray<readonly [number, number]> = [[0x7f, 0x9f], [0x61c, 0x61c], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff]];
const INVISIBLE = charClass([[0x00, 0x1f], ...NON_C0], "g");
// The same without tab (0x09), LF (0x0a) and CR (0x0d), for multi-line messages.
const INVISIBLE_KEEP_LINES = charClass([[0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], ...NON_C0], "g");

const QUOTE_OPEN = String.fromCharCode(0x2039);
const QUOTE_CLOSE = String.fromCharCode(0x203a);
const codePoint = (c: string) => `${QUOTE_OPEN}U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}${QUOTE_CLOSE}`;

/** A file or folder name, path or branch name with invisible and control characters shown as ‹U+XXXX›. */
export function visibleName(name: string): string {
  return name.replace(INVISIBLE, codePoint);
}

/** A commit message with the same characters shown, except line breaks (LF, CR) and tabs. */
export function visibleMessage(message: string): string {
  return message.replace(INVISIBLE_KEEP_LINES, codePoint);
}

// Characters that read as one space or a gap besides U+0020: the tab, no-break, Ogham, en to hair,
// narrow no-break, medium mathematical and ideographic spaces.
const OTHER_SPACES = charClass([[0x09, 0x09], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]], "g");
const NO_BREAK_SPACE = String.fromCharCode(0xa0);

/**
 * Text whose spaces mean something (a value, a change line), for an element that collapses white
 * space as HTML does: other space characters and tabs as ‹U+XXXX›, and the spaces HTML would drop
 * (leading ones, and a run's second and later) as no-break spaces, so "a  b" and "a b", or
 * " a" and "a", read apart. Line breaks are left as they are. Apply after visibleName or
 * visibleMessage: a no-break space in the text is then already ‹U+00A0›.
 */
export function showSpaces(text: string): string {
  return text
    .replace(OTHER_SPACES, codePoint)
    .replace(/^ +/, m => NO_BREAK_SPACE.repeat(m.length))
    .replace(/ {2,}/g, m => ` ${NO_BREAK_SPACE.repeat(m.length - 1)}`);
}

/** The first line of a message, for lists. */
export function firstLine(message: string): string {
  const i = message.search(/\r|\n/);
  return i === -1 ? message : message.slice(0, i);
}
