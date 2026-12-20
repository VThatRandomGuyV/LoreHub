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

/** A section chain's identity: its ids, outermost first, when every segment has one. */
export function chainKey(section: ReadonlyArray<{ id?: string }>): string | undefined {
  if (section.length === 0 || section.some(s => s.id === undefined)) return undefined;
  return JSON.stringify(section.map(s => s.id));
}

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

/** How a path reads, for telling objects apart: its labels only. */
export const pathText = (labels: readonly string[]): string => JSON.stringify(labels);

type Context = Extract<ReadableItem, { t: "context" }> & { identity: string; candidate?: string };

/**
 * Context lines and the lines under them, before ids are added. A context's `identity` is its
 * section's id chain (a heading's key, or a one-row section's record), never its labels.
 */
function walk(lines: PlanLine[]): Array<ReadableItem | Context> {
  interface Entry { label: string; cut: boolean; key: string; id: string | undefined }
  const out: Array<ReadableItem | Context> = [];
  /** Path entries by depth. */
  const path: Entry[] = [];
  let last: string | null = null;
  const context = (parts: Entry[]) => {
    if (parts.length === 0) { last = null; return; }
    const end = parts[parts.length - 1]!;
    if (end.key === last) return;
    last = end.key;
    out.push({ t: "context", key: `ctx:${end.key}`, identity: end.key, path: parts.map(p => ({ label: p.label, cut: p.cut })), ...(end.id !== undefined && { candidate: end.id }) });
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
      const chain = chainKey(segs);
      const key = chain === undefined ? l.key : `g:${chain}`;
      if (l.words || last !== null) context([...path.slice(0, l.depth), { label: l.label, cut: l.labelCut === true, key, id: segs[segs.length - 1]?.id }]);
    } else if (l.t === "row" || l.t === "fold") {
      context(path.slice(0, l.depth));
    } else {
      last = null;
    }
    out.push({ t: "line", key: l.key, line: l });
  }
  return out;
}

/**
 * The paths (as `pathText`) that name more than one object in a plan: two sections whose labels
 * read the same but whose id chains differ. Their context lines carry ids, here and in the
 * revision summary alike.
 */
export function ambiguousPaths(lines: PlanLine[]): Set<string> {
  const seen = new Map<string, Set<string>>();
  for (const i of walk(lines)) {
    if (i.t !== "context") continue;
    const c = i as Context;
    const t = pathText(c.path.map(p => p.label));
    seen.set(t, (seen.get(t) ?? new Set()).add(c.identity));
  }
  return new Set([...seen].filter(([, ids]) => ids.size > 1).map(([t]) => t));
}

/**
 * The plan's lines as readable items. Object headings are not drawn as their own nested lines:
 * each run of rows gets one context line naming its object by its whole path. A strong heading is
 * kept. A context line whose path reads the same as another object's anywhere in the file (`all`:
 * the whole plan, when `lines` is only its first part) also carries that object's id, so the two
 * are never read as one.
 */
export function readableItems(lines: PlanLine[], all: PlanLine[] = lines): ReadableItem[] {
  const ambiguous = ambiguousPaths(all);
  return walk(lines).map(i => {
    if (i.t !== "context") return i;
    const { candidate, identity: _identity, ...rest } = i as Context;
    return ambiguous.has(pathText(rest.path.map(p => p.label))) && candidate !== undefined ? { ...rest, id: candidate } : rest;
  });
}

// ---------------------------------------------------------------- the Raw view

/**
 * One side's typed value. An absent side says only that the record supplies no value there: not
 * whether anything was saved, defaulted or unknown (the row's original text, drawn above the facts,
 * says that when the handler knows it).
 */
const valueText = (side: string, v: RecordValue | undefined) =>
  v === undefined ? `${side}: not provided` : `${side}: ${v.type} ${JSON.stringify(v.text)}${v.exact ? "" : " (not exact)"}${v.cut ? " (cut)" : ""}`;

/**
 * A record as stored, field by field, for the Raw view: op, kind, the exact field path, its typed
 * values with their flags (none for a record without values, such as a whole object added), and
 * the cut and editor-only flags.
 */
export function recordFacts(r: ProjectedRecord): string[] {
  const out = [`op: ${r.op}`, `kind: ${r.kind}`];
  if (r.field !== undefined) out.push(`field: ${JSON.stringify(r.field)}${r.fieldCut ? " (cut)" : ""}`);
  if (r.before !== undefined || r.after !== undefined) out.push(valueText("before", r.before), valueText("after", r.after));
  if (r.textCut) out.push("text cut by the reader");
  if (r.rowCut) out.push("text cut in this response");
  if (r.editorOnly) out.push("editor-only");
  return out;
}

/** A section path with its ids, for the Raw view: `Player (10) › Transform (11)`. */
export const sectionFacts = (r: ProjectedRecord): string =>
  r.section.map(s => `${s.label}${s.cut ? " (shortened)" : ""} (${s.id === undefined ? "no id" : `id ${s.id}`})`).join(" › ");
