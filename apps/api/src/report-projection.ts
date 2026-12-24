/**
 * What the API sends of a stored report (docs/design/semantic-diff-integration.md, sections
 * 6, 7.4 and 7.5).
 *
 * The response is built field by field from a validated report, so nothing that is not
 * listed here can be sent: no `source`, URLs, content ids, free-text reasons, raw property
 * values or snapshot details.
 *
 * Size. The identity part (every file entry and its counts, every graph id) is built first
 * and is never cut. If it alone takes more than half of `maxResponseBytes`, there is no
 * response (`too_large_to_show`). Display text then fills the rest in path order. Each piece
 * is charged what it adds to the serialized UTF-8 JSON, escaping, quotes and commas included,
 * and the finished body is measured again. Once a piece doesn't fit, no later display text
 * is added.
 *
 * Limitations and records (processor version 7; docs/design/replay-findings-bulk-plan.md,
 * section 7.2). The identity part of a semantic entry also carries its validated `limitations`
 * and `records: { state, shown }`, `shown` charged at its largest value like `eventsShown`.
 * Records are added last, only if the display text all fitted: record i only when row i was sent,
 * in file order, stopping (and setting `limited`) at the first that doesn't fit.
 */
import type {
  ProcessingCode, ProjectedRecord, RecordSegment, RecordValue, ReportCoverage, ReportFile, ReportLookup, RevisionReport, SemanticDiff, SemanticEvent, UnreadableCode,
} from "@lorehub/api-types";
import type { ChangeRecord, FileReport, HandlerOutput, ProcessingCode as StoredCode, UnreadableCode as StoredUnreadable } from "@lorehub/core";
import {
  carriesRecords, handlerErrorSummary, isSemanticHandler, mayCarryGraphViews, mayCarryRecords, validateGraphViewSection, validateLimitations, validateRecords,
  type SemanticResult, type StoredGraphViewSection, type StoredReport,
} from "@lorehub/report-store";
import type { DiffResult } from "@lorehub/uasset-diff"; // SD-6: type only, the parser is never loaded

export interface ProjectionLimits {
  /** The whole response body, in UTF-8 bytes. */
  maxResponseBytes: number;
  /** Events per file; also summary and warning lines per list. */
  maxEventsPerFile: number;
  /** UTF-16 code units per display string, including the "…" of a cut one. */
  maxDisplayChars: number;
}

// Every stored code is an API code; fails to compile if they drift apart.
const _codes: (code: StoredCode) => ProcessingCode = code => code;
const _unreadable: (code: StoredUnreadable) => UnreadableCode = code => code;
void _codes, _unreadable;

/**
 * Every reason a version of a file could not be read (#77), with the handler's own fixed sentence
 * for it: reports before processor version 15 hold only the sentence.
 */
const UNREADABLE: Record<UnreadableCode, RegExp | null> = {
  unity_binary: /^binary file \(a NUL byte in the first 8 KiB\)$/,
  unity_old_prefab: /^legacy prefab format, before Unity 2018\.3$/,
  godot_3: /^Godot 3 text format [12]$/,
  unreal_before_5_4: /^package format UE5 \d+(?: \(UE [^()]*\))? is older than UE 5\.4 \(1012\) and not supported$/,
  other: null,
};

/**
 * The reasons of an unsupported result, for each side that was not read: its typed codes or, in an
 * older report, its `reason` ("<side>: <sentence>; <side>: <sentence>", or one sentence for two
 * equal files) matched whole. Only codes are sent, never the sentence; one not known is `other`,
 * and one with a ";" of its own makes both sides `other`.
 */
export function unreadableOf(result: { unreadable?: unknown; reason?: unknown }): SemanticDiff["unreadable"] {
  const sides = (before: unknown, after: unknown, code: (v: unknown) => UnreadableCode) =>
    ({ ...(before !== undefined && { before: code(before) }), ...(after !== undefined && { after: code(after) }) });
  const typed = result.unreadable as Record<string, unknown> | null | undefined;
  if (typed && typeof typed === "object") return sides(typed.before, typed.after, v => (typeof v === "string" && Object.hasOwn(UNREADABLE, v) ? v as UnreadableCode : "other"));
  if (typeof result.reason !== "string") return undefined;
  const said = /^(?:(?:before|previous version): ([^;]*))?(?:(?:^|; )(?:after|current version): ([^;]*))?$/.exec(result.reason);
  return sides(said ? said[1] : result.reason, said ? said[2] : result.reason,
    v => (Object.keys(UNREADABLE) as UnreadableCode[]).find(c => UNREADABLE[c]?.test(v as string)) ?? "other");
}

/** The uasset-diff result fields the API uses. Validation has checked exactly these. */
type UassetResult = Pick<DiffResult, "changes" | "identical" | "omittedChanges"> & { before?: { class?: string } | null; after?: { class?: string } | null };

/** What one JSON value takes in the response. */
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/** `text`, or its start with "…" so that it has at most `max` code units. Never splits a surrogate pair. */
export function cutDisplay(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
}

/**
 * The shared result fields of an allow-listed engine handler (counts, `identical`, asset
 * class), or null for any other handler, whose result is never read.
 */
const semanticResult = (file: FileReport): SemanticResult | null =>
  isSemanticHandler(file.processing.handler) ? file.processing.output!.result as SemanticResult : null;

/**
 * uasset-diff's result, whose changes are also projected as events. Other engines' change
 * structures are engine-specific and are not: their summary lines are what people see.
 */
const uassetResult = (file: FileReport): UassetResult | null =>
  file.processing.handler === "uasset-diff" ? file.processing.output!.result as UassetResult : null;

function graphIds(result: UassetResult | null): string[] {
  const ids = new Set<string>();
  for (const e of result?.changes ?? []) if (e.graph) ids.add(e.graph.id);
  return [...ids];
}

/**
 * The entry's stored graph views as counts (SemanticDiff.graphViews), or undefined when it has no
 * section. A section that fails validation, or sits on an entry that may not carry one, is
 * `invalid`; the entry's semantic result is unaffected either way.
 */
export function graphViewCounts(file: FileReport): NonNullable<SemanticDiff["graphViews"]> | undefined {
  const section = (file as FileReport & { graphViews?: unknown }).graphViews;
  if (section === undefined) return undefined;
  if (!mayCarryGraphViews(file.processing) || !validateGraphViewSection(section).ok) return { state: "invalid" };
  const s = section as StoredGraphViewSection;
  return {
    state: "stored",
    semantic: s.views.filter(v => v.eligibility === "semantic").length,
    layout: s.views.filter(v => v.eligibility === "layout").length,
    omitted: s.omitted.reduce((n, o) => n + o.count, 0),
  };
}

/** The stored records state of a semantic entry (section 7.2, step 1), from the stored data alone. */
export function recordsState(file: FileReport, processorVersion: string): NonNullable<SemanticDiff["records"]>["state"] {
  if (!carriesRecords(processorVersion)) return "legacy";
  const records = (file as FileReport & { records?: unknown }).records;
  if (records === undefined) return "unavailable";
  return mayCarryRecords(file.processing) && validateRecords(records, file.processing) ? "stored" : "invalid";
}

/**
 * A file entry without display text. `eventsShown` and `records.shown` are the most they can
 * become, so their digits are already paid for.
 */
function identityOf(file: FileReport, malformed: boolean, limits: ProjectionLimits, processorVersion: string): ReportFile {
  const p = file.processing;
  const entry: ReportFile = {
    path: file.path,
    ...(file.previousPath !== undefined && { previousPath: file.previousPath }),
    kind: file.kind,
    contentChanged: file.contentChanged,
    processing: malformed ? "error" : p.status,
    code: malformed ? "malformed_output" : p.code ?? null,
    handler: p.handler ?? null,
    semantic: null,
  };
  if (p.output && !malformed) {
    const result = semanticResult(file);
    const uasset = uassetResult(file);
    const eventCount = result?.changes.length ?? 0;
    entry.semantic = {
      status: p.output.status,
      assetClass: null,
      summary: [],
      warnings: [],
      events: [],
      eventCount,
      eventsShown: Math.min(eventCount, limits.maxEventsPerFile),
      // F092/F125: the handler's own cap, for every engine handler (validated as a count with the stored report).
      eventsNotStored: result?.omittedChanges ?? 0,
      graphIds: graphIds(uasset),
      identical: result?.identical ?? null,
    };
    const views = graphViewCounts(file);
    if (views) entry.semantic.graphViews = views;
    const unreadable = result && p.output.status === "unsupported" ? unreadableOf(result as object) : undefined;
    if (unreadable) entry.semantic.unreadable = unreadable;
    if (result) {
      entry.semantic.limitations = carriesRecords(processorVersion) ? validateLimitations(p.output.limitations, p.output.status) : null;
      const state = recordsState(file, processorVersion);
      entry.semantic.records = { state, shown: state === "stored" ? entry.semantic.eventsShown : 0, items: [] };
    }
  }
  return entry;
}

/** Counts every file exactly once, after malformed files were downgraded. */
function coverageOf(files: ReportFile[]): ReportCoverage {
  const c: ReportCoverage = { diffed: 0, partial: 0, skipped: 0, unsupported: 0, error: 0, limited: 0 };
  for (const f of files) {
    if (f.processing === "diffed") c[f.semantic?.status === "partial" ? "partial" : "diffed"]++;
    else if (f.code === "file_limit" || f.code === "size_limit" || f.code === "download_limit") c.limited++;
    else c[f.processing]++;
  }
  return c;
}

/** Adds display text while it fits. */
class Filler {
  limited = false;
  private left: number;
  full = false;
  private readonly limits: ProjectionLimits;

  constructor(left: number, limits: ProjectionLimits) {
    this.left = left;
    this.limits = limits;
  }

  cut(text: string): string {
    const shown = cutDisplay(text, this.limits.maxDisplayChars);
    if (shown !== text) this.limited = true;
    return shown;
  }

  /** Charges `bytes`; false, from then on always, once they don't fit. */
  charge(bytes: number): boolean {
    if (this.full || bytes > this.left) {
      this.full = true;
      this.limited = true;
      return false;
    }
    this.left -= bytes;
    return true;
  }

  /** Adds the first `maxEventsPerFile` of `source`, made by `make`, to `target`, while they fit. */
  fill<S, T>(target: T[], source: S[], make: (value: S) => T): void {
    const count = Math.min(source.length, this.limits.maxEventsPerFile);
    if (count < source.length) this.limited = true;
    for (let i = 0; i < count && !this.full; i++) {
      const value = make(source[i]!);
      if (this.charge(jsonBytes(value) + (target.length ? 1 : 0))) target.push(value);
    }
    if (target.length < source.length) this.limited = true;
  }
}

/**
 * What the handler said, for people. An `error` output's text is not trusted to be repository
 * content: the same fixed message the generator stores replaces it (section 5.5).
 */
function displayLines(file: FileReport, output: HandlerOutput): { summary: string[]; warnings: string[] } {
  if (output.status !== "error") return output;
  return { summary: [handlerErrorSummary(file.processing.handler)], warnings: [] };
}

function fillSemantic(semantic: SemanticDiff, file: FileReport, filler: Filler): void {
  const output = file.processing.output!;
  const result = semanticResult(file);
  const uasset = uassetResult(file);
  const assetClass = result?.after?.class ?? result?.before?.class;
  if (assetClass !== undefined) {
    const shown = filler.cut(assetClass);
    if (filler.charge(Math.max(0, jsonBytes(shown) - jsonBytes(null)))) semantic.assetClass = shown;
  }
  const lines = displayLines(file, output);
  if (result?.omittedByKind) {
    const notStoredByKind = result.omittedByKind.map(k => ({ op: filler.cut(k.op), kind: filler.cut(k.kind), ...(k.class !== undefined && { class: filler.cut(k.class) }), count: k.count }));
    // Whole or not at all: the counts add up. The braces pay for the comma before the member.
    if (filler.charge(jsonBytes({ notStoredByKind }))) semantic.notStoredByKind = notStoredByKind;
  }
  filler.fill(semantic.summary, lines.summary, s => filler.cut(s));
  filler.fill(semantic.warnings, lines.warnings, s => filler.cut(s));
  filler.fill(semantic.events, uasset?.changes ?? [], (e): SemanticEvent => ({
    op: filler.cut(e.op),
    kind: filler.cut(e.kind),
    name: filler.cut(e.name),
    graph: e.graph ? { id: e.graph.id, name: filler.cut(e.graph.name) } : null,
    text: filler.cut(e.text),
  }));
  // Changes in this response: as events (uasset-diff), or else as their summary lines, which
  // come first in the summary, one per change.
  semantic.eventsShown = uasset ? semantic.events.length : Math.min(semantic.summary.length, semantic.eventCount);
}

/** `text` cut to the display limit, with `cut` set when it was. */
function cutText(filler: Filler, text: string): { text: string; cut: boolean } {
  const shown = filler.cut(text);
  return { text: shown, cut: shown !== text };
}

function projectSegment(filler: Filler, s: ChangeRecord["section"][number]): RecordSegment {
  const label = cutText(filler, s.label);
  // An id is identity: never cut. One longer than display text may be is left out, marked cut.
  const idKept = s.id !== undefined && filler.cut(s.id) === s.id;
  return { ...(idKept && { id: s.id }), label: label.text, ...((s.cut || label.cut || (s.id !== undefined && !idKept)) && { cut: true as const }) };
}

function projectValue(filler: Filler, v: NonNullable<ChangeRecord["before"]>): RecordValue {
  const t = cutText(filler, v.text);
  // exact is removed from anything cut.
  return { type: v.type, text: t.text, ...(v.exact && !t.cut && { exact: true as const }), ...((v.cut || t.cut) && { cut: true as const }) };
}

function projectRecord(filler: Filler, r: ChangeRecord, rowCut: boolean): ProjectedRecord {
  const field = r.field?.map(f => cutText(filler, f));
  return {
    op: filler.cut(r.op),
    kind: filler.cut(r.kind),
    section: r.section.map(s => projectSegment(filler, s)),
    // An id, like a segment's: never cut, and left out when it would be.
    ...(r.parent !== undefined && filler.cut(r.parent) === r.parent && { parent: r.parent }),
    ...(field && { field: field.map(f => f.text) }),
    ...((r.fieldCut || field?.some(f => f.cut)) && { fieldCut: true as const }),
    ...(r.before && { before: projectValue(filler, r.before) }),
    ...(r.after && { after: projectValue(filler, r.after) }),
    ...(r.textCut && { textCut: true as const }),
    ...(r.editorOnly && { editorOnly: true as const }),
    ...(rowCut && { rowCut: true as const }),
  };
}

/**
 * Step 3: the stored records of rows that were sent, while they fit. Record i goes with row i
 * (summary line i, or event i for uasset-diff); `rowCut` when this response cut that row.
 */
function fillRecords(semantic: SemanticDiff, file: FileReport, filler: Filler): void {
  const records = semantic.records!;
  if (records.state !== "stored") return;
  const stored = (file as FileReport & { records: ChangeRecord[] }).records;
  const uasset = uassetResult(file);
  const changes = (semanticResult(file)?.changes ?? []) as { text: string }[];
  for (let i = 0; i < semantic.eventsShown && !filler.full; i++) {
    const rowCut = uasset ? semantic.events[i]!.text !== uasset.changes[i]!.text : semantic.summary[i] !== changes[i]!.text;
    const item = projectRecord(filler, stored[i]!, rowCut);
    if (!filler.charge(jsonBytes(item) + (records.items.length ? 1 : 0))) break;
    records.items.push(item);
  }
  records.shown = records.items.length;
}

/**
 * The response body for a validated report: a serialized `available` ReportLookup of at most
 * `maxResponseBytes`. null when the identity part alone is too large to show. `malformed` is
 * what validation listed: those files become `error`/`malformed_output` and the report
 * `partial`.
 */
export function projectReport(stored: StoredReport, malformed: string[], limits: ProjectionLimits): Buffer | null {
  const { key, report } = stored;
  const bad = new Set(malformed);
  // A removed file may share its path with another entry, but it never has handler output.
  const files = report.files.map(f => identityOf(f, f.processing.output !== undefined && bad.has(f.path), limits, stored.processor.version));
  const projected: RevisionReport = {
    generation: stored.generation,
    base: report.revision.base,
    processor: { version: stored.processor.version, handlers: stored.processor.handlers, generatedAt: stored.generatedAt, durationMs: stored.durationMs },
    limits: { maxHandledFiles: stored.limits.maxHandledFiles, maxFileBytes: stored.limits.maxFileBytes },
    status: report.status === "partial" || bad.size > 0 ? "partial" : "ok",
    warnings: [],
    coverage: coverageOf(files),
    files,
    limited: false, // the longer of the two values
  };
  const lookup: ReportLookup = { state: "available", repositoryId: key.repositoryId, revision: key.revision, report: projected };

  const identityBytes = jsonBytes(lookup);
  if (identityBytes > limits.maxResponseBytes / 2) return null;
  const filler = new Filler(limits.maxResponseBytes - identityBytes, limits);
  filler.fill(projected.warnings, report.warnings, s => filler.cut(s));
  report.files.forEach((file, i) => {
    const semantic = files[i]!.semantic;
    if (semantic) fillSemantic(semantic, file, filler);
  });
  // Step 3: records last, only if the display text above all fitted.
  report.files.forEach((file, i) => {
    const semantic = files[i]!.semantic;
    if (semantic?.records) {
      if (!filler.full) fillRecords(semantic, file, filler);
      else semantic.records.shown = 0;
    }
  });
  projected.limited = filler.limited;

  const body = Buffer.from(JSON.stringify(lookup), "utf8");
  if (body.length > limits.maxResponseBytes) throw new Error("the report projection exceeded its byte budget"); // the accounting above is wrong
  return body;
}
