/**
 * Compares two versions of an Unreal config file (parse.ts) as the engine reads one layer: per
 * section and key, the ordered list of commands the file holds.
 *
 * - Sections and keys are matched by name, case-insensitively (ASCII). Their order, the blocks a
 *   section is split into, comments, spacing, quoting and the case of names are not semantic:
 *   changing only those is no change.
 * - A key's commands are compared in file order, value by value, exactly. Their order is
 *   semantic: `+` and `.` append in order, and `-`, `!` and `^` act on what came before.
 * - A key that is one plain `Key=Value` line on each side it is on is a setting: set, changed or
 *   no longer set in this file.
 * - Any other key is compared as a list of commands: the same commands in another order are one
 *   reordered row; otherwise rows for the commands added and removed, from a longest-common-
 *   subsequence edit script (above MAX_LCS_CELLS, the unmatched middle is all removed and then
 *   all added: still a correct script, only longer). Nothing is paired or matched by position or
 *   content beyond equal commands.
 *
 * No row states an effective value: other layers of the hierarchy (Base*.ini, platform files,
 * saved files) and the code defaults decide it, and they are not part of the comparison.
 */
import type { ChangeRecord, Limitation, RecordSegment, RecordValue } from "@lorehub/core";
import { fold, OP_SYMBOL, type ConfigCommand, type ConfigDocument, type ConfigKey, type ConfigSection } from "./parse.ts";

export const MAX_CHANGES = 1000;
/** Above this many cells, a key's unmatched commands are not aligned (see above). */
export const MAX_LCS_CELLS = 1_000_000;
/** The longest value or name shown in a row; record text is at most RECORD_TEXT. */
export const MAX_VALUE_TEXT = 200;
/**
 * The most UTF-8 bytes the kept rows take as JSON, once in the result and once in the summary.
 * Every string in a row is cut (text MAX_CHANGE_TEXT, the rest MAX_VALUE_TEXT), but a thousand long
 * rows with escaped characters could still take much of the 16 MiB stored-report limit: rows past
 * this budget are counted, as rows past MAX_CHANGES are. Records are budgeted by the generator.
 */
export const MAX_RESULT_BYTES = 2 * 1024 * 1024;
const MAX_CHANGE_TEXT = 1000;
const RECORD_TEXT = 200;
const UTF8 = new TextEncoder();
const MAX_ID = 1024;

export type ChangeOp = "added" | "removed" | "changed" | "reordered";
/** setting: a key of one plain line; entry: one command of any other key. */
export type ChangeKind = "setting" | "entry";

export interface ConfigChange {
  op: ChangeOp;
  kind: ChangeKind;
  /** The section, as written in the current version (the previous one for a removed section). */
  target: string;
  /** The key. */
  field: string;
  before?: string;
  after?: string;
  text: string;
}

export interface ConfigCoverage {
  sections: { before: number; after: number; matched: number };
  keys: { before: number; after: number; matched: number };
  commands: { before: number; after: number };
}

export interface ConfigComparison {
  changes: ConfigChange[];
  records: ChangeRecord[];
  omitted: number;
  warnings: string[];
  partialReasons: string[];
  limitations: Limitation[];
  coverage: ConfigCoverage;
}

/** `s` at most `limit` characters, cut with "…", never inside a surrogate pair. */
export function cut(s: string, limit: number): string {
  if (s.length <= limit) return s;
  let end = limit - 1;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${s.slice(0, end)}…`;
}

/** A first difference this near the start shows when each side is cut from its start; otherwise this many characters lead up to it. */
const NEAR_START = 100, LEAD = 60;

/**
 * Two texts that differ, each cut to `limit` characters around the first difference (#73): both
 * start at the same place shortly before it and, when all that differs fits, end at the same place
 * after it, with "…" at every cut end and no half of a surrogate pair. Undefined when neither is too
 * long, cutting each from its start shows the difference as well, or the texts are the same.
 * Each differ has this function: they share no code (apps/cli/test/long-values.test.ts keeps them equal).
 */
export function cutPair(a: string, b: string, limit: number): [string, string] | undefined {
  if (a.length <= limit && b.length <= limit) return undefined;
  const short = Math.min(a.length, b.length);
  let p = 0, q = 0; // what both have in common at the start and at the end
  while (p < short && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  if (p <= NEAR_START || a === b) return undefined;
  while (q < short - p && a.charCodeAt(a.length - 1 - q) === b.charCodeAt(b.length - 1 - q)) q++;
  const start = p - LEAD, last = start + limit - 2;
  const rest = last - (Math.max(a.length, b.length) - q); // room after all that differs
  const side = (s: string) => {
    const end = rest >= 0 ? s.length - q + Math.min(q, rest) : last;
    return `…${s.slice(start, end).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, "")}${end < s.length ? "…" : ""}`;
  };
  return [side(a), side(b)];
}

/** A value as shown: quoted (JSON) when it is empty, has edge spaces, control characters or a leading quote. */
export function showValue(v: string): string {
  return v === "" || /^[\s"]|\s$|[\u0000-\u001f\u007f-\u009f]/.test(v) ? JSON.stringify(v) : v;
}

/** A command as the engine's line form: `+Key=Value`. */
export const commandText = (key: string, c: ConfigCommand): string => `${OP_SYMBOL[c.op]}${key}=${showValue(c.value)}`;

const sameCommand = (a: ConfigCommand, b: ConfigCommand): boolean => a.op === b.op && a.value === b.value && a.raw === b.raw;
const commandKey = (c: ConfigCommand): string => `${c.op}\u0000${c.raw ? "r" : "v"}\u0000${c.value}`;

function segment(id: string, label: string): RecordSegment {
  const shown = cut(label, RECORD_TEXT);
  const s: RecordSegment = { label: shown };
  const bad = id.length > MAX_ID || /[\u0000-\u001f\u007f-\u009f]/.test(id);
  if (!bad) s.id = id;
  if (bad || shown !== label) s.cut = true;
  return s;
}

function fieldOf(key: string): Pick<ChangeRecord, "field" | "fieldCut"> {
  const shown = cut(key, RECORD_TEXT);
  return { field: [shown], ...(shown !== key && { fieldCut: true as const }) };
}

/** A setting's value: exact when complete and decoded (equal texts are equal values). */
function settingValue(c: ConfigCommand): RecordValue {
  if (c.value.length > RECORD_TEXT) return { type: "string", text: cut(c.value, RECORD_TEXT), cut: true };
  return c.raw ? { type: "string", text: c.value } : { type: "string", text: c.value, exact: true };
}

/** A command as display text (`+Value`), never exact; `part` is what to show of a value too long to show whole. */
function commandValue(c: ConfigCommand, part?: string): RecordValue {
  if (part !== undefined) return { type: "other", text: `${OP_SYMBOL[c.op]}${part}`, cut: true };
  const text = `${OP_SYMBOL[c.op]}${showValue(c.value)}`;
  return text.length > RECORD_TEXT ? { type: "other", text: cut(text, RECORD_TEXT), cut: true } : { type: "other", text };
}

/**
 * Two values as shown, cut around their first difference when one is too long to show whole, never
 * both before it (#73); undefined when cutting each from its start shows it as well. A quote only
 * one side needs is no difference: both get it.
 */
function valuePair(x: string, y: string, limit: number): [string, string] | undefined {
  const xt = showValue(x), yt = showValue(y);
  if (xt.length <= limit && yt.length <= limit) return undefined;
  return xt === x && yt === y ? cutPair(x, y, limit) : cutPair(JSON.stringify(x), JSON.stringify(y), limit);
}

class Comparer {
  readonly changes: ConfigChange[] = [];
  readonly records: ChangeRecord[] = [];
  omitted = 0;
  /** Why rows stopped being kept, once they did. */
  stopped: "rows" | "bytes" | undefined;
  private bytes = 0;
  private readonly max: number;
  private readonly maxBytes: number;
  constructor(max: number, maxBytes: number) {
    this.max = max;
    this.maxBytes = maxBytes;
  }

  get full(): boolean {
    if (!this.stopped && this.changes.length >= this.max) this.stopped = "rows";
    return this.stopped !== undefined;
  }

  add(change: ConfigChange, r: Omit<ChangeRecord, "op" | "kind">, textCut = false): void {
    if (this.full) {
      this.omitted++;
      return;
    }
    const text = change.text;
    change.text = cut(text, MAX_CHANGE_TEXT);
    change.target = cut(change.target, MAX_VALUE_TEXT);
    change.field = cut(change.field, MAX_VALUE_TEXT);
    const bytes = UTF8.encode(JSON.stringify(change)).length + UTF8.encode(JSON.stringify(change.text)).length;
    if (this.bytes + bytes > this.maxBytes) {
      this.stopped = "bytes";
      this.omitted++;
      return;
    }
    this.bytes += bytes;
    this.changes.push(change);
    const record: ChangeRecord = { op: change.op, kind: change.kind, ...r };
    if (textCut || change.text !== text) record.textCut = true;
    this.records.push(record);
  }
}

/** Whether a key is a setting: at most one command, a plain line. */
const isSetting = (k: ConfigKey | undefined): boolean => !k || (k.commands.length === 1 && k.commands[0]!.op === "set");

/** An edit script between two command lists: indices into each, in order. */
type Step = { t: "same"; a: number; b: number } | { t: "del"; a: number } | { t: "ins"; b: number };

function editScript(a: ConfigCommand[], b: ConfigCommand[]): Step[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && sameCommand(a[pre]!, b[pre]!)) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && sameCommand(a[a.length - 1 - suf]!, b[b.length - 1 - suf]!)) suf++;
  const steps: Step[] = [];
  for (let i = 0; i < pre; i++) steps.push({ t: "same", a: i, b: i });
  const n = a.length - pre - suf, m = b.length - pre - suf;
  if (n * m > MAX_LCS_CELLS) {
    for (let i = 0; i < n; i++) steps.push({ t: "del", a: pre + i });
    for (let j = 0; j < m; j++) steps.push({ t: "ins", b: pre + j });
  } else {
    // lcs[i][j]: the longest common subsequence of a[pre+i..] and b[pre+j..].
    const w = m + 1;
    const lcs = new Int32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * w + j] = sameCommand(a[pre + i]!, b[pre + j]!) ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
      }
    }
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && sameCommand(a[pre + i]!, b[pre + j]!)) steps.push({ t: "same", a: pre + i++, b: pre + j++ });
      else if (j >= m || (i < n && lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!)) steps.push({ t: "del", a: pre + i++ });
      else steps.push({ t: "ins", b: pre + j++ });
    }
  }
  for (let i = 0; i < suf; i++) steps.push({ t: "same", a: a.length - suf + i, b: b.length - suf + i });
  return steps;
}

/** Whether two command lists hold the same commands, each as many times. */
function sameMultiset(a: ConfigCommand[], b: ConfigCommand[]): boolean {
  if (a.length !== b.length) return false;
  const counts = new Map<string, number>();
  for (const c of a) counts.set(commandKey(c), (counts.get(commandKey(c)) ?? 0) + 1);
  for (const c of b) {
    const k = commandKey(c), n = counts.get(k);
    if (!n) return false;
    counts.set(k, n - 1);
  }
  return true;
}

/** Compare one key's commands. `sec` is the section's record segment. */
function compareKey(c: Comparer, sectionName: string, sec: RecordSegment[], a: ConfigKey | undefined, b: ConfigKey | undefined): void {
  const ca = a?.commands ?? [], cb = b?.commands ?? [];
  if (ca.length === cb.length && ca.every((x, i) => sameCommand(x, cb[i]!))) return;
  const key = (b ?? a)!.name;
  const lead = `[${cut(sectionName, MAX_VALUE_TEXT)}] ${cut(key, MAX_VALUE_TEXT)}`;
  const leadCut = sectionName.length > MAX_VALUE_TEXT || key.length > MAX_VALUE_TEXT;
  const base = { section: sec, ...fieldOf(key) };
  const target = sectionName, field = key;

  if (isSetting(a) && isSetting(b)) {
    if (c.full) return void c.omitted++;
    const x = ca[0], y = cb[0];
    const xt = x && showValue(x.value), yt = y && showValue(y.value);
    const pair = x && y && valuePair(x.value, y.value, MAX_VALUE_TEXT);
    const bv = pair ? pair[0] : xt && cut(xt, MAX_VALUE_TEXT), av = pair ? pair[1] : yt && cut(yt, MAX_VALUE_TEXT);
    const valueCut = bv !== xt || av !== yt;
    // A record holds the value itself, which may fit where its quoted text is too long.
    const long = pair && (x!.value.length > RECORD_TEXT || y!.value.length > RECORD_TEXT);
    const part = (text: string): RecordValue => ({ type: "string", text, cut: true });
    const rec = { ...base, ...(x && { before: long ? part(pair[0]) : settingValue(x) }), ...(y && { after: long ? part(pair[1]) : settingValue(y) }) };
    if (x && y) c.add({ op: "changed", kind: "setting", target, field, before: bv, after: av, text: `${lead}: ${bv} → ${av}` }, rec, leadCut || valueCut);
    else if (y) c.add({ op: "added", kind: "setting", target, field, after: av, text: `${lead}: set to ${av}` }, rec, leadCut || valueCut);
    else if (x) c.add({ op: "removed", kind: "setting", target, field, before: bv, text: `${lead}: no longer set in this file (was ${bv})` }, rec, leadCut || valueCut);
    return;
  }

  const shownCommand = (k: string, x: ConfigCommand, part = cut(showValue(x.value), MAX_VALUE_TEXT)) => `${OP_SYMBOL[x.op]}${cut(k, MAX_VALUE_TEXT)}=${part}`;
  const isCut = (k: string, x: ConfigCommand) => k.length > MAX_VALUE_TEXT || showValue(x.value).length > MAX_VALUE_TEXT;

  if (sameMultiset(ca, cb)) {
    if (c.full) return void c.omitted++;
    // Only the run that moved: the common prefix and suffix are where they were.
    let pre = 0;
    while (sameCommand(ca[pre]!, cb[pre]!)) pre++;
    let end = ca.length;
    while (end > pre && sameCommand(ca[end - 1]!, cb[end - 1]!)) end--;
    const side = (list: ConfigCommand[]) => list.slice(pre, end).map(x => `${OP_SYMBOL[x.op]}${showValue(x.value)}`).join(", ");
    const before = side(ca), after = side(cb);
    const [bs, as] = cutPair(before, after, MAX_VALUE_TEXT) ?? [cut(before, MAX_VALUE_TEXT), cut(after, MAX_VALUE_TEXT)];
    const where = end - pre === ca.length ? "" : ` (entries ${pre + 1}–${end} of ${ca.length})`;
    c.add({ op: "reordered", kind: "entry", target, field, before: bs, after: as, text: `${lead}: entries reordered${where}: ${bs} → ${as}` },
      { ...base, before: { type: "list", text: bs, ...(bs !== before && { cut: true as const }) }, after: { type: "list", text: as, ...(as !== after && { cut: true as const }) } },
      leadCut || bs !== before || as !== after);
    return;
  }

  const keyA = a?.name ?? key, keyB = b?.name ?? key;
  const steps = editScript(ca, cb);
  const kept = (i: number) => (steps[i]?.t ?? "same") === "same";
  /** The two sides of an entry that was edited: one removed and one added at its place, each alone there. Still two rows. */
  let edited: [string, string] | undefined;
  for (const [i, s] of steps.entries()) {
    if (s.t !== "ins") edited = undefined;
    if (s.t === "same") continue;
    if (c.full) {
      c.omitted++;
      continue;
    }
    if (s.t === "ins") {
      const x = cb[s.b]!;
      const at = cb.length > 1 ? ` (entry ${s.b + 1} of ${cb.length})` : "";
      const shown = shownCommand(keyB, x, edited?.[1]);
      c.add({ op: "added", kind: "entry", target, field, after: shown, text: `[${cut(sectionName, MAX_VALUE_TEXT)}] added ${shown}${at}` },
        { ...base, after: commandValue(x, edited?.[1]) }, leadCut || edited !== undefined || isCut(keyB, x));
    } else {
      const x = ca[s.a]!;
      const at = ca.length > 1 ? ` (was entry ${s.a + 1} of ${ca.length})` : "";
      const next = steps[i + 1], y = next?.t === "ins" ? cb[next.b]! : undefined;
      if (y && y.op === x.op && kept(i - 1) && kept(i + 2)) edited = valuePair(x.value, y.value, RECORD_TEXT - 1);
      const shown = shownCommand(keyA, x, edited?.[0]);
      c.add({ op: "removed", kind: "entry", target, field, before: shown, text: `[${cut(sectionName, MAX_VALUE_TEXT)}] removed ${shown}${at}` },
        { ...base, before: commandValue(x, edited?.[0]) }, leadCut || edited !== undefined || isCut(keyA, x));
    }
  }
}

const countKeys = (d: ConfigDocument) => [...d.sections.values()].reduce((n, s) => n + s.keys.size, 0);

/** Compare two config files. Bounded by `max` rows; the rest are counted. */
export function compareConfigs(a: ConfigDocument, b: ConfigDocument, max = MAX_CHANGES, maxBytes = MAX_RESULT_BYTES): ConfigComparison {
  const c = new Comparer(max, maxBytes);
  let matchedSections = 0, matchedKeys = 0;
  // Sections in the current version's order, then those only in the previous one; keys likewise.
  const ids = [...b.sections.keys(), ...[...a.sections.keys()].filter(id => !b.sections.has(id))];
  for (const id of ids) {
    const sa: ConfigSection | undefined = a.sections.get(id), sb = b.sections.get(id);
    if (sa && sb) matchedSections++;
    const name = (sb ?? sa)!.name;
    const sec = [segment(`section:${fold(name)}`, `[${name}]`)];
    const keyIds = [...(sb?.keys.keys() ?? []), ...[...(sa?.keys.keys() ?? [])].filter(k => !sb?.keys.has(k))];
    for (const k of keyIds) {
      const ka = sa?.keys.get(k), kb = sb?.keys.get(k);
      if (ka && kb) matchedKeys++;
      compareKey(c, name, sec, ka, kb);
    }
  }
  const partialReasons: string[] = [];
  const limitations: Limitation[] = [];
  if (c.omitted > 0) {
    const limit = c.stopped === "bytes" ? `${maxBytes} bytes of change text` : `${max}`;
    partialReasons.push(`${c.omitted} more change${c.omitted === 1 ? "" : "s"} not listed (over the limit of ${limit})`);
    limitations.push({ code: "changes_truncated", count: Math.min(c.omitted, 1_000_000) });
  }
  const warnings: string[] = [];
  const raw = a.rawValues + b.rawValues;
  if (raw > 0) warnings.push(`${raw} quoted value${raw === 1 ? " has" : "s have"} a numeric escape and ${raw === 1 ? "is" : "are"} compared as written`);
  for (const [side, d] of [["previous version", a], ["current version", b]] as const) {
    const at = d.continuedComments;
    if (!at.length) continue;
    const lines = at.length === 1 ? `the comment on line ${at[0]} continues` : `comments on lines ${at.slice(0, 5).join(", ")}${at.length > 5 ? ` and ${at.length - 5} more` : ""} continue`;
    warnings.push(`${side}: ${lines} onto the next line (a trailing \\ or an unclosed {): the engine reads the joined lines as part of the comment, so settings written there are not read`);
  }
  return {
    changes: c.changes, records: c.records, omitted: c.omitted, warnings, partialReasons, limitations,
    coverage: {
      sections: { before: a.sections.size, after: b.sections.size, matched: matchedSections },
      keys: { before: countKeys(a), after: countKeys(b), matched: matchedKeys },
      commands: { before: a.commands, after: b.commands },
    },
  };
}
