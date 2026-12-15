// G1.5 PR 4a replay coverage oracle (F180), used by project-godot-check.ts and its tests
// (packages/godot-diff/test/project-oracle.test.ts). It does not use LoreHub's parser: each version
// of a project.godot is split into settings by lines alone, and the stored records of the
// comparison are matched to those settings by exact identity, never by row text.
//
// - A setting's identity is its full name, `<section>/<key>` or `<key>` before the first section.
//   Lines: `[name]` starts a section (an empty name keeps the section, as the engine does), a line
//   that starts a key and holds `=` starts a setting (the key's whitespace dropped, as the engine
//   drops it), any other line continues the setting's value. Comments and blank lines are skipped.
// - A record's identity comes from its structured fields: the section segment `section:<name>`,
//   then either a `setting:<full name>` segment (a key or event of an input action) or the record's
//   one `field` segment (the key). A record with a cut id or field, or another shape, is
//   uncheckable. The autoload load-order record (section `[autoload]`, op `reordered`, no field) is
//   checked against the oracle's own autoload order instead.
// - A setting whose text differs is named (a record has its identity), formatting-only (its text is
//   the same once whitespace outside strings is removed), uncheckable (no record names it, but
//   some record of the file was uncheckable) or missing. A record whose identity is not a changed
//   setting is spurious. Settings and records are counted separately: one setting can have several
//   records (an input action's events).
// - Autoload order: the autoloads on both sides, in each side's order. When they differ, one
//   load-order record is expected; one without a difference is spurious.
//
// The oracle is approximate (quoted keys, `[` lines inside multi-line values and other rare text
// are read by lines), so a disagreement is a lead to inspect, not a proof either way.
import type { ChangeRecord } from "@lorehub/core";

export interface SettingsText {
  /** Settings by full name: their value text (later assignments appended). */
  text: Map<string, string>;
  /** Full names in order of first assignment. */
  order: string[];
}

/** Settings of a project.godot by lines alone. */
export function settingsByLines(source: string): SettingsText {
  const text = new Map<string, string>();
  const order: string[] = [];
  let section = "", current: string | null = null;
  for (const line of source.replace(/\r/g, "").split("\n")) {
    if (/^\s*;/.test(line) || line.trim() === "") continue;
    const head = /^\s*\[(.*)\]\s*$/.exec(line);
    if (head) {
      const name = head[1]!.trim();
      if (name) section = name;
      current = null;
      continue;
    }
    const key = /^\s*([^\s;"[\]{},=][^=]*)=(.*)$/.exec(line);
    if (key) {
      const k = key[1]!.replace(/\s+/g, "");
      current = section ? `${section}/${k}` : k;
      if (!text.has(current)) order.push(current);
      text.set(current, text.has(current) ? `${text.get(current)}\n=${key[2]}` : key[2]!);
      continue;
    }
    if (current !== null) text.set(current, `${text.get(current)}\n${line}`);
  }
  return { text, order };
}

/** Value text without whitespace outside double-quoted strings. */
export function normalized(value: string): string {
  let out = "", quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (quoted) {
      out += c;
      if (c === "\\" && i + 1 < value.length) out += value[++i];
      else if (c === "\"") quoted = false;
    } else if (c === "\"") {
      quoted = true;
      out += c;
    } else if (!/\s/.test(c)) out += c;
  }
  return out;
}

export type RecordIdentity = { setting: string } | { order: true } | { uncheckable: true };

/** The setting a record is about, from its structured fields only. */
export function recordIdentity(r: ChangeRecord): RecordIdentity {
  const [first, second, ...rest] = r.section;
  if (!first?.id?.startsWith("section:") || first.cut || rest.length) return { uncheckable: true };
  const section = first.id.slice("section:".length);
  if (second) {
    if (!second.id?.startsWith("setting:") || second.cut) return { uncheckable: true };
    return { setting: second.id.slice("setting:".length) };
  }
  if (r.field === undefined) {
    return section === "autoload" && r.op === "reordered" && r.kind === "autoload" ? { order: true } : { uncheckable: true };
  }
  if (r.field.length !== 1 || r.fieldCut) return { uncheckable: true };
  return { setting: section ? `${section}/${r.field[0]}` : r.field[0]! };
}

export interface Coverage {
  settings: { changed: number; named: number; formattingOnly: number; uncheckable: number; missing: number };
  records: { total: number; matched: number; order: number; spurious: number; uncheckable: number };
  autoloadOrder: { expected: number; found: number; missing: number; uncheckable: number; spurious: number };
}

export const emptyCoverage = (): Coverage => ({
  settings: { changed: 0, named: 0, formattingOnly: 0, uncheckable: 0, missing: 0 },
  records: { total: 0, matched: 0, order: 0, spurious: 0, uncheckable: 0 },
  autoloadOrder: { expected: 0, found: 0, missing: 0, uncheckable: 0, spurious: 0 },
});

/**
 * Add one file's check (previous text, current text, its stored records) to `into`. `complete`:
 * the comparison kept every change (not partial); otherwise a setting no record names is
 * uncheckable, never missing.
 */
export function checkFile(previous: string, current: string, records: readonly ChangeRecord[], into = emptyCoverage(), complete = true): Coverage {
  const a = settingsByLines(previous), b = settingsByLines(current);
  const changed = new Set([...a.text.keys(), ...b.text.keys()].filter(n => a.text.get(n) !== b.text.get(n)));
  const ids = records.map(recordIdentity);
  const named = new Set<string>();
  let orderRecords = 0, anyUncheckable = !complete;
  into.records.total += records.length;
  for (const id of ids) {
    if ("setting" in id) {
      if (changed.has(id.setting)) { into.records.matched++; named.add(id.setting); }
      else into.records.spurious++;
    } else if ("order" in id) {
      into.records.order++;
      orderRecords++;
    } else {
      into.records.uncheckable++;
      anyUncheckable = true;
    }
  }
  for (const n of changed) {
    into.settings.changed++;
    const x = a.text.get(n), y = b.text.get(n);
    if (named.has(n)) into.settings.named++;
    else if (x !== undefined && y !== undefined && normalized(x) === normalized(y)) into.settings.formattingOnly++;
    else if (anyUncheckable) into.settings.uncheckable++;
    else into.settings.missing++;
  }
  // Autoload load order: those on both sides, each in its own order.
  const loads = (s: SettingsText, o: SettingsText) => s.order.filter(n => n.startsWith("autoload/") && o.text.has(n));
  const la = loads(a, b), lb = loads(b, a);
  const moved = la.some((n, i) => n !== lb[i]);
  if (moved) {
    into.autoloadOrder.expected++;
    if (orderRecords > 0) into.autoloadOrder.found++;
    else if (complete) into.autoloadOrder.missing++;
    else into.autoloadOrder.uncheckable++;
  }
  if (orderRecords > (moved ? 1 : 0)) into.autoloadOrder.spurious += orderRecords - (moved ? 1 : 0);
  return into;
}
