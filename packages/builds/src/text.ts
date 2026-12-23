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
