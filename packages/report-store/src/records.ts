/**
 * Typed limitations and change records in stored reports (docs/design/replay-findings-bulk-plan.md,
 * sections 6 and 7.1; processor version 7).
 *
 * - `limitations`: `processing.output.limitations` of a semantic file (the base envelope E0).
 *   All or none: a list that fails is dropped whole (the producer stores none, a reader treats it
 *   as absent) and the file reads as incomplete.
 * - `records`: `files[i].records`, attached after the base envelope the way graph views are. Per
 *   file, all or none: a file whose records fail has none (projected state `invalid`).
 *
 * The shapes are core's (`Limitation`, `ChangeRecord`); this file only checks and rebuilds them,
 * so the producer and the API apply one rule.
 */
import type { ChangeRecord, Limitation, LimitationCode, RecordSegment, RecordValue } from "@lorehub/core";
import { isSemanticHandler } from "./envelope.ts";

/** The closed code list (core LimitationCode); a test keeps it in step with the type. */
export const LIMITATION_CODES: readonly LimitationCode[] = [
  "unverified_class", "undecoded_properties", "failed_objects", "changes_truncated", "field_not_compared",
  "opaque_data_changed", "unclaimed_bytes", "class_changed", "duplicate_identity", "placeholder_unrecognized",
  "tile_data_not_decoded", "compared_as_whole", "identity_unresolved",
];

export const LIMITATION_LIMITS = { entries: 16, count: 1_000_000 } as const;

export const RECORD_LIMITS = {
  segments: 8,
  id: 1024,
  label: 200,
  fieldSegments: 16,
  fieldSegment: 200,
  field: 1024,
  valueText: 200,
  recordBytes: 4096,
  fileBytes: 1024 * 1024,
  reportBytes: 4 * 1024 * 1024,
} as const;

export const VALUE_TYPES: readonly RecordValue["type"][] = ["bool", "int", "float", "string", "vector", "color", "ref", "list", "map", "bytes", "other"];

/** The first processor version whose reports carry limitations and records. */
export const RECORDS_SINCE_VERSION = 7;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const CODES = new Set<string>(LIMITATION_CODES);
const TYPES = new Set<string>(VALUE_TYPES);

/**
 * A file's validated limitations, by section 6 rule 5: for `partial` a non-empty list; for any other
 * status absent or empty (then []). Every code known, at most once, each count 1 to 1,000,000, at
 * most 16 entries. null when the list fails (it is then dropped whole). The result is a fresh copy
 * holding only `code` and `count`.
 */
export function validateLimitations(value: unknown, status: unknown): Limitation[] | null {
  if (status !== "partial") return value === undefined || (Array.isArray(value) && value.length === 0) ? [] : null;
  if (!Array.isArray(value) || value.length === 0 || value.length > LIMITATION_LIMITS.entries) return null;
  const seen = new Set<string>();
  const out: Limitation[] = [];
  for (const l of value) {
    if (!isObj(l) || Object.keys(l).some(k => k !== "code" && k !== "count")) return null;
    if (typeof l.code !== "string" || !CODES.has(l.code) || seen.has(l.code)) return null;
    if (!Number.isSafeInteger(l.count) || (l.count as number) < 1 || (l.count as number) > LIMITATION_LIMITS.count) return null;
    seen.add(l.code);
    out.push({ code: l.code as LimitationCode, count: l.count as number });
  }
  return out;
}

/** Whether a version's reports carry limitations and records (processor 7 and later). */
export const carriesRecords = (processorVersion: string): boolean => Number(processorVersion) >= RECORDS_SINCE_VERSION;

/** The `id` grammar of each semantic handler (section 7.1, "Identity"). */
const ID_GRAMMAR: Record<string, RegExp> = {
  // The fileID a document was matched on: a decimal integer.
  "unity-diff": /^-?[0-9]{1,20}$/,
  // The file itself, its [resource], a node path, a sub-resource id, an external resource by uid or
  // path, a connection's identity; project.godot (version 8): a section by name ("" before the
  // first section) and a setting by its full name.
  "godot-diff": /^(?:file|resource|section:[\s\S]*|(?:node|sub|ext:uid|ext:path|conn|setting):[\s\S]+)$/,
  // The one of each kind in a file, an export path, or a matched entity's id (widgets and animations, version 14: by name).
  "uasset-diff": /^(?:asset|blueprint|blackboard|defaults|package|compiled|(?:object|graph|node|variable|component|widget|animation|key|interface):[\s\S]+)$/,
  // An Unreal config section by its name, ASCII letters folded to lower case (version 9).
  "unreal-config-diff": /^section:[\s\S]*$/,
};

// C0 and C1 controls.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const onlyKeys = (o: Record<string, unknown>, keys: readonly string[]) => Object.keys(o).every(k => keys.includes(k));
const isTrue = (v: unknown) => v === undefined || v === true;

/** An id, or none: within its bound, without control characters, in the handler's grammar. */
const isId = (id: unknown, grammar: RegExp): boolean =>
  id === undefined || (typeof id === "string" && id.length <= RECORD_LIMITS.id && !CONTROL.test(id) && grammar.test(id));

function isSegment(s: unknown, grammar: RegExp): boolean {
  if (!isObj(s) || !onlyKeys(s, ["id", "label", "cut"]) || !isTrue(s.cut)) return false;
  if (typeof s.label !== "string" || s.label.length > RECORD_LIMITS.label) return false;
  return isId(s.id, grammar);
}

function isValue(v: unknown): boolean {
  if (v === undefined) return true;
  if (!isObj(v) || !onlyKeys(v, ["type", "text", "exact", "cut"]) || !isTrue(v.exact) || !isTrue(v.cut)) return false;
  if (v.exact && v.cut) return false;
  return typeof v.type === "string" && TYPES.has(v.type) && typeof v.text === "string" && v.text.length <= RECORD_LIMITS.valueText;
}

const RECORD_KEYS = ["op", "kind", "section", "parent", "field", "fieldCut", "before", "after", "textCut", "editorOnly"] as const;

function isRecordFor(r: unknown, change: Record<string, unknown>, grammar: RegExp): boolean {
  if (!isObj(r) || !onlyKeys(r, RECORD_KEYS)) return false;
  if (r.op !== change.op || r.kind !== change.kind || typeof r.op !== "string" || typeof r.kind !== "string") return false;
  if (!Array.isArray(r.section) || r.section.length === 0 || r.section.length > RECORD_LIMITS.segments || !r.section.every(s => isSegment(s, grammar))) return false;
  if (!isId(r.parent, grammar)) return false;
  if (r.field !== undefined) {
    if (!Array.isArray(r.field) || r.field.length > RECORD_LIMITS.fieldSegments) return false;
    if (!r.field.every(f => typeof f === "string" && f.length <= RECORD_LIMITS.fieldSegment)) return false;
    if ((r.field as string[]).reduce((n, f) => n + f.length, 0) > RECORD_LIMITS.field) return false;
  } else if (r.fieldCut !== undefined) return false;
  if (!isTrue(r.fieldCut) || !isTrue(r.textCut) || !isTrue(r.editorOnly)) return false;
  if (!isValue(r.before) || !isValue(r.after)) return false;
  return Buffer.byteLength(JSON.stringify(r), "utf8") <= RECORD_LIMITS.recordBytes;
}

/**
 * Whether `records` are a valid records section for this stored file (section 7.1, "Validation"):
 * one record per change, in order, `op` and `kind` equal to the change's, each row's text the
 * change's (for unity-diff and godot-diff, summary line i equals `changes[i].text`; for uasset-diff
 * `changes[i].text` is a string), the handler's id grammar, the bounds, the closed value types,
 * `exact` and `cut` never together, and the file's section within 1 MiB.
 */
export function validateRecords(records: unknown, processing: { status?: unknown; handler?: unknown; output?: unknown }): records is ChangeRecord[] {
  const handler = typeof processing.handler === "string" ? processing.handler : undefined;
  const grammar = handler !== undefined ? ID_GRAMMAR[handler] : undefined;
  if (!grammar || !Array.isArray(records)) return false;
  const output = processing.output;
  if (!isObj(output) || (output.status !== "ok" && output.status !== "partial")) return false;
  const result = output.result;
  if (!isObj(result) || !Array.isArray(result.changes) || !Array.isArray(output.summary)) return false;
  const changes = result.changes as unknown[];
  if (records.length !== changes.length) return false;
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    if (!isObj(c) || typeof c.text !== "string") return false;
    if (handler !== "uasset-diff" && output.summary[i] !== c.text) return false;
    if (!isRecordFor(records[i], c, grammar)) return false;
  }
  return Buffer.byteLength(JSON.stringify(records), "utf8") <= RECORD_LIMITS.fileBytes;
}

/** Whether a stored file may carry records: a semantic handler's comparison (ok or partial). */
export const mayCarryRecords = (processing: { status?: unknown; handler?: unknown; output?: unknown }): boolean =>
  processing.status === "diffed" && typeof processing.handler === "string" && isSemanticHandler(processing.handler)
  && isObj(processing.output) && (processing.output.status === "ok" || processing.output.status === "partial");

const pickTrue = (o: Record<string, unknown>, k: string) => (o[k] === true ? { [k]: true as const } : {});

function rebuildSegment(s: unknown): RecordSegment | unknown {
  if (!isObj(s)) return s;
  return { ...(s.id !== undefined && { id: s.id as string }), label: s.label as string, ...pickTrue(s, "cut") };
}

function rebuildValue(v: unknown): RecordValue | unknown {
  if (!isObj(v)) return v;
  return { type: v.type as RecordValue["type"], text: v.text as string, ...pickTrue(v, "exact"), ...pickTrue(v, "cut") };
}

/**
 * A worker's candidate records rebuilt field by field from the allow-list (the producer's
 * sanitizing step; section 7.1, "Producer and publisher" step 3). Unknown fields are dropped;
 * nothing is checked here: the caller validates the result with validateRecords.
 */
export function rebuildRecords(records: unknown): unknown {
  if (!Array.isArray(records)) return records;
  return records.map(r => {
    if (!isObj(r)) return r;
    return {
      op: r.op, kind: r.kind,
      section: Array.isArray(r.section) ? r.section.map(rebuildSegment) : r.section,
      ...(r.parent !== undefined && { parent: r.parent }),
      ...(r.field !== undefined && { field: Array.isArray(r.field) ? [...r.field] : r.field }),
      ...pickTrue(r, "fieldCut"),
      ...(r.before !== undefined && { before: rebuildValue(r.before) }),
      ...(r.after !== undefined && { after: rebuildValue(r.after) }),
      ...pickTrue(r, "textCut"),
      ...pickTrue(r, "editorOnly"),
    };
  });
}
