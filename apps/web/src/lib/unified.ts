/**
 * The unified semantic diff (PR #62): the change view's plan (lib/changeview.ts `planOf`) as
 * GitHub-style unified diff lines. Pure: no DOM, no React. Nothing here decides what changed or
 * where a row belongs; it only lays out what the plan already holds, and every change row of the
 * plan is in exactly one item.
 *
 * - A worded row (a template over exact, uncut values) becomes a removed line with its previous
 *   value and an added line with its new value; a row with one side, a single line. The part of
 *   the value that differs is marked (`valuePieces`).
 * - Any other row keeps its original text, on one line coloured by its op: added and removed as
 *   such, every other op neutral. Values are never taken from a row's text.
 * - Section headings become one context line per object, with its whole path (GitHub's hunk
 *   header), so rows don't repeat it and nothing is indented.
 */
import type { ProjectedRecord, RecordValue } from "@lorehub/api-types";
import { fieldTitle, type PlanLine, type Worded } from "./changeview.ts";
import { opMarker } from "./report.ts";
import type { ShownValue } from "./valueformat.ts";

/** A run of a value's text; `changed`: the part that differs from the other side. */
export interface Piece { text: string; changed: boolean }

/** One value line: the previous value (removed line) or the new one (added line). */
export interface ValueLine {
  side: "before" | "after";
  label: string;
  /** The exact field path, for a title. */
  field: string;
  value: ShownValue;
  pieces: Piece[];
  note?: string;
}

export type Tone = "add" | "del" | "neutral";

/** How a row that keeps its original text is coloured: by its op, never by its wording. */
export const toneOf = (op: string): Tone => (op === "added" ? "add" : op === "removed" ? "del" : "neutral");

// ---------------------------------------------------------------- marking the change in a value

/**
 * Tokens: runs of letters, digits and the characters numbers and identifiers are made of, runs of
 * white space, and every other character alone. A number, hash or name is never split.
 */
const TOKEN = /[\p{L}\p{N}_.\-+]+|\s+|[^\p{L}\p{N}_.\-+\s]/gu;

const join = (tokens: string[], from: number, to: number) => tokens.slice(from, to).join("");

/**
 * The two values as runs, with the differing middle marked: the tokens both share at the start and
 * at the end stay plain (GitHub's intra-line highlight). Equal values have nothing marked.
 */
export function valuePieces(before: string, after: string): [Piece[], Piece[]] {
  if (before === after) return [[{ text: before, changed: false }], [{ text: after, changed: false }]];
  const a = before.match(TOKEN) ?? [];
  const b = after.match(TOKEN) ?? [];
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  const side = (t: string[]): Piece[] => {
    const out: Piece[] = [];
    const head = join(t, 0, p), middle = join(t, p, t.length - q), tail = join(t, t.length - q, t.length);
    if (head) out.push({ text: head, changed: false });
    if (middle) out.push({ text: middle, changed: true });
    if (tail) out.push({ text: tail, changed: false });
    return out;
  };
  return [side(a), side(b)];
}

const whole = (text: string): Piece[] => [{ text, changed: false }];

/** The value lines of a worded row: previous above new when both are known, else the one side. */
export function valueLines(w: Worded): ValueLine[] {
  const base = { label: w.label, field: w.field };
  if (w.before && w.after) {
    const [b, a] = valuePieces(w.before.text, w.after.text);
    return [{ side: "before", ...base, value: w.before, pieces: b }, { side: "after", ...base, value: w.after, pieces: a }];
  }
  const note = w.note !== undefined ? { note: w.note } : {};
  if (w.after) return [{ side: "after", ...base, value: w.after, pieces: whole(w.after.text), ...note }];
  if (w.before) return [{ side: "before", ...base, value: w.before, pieces: whole(w.before.text), ...note }];
  return [];
}

/**
 * The one line of a repeated change whose values can't be shown as a pair: its field and op (a
 * fold's field is exact and uncut), or its kind and op for a whole object.
 */
export function foldText(r: ProjectedRecord): string {
  const op = opMarker(r.op).word;
  return r.field && r.field.length > 0 && !r.fieldCut ? `${fieldTitle(r.field)} ${op}` : `${r.kind.replace(/_/g, " ")} ${op}`;
}

// ---------------------------------------------------------------- context lines

/** One object of a context line's path; `cut`: its name was shortened. */
export interface PathPart { label: string; cut: boolean }

export type ReadableItem =
  /** A strong heading of the plan (a category, Repeated changes, a Blueprint group, Other changes). */
  | { t: "category"; key: string; text: string; count: number; title?: string }
  /** The object the following lines belong to, with its whole path. `id`: shown when another object reads the same. */
  | { t: "context"; key: string; path: PathPart[]; id?: string }
  /** A change line of the plan (row, event or fold), drawn with its value lines when worded. */
  | { t: "line"; key: string; line: Exclude<PlanLine, { t: "heading" }> };

/** The last id of a section heading's key (`g:` + JSON chain of ids), or undefined. */
function lastId(key: string): string | undefined {
  if (!key.startsWith("g:")) return undefined;
  try {
    const chain = JSON.parse(key.slice(2)) as unknown;
    return Array.isArray(chain) && typeof chain[chain.length - 1] === "string" ? chain[chain.length - 1] as string : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The plan's lines as readable items. Object headings are not drawn as their own nested lines:
 * each run of rows gets one context line naming its object by its whole path. A strong heading is
 * kept. A context line whose path reads the same as another object's (two siblings with one name)
 * also carries that object's id, so the two are never read as one.
 */
export function readableItems(lines: PlanLine[]): ReadableItem[] {
  interface Entry { label: string; cut: boolean; key: string; id: string | undefined }
  const out: Array<ReadableItem | (Extract<ReadableItem, { t: "context" }> & { candidate?: string })> = [];
  /** Path entries by depth. */
  const path: Entry[] = [];
  let last: string | null = null;
  const context = (parts: Entry[]) => {
    if (parts.length === 0) { last = null; return; }
    const end = parts[parts.length - 1]!;
    if (end.key === last) return;
    last = end.key;
    out.push({ t: "context", key: `ctx:${end.key}`, path: parts.map(p => ({ label: p.label, cut: p.cut })), ...(end.id !== undefined && { candidate: end.id }) });
  };
  for (const l of lines) {
    if (l.t === "heading") {
      if (l.strong) {
        out.push({ t: "category", key: l.key, text: l.text, count: l.count, ...(l.title !== undefined && { title: l.title }) });
        path.length = 0;
        last = null;
      } else {
        path.length = l.depth;
        path[l.depth] = { label: l.text, cut: l.title !== undefined, key: l.key, id: lastId(l.key) };
      }
      continue;
    }
    if (l.t === "row" && l.label !== undefined) {
      // A one-row section in its original wording names its object itself; it needs a context line
      // only to end the previous object's, so that it never reads as part of that object.
      const segs = l.row.record?.section ?? [];
      if (l.words || last !== null) context([...path.slice(0, l.depth), { label: l.label, cut: l.labelCut === true, key: l.key, id: segs[segs.length - 1]?.id }]);
    } else if (l.t === "row" || l.t === "fold") {
      context(path.slice(0, l.depth));
    } else {
      last = null;
    }
    out.push({ t: "line", key: l.key, line: l });
  }
  // Two context lines that read alike name different objects (each line is one object): add their ids.
  const text = (c: Extract<ReadableItem, { t: "context" }>) => JSON.stringify(c.path.map(p => p.label));
  const seen = new Map<string, Set<string>>();
  for (const i of out) if (i.t === "context") seen.set(text(i), (seen.get(text(i)) ?? new Set()).add(i.key));
  return out.map(i => {
    if (i.t !== "context") return i;
    const { candidate, ...rest } = i as Extract<ReadableItem, { t: "context" }> & { candidate?: string };
    return seen.get(text(rest))!.size > 1 && candidate !== undefined ? { ...rest, id: candidate } : rest;
  });
}

// ---------------------------------------------------------------- the Raw view

const valueText = (side: string, v: RecordValue | undefined) =>
  v === undefined ? `${side}: not saved` : `${side}: ${v.type} ${JSON.stringify(v.text)}${v.exact ? "" : " (not exact)"}${v.cut ? " (cut)" : ""}`;

/**
 * A record as stored, field by field, for the Raw view: op, kind, the exact field path, both
 * values with their type and flags, and the cut and editor-only flags.
 */
export function recordFacts(r: ProjectedRecord): string[] {
  const out = [`op: ${r.op}`, `kind: ${r.kind}`];
  if (r.field !== undefined) out.push(`field: ${JSON.stringify(r.field)}${r.fieldCut ? " (cut)" : ""}`);
  out.push(valueText("before", r.before), valueText("after", r.after));
  if (r.textCut) out.push("text cut by the reader");
  if (r.rowCut) out.push("text cut in this response");
  if (r.editorOnly) out.push("editor-only");
  return out;
}

/** A section path with its ids, for the Raw view: `Player (10) › Transform (11)`. */
export const sectionFacts = (r: ProjectedRecord): string =>
  r.section.map(s => `${s.label}${s.cut ? " (shortened)" : ""} (${s.id === undefined ? "no id" : `id ${s.id}`})`).join(" › ");
