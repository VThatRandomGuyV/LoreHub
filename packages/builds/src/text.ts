/**
 * Engine output as plain text. It is written by the project's own code and by the engine, and it
 * is shown in a terminal and in a browser: no escape sequence, control character or text
 * direction override gets through.
 */

/** CSI sequences (colours), OSC sequences (titles, links), and other two-character escapes. */
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[@-Z\\^_])/g;
/** C0 but tab and line feed, DEL, C1, and the bidirectional controls. */
const CONTROLS = /[\0-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function plainText(text: string): string {
  return text.replace(ESCAPES, "").replace(/\r\n?/g, "\n").replace(CONTROLS, "");
}

/** What stands in a log or a summary for a path of the machine, and for the rest of its line. */
export const HIDDEN_PATH = "<hidden path>";

/**
 * Left as it is, first: the names that a builder writes for its directories (`<project>/a.gd`),
 * an address (`res://a.gd`, `https://…`) up to where a path could follow it, and a closing tag.
 */
const NOT_LOCAL = String.raw`<(?:project|output|home|build|editor|templates)>[\\/]?|(?<![a-z\d+.-])(?!file:)[a-z][a-z\d+.-]{0,19}:\/\/(?![\\/])(?:(?![:=,;(|](?:\/|[a-z]:[\\/]))[^\s"'<>])*|<\/[\w:-]{1,64}>`;
/**
 * Where an absolute path starts: `/opt`, `~/x`, `\\host\share` and `file:/`, not in the middle of a
 * relative one, and `C:\`. To the end of the line, because a path may have spaces, quotes and
 * colons, so nothing says where it ends.
 */
const LOCAL = String.raw`(?:(?<![\p{L}\p{M}\p{N}_./\\])(?:[~\\]?\/+[^\s\\/"'<>|:;,)\]}]|\\\\+[^\s\\/]+[\\/]|file:[\\/])|(?<![\p{L}\p{N}_])[a-z]:[\\/])[^\n]*`;
const PATHS = new RegExp(`(${NOT_LOCAL})|${LOCAL}`, "giu");

/**
 * Plain text without paths of the machine it was written on. A builder names the directories it
 * knows, but what an older one sent, or what an engine finds elsewhere, is only recognized by its
 * form. So this errs on the side of hiding: an absolute path is hidden whatever it is.
 */
export function withoutLocalPaths(text: string): string {
  return text.replace(PATHS, (_, kept: string | undefined) => kept ?? HIDDEN_PATH);
}

export const MAX_SUMMARY_CHARS = 2000;
const MAX_SUMMARY_LINES = 12;
const MAX_LINE_CHARS = 400;

/** A failure summary: a few plain lines, cut to size. "" when nothing is left. */
export function summaryText(text: string): string {
  const lines = plainText(text).split("\n").map(l => l.trimEnd()).filter(l => l.trim() !== "");
  const kept = lines.slice(0, MAX_SUMMARY_LINES).map(l => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS - 1)}…` : l));
  if (lines.length > kept.length) kept.push(`… and ${lines.length - kept.length} more lines (see the log)`);
  const out = kept.join("\n");
  return out.length > MAX_SUMMARY_CHARS ? `${out.slice(0, MAX_SUMMARY_CHARS - 1)}…` : out;
}
