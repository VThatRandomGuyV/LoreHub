/**
 * project.godot: Godot's project settings file (G1.5 PR 4a; docs/godot-diff.md, "Project settings").
 *
 * Read as the engine reads it (pinned to 4.4-stable 4c311cbee68c0b66ff8ebb8b0defdd9979dd2a41 and
 * 4.6.3-stable 35e80b3a8822a9df9be390814b62f44c0a9c69e8, identical at both):
 * - `ProjectSettings::_load_settings_text` (core/config/project_settings.cpp) reads ConfigFile
 *   text (parse.ts `parseConfig`) and sets each assignment as one setting named
 *   `<section>/<key>`, or `<key>` before the first section. The setting's name is its identity:
 *   `[a]` with `b/c=1` and `[a/b]` with `c=1` are the same setting, as for the engine.
 * - A later assignment of a name replaces its value and keeps its place; `null` unsets it
 *   (`ProjectSettings::_set` erases on NIL). Setting order is kept as the engine keeps it, and only
 *   the order of autoloads (`autoload/<name>`) is compared: it is their load order.
 * - `ProjectSettings::save_custom` writes a setting under the text before its first `/` as the
 *   section; LoreHub shows each setting under that section, whatever section it was written in.
 * - A setting that is not written has its default (`GLOBAL_DEF`) value, which the file does not
 *   say: a removed line reads "unset", never a value.
 *
 * Values are compared whole and structurally (values.ts `equal`), except:
 * - `[input]` actions, `{ "deadzone": …, "events": [ … ] }`: per key, and events as a list of
 *   values (added, removed, reordered). An event is described by a label from its saved
 *   properties (keys.ts); the label is display only and never used to match.
 * - `[autoload]` entries, `"*res://path"` strings: the path and the global-variable flag (`*`).
 * Anything else, or an action or autoload of another shape, is one changed value. Nothing is
 * left out, so a comparison is partial only when the change limit is reached.
 */
import type { ChangeRecord, Limitation, RecordSegment, RecordValue } from "@lorehub/core";
import type { GodotChange } from "./diff.ts";
import { JOY_AXES, JOY_BUTTONS, keyName, MOUSE_BUTTONS } from "./keys.ts";
import { parseConfig, type Value } from "./parse.ts";
import { fieldOf, godotValue, segment, shownValue } from "./records.ts";
import { cut, equal, identityText, MAX_VALUE_TEXT, render, type Resolver, type Side } from "./values.ts";

/** Whether a path is a Godot project settings file. */
export const acceptsProjectPath = (path: string): boolean => /(?:^|\/)project\.godot$/i.test(path);

/** The newest `config_version` the pinned engines write and read (`ProjectSettings::CONFIG_VERSION`). */
export const PROJECT_CONFIG_VERSION = 5;

export interface Setting {
  value: Value;
  /** 1-based line of the assignment that holds. */
  line: number;
}

export interface ProjectDocument {
  /** Effective settings by name, in the engine's order (first assignment, again after an unset). */
  settings: Map<string, Setting>;
  /** `config_version` as written, when it is a number. */
  configVersion?: string;
  /** Assignments to a name already set. */
  repeats: number;
  /** Assignments of null (unsets). */
  unsets: number;
}

export interface ProjectCoverage {
  settings: { before: number; after: number; matched: number };
}

export interface ProjectComparison {
  changes: GodotChange[];
  records: ChangeRecord[];
  omitted: number;
  warnings: string[];
  partialReasons: string[];
  limitations: Limitation[];
  coverage: ProjectCoverage;
}

/** Model a project.godot text (already decoded). Throws ParseError for malformed syntax. */
export function readProject(text: string): ProjectDocument {
  const settings = new Map<string, Setting>();
  let repeats = 0, unsets = 0;
  let configVersion: string | undefined;
  for (const e of parseConfig(text)) {
    const name = e.section ? `${e.section}/${e.key}` : e.key;
    if (!e.section && e.key === "config_version" && e.value.t === "num") configVersion = e.value.text;
    if (e.value.t === "id" && e.value.name === "null") {
      unsets++;
      settings.delete(name);
      continue;
    }
    const held = settings.get(name);
    if (held) {
      repeats++;
      held.value = e.value;
      held.line = e.line;
    } else settings.set(name, { value: e.value, line: e.line });
  }
  return { settings, ...(configVersion !== undefined && { configVersion }), repeats, unsets };
}

// ---------------------------------------------------------------------------------------------

/** Project settings hold no resource references: every reference is local text. */
const NO_REFS: Side = { extLabel: () => undefined, subLabel: () => undefined };
const PLAIN: Resolver = { ext: () => undefined, sub: () => undefined };
const MAX_CHANGE_TEXT = 1000;
/** Event labels listed in one line (an added or removed action). */
const LISTED_EVENTS = 5;

const sectionOf = (name: string): { section: string; key: string } => {
  const i = name.indexOf("/");
  return i < 0 ? { section: "", key: name } : { section: name.slice(0, i), key: name.slice(i + 1) };
};
const sectionSegment = (section: string): RecordSegment => segment(`section:${section}`, section ? `[${section}]` : "(no section)");
const shownText = (v: Value) => render(v, NO_REFS, MAX_VALUE_TEXT);
const str = (v: Value | undefined): string | undefined => (v?.t === "str" && v.p === "" ? v.v : undefined);

/** An `[input]` action as the engine saves it: a dictionary with string keys whose `events` (if any) is an array. */
function actionEntries(v: Value): Map<string, Value> | null {
  if (v.t !== "dict") return null;
  const m = new Map<string, Value>();
  for (const [k, x] of v.entries) {
    const key = str(k);
    if (key === undefined || m.has(key)) return null;
    m.set(key, x);
  }
  const events = m.get("events");
  return events === undefined || events.t === "arr" ? m : null;
}

/** An autoload value, `"*res://path"` (a global variable) or `"res://path"`. */
function autoloadOf(v: Value): { path: string; global: boolean } | null {
  const s = str(v);
  if (s === undefined) return null;
  return s.startsWith("*") ? { path: s.slice(1), global: true } : { path: s, global: false };
}
const showAutoload = (a: { path: string; global: boolean }) => `${cut(a.path, 200)}${a.global ? " (global variable)" : ""}`;

/** The properties of an `Object(Class, "key": value, …)` value, or null. */
function objectOf(v: Value): { cls: string; props: Map<string, Value> } | null {
  if (v.t !== "call" || v.name !== "Object" || v.typeArgs || v.args.length === 0 || v.args[0].t !== "id") return null;
  const props = new Map<string, Value>();
  for (const a of v.args.slice(1)) {
    if (a.t !== "pair") return null;
    const k = str(a.k);
    if (k === undefined) return null;
    props.set(k, a.v);
  }
  return { cls: v.args[0].name, props };
}

const int = (v: Value | undefined): number | undefined => (v?.t === "num" && /^-?[0-9]{1,15}$/.test(v.text) ? Number(v.text) : undefined);
const isTrue = (v: Value | undefined) => v?.t === "id" && v.name === "true";

/**
 * A short description of an input event, for display only: the key or button and its modifiers,
 * from the saved properties (InputEventKey, InputEventMouseButton, InputEventJoypadButton,
 * InputEventJoypadMotion), else the class or the value's text.
 */
export function eventLabel(v: Value): string {
  const o = objectOf(v);
  if (!o) return shownText(v);
  const p = o.props;
  const mods = ["ctrl", "shift", "alt", "meta"].filter(m => isTrue(p.get(`${m}_pressed`))).map(m => m[0].toUpperCase() + m.slice(1));
  let what: string;
  switch (o.cls) {
    case "InputEventKey": {
      const key = (code: number) => keyName(code) ?? `key ${code}`;
      const physical = int(p.get("physical_keycode")), keycode = int(p.get("keycode")), label = int(p.get("key_label"));
      if (physical) what = `${key(physical)} (physical)`;
      else if (keycode) what = key(keycode);
      else if (label) what = `${key(label)} (key label)`;
      else what = "key (none set)";
      const location = int(p.get("location"));
      if (location === 1 || location === 2) what += location === 1 ? ", left" : ", right";
      break;
    }
    case "InputEventMouseButton": {
      const b = int(p.get("button_index"));
      what = b === undefined ? "mouse button" : `mouse ${MOUSE_BUTTONS[b] ?? `button ${b}`}`;
      if (isTrue(p.get("double_click"))) what += " double-click";
      break;
    }
    case "InputEventJoypadButton": {
      const b = int(p.get("button_index"));
      what = b === undefined ? "joypad button" : `joypad button ${b}${JOY_BUTTONS[b] ? ` (${JOY_BUTTONS[b]})` : ""}`;
      break;
    }
    case "InputEventJoypadMotion": {
      const a = int(p.get("axis"));
      const value = p.get("axis_value");
      const sign = value?.t === "num" ? (value.text.startsWith("-") ? " −" : " +") : "";
      what = a === undefined ? "joypad axis" : `joypad axis ${a}${JOY_AXES[a] ? ` (${JOY_AXES[a]})` : ""}${sign}`;
      break;
    }
    default:
      what = cut(o.cls, 100);
  }
  const device = int(p.get("device"));
  const text = [...mods, what].join("+") + (device !== undefined && device !== -1 ? ` on device ${device}` : "");
  return cut(text, MAX_VALUE_TEXT);
}

const listLabels = (events: Value[]): string => {
  if (!events.length) return "no events";
  const shown = events.slice(0, LISTED_EVENTS).map(eventLabel).join(", ");
  return events.length > LISTED_EVENTS ? `${shown} and ${events.length - LISTED_EVENTS} more` : shown;
};

/** Display-only list text for a record. */
const listValue = (items: string[]): RecordValue => shownValue(cut(items.join(", "), 199));

class ProjectComparer {
  readonly changes: GodotChange[] = [];
  readonly records: ChangeRecord[] = [];
  omitted = 0;
  private readonly max: number;

  constructor(max: number) {
    this.max = max;
  }

  private get full(): boolean {
    return this.changes.length >= this.max;
  }

  add(change: GodotChange, r: Omit<ChangeRecord, "op" | "kind">): void {
    if (this.full) {
      this.omitted++;
      return;
    }
    const text = change.text;
    change.text = cut(text, MAX_CHANGE_TEXT);
    change.target = cut(change.target, 200);
    this.changes.push(change);
    const record: ChangeRecord = { op: change.op, kind: change.kind, ...r };
    if (change.text !== text) record.textCut = true;
    this.records.push(record);
  }

  /**
   * A setting, or a key of an action, set, unset or changed. `lead` starts the row and names
   * what changed ("[display] window/size/viewport_width: ", "[input] jump: deadzone ");
   * `field` is the exact key path under `section`.
   */
  value(target: string, lead: string, section: RecordSegment[], field: string[], before: Value | undefined, after: Value | undefined): void {
    if (this.full) return void this.omitted++;
    const rec = { section, ...fieldOf(field), ...(before && { before: godotValue(before, NO_REFS) }), ...(after && { after: godotValue(after, NO_REFS) }) };
    const name = cut(field.join("/"), 200);
    const b = before && shownText(before), a = after && shownText(after);
    if (b !== undefined && a !== undefined) this.add({ op: "changed", kind: "setting", target, field: name, before: b, after: a, text: `${lead}${b} → ${a}` }, rec);
    else if (a !== undefined) this.add({ op: "added", kind: "setting", target, field: name, after: a, text: `${lead}set to ${a}` }, rec);
    else if (b !== undefined) this.add({ op: "removed", kind: "setting", target, field: name, before: b, text: `${lead}unset (was ${b})` }, rec);
  }
}

/** Compare two project settings documents. */
export function compareProjects(a: ProjectDocument, b: ProjectDocument, max: number): ProjectComparison {
  const c = new ProjectComparer(max);
  const warnings: string[] = [];
  const names: string[] = [];
  // Sections in order of first appearance (current version, then previous), each with its
  // settings in the current version's order, then those only in the previous version.
  const sections: string[] = [];
  const bySection = new Map<string, string[]>();
  const push = (name: string) => {
    const s = sectionOf(name).section;
    let list = bySection.get(s);
    if (!list) bySection.set(s, (list = [])), sections.push(s);
    list.push(name);
  };
  for (const n of b.settings.keys()) push(n);
  for (const n of a.settings.keys()) if (!b.settings.has(n)) push(n);
  for (const s of sections) names.push(...bySection.get(s)!);

  let matched = 0;
  for (const name of names) {
    const x = a.settings.get(name)?.value, y = b.settings.get(name)?.value;
    if (x && y) matched++;
    if (x && y && equal(x, y, PLAIN)) continue;
    const { section, key } = sectionOf(name);
    if (section === "input" && compareAction(c, key, x, y)) continue;
    if (section === "autoload" && compareAutoload(c, key, x, y)) continue;
    const shownKey = cut(key, 200);
    const head = section ? `[${cut(section, 200)}]` : shownKey;
    c.value(head, section ? `${head} ${shownKey}: ` : `${shownKey}: `, [sectionSegment(section)], [key], x, y);
  }
  autoloadOrder(c, a, b);

  const partialReasons: string[] = [];
  const limitations: Limitation[] = [];
  if (c.omitted) {
    const reason = `${c.omitted} more changes were found than are kept (limit ${max})`;
    partialReasons.push(reason);
    warnings.push(reason);
    limitations.push({ code: "changes_truncated", count: Math.min(c.omitted, 1_000_000) });
  }
  for (const [side, d] of [["previous", a], ["current", b]] as const) {
    if (d.repeats) warnings.push(`${side} version: ${d.repeats} settings are assigned more than once; as Godot does, the last assignment is compared`);
    if (d.unsets) warnings.push(`${side} version: ${d.unsets} settings are assigned null, which Godot reads as unset; they are compared as unset`);
  }
  return {
    changes: c.changes, records: c.records, omitted: c.omitted, warnings, partialReasons, limitations,
    coverage: { settings: { before: a.settings.size, after: b.settings.size, matched } },
  };
}

/** An `[input]` action: whole when added or removed, else per key and per event. False: not an action on a side that has it. */
function compareAction(c: ProjectComparer, action: string, x: Value | undefined, y: Value | undefined): boolean {
  const ma = x && actionEntries(x), mb = y && actionEntries(y);
  if ((x && !ma) || (y && !mb)) return false;
  const shown = cut(action, 200);
  const target = `[input] ${shown}`;
  const inputSection = sectionSegment("input");
  if (!ma || !mb) {
    const v = (ma ? x : y)!;
    const events = (ma ?? mb)!.get("events");
    const list = events?.t === "arr" ? listLabels(events.items) : "no events";
    const op = ma ? "removed" : "added";
    c.add({ op, kind: "input_action", target, text: `${target}: action ${op} (${list})` }, {
      section: [inputSection], ...fieldOf([action]), [ma ? "before" : "after"]: godotValue(v, NO_REFS),
    });
    return true;
  }
  const section = [inputSection, segment(`setting:input/${action}`, action)];
  for (const [k, v] of mb) {
    const w = ma.get(k);
    if (k === "events" || (w && equal(w, v, PLAIN))) continue;
    c.value(target, `${target}: ${cut(k, 200)} `, section, [k], w, v);
  }
  for (const [k, w] of ma) if (k !== "events" && !mb.has(k)) c.value(target, `${target}: ${cut(k, 200)} `, section, [k], w, undefined);
  const ea = ma.get("events"), eb = mb.get("events");
  if (ea?.t === "arr" && eb?.t === "arr") compareEvents(c, target, section, ea.items, eb.items);
  else if (ea || eb) c.value(target, `${target}: events `, section, ["events"], ea, eb); // one side has no events list
  return true;
}

/**
 * Events as a list of exact values: those only in the previous list are removed, those only in
 * the current list added (repeats counted), and a different order of the rest is one reordered
 * row. Events are never matched by their labels.
 */
function compareEvents(c: ProjectComparer, target: string, section: RecordSegment[], a: Value[], b: Value[]): void {
  const ids = (list: Value[]) => list.map(v => identityText(v));
  const ia = ids(a), ib = ids(b);
  const left = new Map<string, number>();
  for (const id of ib) left.set(id, (left.get(id) ?? 0) + 1);
  const keptA: number[] = [], removed: number[] = [];
  ia.forEach((id, i) => {
    const n = left.get(id) ?? 0;
    if (n > 0) { left.set(id, n - 1); keptA.push(i); } else removed.push(i);
  });
  const right = new Map<string, number>();
  for (const i of keptA) right.set(ia[i], (right.get(ia[i]) ?? 0) + 1);
  const keptB: number[] = [], added: number[] = [];
  ib.forEach((id, i) => {
    const n = right.get(id) ?? 0;
    if (n > 0) { right.set(id, n - 1); keptB.push(i); } else added.push(i);
  });
  const removedLabels = new Set(removed.map(i => eventLabel(a[i])));
  const addedLabels = new Set(added.map(i => eventLabel(b[i])));
  const field = fieldOf(["events"]);
  for (const i of removed) {
    const label = eventLabel(a[i]);
    const same = addedLabels.has(label) ? "; an added event has the same description, so they differ in values not shown here" : "";
    c.add({ op: "removed", kind: "input_event", target, field: "events", before: label, text: `${target}: event removed: ${label}${same}` }, { section, ...field, before: godotValue(a[i], NO_REFS) });
  }
  for (const i of added) {
    const label = eventLabel(b[i]);
    const same = removedLabels.has(label) ? "; a removed event has the same description, so they differ in values not shown here" : "";
    c.add({ op: "added", kind: "input_event", target, field: "events", after: label, text: `${target}: event added: ${label}${same}` }, { section, ...field, after: godotValue(b[i], NO_REFS) });
  }
  // The kept events in their previous order against their current order.
  const before = keptA.map(i => ia[i]), after = keptB.map(i => ib[i]);
  if (before.some((id, i) => id !== after[i])) {
    const la = keptA.map(i => eventLabel(a[i])), lb = keptB.map(i => eventLabel(b[i]));
    c.add({ op: "reordered", kind: "input_event", target, field: "events", before: cut(la.join(", "), 200), after: cut(lb.join(", "), 200), text: `${target}: events reordered: ${cut(la.join(", "), 200)} → ${cut(lb.join(", "), 200)}` },
      { section, ...field, before: listValue(la), after: listValue(lb) });
  }
}

/** An `[autoload]` entry: its path and global flag. False: not an autoload string on a side that has it. */
function compareAutoload(c: ProjectComparer, name: string, x: Value | undefined, y: Value | undefined): boolean {
  const pa = x && autoloadOf(x), pb = y && autoloadOf(y);
  if ((x && !pa) || (y && !pb)) return false;
  const shown = cut(name, 200);
  const target = `[autoload] ${shown}`;
  const rec = {
    section: [sectionSegment("autoload")], ...fieldOf([name]),
    ...(x && { before: godotValue(x, NO_REFS) }), ...(y && { after: godotValue(y, NO_REFS) }),
  };
  if (pa && pb) {
    const parts: string[] = [];
    if (pa.path !== pb.path) parts.push(`${cut(pa.path, 200)} → ${cut(pb.path, 200)}`);
    if (pa.global !== pb.global) parts.push(`global variable ${pb.global ? "enabled" : "disabled"}`);
    c.add({ op: "changed", kind: "autoload", target, field: shown, before: shownText(x!), after: shownText(y!), text: `${target}: ${parts.join(", ")}` }, rec);
  } else if (pb) {
    c.add({ op: "added", kind: "autoload", target, field: shown, after: shownText(y!), text: `${target}: added, ${showAutoload(pb)}` }, rec);
  } else if (pa) {
    c.add({ op: "removed", kind: "autoload", target, field: shown, before: shownText(x!), text: `${target}: removed (was ${showAutoload(pa)})` }, rec);
  }
  return true;
}

/** The load order of the autoloads present on both sides (the engine's setting order). */
function autoloadOrder(c: ProjectComparer, a: ProjectDocument, b: ProjectDocument): void {
  const loads = (d: ProjectDocument) => [...d.settings.keys()].filter(n => n.startsWith("autoload/"));
  const both = (d: ProjectDocument, o: ProjectDocument) => loads(d).filter(n => o.settings.has(n));
  const before = both(a, b), after = both(b, a);
  if (!before.some((n, i) => n !== after[i])) return;
  const la = before.map(n => n.slice("autoload/".length)), lb = after.map(n => n.slice("autoload/".length));
  const ta = cut(la.join(", "), 200), tb = cut(lb.join(", "), 200);
  c.add({ op: "reordered", kind: "autoload", target: "[autoload]", before: ta, after: tb, text: `[autoload] load order: ${ta} → ${tb}` },
    { section: [sectionSegment("autoload")], before: listValue(la), after: listValue(lb) });
}
