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
 */
import type { ProcessingCode, ReportCoverage, ReportFile, ReportLookup, RevisionReport, SemanticDiff, SemanticEvent } from "@lorehub/api-types";
import type { FileReport, HandlerOutput, ProcessingCode as StoredCode } from "@lorehub/core";
import {
  handlerErrorSummary, isSemanticHandler, mayCarryGraphViews, validateGraphViewSection,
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
void _codes;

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

/** A file entry without display text. `eventsShown` is the most it can become, so its digits are already paid for. */
function identityOf(file: FileReport, malformed: boolean, limits: ProjectionLimits): ReportFile {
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
  private full = false;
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
  const files = report.files.map(f => identityOf(f, f.processing.output !== undefined && bad.has(f.path), limits));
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
  projected.limited = filler.limited;

  const body = Buffer.from(JSON.stringify(lookup), "utf8");
  if (body.length > limits.maxResponseBytes) throw new Error("the report projection exceeded its byte budget"); // the accounting above is wrong
  return body;
}
