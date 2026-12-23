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
 *   values (added and removed with their positions, reordered). An event is described by a label
 *   from its saved properties (keys.ts); the label is display only and never used to match, and
 *   different events with one label are numbered where a row lists them.
 * - `[autoload]` entries, `"*res://path"` strings: the path, the global-variable flag (`*`), and
 *   for an added one where it loads; the load order of the others is one reordered row.
 * - `_global_script_classes`, Godot 3's list of script classes: per class, by its name (#73).
 * Anything else, or an action, autoload or class list of another shape, is one changed value. Nothing is
 * left out, so a comparison is partial only when the change limit is reached.
 */
import type { ChangeRecord, Limitation, RecordSegment } from "@lorehub/core";
import type { GodotChange } from "./diff.ts";
import { JOY_AXES, JOY_BUTTONS, keyName, MOUSE_BUTTONS } from "./keys.ts";
import { parseConfig, type Value } from "./parse.ts";
import { ModelError } from "./model.ts";
import { changedValue, fieldOf, godotValue, segment, shownValue } from "./records.ts";
import { cut, equal, identityText, MAX_COMPARED_TOTAL, MAX_VALUE_TEXT, render, type Resolver, type Side } from "./values.ts";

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
  /** The last `config_version` (before the first section), as written; each one was checked. */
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

/**
 * `config_version` before the first section, checked at each assignment in file order, as
 * `_load_settings_text` checks it: the first one newer than CONFIG_VERSION stops the reading
 * (unsupported), whatever follows. The engine converts any value to an int (a string through
 * `to_int`, a float truncated, an int64 cut to 32 bits); LoreHub takes only a whole number written
 * as one, of at most 9 digits, and refuses anything else as unsupported rather than guess.
 */
function checkConfigVersion(value: Value, line: number): string {
  if (value.t !== "num" || !/^-?[0-9]{1,9}$/.test(value.text)) {
    throw new ModelError("unsupported", `config_version on line ${line} is ${cut(shownText(value), 100)}, not a whole number LoreHub reads as a version`);
  }
  if (Number(value.text) > PROJECT_CONFIG_VERSION) {
    throw new ModelError("unsupported", `config_version ${value.text} on line ${line} is newer than the Godot versions LoreHub reads (${PROJECT_CONFIG_VERSION})`);
  }
  return value.text;
}

/**
 * Model a project.godot text (already decoded). Throws ParseError for malformed syntax and
 * ModelError (unsupported) for a config_version LoreHub does not read (checkConfigVersion).
 */
export function readProject(text: string): ProjectDocument {
  const settings = new Map<string, Setting>();
  let repeats = 0, unsets = 0;
  let configVersion: string | undefined;
  // Checked while reading, so a refused version stops the reading where the engine stops.
  const entries = parseConfig(text, e => {
    if (!e.section && e.key === "config_version") configVersion = checkConfigVersion(e.value, e.line);
  });
  for (const e of entries) {
    // config_version is not a setting for the engine; it is compared as one, so a change shows.
    const name = e.section ? `${e.section}/${e.key}` : e.key;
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

/** A dictionary with string keys, each once. */
function stringKeys(v: Value): Map<string, Value> | null {
  if (v.t !== "dict") return null;
  const m = new Map<string, Value>();
  for (const [k, x] of v.entries) {
    const key = str(k);
    if (key === undefined || m.has(key)) return null;
    m.set(key, x);
  }
  return m;
}

/** An `[input]` action as the engine saves it: a dictionary with string keys whose `events` (if any) is an array. */
function actionEntries(v: Value): Map<string, Value> | null {
  const m = stringKeys(v), events = m?.get("events");
  return events === undefined || events.t === "arr" ? m : null;
}

/** Godot 3's `_global_script_classes`: a list of dictionaries, each with its own `class` name. By name, in order. */
function scriptClasses(v: Value | undefined): Map<string, Value> | null {
  if (v?.t !== "arr") return null;
  const m = new Map<string, Value>();
  for (const x of v.items) {
    const name = stringKeys(x)?.get("class");
    if (name?.t !== "str" || m.has(name.v)) return null;
    m.set(name.v, x);
  }
  return m;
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

class ProjectComparer {
  readonly changes: GodotChange[] = [];
  readonly records: ChangeRecord[] = [];
  omitted = 0;
  private readonly compared = { left: MAX_COMPARED_TOTAL };
  private readonly max: number;

  constructor(max: number) {
    this.max = max;
  }

  /** The change limit is reached: every further change is only counted (`omit`), never built. */
  get full(): boolean {
    return this.changes.length >= this.max;
  }

  /** Count a change that is not kept, without building its text. */
  omit(n = 1): void {
    this.omitted += n;
  }

  /** `textCut`: a part of the text was already shortened (a name or list cut to fit). */
  add(change: GodotChange, r: Omit<ChangeRecord, "op" | "kind">, textCut = false): void {
    if (this.full) {
      this.omitted++;
      return;
    }
    const text = change.text;
    change.text = cut(text, MAX_CHANGE_TEXT);
    change.target = cut(change.target, 200);
    this.changes.push(change);
    const record: ChangeRecord = { op: change.op, kind: change.kind, ...r };
    if (textCut || change.text !== text) record.textCut = true;
    this.records.push(record);
  }

  /**
   * A setting, or a key of an action, set, unset or changed. `lead` starts the row and names
   * what changed ("[display] window/size/viewport_width: ", "[input] jump: deadzone ");
   * `field` is the exact key path under `section`.
   */
  value(target: string, lead: string, section: RecordSegment[], field: string[], before: Value | undefined, after: Value | undefined): void {
    if (this.full) return void this.omitted++;
    const both = before && after && changedValue(before, NO_REFS, after, NO_REFS, this.compared);
    const rec = { section, ...fieldOf(field), ...(both ? both.values : { ...(before && { before: godotValue(before, NO_REFS) }), ...(after && { after: godotValue(after, NO_REFS) }) }) };
    const name = cut(field.join("/"), 200);
    const b = both ? both.before : before && shownText(before), a = both ? both.after : after && shownText(after);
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

  // Where each autoload loads in the current version: its predecessor, built once (F179).
  const loadedAfter = new Map<string, string | null>();
  let previousLoad: string | null = null;
  for (const n of b.settings.keys()) {
    if (!n.startsWith("autoload/")) continue;
    loadedAfter.set(n, previousLoad);
    previousLoad = n;
  }

  let matched = 0;
  for (const name of names) {
    const x = a.settings.get(name)?.value, y = b.settings.get(name)?.value;
    if (x && y) matched++;
    if (x && y && equal(x, y, PLAIN)) continue;
    const { section, key } = sectionOf(name);
    if (section === "input" && compareAction(c, key, x, y)) continue;
    if (section === "autoload" && compareAutoload(c, key, x, y, loadedAfter)) continue;
    if (name === "_global_script_classes" && compareScriptClasses(c, name, x, y)) continue;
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
    if (c.full) {
      c.omit();
      return true;
    }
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
 * The list of script classes Godot 3 keeps in the project file, sorted by name: a row per class
 * added, removed or changed. False, so that the list is one changed value: not a list of classes on
 * both sides, or the classes of both are in another order (which rows per class would not say).
 */
function compareScriptClasses(c: ProjectComparer, setting: string, x: Value | undefined, y: Value | undefined): boolean {
  const ma = scriptClasses(x), mb = scriptClasses(y);
  if (!ma || !mb) return false;
  const kept = [...mb.keys()].filter(k => ma.has(k));
  if ([...ma.keys()].filter(k => mb.has(k)).some((k, i) => k !== kept[i])) return false;
  const row = (name: string, w: Value | undefined, v: Value | undefined) => c.value(setting, `${setting} ${cut(name, 200)}: `, [sectionSegment("")], [setting, name], w, v);
  for (const [name, v] of mb) {
    const w = ma.get(name);
    if (!w || !equal(w, v, PLAIN)) row(name, w, v);
  }
  for (const [name, w] of ma) if (!mb.has(name)) row(name, w, undefined);
  return true;
}

/** A name or label as shown in a row: cut to 200 characters, and whether it was. */
const part = (t: string): [string, boolean] => {
  const shown = cut(t, 200);
  return [shown, shown !== t];
};

/**
 * Two orders of the same items, by exact identity (`ids`), shown by their labels: only the run
 * that differs, with "…" for the items the same at either end, each side cut to 200 characters.
 * `cut` says a side was cut (not the "…" of the unchanged ends, which the text says).
 */
function orderTexts(ia: string[], ib: string[], la: string[], lb: string[]): { before: string; after: string; cut: boolean } {
  let p = 0;
  while (p < ia.length && ia[p] === ib[p]) p++;
  let q = 0;
  while (q < ia.length - p && ia[ia.length - 1 - q] === ib[ib.length - 1 - q]) q++;
  const side = (l: string[]) => [...(p ? ["…"] : []), ...l.slice(p, l.length - q), ...(q ? ["…"] : [])].join(", ");
  const [before, cb] = part(side(la)), [after, ca] = part(side(lb));
  return { before, after, cut: cb || ca };
}

/**
 * Labels for events, numbered where one label stands for events that differ (`#1`, `#2`, in
 * order of first appearance), so a row never shows two different events as the same text.
 * Events with the same identity share a label and a number.
 */
function distinctLabels(values: Value[], ids: string[]): { labels: string[]; numbered: boolean } {
  const plain = values.map(eventLabel);
  // Per label, each distinct identity's number in order of first appearance.
  const byLabel = new Map<string, Map<string, number>>();
  plain.forEach((l, i) => {
    let numbers = byLabel.get(l);
    if (!numbers) byLabel.set(l, (numbers = new Map()));
    if (!numbers.has(ids[i])) numbers.set(ids[i], numbers.size + 1);
  });
  let numbered = false;
  const labels = plain.map((l, i) => {
    const numbers = byLabel.get(l)!;
    if (numbers.size < 2) return l;
    numbered = true;
    return `${l} #${numbers.get(ids[i])}`;
  });
  return { labels, numbered };
}

/**
 * Events as a list of exact values (matched by identityText, never by label): those only in the
 * previous list are removed and those only in the current list added (repeats counted), each with
 * its position in its list, so the current list can be rebuilt from the rows; a different order of
 * the rest is one reordered row, showing the run that moved.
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
  // Labels are built only for rows that are kept; the sets for the notes once, when first needed.
  let removedSet: Set<string> | undefined, addedSet: Set<string> | undefined;
  const removedLabels = () => (removedSet ??= new Set(removed.map(i => eventLabel(a[i]))));
  const addedLabels = () => (addedSet ??= new Set(added.map(i => eventLabel(b[i]))));
  const field = fieldOf(["events"]);
  for (const i of removed) {
    if (c.full) { c.omit(); continue; }
    const label = eventLabel(a[i]);
    const same = addedLabels().has(label) ? "; an added event has the same description, so they differ in values not shown here" : "";
    c.add({ op: "removed", kind: "input_event", target, field: "events", before: label, text: `${target}: event removed: ${label} (was event ${i + 1} of ${a.length})${same}` }, { section, ...field, before: godotValue(a[i], NO_REFS) });
  }
  for (const i of added) {
    if (c.full) { c.omit(); continue; }
    const label = eventLabel(b[i]);
    const same = removedLabels().has(label) ? "; a removed event has the same description, so they differ in values not shown here" : "";
    c.add({ op: "added", kind: "input_event", target, field: "events", after: label, text: `${target}: event added: ${label} (event ${i + 1} of ${b.length})${same}` }, { section, ...field, after: godotValue(b[i], NO_REFS) });
  }
  // The kept events in their previous order against their current order.
  const before = keptA.map(i => ia[i]), after = keptB.map(i => ib[i]);
  if (!before.some((id, i) => id !== after[i])) return;
  if (c.full) return c.omit();
  const { labels, numbered } = distinctLabels([...keptA.map(i => a[i]), ...keptB.map(i => b[i])], [...before, ...after]);
  const o = orderTexts(before, after, labels.slice(0, before.length), labels.slice(before.length));
  const note = numbered ? "; events with the same description are numbered to tell them apart" : "";
  c.add({ op: "reordered", kind: "input_event", target, field: "events", before: o.before, after: o.after, text: `${target}: events reordered: ${o.before} → ${o.after}${note}` },
    { section, ...field, before: shownValue(o.before), after: shownValue(o.after) }, o.cut);
}

/**
 * An `[autoload]` entry: its path and global flag; an added one says where it loads (after which
 * autoload, or first), so the current load order can be rebuilt from the rows. False: not an
 * autoload string on a side that has it.
 */
function compareAutoload(c: ProjectComparer, name: string, x: Value | undefined, y: Value | undefined, loadedAfter: ReadonlyMap<string, string | null>): boolean {
  const pa = x && autoloadOf(x), pb = y && autoloadOf(y);
  if ((x && !pa) || (y && !pb)) return false;
  if (c.full) {
    c.omit(); // one row in every case below
    return true;
  }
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
    const before = loadedAfter.get(`autoload/${name}`) ?? null;
    const [prev, prevCut] = before !== null ? part(before.slice("autoload/".length)) : ["", false];
    const where = before !== null ? `loaded after ${prev}` : "loaded first";
    c.add({ op: "added", kind: "autoload", target, field: shown, after: shownText(y!), text: `${target}: added, ${showAutoload(pb)}, ${where}` }, rec, prevCut);
  } else if (pa) {
    c.add({ op: "removed", kind: "autoload", target, field: shown, before: shownText(x!), text: `${target}: removed (was ${showAutoload(pa)})` }, rec);
  }
  return true;
}

/** Autoload settings in the engine's order, which is their load order. */
const loads = (d: ProjectDocument) => [...d.settings.keys()].filter(n => n.startsWith("autoload/"));

/** The load order of the autoloads present on both sides (the engine's setting order): the run that moved. */
function autoloadOrder(c: ProjectComparer, a: ProjectDocument, b: ProjectDocument): void {
  const both = (d: ProjectDocument, o: ProjectDocument) => loads(d).filter(n => o.settings.has(n));
  const before = both(a, b), after = both(b, a);
  if (!before.some((n, i) => n !== after[i])) return;
  if (c.full) return c.omit();
  const name = (n: string) => n.slice("autoload/".length);
  const o = orderTexts(before, after, before.map(name), after.map(name));
  c.add({ op: "reordered", kind: "autoload", target: "[autoload]", before: o.before, after: o.after, text: `[autoload] load order: ${o.before} → ${o.after}` },
    { section: [sectionSegment("autoload")], before: shownValue(o.before), after: shownValue(o.after) }, o.cut);
}
