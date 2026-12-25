/**
 * The unified semantic diff (PR #62): the change view's plan (lib/changeview.ts `planOf`) as
 * GitHub-style unified diff lines. Pure: no DOM, no React. Nothing here decides what changed or
 * where a row belongs; it only lays out what the plan already holds, and every change row of the
 * plan is in exactly one item.
 *
 * - A worded row becomes a removed line with its previous value and an added line with its new
 *   value; an addition or removal, a single line. A side the file does not save is a line of its
 *   own that says so (`unsaved`). The part of the value that differs is marked (`valuePieces`).
 *   Undecoded data is a note, not a pair of values.
 * - Any other row keeps its original text, on one line coloured by its op: added and removed as
 *   such, every other op neutral. Values are never taken from a row's text.
 * - Section headings become one context line per object, with its whole path (GitHub's hunk
 *   header), so rows don't repeat it and nothing is indented.
 */
import type { ProjectedRecord, RecordValue } from "@lorehub/api-types";
import { fieldTitle, pairRemark, type NestMember, type PlanLine, type UnityThing, type Worded } from "./changeview.ts";
import { listOf, opMarker, plural } from "./report.ts";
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
  /** The side the file does not save: its text says so, and is drawn apart from a value. */
  placeholder?: true;
  /** The value is the reader's display text, not exact. */
  display?: true;
  /** On the second line of a pair: what the two values leave unsaid (changeview.ts `pairRemark`). */
  remark?: string;
}

/** What the side the file does not save reads as. */
export const UNSAVED_TEXT = "not saved in the file (the default)";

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
  if (w.undecoded) return [];
  const base = { label: w.label, field: w.field, ...(w.display && { display: true as const }) };
  const note = w.note !== undefined ? { note: w.note } : {};
  if (w.before && w.after) {
    const [b, a] = valuePieces(w.before.text, w.after.text);
    return [{ side: "before", ...base, value: w.before, pieces: b, ...note }, { side: "after", ...base, value: w.after, pieces: a, ...note, ...(w.remark !== undefined && { remark: w.remark }) }];
  }
  if (w.unsaved) {
    const known = (w.before ?? w.after)!;
    const missing = { text: UNSAVED_TEXT, exact: UNSAVED_TEXT, type: "other" as const, cut: false, rgba: null };
    const line = (side: "before" | "after", value: ShownValue, placeholder: boolean): ValueLine =>
      ({ side, ...base, value, pieces: whole(value.text), ...note, ...(placeholder && { placeholder: true as const }) });
    return w.unsaved === "before" ? [line("before", missing, true), line("after", known, false)] : [line("before", known, false), line("after", missing, true)];
  }
  if (w.after) return [{ side: "after", ...base, value: w.after, pieces: whole(w.after.text), ...note }];
  if (w.before) return [{ side: "before", ...base, value: w.before, pieces: whole(w.before.text), ...note }];
  return [];
}

/** Each side's size of undecoded data when known (` (608 bytes before, 608 bytes after)`), or nothing. */
export function undecodedSizes(w: Worded): string {
  const u = w.undecoded!;
  return u.before !== null && u.after !== null ? ` (${u.before} before, ${u.after} after)` : u.before !== null ? ` (${u.before} before)` : u.after !== null ? ` (${u.after} after)` : "";
}

/** Names given in a note about several unsupported changes of one object; the rest are counted. */
export const UNDECODED_NAMES = 3;

/** The note of changes whose data LoreHub can't read, by what changed: "Base Color, Metallic, Normal and 9 more: changed (not supported)". */
export function undecodedText(words: readonly Worded[]): string {
  const labels = [...new Set(words.map(w => w.label))];
  const more = labels.length - UNDECODED_NAMES;
  return `${listOf(more > 0 ? [...labels.slice(0, UNDECODED_NAMES), `${more.toLocaleString("en-US")} more`] : labels)}: changed (not supported)`;
}

/** What the note of one such change says on request, with each side's size when known. */
export const undecodedDetail = (w: Worded): string => `LoreHub can't read this data${undecodedSizes(w)}.`;

/**
 * The one line of a repeated change whose values can't be shown as a pair: its field and op (a
 * fold's field is exact and uncut), or its kind and op for a whole object.
 */
export function foldText(r: ProjectedRecord): string {
  const op = opMarker(r.op).word;
  return r.field && r.field.length > 0 && !r.fieldCut ? `${fieldTitle(r.field)} ${op}` : `${r.kind.replace(/_/g, " ")} ${op}`;
}

/** What the parts of a Unity nest are called, in the order they are counted. */
const THINGS: ReadonlyArray<readonly [UnityThing, string, string]> = [
  ["gameObject", "GameObject", "GameObjects"], ["object", "object", "objects"], ["component", "component", "components"], ["placeholder", "placeholder", "placeholders"],
];

/**
 * What was added or removed with a nest's object: for Unity by what it is (#81), "14 GameObjects and
 * 43 components added inside it", or "3 components added with it" when it has nothing else; for
 * any other engine the number, "3 more removed inside it".
 */
export function nestText(op: string, members: readonly NestMember[]): string {
  if (members.some(m => m.thing === undefined)) return `${members.length.toLocaleString("en-US")} more ${op} inside it`;
  const parts = THINGS.flatMap(([thing, one, many]) => {
    const n = members.filter(m => m.thing === thing).length;
    return n > 0 ? [plural(n, one, many)] : [];
  });
  return `${listOf(parts)} ${op} ${members.every(m => m.thing === "component") ? "with it" : "inside it"}`;
}

// ---------------------------------------------------------------- context lines

/** One object of a context line's path; `cut`: its name was shortened. */
export interface PathPart { label: string; cut: boolean }

export type ReadableItem =
  /** A strong heading of the plan (a category, Repeated changes, a Blueprint group, Other changes). */
  | { t: "category"; key: string; text: string; count: number; title?: string }
  /** The object the following lines belong to, with its whole path. `id`: shown when another object reads the same. */
  | { t: "context"; key: string; path: PathPart[]; id?: string }
  /** The end of the previous context line: the lines below belong to no object it names. */
  | { t: "gap"; key: string }
  /**
   * A change line of the plan (row, event, fold, nest or engine data), drawn with its value lines
   * when worded. `memberIds`: for a nest, each nested object's id when another object of the file
   * reads the same, else null (absent when none does).
   */
  | { t: "line"; key: string; line: Exclude<PlanLine, { t: "heading" }>; memberIds?: Array<string | null> };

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
/** A nest's line before ids are added: each nested object's path (as `pathText`) and id. */
type NestLine = Extract<ReadableItem, { t: "line" }> & { members: Array<{ text: string; id: string | undefined }> };
interface Entry { label: string; cut: boolean; key: string; id: string | undefined }
const entryText = (parts: Entry[]) => pathText(parts.map(p => p.label));

/**
 * Context lines and the lines under them, before ids are added. A context's `identity` is its
 * section's id chain (a heading's key, or a one-row section's record), never its labels.
 *
 * `paths` collects every path the plan names an object by, with its identities: each context line
 * drawn, each one-row section, event or nest that could have had one, and each nested object. A
 * section, event or nest whose path is in `ambiguous` always gets its context line, so that its id
 * is shown however few lines are drawn (PR #66 F1).
 */
function walk(lines: PlanLine[], ambiguous: ReadonlySet<string> = new Set(), paths = new Map<string, Set<string>>()): Array<ReadableItem | Context | NestLine> {
  const out: Array<ReadableItem | Context | NestLine> = [];
  const note = (parts: Entry[]) => {
    const t = entryText(parts);
    paths.set(t, (paths.get(t) ?? new Set()).add(parts[parts.length - 1]!.key));
  };
  /** Its context line when it is needed: to word its lines, to end the previous one, or for its id. */
  const maybe = (parts: Entry[], needed: boolean) => {
    note(parts);
    if (needed || last !== null || ambiguous.has(entryText(parts))) context(parts);
  };
  /** Path entries by depth. */
  const path: Entry[] = [];
  let last: string | null = null;
  /** How often each identity has had a context line: an object can come back (n1, n2, n1). */
  const seen = new Map<string, number>();
  const context = (parts: Entry[]) => {
    if (parts.length === 0) { last = null; return; }
    const end = parts[parts.length - 1]!;
    if (end.key === last) return;
    last = end.key;
    // The identity stays the object's; only the React key of a repeat occurrence differs (PR #65 F2).
    note(parts);
    const n = (seen.get(end.key) ?? 0) + 1;
    seen.set(end.key, n);
    const key = n === 1 ? `ctx:${end.key}` : `ctx:${end.key}#${n}`;
    out.push({ t: "context", key, identity: end.key, path: parts.map(p => ({ label: p.label, cut: p.cut })), ...(end.id !== undefined && { candidate: end.id }) });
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
    if ((l.t === "row" || l.t === "nest") && l.label !== undefined) {
      // A one-row section in its original wording names its object itself; it needs a context line
      // only to end the previous object's, so that it never reads as part of that object. A whole
      // object with objects nested below it is in its original wording.
      const segs = l.row.record?.section ?? [];
      const chain = chainKey(segs);
      const key = chain === undefined ? l.key : `g:${chain}`;
      maybe([...path.slice(0, l.depth), { label: l.label, cut: l.labelCut === true, key, id: segs[segs.length - 1]?.id }], l.t === "row" && !!l.words);
    } else if (l.t === "row" || l.t === "fold" || l.t === "nest") {
      context(path.slice(0, l.depth));
    } else if (l.t === "undecoded") {
      // An object's own ones are under its path; a level's engine data (depth 0) has its own strong heading.
      context(path.slice(0, l.depth));
    } else if (l.path.length > 0) {
      // A Blueprint event whose record names its node, component or defaults (below the graph): a
      // worded one needs that context line; one in its original wording only to end the previous one.
      // Its identity is the whole id chain, graph included; the id shown when two read the same is
      // the section's own last id (the node, component or defaults the path ends with).
      const section = l.row.record!.section;
      const key = `ev:${chainKey(section)}`;
      const id = section.filter(seg => !seg.id!.startsWith("graph:")).at(-1)!.id;
      maybe(l.path.map((label, i) => (i === l.path.length - 1 ? { label, cut: false, key, id } : { label, cut: false, key: `${key}:${i}`, id: undefined })), !!l.words);
    } else if (last !== null) {
      // An event that names its object only in its text: it never reads as part of the line above.
      out.push({ t: "gap", key: `gap:${l.key}` });
      last = null;
    }
    if (l.t === "nest") {
      // Each nested object by the whole path its own section names, as its context line would.
      const members = l.members.map((m, i) => {
        const segs = m.row.record!.section;
        const chain = chainKey(segs);
        const parts = segs.map(({ label }, j): Entry => ({ label, cut: false, key: j === segs.length - 1 ? (chain === undefined ? `${l.key}:${i}` : `g:${chain}`) : "", id: undefined }));
        note(parts);
        return { text: entryText(parts), id: segs[segs.length - 1]?.id };
      });
      out.push({ t: "line", key: l.key, line: l, members });
      continue;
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
  const paths = new Map<string, Set<string>>();
  walk(lines, new Set(), paths);
  return new Set([...paths].filter(([, ids]) => ids.size > 1).map(([t]) => t));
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
  return walk(lines, ambiguous).map(i => {
    if (i.t === "line" && "members" in i) {
      const { members, ...rest } = i;
      const ids = members.map(m => (ambiguous.has(m.text) && m.id !== undefined ? m.id : null));
      return ids.some(id => id !== null) ? { ...rest, memberIds: ids } : rest;
    }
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
 * A record as stored, field by field, for the Raw view: op, kind, the id of the object that holds a
 * whole object added or removed, the exact field path, its typed values with their flags (none for
 * a record without values, such as a whole object added), and the cut and editor-only flags.
 */
export function recordFacts(r: ProjectedRecord): string[] {
  const out = [`op: ${r.op}`, `kind: ${r.kind}`];
  if (r.parent !== undefined) out.push(`parent: id ${r.parent}`);
  if (r.field !== undefined) out.push(`field: ${JSON.stringify(r.field)}${r.fieldCut ? " (cut)" : ""}`);
  if (r.before !== undefined || r.after !== undefined) out.push(valueText("before", r.before), valueText("after", r.after));
  if (r.textCut) out.push("text cut by the reader");
  if (r.rowCut) out.push("text cut in this response");
  if (r.editorOnly) out.push("editor-only");
  return out;
}

/** A value as stored, for the Raw view: its text as sent, never reformatted. */
const asStored = (v: RecordValue): ShownValue => ({ text: v.text, exact: v.text, type: v.type, cut: v.cut === true, rgba: null });

/**
 * A record's values as lines for the Raw view, under its exact field path: previous above new, a
 * side the file does not save as a line that says so, an addition or a removal as its one side.
 * Empty for a record without values or without an uncut field (its original text is drawn).
 */
export function rawValueLines(r: ProjectedRecord): ValueLine[] {
  if (!r.field || r.field.length === 0 || r.fieldCut || (r.before === undefined && r.after === undefined)) return [];
  const base = { label: fieldTitle(r.field), field: JSON.stringify(r.field) };
  if (r.before && r.after) {
    const [b, a] = valuePieces(r.before.text, r.after.text), remark = pairRemark(r);
    return [{ side: "before", ...base, value: asStored(r.before), pieces: b }, { side: "after", ...base, value: asStored(r.after), pieces: a, ...(remark !== null && { remark }) }];
  }
  const known = (r.before ?? r.after)!;
  const line = (side: "before" | "after", value: ShownValue, placeholder = false): ValueLine =>
    ({ side, ...base, value, pieces: whole(value.text), ...(placeholder && { placeholder: true as const }) });
  if (r.op === "added" || r.op === "removed") return [line(r.before ? "before" : "after", asStored(known))];
  const missing = { text: "not saved in the file", exact: "not saved in the file", type: "other" as const, cut: false, rgba: null };
  return r.before ? [line("before", asStored(r.before)), line("after", missing, true)] : [line("before", missing, true), line("after", asStored(known))];
}

/** A section path with its ids, for the Raw view: `Player (10) › Transform (11)`. */
export const sectionFacts = (r: ProjectedRecord): string =>
  r.section.map(s => `${s.label}${s.cut ? " (shortened)" : ""} (${s.id === undefined ? "no id" : `id ${s.id}`})`).join(" › ");
